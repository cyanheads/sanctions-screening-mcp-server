/**
 * @fileoverview `mirror refresh` run as the operator runs it — the command in a
 * child process, against a local stand-in for the sanctions feeds and the GLEIF
 * Golden Copy API — over a GLEIF mirror seeded as last loaded at a known
 * publication. Pins the GLEIF leg end to end: the delta window is chosen from the
 * stored checkpoint, deletions apply, rows a delta does not restate survive, and a
 * gap no window covers (or a mirror with no checkpoint at all) applies nothing,
 * leaves `leiAsOf` where it was, and exits non-zero naming `mirror init` — after
 * the sanctions lists have refreshed.
 * @module tests/integration/mirror-refresh.test
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Change,
  deltaFiles,
  type GleifStandIn,
  leiFile,
  repexFile,
  rrFile,
  startGleifStandIn,
} from '../services/_gleif-publication.js';
import { LIST_BODIES, runMirror, sourceEnv, withMirror } from './_mirror-command.js';

const A = '213800AAAAAAAAAAAA11';
const B = '213800BBBBBBBBBBBB22';
const C = '213800CCCCCCCCCCCC33';
const X = '213800XXXXXXXXXXXX44';
const Y = '213800YYYYYYYYYYYY55';
const Z = '213800ZZZZZZZZZZZZ66';
const GAP_CHILD = '213800GCGCGCGCGCGC77';
const GAP_PARENT = '213800GPGPGPGPGPGP88';
const K_CHILD = '213800KCKCKCKCKCKC99';
const K_PARENT = '213800KPKPKPKPKPKP10';

const DIRECT = 'IS_DIRECTLY_CONSOLIDATED_BY';
const ULTIMATE = 'IS_ULTIMATELY_CONSOLIDATED_BY';

/** The publication under test and its four windows. */
const CONTENT_DATE = '2026-09-25T10:00:00Z';
const STARTS = {
  IntraDay: '2026-09-25T02:00:00Z',
  LastDay: '2026-09-24T02:00:00Z',
  LastWeek: '2026-09-18T02:00:00Z',
  LastMonth: '2026-08-25T02:00:00Z',
};
const EXCEPTIONS_GOLDEN_DATE = '2026-09-25T09:01:50Z';

/** What GLEIF recorded, in order, over the month before the publication. */
const CHANGES: Change[] = [
  { at: '2026-09-01T12:00:00Z', dataset: 'lei2', record: { lei: C, legalName: 'C RENAMED' } },
  {
    at: '2026-09-20T09:00:00Z',
    dataset: 'rr',
    record: { childLei: GAP_CHILD, parentLei: GAP_PARENT, relationshipType: DIRECT },
  },
  { at: '2026-09-21T12:00:00Z', dataset: 'lei2', record: { lei: B, legalName: 'B RENAMED' } },
  // One key added, removed, and added again inside the window: it ends present.
  {
    at: '2026-09-22T01:00:00Z',
    dataset: 'rr',
    record: { childLei: K_CHILD, parentLei: K_PARENT, relationshipType: DIRECT },
  },
  {
    at: '2026-09-22T02:00:00Z',
    dataset: 'rr',
    record: { childLei: K_CHILD, parentLei: K_PARENT, relationshipType: DIRECT, deleted: true },
  },
  {
    at: '2026-09-22T03:00:00Z',
    dataset: 'rr',
    record: { childLei: K_CHILD, parentLei: K_PARENT, relationshipType: DIRECT },
  },
  // Another key added then removed: it ends absent.
  {
    at: '2026-09-23T01:00:00Z',
    dataset: 'rr',
    record: { childLei: K_CHILD, parentLei: K_PARENT, relationshipType: ULTIMATE },
  },
  {
    at: '2026-09-23T02:00:00Z',
    dataset: 'rr',
    record: { childLei: K_CHILD, parentLei: K_PARENT, relationshipType: ULTIMATE, deleted: true },
  },
  // X's direct parent is removed; its ultimate parent is untouched and never restated.
  {
    at: '2026-09-24T18:00:00Z',
    dataset: 'rr',
    record: { childLei: X, parentLei: Y, relationshipType: DIRECT, deleted: true },
  },
  { at: '2026-09-25T05:00:00Z', dataset: 'lei2', record: { lei: A, legalName: 'A RENAMED' } },
];

const SEEDED_AS_OF = '2026-09-19T09:00:00.000Z';

let dir: string;
let mirrorPath: string;
let standIn: GleifStandIn;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mirror-refresh-'));
  mirrorPath = join(dir, 'sanctions.db');
  standIn = await startGleifStandIn();
  const files = deltaFiles(CHANGES, CONTENT_DATE, STARTS);
  standIn.serve(
    {
      lei2: { full: leiFile({ contentDate: '2026-09-25T08:08:49Z' }, []), deltas: files.lei2 },
      rr: { full: rrFile({ contentDate: '2026-09-25T09:17:31Z' }, []), deltas: files.rr },
      repex: {
        full: repexFile({ contentDate: EXCEPTIONS_GOLDEN_DATE }, [
          {
            lei: B,
            category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
            reasons: ['NATURAL_PERSONS'],
          },
        ]),
        deltas: files.repex,
      },
    },
    LIST_BODIES,
  );
});

afterEach(async () => {
  await standIn.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Seed a ready GLEIF mirror as its last load left it, then close it: the gap
 * entities under their pre-gap names, and X with both its parent rows. `checkpoint`
 * is the stored sync-state checkpoint, or none for a mirror an earlier release wrote.
 */
async function seed(checkpoint: Record<string, string> | undefined): Promise<void> {
  const names: [string, string][] = [
    [A, 'A OLD'],
    [B, 'B OLD'],
    [C, 'C OLD'],
    [X, 'X HOLDINGS'],
    [Y, 'Y HOLDINGS'],
    [Z, 'Z HOLDINGS'],
    [GAP_CHILD, 'GAP CHILD'],
    [GAP_PARENT, 'GAP PARENT'],
  ];
  await withMirror(mirrorPath, async (svc) => {
    await svc.ingestLeiEntities(
      names.map(([lei, legalName]) => ({ lei, legalName, otherNames: [] })),
    );
    await svc.ingestLeiRelationships([
      { childLei: X, parentLei: Y, relationshipType: DIRECT, relationshipStatus: 'ACTIVE' },
      { childLei: X, parentLei: Z, relationshipType: ULTIMATE, relationshipStatus: 'ACTIVE' },
    ]);
    await svc.leiEntities.store.writeState({
      status: 'complete',
      completedAt: SEEDED_AS_OF,
      total: names.length,
      ...(checkpoint ? { checkpoint: JSON.stringify(checkpoint) } : {}),
    });
  });
}

/** Run `mirror refresh` in a child process against the stand-in. */
async function runRefresh(): Promise<{ code: number | null; output: string }> {
  const { code, stderr, stdout } = await runMirror(['refresh'], {
    cwd: dir,
    env: { ...sourceEnv(standIn.base), SANCTIONS_MIRROR_PATH: mirrorPath },
  });
  return { code, output: `${stdout}${stderr}` };
}

/** Read back what the tests assert on, then close the mirror. */
function readBack() {
  return withMirror(mirrorPath, async (svc) => {
    const state = await svc.leiEntities.store.readState();
    const names = Object.fromEntries(
      (await svc.getLeiEntitiesBatch([A, B, C])).map((e) => [e.lei, e.legalName]),
    );
    const parents = async (lei: string) =>
      (await svc.getRelationships(lei, 'parents'))
        .map((r) => `${r.relationshipType}->${r.parentLei}`)
        .sort();
    return {
      state,
      checkpoint: state.checkpoint ? (JSON.parse(state.checkpoint) as Record<string, string>) : {},
      names,
      x: await parents(X),
      gap: await parents(GAP_CHILD),
      k: await parents(K_CHILD),
      sanctionsReady: await svc.sanctionsReady(),
      exactNamesIndexed: await svc.leiExactNamesIndexed(),
    };
  });
}

describe('mirror refresh — the GLEIF leg', () => {
  it('applies the smallest window that covers the stored checkpoint, deletions and all', async () => {
    const at = '2026-09-19T08:08:49Z'; // six days back: only LastWeek covers it
    await seed({ lei2: at, rr: at, repex: at });

    const run = await runRefresh();
    const after = await readBack();

    expect(run.code, run.output).toBe(0);
    expect(after.names).toEqual({ [A]: 'A RENAMED', [B]: 'B RENAMED', [C]: 'C OLD' });
    // The deletion removed X's direct parent; its ultimate parent, never restated, stays.
    expect(after.x).toEqual([`${ULTIMATE}->${Z}`]);
    expect(after.gap).toEqual([`${DIRECT}->${GAP_PARENT}`]);
    // Last record in document order wins: added-removed-added is present, added-removed is not.
    expect(after.k).toEqual([`${DIRECT}->${K_PARENT}`]);
    expect(after.checkpoint).toMatchObject({ lei2: CONTENT_DATE, rr: CONTENT_DATE });
    expect(after.state.completedAt).not.toBe(SEEDED_AS_OF);
    // LastWeek was enough; LastMonth was never downloaded.
    expect(standIn.requested).toContain('/files/lei2-LastWeek.xml');
    expect(standIn.requested).toContain('/files/rr-LastWeek.xml');
    expect(standIn.requested).not.toContain('/files/lei2-LastMonth.xml');
    expect(standIn.requested).not.toContain('/files/rr-LastMonth.xml');
    expect(after.sanctionsReady).toBe(true);
    // The run builds the exact-name index strict resolution reads first (#9).
    expect(after.exactNamesIndexed).toBe(true);
    expect(run.output).toContain('OFAC removals loaded: 1 removed entries in 1 change files.');
  }, 60_000);

  it('loads the exceptions golden copy when no load of it is recorded', async () => {
    const at = '2026-09-24T08:00:00Z';
    await seed({ lei2: at, rr: at });

    const run = await runRefresh();
    expect(run.code, run.output).toBe(0);

    await withMirror(mirrorPath, async (svc) => {
      expect(await svc.reportingExceptionsLoaded()).toBe(true);
      expect((await svc.getReportingExceptions([B])).get(B)).toEqual([
        { category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT', reasons: ['NATURAL_PERSONS'] },
      ]);
      const checkpoint = JSON.parse((await svc.leiEntities.store.readState()).checkpoint ?? '{}');
      expect(checkpoint).toEqual({
        lei2: CONTENT_DATE,
        rr: CONTENT_DATE,
        repex: EXCEPTIONS_GOLDEN_DATE,
      });
    });
    expect(standIn.requested).toContain('/files/repex-full.xml');
  }, 60_000);

  it.each([
    [
      'a checkpoint older than every window',
      { lei2: '2026-08-01T00:00:00Z', rr: '2026-08-01T00:00:00Z', repex: '2026-08-01T00:00:00Z' },
    ],
    ['no recorded checkpoint (a mirror an earlier release wrote)', undefined],
  ])(
    'applies nothing on %s, keeps leiAsOf, and exits non-zero naming mirror init',
    async (_label, checkpoint) => {
      await seed(checkpoint);

      const run = await runRefresh();
      const after = await readBack();

      expect(run.code).toBe(1);
      expect(run.output).toContain('mirror init');
      expect(after.state.completedAt).toBe(SEEDED_AS_OF);
      expect(after.checkpoint).toEqual(checkpoint ?? {});
      expect(after.names).toEqual({ [A]: 'A OLD', [B]: 'B OLD', [C]: 'C OLD' });
      expect(after.x).toEqual([`${DIRECT}->${Y}`, `${ULTIMATE}->${Z}`]);
      // Nothing reloads in its place: no golden copy is fetched, the exceptions' included.
      expect(standIn.requested.filter((path) => path.endsWith('-full.xml'))).toEqual([]);
      // The sanctions lists refreshed first regardless.
      expect(after.sanctionsReady).toBe(true);
      expect(after.exactNamesIndexed).toBe(false);
    },
    60_000,
  );

  it('never makes a never-initialized GLEIF mirror ready (#5)', async () => {
    const run = await runRefresh();
    expect(run.code).toBe(1);
    expect(run.output).toContain('mirror init');

    await withMirror(mirrorPath, async (svc) => {
      expect(await svc.leiReady()).toBe(false);
      expect((await svc.leiReadiness()).entityCount).toBe(0);
    });
  }, 60_000);

  it('prints OFAC removals and skipped-GLEIF status when a sanctions list fails', async () => {
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve({}, others);
    const run = await runMirror(['refresh'], {
      cwd: dir,
      env: {
        ...sourceEnv(standIn.base),
        SANCTIONS_MIRROR_PATH: mirrorPath,
        SANCTIONS_REFRESH_SKIP_GLEIF: '1',
      },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('25–30 minutes');
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries in 1 change files.\n');
    expect(run.stdout).toContain(
      'SANCTIONS_REFRESH_SKIP_GLEIF is set: GLEIF data was not refreshed.\n',
    );
    expect(run.stdout).not.toContain('Sanctions lists loaded:');
    expect(run.stderr).toMatch(/^mirror refresh failed: .*\bun\b/m);
  }, 60_000);

  it('prints OFAC removals summary and archive warning when both a list and the change archive fail', async () => {
    const lists = Object.fromEntries(
      Object.entries(LIST_BODIES).filter(
        ([path]) => path !== '/un.xml' && !path.startsWith('/changes'),
      ),
    );
    standIn.serve({}, lists);
    const run = await runMirror(['refresh'], {
      cwd: dir,
      env: {
        ...sourceEnv(standIn.base),
        SANCTIONS_MIRROR_PATH: mirrorPath,
        SANCTIONS_REFRESH_SKIP_GLEIF: '1',
      },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('OFAC removals loaded: 0 removed entries in 0 change files.\n');
    expect(run.stderr).toMatch(/^Not every OFAC change file was read, so .*404/m);
    expect(run.stderr).toMatch(/^mirror refresh failed: .*\bun\b/m);
  }, 60_000);

  it('prints OFAC removals and applied GLEIF deltas when a sanctions list fails', async () => {
    const at = '2026-09-19T08:08:49Z';
    await seed({ lei2: at, rr: at, repex: at });
    const files = deltaFiles(CHANGES, CONTENT_DATE, STARTS);
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve(
      {
        lei2: { full: leiFile({ contentDate: '2026-09-25T08:08:49Z' }, []), deltas: files.lei2 },
        rr: { full: rrFile({ contentDate: '2026-09-25T09:17:31Z' }, []), deltas: files.rr },
        repex: {
          full: repexFile({ contentDate: EXCEPTIONS_GOLDEN_DATE }, []),
          deltas: files.repex,
        },
      },
      others,
    );
    const run = await runMirror(['refresh'], {
      cwd: dir,
      env: { ...sourceEnv(standIn.base), SANCTIONS_MIRROR_PATH: mirrorPath },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries in 1 change files.\n');
    expect(run.stdout).toContain('GLEIF lei2:');
    expect(run.stderr).toMatch(/^mirror refresh failed: .*\bun\b/m);
  }, 60_000);

  it('prints OFAC removals and GLEIF needsInit warning when a sanctions list fails', async () => {
    await seed({
      lei2: '2026-08-01T00:00:00Z',
      rr: '2026-08-01T00:00:00Z',
      repex: '2026-08-01T00:00:00Z',
    });
    const files = deltaFiles(CHANGES, CONTENT_DATE, STARTS);
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve(
      {
        lei2: { full: leiFile({ contentDate: '2026-09-25T08:08:49Z' }, []), deltas: files.lei2 },
        rr: { full: rrFile({ contentDate: '2026-09-25T09:17:31Z' }, []), deltas: files.rr },
        repex: {
          full: repexFile({ contentDate: EXCEPTIONS_GOLDEN_DATE }, []),
          deltas: files.repex,
        },
      },
      others,
    );
    const run = await runMirror(['refresh'], {
      cwd: dir,
      env: { ...sourceEnv(standIn.base), SANCTIONS_MIRROR_PATH: mirrorPath },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries in 1 change files.\n');
    expect(run.stderr).toContain('cannot be caught up from delta files');
    expect(run.stderr).toMatch(/^mirror refresh failed: .*\bun\b/m);
  }, 60_000);

  it('prints sanctions lists and OFAC removals summaries when GLEIF throws', async () => {
    const at = '2026-09-19T08:08:49Z';
    await seed({ lei2: at, rr: at, repex: at });
    standIn.serve({}, LIST_BODIES);
    const run = await runMirror(['refresh'], {
      cwd: dir,
      env: { ...sourceEnv(standIn.base), SANCTIONS_MIRROR_PATH: mirrorPath },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('Sanctions lists loaded:');
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries in 1 change files.\n');
    expect(run.stderr).toMatch(/^mirror refresh failed: .*404/m);
  }, 60_000);
});
