/**
 * @fileoverview What is known of each sanctions list's stored entries: the
 * record a run leaves per list, the state read back from it beside the sync
 * state, and the sentences a result carries for it. Runs are recorded through
 * the same rebuild a sync ends with, at fixed times, so every expectation is a
 * literal; the last block drives the real sync into the same states.
 * @module tests/services/source-harvest
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import { SOURCE_HARVEST_TABLE } from '@/services/screening/schema.js';
import {
  buildScreeningService,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import {
  earlierParserNotices,
  type HarvestStanding,
  harvestNotices,
  LIST_PARSER_VERSION,
  readLocalCopyStamp,
  regulationNotices,
  type SourceHarvestState,
} from '@/services/screening/source-harvest.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';
import { COUNTED, checkOf, FILE_DATE } from './_eu-regulations.js';
import {
  checkedOn,
  DAY_1,
  DAY_2,
  DAY_3,
  EU_NEWER,
  EU_UNREAD,
  failed,
  harvested,
  OFAC_UNREAD,
  type Run,
  recordRun as record,
  recordAsV080,
  storeOnEach,
  UK_UNREAD,
  UN_UNREAD,
  V095_UNREAD,
  V096_ALL_UNREAD,
} from './_harvests.js';
import { freshService, holdRebuild, type SeededService } from './_helpers.js';
import { serveLookupCorpus } from './_lookup-corpus.js';

/** Every list harvested after the UN's, in order. */
const AFTER_UN = [
  'bis_el',
  'bis_dpl',
  'bis_uvl',
  'bis_meu',
  'state_dtc',
  'state_acn',
  'eu_833',
  'ca',
  'ca_terror',
  'dhs_uflpa',
  'dod_1260h',
  'fincen_sm',
  'mdb_debarred',
] as const;

let harness: SeededService | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await harness?.cleanup();
  harness = undefined;
});

/** A mirror holding one designation on each of `codes`, with no run recorded. */
async function storedService(
  codes: readonly SourceCode[] = SOURCE_CODES,
): Promise<ScreeningService> {
  harness = await freshService();
  await storeOnEach(harness.service, codes);
  return harness.service;
}

/** Leave `run` in progress, as a refresh that has not ended or was killed. */
async function begin(service: ScreeningService, run: Run): Promise<void> {
  const { store } = service.designations;
  await store.writeState({
    ...(await store.readState()),
    status: 'in_progress',
    startedAt: run.start,
  });
}

async function standings(
  service: ScreeningService,
): Promise<Record<HarvestStanding['status'], SourceCode[]>> {
  const states = await service.harvestStates(SOURCE_CODES);
  expect(states.map(({ code }) => code)).toEqual([...SOURCE_CODES]);
  const of = (status: HarvestStanding['status']) =>
    states.filter(({ standing }) => standing.status === status).map(({ code }) => code);
  return {
    behind: of('behind'),
    current: of('current'),
    not_stored: of('not_stored'),
    unrecorded: of('unrecorded'),
  };
}

const notices = async (service: ScreeningService, codes: readonly SourceCode[] = SOURCE_CODES) =>
  harvestNotices(await service.harvestStates(codes));

const parserNotices = async (
  service: ScreeningService,
  codes: readonly SourceCode[] = SOURCE_CODES,
) => earlierParserNotices(await service.harvestStates(codes), 'record');

describe('harvestStates — entries a list kept although its document dropped them', () => {
  const withheldOn = (run: Run, withheld: number) =>
    harvested(run).map((outcome) => (outcome.source === 'eu' ? { ...outcome, withheld } : outcome));
  const KEPT =
    'eu still holds 1,204 entries that its latest document leaves out, kept because they were more than half of the list, so a match on eu may be a party it no longer lists.';

  it('says so on a current list, through a later failure, until a harvest withholds nothing', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', withheldOn(DAY_1, 1204));
    expect(await notices(service)).toEqual([KEPT]);
    expect(await notices(service, ['uk'])).toEqual([]);
    expect(
      (await service.sanctionsFreshness()).sources.find(({ code }) => code === 'eu'),
    ).toMatchObject({ lastHarvestedAt: DAY_1.end, withheld: 1204 });

    const rest = SOURCE_CODES.filter((code) => code !== 'eu');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, rest), ...failed('eu')]);
    expect(await notices(service)).toEqual([expect.stringMatching(/^eu was last harvested/), KEPT]);

    await record(service, DAY_3, 'complete', harvested(DAY_3));
    expect(await notices(service)).toEqual([]);
  });

  it('notes an earlier copy under another ID on lists whose entry IDs can change (#152)', async () => {
    const service = await storedService();
    const outcomes = harvested(DAY_1).map((outcome) =>
      outcome.source === 'ca' || outcome.source === 'bis_el'
        ? { ...outcome, withheld: 100 }
        : outcome,
    );
    await record(service, DAY_1, 'complete', outcomes);
    expect(await notices(service, ['ca'])).toEqual([
      'ca still holds 100 entries that its latest document leaves out, kept because they were more than half of the list, so a match on ca may be an earlier copy under another ID or a party it no longer lists.',
    ]);
    expect(await notices(service, ['bis_el'])).toEqual([
      'bis_el still holds 100 entries that its latest document leaves out, kept because they were more than half of the list, so a match on bis_el may be an earlier copy under another ID or a party it no longer lists.',
    ]);
  });

  it('stops counting once a release that does not know the column updates the row', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', withheldOn(DAY_1, 3));
    recordAsV080(await service.designations.raw(), DAY_2, harvested(DAY_2));
    await record(service, DAY_2, 'complete', []);
    expect(await notices(service)).toEqual([]);
  });

  it('tracks local_copy_stamp across failures, clears it on HTTP harvest, and drops it on rollback (#159)', async () => {
    const service = await storedService();
    const copy = { mtimeMs: Date.parse('2026-03-01T12:00:00.000Z'), sha256: 'e'.repeat(64) };
    const localDay1 = harvested(DAY_1).map((o) =>
      o.source === 'ca' ? { ...o, harvestedAt: '2026-03-01T12:00:00.000Z', localCopy: copy } : o,
    );
    await record(service, DAY_1, 'complete', localDay1);
    const handle = (await service.designations.raw()) as SqliteHandle;
    expect(readLocalCopyStamp(handle, 'ca')).toEqual(copy);
    expect(readLocalCopyStamp(handle, 'eu')).toBeUndefined();
    expect(
      (await service.sanctionsFreshness()).sources.find(({ code }) => code === 'ca'),
    ).toMatchObject({ lastHarvestedAt: '2026-03-01T12:00:00.000Z', fromLocalCopy: true });

    // Failed Refresh 2 preserves harvested_at and re-stamps local_copy_stamp with DAY_2.start.
    const rest = SOURCE_CODES.filter((code) => code !== 'ca');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, rest), ...failed('ca')]);
    expect(readLocalCopyStamp(handle, 'ca')).toEqual(copy);
    expect(
      (await service.sanctionsFreshness()).sources.find(({ code }) => code === 'ca'),
    ).toMatchObject({ lastHarvestedAt: '2026-03-01T12:00:00.000Z', fromLocalCopy: true });
    expect(await notices(service, ['ca'])).toEqual([
      'ca was last harvested 2026-03-01 and its latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    ]);

    // Rollback to an earlier release updating the row invalidates local_copy_stamp.
    recordAsV080(handle, DAY_3, harvested(DAY_3, ['ca']));
    expect(readLocalCopyStamp(handle, 'ca')).toBeUndefined();

    // HTTP harvest clears local_copy_stamp cleanly.
    await record(service, DAY_1, 'complete', localDay1);
    expect(readLocalCopyStamp(handle, 'ca')).toEqual(copy);
    await record(service, DAY_3, 'complete', harvested(DAY_3));
    expect(readLocalCopyStamp(handle, 'ca')).toBeUndefined();
    expect(
      (await service.sanctionsFreshness()).sources.find(({ code }) => code === 'ca')?.fromLocalCopy,
    ).toBeUndefined();
  });
});

describe('regulationNotices — EU regulations newer than the eu file', () => {
  const said = async (service: ScreeningService, codes: readonly SourceCode[] = SOURCE_CODES) =>
    regulationNotices(await service.harvestStates(codes));
  const heldOf = async (service: ScreeningService) =>
    (await service.sanctionsFreshness()).sources.find(({ code }) => code === 'eu')?.regulationCheck;

  it('counts them, on a result that covers eu alone', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
    expect(await said(service)).toEqual([EU_NEWER]);
    expect(await said(service, ['eu'])).toEqual([EU_NEWER]);
    expect(await said(service, ['uk', 'eu_833'])).toEqual([]);
    expect(await heldOf(service)).toEqual(checkOf());
    // It says nothing of the refresh, which is current.
    expect(await notices(service)).toEqual([]);
  });

  it('is said on a first page alone', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
    const states = await service.harvestStates(['eu']);
    expect(regulationNotices(states, true)).toEqual([EU_NEWER]);
    expect(regulationNotices(states, false)).toEqual([]);
  });

  it('speaks of one regulation in the singular', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf(COUNTED.slice(2, 3))));
    expect(await said(service)).toEqual([
      'eu was read from a file dated 2026-12-16. At least 1 EU sanctions regulation was published after that, on 2026-12-21, so parties it adds, changes, or removes are not reflected here.',
    ]);
  });

  it('says nothing when a finished look-up found none, or none has finished', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf([])));
    expect(await said(service)).toEqual([]);
    expect(await heldOf(service)).toEqual(checkOf([]));

    await record(service, DAY_2, 'complete', checkedOn(DAY_2));
    expect(await said(service)).toEqual([]);
    expect(await heldOf(service)).toBeUndefined();
  });

  it('keeps them through a refresh that fails on eu, beside the notice that it did', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
    const rest = SOURCE_CODES.filter((code) => code !== 'eu');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, rest), ...failed('eu')]);
    expect(await said(service)).toEqual([EU_NEWER]);
    expect(await heldOf(service)).toEqual(checkOf());
    expect(await notices(service, ['eu'])).toHaveLength(1);
  });

  it('is not said of a list with no stored entry', async () => {
    const service = await storedService(SOURCE_CODES.filter((code) => code !== 'eu'));
    await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
    expect(await said(service)).toEqual([]);
  });

  it.each([
    ['cut short', (stamp: string) => stamp.slice(0, 60)],
    ['no object', () => 'null'],
    [
      'without its regulations',
      (stamp: string) => JSON.stringify({ ...JSON.parse(stamp), regulations: undefined }),
    ],
  ])(
    'reads a stored check that is %s as none, and the next harvest writes it again',
    async (_, damage) => {
      const service = await storedService();
      await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
      const handle = (await service.designations.raw()) as SqliteHandle;
      const { stamp } = handle
        .prepare<{ stamp: string }>(
          `SELECT regulations_stamp AS stamp FROM ${SOURCE_HARVEST_TABLE} WHERE source = 'eu'`,
        )
        .get() as { stamp: string };
      handle
        .prepare(`UPDATE ${SOURCE_HARVEST_TABLE} SET regulations_stamp = ? WHERE source = 'eu'`)
        .run(damage(stamp));

      expect(await said(service)).toEqual([]);
      expect(await heldOf(service)).toBeUndefined();
      expect(await service.previousHarvest('uk')).toEqual({});
      expect(await service.previousHarvest('eu')).toEqual({ publishedAt: FILE_DATE });

      await record(service, DAY_2, 'error', failed('eu'));
      await record(service, DAY_3, 'complete', checkedOn(DAY_3, checkOf()));
      expect(await said(service)).toEqual([EU_NEWER]);
    },
  );

  it.each([
    ['harvested', harvested(DAY_2)],
    ['failed on', failed('eu')],
  ] as const)(
    'ignores the numbers a rolled-back release that %s eu left behind',
    async (_case, outcomes) => {
      const service = await storedService();
      await record(service, DAY_1, 'complete', checkedOn(DAY_1, checkOf()));
      recordAsV080((await service.designations.raw()) as SqliteHandle, DAY_2, outcomes);
      await record(service, DAY_2, 'complete', []);
      expect(await said(service)).toEqual([]);
      expect(await heldOf(service)).toBeUndefined();
    },
  );
});

describe('harvestStates — which lists the last refresh left behind', () => {
  it('says nothing when every list was harvested in the last run', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    expect(await standings(service)).toMatchObject({ current: [...SOURCE_CODES] });
    expect(await notices(service)).toEqual([]);
  });

  it('names a list whose harvest failed, with the day of its last good one', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    const others = SOURCE_CODES.filter((code) => code !== 'eu');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, others), ...failed('eu')]);

    expect(await standings(service)).toMatchObject({ behind: ['eu'], current: others });
    expect(await notices(service)).toEqual([
      'eu was last harvested 2026-12-01 and its latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    ]);
    // A list out of scope is not named.
    expect(await notices(service, ['un', 'uk'])).toEqual([]);
  });

  it('names every list a run ended before reaching, though none of them failed', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    const reached = ['ofac_sdn', 'ofac_consolidated', 'eu'] as const;
    await record(service, DAY_2, 'error', harvested(DAY_2, reached));

    expect(await standings(service)).toMatchObject({
      behind: ['uk', 'un', ...AFTER_UN],
      current: [...reached],
    });
    expect(await notices(service)).toEqual([
      'uk, un, bis_el, bis_dpl, bis_uvl, bis_meu, state_dtc, state_acn, eu_833, ca, ca_terror, dhs_uflpa, dod_1260h, fincen_sm, and mdb_debarred were last harvested 2026-12-01 and their latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    ]);
  });

  it('names every list when the last run recorded nothing before it failed', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    await record(service, DAY_2, 'error', []);
    expect(await standings(service)).toMatchObject({ behind: [...SOURCE_CODES] });
  });

  it('keeps lists with different last harvests in sentences of their own', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    const without = (...codes: SourceCode[]) => SOURCE_CODES.filter((c) => !codes.includes(c));
    await record(service, DAY_2, 'error', [...harvested(DAY_2, without('eu')), ...failed('eu')]);
    await record(service, DAY_3, 'error', [
      ...harvested(DAY_3, without('eu', 'un')),
      ...failed('eu', 'un'),
    ]);
    expect(await notices(service)).toEqual([
      expect.stringMatching(/^eu was last harvested 2026-12-01 /),
      expect.stringMatching(/^un was last harvested 2026-12-02 /),
    ]);
  });

  it('adds nothing for a refresh that is only running', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    await begin(service, DAY_2);
    expect(await standings(service)).toMatchObject({ current: [...SOURCE_CODES] });
  });

  it('keeps naming what the run before left behind while the next one runs, and stops once it completes', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    const reached = ['ofac_sdn', 'ofac_consolidated'] as const;
    await record(service, DAY_2, 'error', [...harvested(DAY_2, reached), ...failed('eu')]);
    await begin(service, DAY_3);
    expect(await standings(service)).toMatchObject({
      behind: ['eu', 'uk', 'un', ...AFTER_UN],
      current: [...reached],
    });

    await record(service, DAY_3, 'complete', harvested(DAY_3));
    expect(await notices(service)).toEqual([]);
  });
});

describe('harvestStates — lists with no recorded harvest, or nothing stored', () => {
  it('gives the last run in which every list succeeded for a list no run recorded', async () => {
    const service = await storedService();
    await service.designations.store.writeState({
      status: 'complete',
      mode: 'refresh',
      startedAt: DAY_1.start,
      completedAt: DAY_1.end,
    });
    expect(await standings(service)).toMatchObject({ unrecorded: [...SOURCE_CODES] });
    expect(await notices(service, ['uk'])).toEqual([
      'uk has no recorded harvest of its own; the last refresh in which every list succeeded finished 2026-12-01.',
    ]);
    expect(await notices(service, ['un', 'uk'])).toEqual([
      'uk and un have no recorded harvest of their own; the last refresh in which every list succeeded finished 2026-12-01.',
    ]);
  });

  it('says the latest refresh did not complete when a failure is all that is recorded', async () => {
    const service = await storedService();
    await service.designations.store.writeState({
      status: 'complete',
      mode: 'refresh',
      startedAt: DAY_1.start,
      completedAt: DAY_1.end,
    });
    const others = SOURCE_CODES.filter((code) => code !== 'uk');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, others), ...failed('uk')]);
    expect(await notices(service)).toEqual([
      'uk has no recorded harvest of its own; the last refresh in which every list succeeded finished 2026-12-01, and the latest refresh did not complete.',
    ]);
  });

  it('says a list with no stored entry was not searched, whatever its record says', async () => {
    const service = await storedService(SOURCE_CODES.filter((code) => !code.startsWith('bis_')));
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    await record(service, DAY_2, 'error', [
      ...harvested(
        DAY_2,
        SOURCE_CODES.filter((code) => code !== 'bis_el'),
      ),
      ...failed('bis_el'),
    ]);
    expect(await standings(service)).toMatchObject({
      behind: [],
      not_stored: ['bis_el', 'bis_dpl', 'bis_uvl', 'bis_meu'],
    });
    expect(await notices(service, ['bis_el', 'eu'])).toEqual([
      'bis_el has no stored entries, so it was not searched.',
    ]);
    expect(await notices(service)).toEqual([
      'bis_el, bis_dpl, bis_uvl, and bis_meu have no stored entries, so they were not searched.',
    ]);
    // Nothing stored lacks nothing: no field is missing from entries that do not exist.
    expect(await parserNotices(service)).toEqual([]);
  });

  it('keeps the last harvest of a list that a release without it completed a refresh past', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    // 0.9.1, after a rollback: it records the eleven lists it knows, and the run completes.
    const known = SOURCE_CODES.slice(0, SOURCE_CODES.indexOf('eu_833'));
    await record(service, DAY_2, 'complete', harvested(DAY_2, known));

    expect(await notices(service, ['ofac_sdn', 'ca', 'mdb_debarred'])).toEqual([
      'ca and mdb_debarred were last harvested 2026-12-01 and their latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    ]);
    const { sources } = await service.sanctionsReadiness();
    expect(sources.find(({ code }) => code === 'ca')?.lastHarvestedAt).toBe(DAY_1.end);

    await record(service, DAY_3, 'complete', harvested(DAY_3));
    expect(await notices(service)).toEqual([]);
  });

  it('drops the records an earlier release left stale by completing a refresh it recorded nothing of', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    // What a release before 0.7.0 leaves after a rollback: a completed run, and no row of it.
    await service.designations.store.writeState({
      status: 'complete',
      mode: 'refresh',
      startedAt: DAY_2.start,
      completedAt: DAY_2.end,
    });
    expect(await notices(service, ['eu'])).toEqual([
      'eu has no recorded harvest of its own; the last refresh in which every list succeeded finished 2026-12-02.',
    ]);
    expect((await service.sanctionsFreshness()).sources).toEqual(
      SOURCE_CODES.map((code) => ({ code })),
    );
    expect(await parserNotices(service, ['eu'])).toHaveLength(1);
  });
});

describe('harvestStates — the parser version that read each list', () => {
  it('records this release’s version with each harvest, and keeps it through a failed one', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    expect(await parserNotices(service)).toEqual([]);

    await record(service, DAY_2, 'error', failed(...SOURCE_CODES));
    expect(await parserNotices(service)).toEqual([]);
    for (const { code, parserVersion } of await service.harvestStates(SOURCE_CODES)) {
      expect(parserVersion, code).toBe(LIST_PARSER_VERSION);
    }
  });

  it('names what a mirror 0.8.0 harvested lacks, per list, until each one is harvested again', async () => {
    const service = await storedService();
    const handle = (await service.designations.raw()) as SqliteHandle;
    recordAsV080(handle, DAY_1, harvested(DAY_1));
    await service.designations.store.writeState({
      status: 'complete',
      mode: 'refresh',
      startedAt: DAY_1.start,
      completedAt: DAY_1.end,
    });
    expect(await notices(service)).toEqual([]);
    expect(await parserNotices(service)).toEqual([OFAC_UNREAD, EU_UNREAD, UK_UNREAD, UN_UNREAD]);

    // The refresh that adopts this release fails on the EU list, which keeps its sentence.
    const others = SOURCE_CODES.filter((code) => code !== 'eu');
    await record(service, DAY_2, 'error', [...harvested(DAY_2, others), ...failed('eu')]);
    expect(await parserNotices(service)).toEqual([EU_UNREAD]);

    await record(service, DAY_3, 'complete', harvested(DAY_3));
    expect(await parserNotices(service)).toEqual([]);
  });

  it.each([
    ['harvested', harvested(DAY_2, ['eu'])],
    ['failed on, having committed pages of it', failed('eu')],
  ] as const)('names a list again that a rolled-back 0.8.0 %s', async (_case, outcomes) => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    recordAsV080((await service.designations.raw()) as SqliteHandle, DAY_2, outcomes);
    await service.designations.store.writeState({
      status: 'error',
      mode: 'refresh',
      startedAt: DAY_2.start,
      completedAt: DAY_1.end,
    });
    expect(await parserNotices(service)).toEqual([EU_UNREAD]);

    // This release failing on it next vouches for nothing 0.8.0 wrote.
    await record(service, DAY_3, 'error', failed('eu'));
    expect(await parserNotices(service)).toEqual([EU_UNREAD]);
  });

  it('adds its column to the table 0.8.0 created, keeping every recorded harvest', async () => {
    const service = await storedService();
    await record(service, DAY_1, 'complete', harvested(DAY_1));
    const handle = (await service.designations.raw()) as SqliteHandle;
    handle.exec(`DROP TABLE ${SOURCE_HARVEST_TABLE};
      CREATE TABLE source_harvest (
        source             TEXT PRIMARY KEY,
        harvested_at       TEXT,
        published_at       TEXT,
        attempt_started_at TEXT,
        attempt_status     TEXT NOT NULL CHECK (attempt_status IN ('harvested', 'failed'))
      );`);
    recordAsV080(handle, DAY_1, harvested(DAY_1));
    await service.close();

    const reopened = buildScreeningService();
    try {
      const { sources } = await reopened.sanctionsFreshness();
      expect(sources).toEqual(
        SOURCE_CODES.map((code) => ({ code, lastHarvestedAt: '2026-12-01T04:01:00.000Z' })),
      );
      expect(await parserNotices(reopened, ['eu'])).toEqual([EU_UNREAD]);
      // 0.8.0 still writes the table after a rollback, and this release still reads it.
      const upgraded = (await reopened.designations.raw()) as SqliteHandle;
      recordAsV080(upgraded, DAY_1, harvested(DAY_1, ['eu']));
      await record(reopened, DAY_2, 'complete', harvested(DAY_2));
      expect(await parserNotices(reopened)).toEqual([]);
    } finally {
      await reopened.close();
    }
  });
});

describe('the notices over given states', () => {
  const state = (
    code: SourceCode,
    standing: HarvestStanding,
    parserVersion = LIST_PARSER_VERSION,
  ): SourceHarvestState => ({ code, standing, parserVersion });

  it('orders lists behind, then unrecorded, then not stored, whatever their list order', () => {
    expect(
      harvestNotices([
        state('ofac_sdn', { status: 'not_stored' }),
        state('eu', { status: 'unrecorded', refreshFailed: false, lastCompleteAt: DAY_1.end }),
        state('uk', { status: 'current' }),
        state('un', { status: 'behind', harvestedAt: DAY_2.end }),
      ]).map((sentence) => sentence.split(' ')[0]),
    ).toEqual(['un', 'eu', 'ofac_sdn']);
  });

  it('names only lists whose identifiers are affected to a result that shows identifiers', () => {
    const stale = SOURCE_CODES.map((code) => state(code, { status: 'current' }, 0));
    expect(earlierParserNotices(stale, 'identifiers')).toEqual([
      expect.stringMatching(/^ofac_sdn and ofac_consolidated were last harvested by an earlier /),
      expect.stringMatching(/^eu was last harvested by an earlier /),
      expect.stringMatching(/^uk was last harvested by an earlier /),
      expect.stringMatching(/^un was last harvested by an earlier /),
    ]);
  });

  it('names what version 1 did not read, to a result that shows identifiers or whole records alone', () => {
    const stale = SOURCE_CODES.map((code) => state(code, { status: 'current' }, 1));
    const unread = [V095_UNREAD.ofac, V095_UNREAD.eu, V095_UNREAD.uk, V095_UNREAD.un];
    expect(earlierParserNotices(stale, 'identifiers')).toEqual(unread);
    expect(earlierParserNotices(stale, 'record')).toEqual(unread);
    expect(earlierParserNotices(stale, 'names')).toEqual([]);
  });

  it('names document dates for version 2 harvests on ofac_sdn, ofac_consolidated, eu, and un alone (#194)', () => {
    const stale = SOURCE_CODES.map((code) => state(code, { status: 'current' }, 2));
    expect(earlierParserNotices(stale, 'identifiers')).toEqual([V096_ALL_UNREAD]);
    expect(earlierParserNotices(stale, 'record')).toEqual([V096_ALL_UNREAD]);
    expect(earlierParserNotices(stale, 'names')).toEqual([]);
    expect(earlierParserNotices([state('uk', { status: 'current' }, 2)], 'identifiers')).toEqual(
      [],
    );
  });

  it('names only lists whose name marks are affected to a result that shows name types', () => {
    const stale = SOURCE_CODES.map((code) => state(code, { status: 'current' }, 0));
    expect(earlierParserNotices(stale, 'names')).toEqual([
      expect.stringMatching(/^uk was .* low-quality alias marks, .* may be missing /),
      expect.stringMatching(/^un was .* former-name marks, .* may be missing /),
    ]);
  });
});

describe('harvestStates — after the real sync', () => {
  const sync = (service: ScreeningService, signal = new AbortController().signal) =>
    service.syncSanctions('refresh', signal).then(
      () => undefined,
      (error: Error) => error,
    );

  it('reads a run stopped mid-way, then one that fails on a shared download, then a clean one', async () => {
    harness = await freshService();
    const { service } = harness;
    serveLookupCorpus();
    expect(await sync(service)).toBeUndefined();
    expect(await notices(service)).toEqual([]);
    expect(await parserNotices(service)).toEqual([]);

    // The caller gives up as the UK document is requested.
    const stop = new AbortController();
    const served = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (String(input) === DEFAULT_SOURCE_URLS.ukSanctions) {
        stop.abort();
        init?.signal?.throwIfAborted();
      }
      return served(input, init);
    });
    expect(await sync(service, stop.signal)).toBeDefined();
    expect(await standings(service)).toEqual({
      behind: ['uk', 'un', ...AFTER_UN],
      current: ['ofac_sdn', 'ofac_consolidated', 'eu'],
      not_stored: [],
      unrecorded: [],
    });

    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) =>
      String(input) === DEFAULT_SOURCE_URLS.csl
        ? new Response('not found', { status: 404 })
        : served(input, init),
    );
    const { held, release } = holdRebuild(service);
    const run = sync(service);
    await held;
    // Every list has been read again, and none of it is served yet.
    expect((await standings(service)).behind).toEqual(['uk', 'un', ...AFTER_UN]);
    release();
    expect((await run)?.message).toMatch(/Sanctions harvest failed for bis_el/);
    expect((await standings(service)).behind).toEqual([...CSL_SOURCE_CODES]);

    serveLookupCorpus();
    expect(await sync(service)).toBeUndefined();
    expect(await notices(service)).toEqual([]);
  });
});
