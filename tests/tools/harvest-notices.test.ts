/**
 * @fileoverview What every result over the sanctions lists says about a list
 * its last refresh left behind, one with no recorded harvest, one with nothing
 * stored, and one an earlier release harvested: on hits and on empty results,
 * after any other notice, and on the assembled `content[]` as well as
 * `structuredContent`. The states themselves are tabled in
 * `tests/services/source-harvest`; this file proves each surface carries them.
 * @module tests/tools/harvest-notices
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import type { RegulationCheck } from '@/services/screening/eu-regulations.js';
import { FIXTURE_DESIGNATIONS } from '@/services/screening/fixtures.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';
import { COUNTED, checkOf } from '../services/_eu-regulations.js';
import {
  checkedOn,
  DAY_1,
  DAY_2,
  EU_NEWER,
  EU_UNREAD,
  failed,
  harvested,
  OFAC_UNREAD,
  recordAsV080,
  recordRun,
  stampParserV1,
  stampParserV2,
  storeOnEach,
  UK_UNREAD,
  UN_UNREAD,
  V095_UNREAD,
  V096_ALL_UNREAD,
  v096Single,
} from '../services/_harvests.js';
import {
  emptyGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';

/** The fixture entity with a parent, a child, and a name on the Consolidated list. */
const LEI = '5493001KJTIIGC8Y1R12';

const behind = (code: SourceCode) =>
  `${code} was last harvested 2026-12-01 and its latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.`;

let seeded: SeededService | undefined;
afterEach(async () => {
  await seeded?.cleanup();
  seeded = undefined;
});

/** The fixture mirror with an entry on every list, each one harvested in the last run. */
async function currentMirror(): Promise<SeededService['service']> {
  seeded = await seededGlobalService();
  const seededLists = new Set(FIXTURE_DESIGNATIONS.map(({ source }) => source));
  await storeOnEach(
    seeded.service,
    SOURCE_CODES.filter((code) => !seededLists.has(code)),
  );
  await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  return seeded.service;
}

/** {@link currentMirror}, then a refresh that failed on `codes` alone. */
async function mirrorBehindOn(...codes: SourceCode[]): Promise<SeededService['service']> {
  const service = await currentMirror();
  await recordRun(service, DAY_2, 'error', [
    ...harvested(
      DAY_2,
      SOURCE_CODES.filter((code) => !codes.includes(code)),
    ),
    ...failed(...codes),
  ]);
  return service;
}

/** The fixture mirror as 0.8.0 left it: every list harvested, none by this release. */
async function mirrorFromV080(): Promise<SeededService['service']> {
  const service = await currentMirror();
  recordAsV080((await service.designations.raw()) as SqliteHandle, DAY_2, harvested(DAY_2));
  await service.designations.store.writeState({
    status: 'complete',
    mode: 'refresh',
    startedAt: DAY_2.start,
    completedAt: DAY_2.end,
  });
  return service;
}

type Result = Awaited<ReturnType<typeof runToolContract>>;

const textOf = (result: Result): string =>
  (result.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/**
 * A result's notice, having checked `content[]` ends on it as a blockquote of
 * the same text: Markdown escapes the underscores of a list code.
 */
function noticeOf(result: Result): string | undefined {
  expect(result.isError, textOf(result)).toBeFalsy();
  const { notice } = result.structuredContent as { notice?: string };
  const quoted = textOf(result).replaceAll('\\', '');
  if (notice) expect(quoted).toContain(`> ${notice}`);
  else expect(quoted).not.toMatch(/harvested|not searched/);
  return notice;
}

const readDesignation = (source: SourceCode, entryId: string) =>
  designationResource.handler(
    { source, entryId },
    createMockContext({ errors: designationResource.errors }) as Parameters<
      typeof designationResource.handler
    >[1],
  );

/** Every tool call over the lists that returns a hit, and one that returns none. */
const CALLS: [string, () => Promise<Result>][] = [
  [
    'screen_name hit',
    () => runToolContract(screenNameTool, { name: 'Katarina Beispiel', sources: ['eu'] }),
  ],
  [
    'screen_name empty',
    () => runToolContract(screenNameTool, { name: 'Zzqxwv Qqpzm', sources: ['eu'] }),
  ],
  ['screen_identifier hit', () => runToolContract(screenIdentifierTool, { value: 'X1234567' })],
  [
    'screen_identifier empty',
    () => runToolContract(screenIdentifierTool, { value: 'ZZ99887766', sources: ['eu'] }),
  ],
  ['list_designations hit', () => runToolContract(listDesignationsTool, { sources: ['eu'] })],
  [
    'list_designations empty',
    () => runToolContract(listDesignationsTool, { sources: ['eu'], program: 'NOPE' }),
  ],
  [
    'get_designation',
    () => runToolContract(getDesignationTool, { source: 'eu', entryId: 'FX-3003' }),
  ],
  ['get_entity', () => runToolContract(getEntityTool, { lei: LEI })],
  ['trace_ownership', () => runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true })],
];

describe('a list its last refresh left behind', () => {
  it.each(CALLS)('is named last in the notice of %s', async (_case, call) => {
    await mirrorBehindOn('eu');
    const notice = noticeOf(await call());
    expect(notice?.endsWith(behind('eu'))).toBe(true);
    expect(notice?.split('last harvested')).toHaveLength(2);
  });

  it.each(CALLS)('is not mentioned by %s once every list is current', async (_case, call) => {
    await currentMirror();
    expect(noticeOf(await call()) ?? '').not.toMatch(/harvest|refresh/);
  });

  it('is named only to a call that covers it', async () => {
    await mirrorBehindOn('eu');
    const others = [
      await runToolContract(screenNameTool, { name: 'Mohammed Al-Testi', sources: ['un'] }),
      await runToolContract(screenIdentifierTool, { value: 'X1234567', sources: ['ofac_sdn'] }),
      await runToolContract(listDesignationsTool, { sources: ['un', 'uk'] }),
      await runToolContract(getDesignationTool, { source: 'un', entryId: 'FX-6006' }),
      // A trace that screens no node searched no list.
      await runToolContract(traceOwnershipTool, { lei: LEI }),
    ];
    expect(others.map(noticeOf)).toEqual(others.map(() => undefined));
  });

  it('is named on an identifier hit too', async () => {
    await mirrorBehindOn('ofac_sdn');
    const result = await runToolContract(screenIdentifierTool, { value: 'X1234567' });
    expect(result.structuredContent).toMatchObject({ hits: [{ sourceEntryId: 'FX-1001' }] });
    expect(noticeOf(result)).toBe(behind('ofac_sdn'));
  });
});

describe('a first load that did not finish every list', () => {
  /** A mirror whose first load stored and harvested every list but `missed`. */
  async function firstLoadWithout(missed: SourceCode): Promise<void> {
    seeded = await emptyGlobalService();
    const loaded = SOURCE_CODES.filter((code) => code !== missed);
    await storeOnEach(seeded.service, loaded);
    await recordRun(seeded.service, DAY_1, 'error', [
      ...harvested(DAY_1, loaded),
      ...failed(missed),
    ]);
  }

  it.each([
    'eu_833',
    'ca',
    'ca_terror',
    'dhs_uflpa',
    'dod_1260h',
    'fincen_sm',
    'mdb_debarred',
  ] as const)('answers without %s, and says that it was not searched', async (missed) => {
    await firstLoadWithout(missed);
    const result = await runToolContract(screenNameTool, { name: 'Fictional uk Party' });
    expect(result.structuredContent).toMatchObject({
      hits: expect.arrayContaining([expect.objectContaining({ source: 'uk' })]),
    });
    expect(noticeOf(result)).toContain(`${missed} has no stored entries, so it was not searched.`);
    const { sanctionsReady, sanctionsAsOf, coverageNotice } = (
      await runToolContract(listSourcesTool, {})
    ).structuredContent as Record<string, unknown>;
    expect({ sanctionsReady, sanctionsAsOf }).toEqual({ sanctionsReady: true });
    expect(coverageNotice).toContain(`No records are loaded for ${missed}`);
  });

  it.each(['ofac_sdn', 'un', 'bis_el'] as const)('stays not ready without %s', async (missed) => {
    await firstLoadWithout(missed);
    const result = await runToolContract(screenNameTool, { name: 'Fictional uk Party' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'mirror_not_ready' } },
    });
    expect((await runToolContract(listSourcesTool, {})).structuredContent).toMatchObject({
      sanctionsReady: false,
    });
  });
});

describe('the harvest notice beside the others', () => {
  it('follows a clamp and what the page means', async () => {
    await mirrorBehindOn('ofac_sdn', 'eu');
    const pastEnd = noticeOf(
      await runToolContract(screenNameTool, {
        name: 'Katarina Beispiel',
        sources: ['eu'],
        limit: 500,
        offset: 9,
      }),
    );
    expect(pastEnd).toMatch(/^Requested limit 500 clamped to 100 records\. Offset 9 is past the /);
    expect(pastEnd?.endsWith(` ${behind('eu')}`)).toBe(true);

    const listed = noticeOf(
      await runToolContract(listDesignationsTool, { sources: ['eu'], limit: 500, offset: 9 }),
    );
    expect(listed).toMatch(/^Requested limit 500 clamped to 100 records\. Offset 9 is past the /);
    expect(listed?.endsWith(` ${behind('eu')}`)).toBe(true);

    expect(
      noticeOf(
        await runToolContract(getDesignationTool, {
          source: 'ofac_sdn',
          entryId: 'FX-1001',
          relationshipsLimit: 500,
        }),
      ),
    ).toBe(`Requested limit 500 clamped to 100 records. ${behind('ofac_sdn')}`);

    expect(
      noticeOf(await runToolContract(traceOwnershipTool, { lei: LEI, limit: 500 })),
      'a trace that screened nothing',
    ).toBe('Requested limit 500 clamped to 100 records.');
    expect(
      noticeOf(
        await runToolContract(traceOwnershipTool, { lei: LEI, limit: 500, screenNodes: true }),
      ),
    ).toBe(
      'Requested limit 500 clamped to 100 records. ofac_sdn and eu were last harvested 2026-12-01 and their latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    );
  });

  it('is left off a trace page that holds no node to screen', async () => {
    await mirrorBehindOn('eu');
    let cursor: string | undefined;
    const pages: { nodes: number; notice: string | undefined }[] = [];
    do {
      const result: Result = await runToolContract(traceOwnershipTool, {
        lei: LEI,
        screenNodes: true,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      const page = result.structuredContent as { nextCursor?: string; nodes: unknown[] };
      pages.push({ nodes: page.nodes.length, notice: noticeOf(result) });
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages.some((page) => page.nodes === 0)).toBe(true);
    for (const { nodes, notice } of pages) {
      expect(notice).toBe(nodes > 0 ? behind('eu') : undefined);
    }
  });
});

describe('EU regulations newer than the eu file', () => {
  /** {@link currentMirror}, its `eu` file dated 16 December, with what a look-up recorded beside it. */
  async function mirrorWithCheck(check?: RegulationCheck): Promise<SeededService['service']> {
    const service = await currentMirror();
    await recordRun(service, DAY_2, 'complete', checkedOn(DAY_2, check));
    return service;
  }

  it.each(CALLS)('are counted once in the notice of %s', async (_name, call) => {
    await mirrorWithCheck(checkOf());
    expect(noticeOf(await call())?.split(EU_NEWER)).toHaveLength(2);
  });

  it('are left out of a later page, and where eu was not covered', async () => {
    await mirrorWithCheck(checkOf());
    const later = [
      await runToolContract(screenNameTool, { name: 'Katarina Beispiel', offset: 1 }),
      await runToolContract(listDesignationsTool, { offset: 1, limit: 1 }),
    ];
    const first = await runToolContract(traceOwnershipTool, {
      lei: LEI,
      screenNodes: true,
      limit: 1,
    });
    expect(noticeOf(first)).toContain(EU_NEWER);
    const { nextCursor } = first.structuredContent as { nextCursor?: string };
    expect(nextCursor).toBeDefined();
    later.push(
      await runToolContract(traceOwnershipTool, {
        lei: LEI,
        screenNodes: true,
        limit: 1,
        cursor: nextCursor ?? '',
      }),
    );
    const uncovered = [
      await runToolContract(screenNameTool, { name: 'Katarina Beispiel', sources: ['uk'] }),
      await runToolContract(screenIdentifierTool, { value: 'X1234567', sources: ['ofac_sdn'] }),
      await runToolContract(listDesignationsTool, { sources: ['eu_833'] }),
      await runToolContract(getDesignationTool, { source: 'uk', entryId: 'FX-4004' }),
      await runToolContract(traceOwnershipTool, { lei: LEI }),
    ];
    for (const result of [...later, ...uncovered]) {
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(noticeOf(result) ?? '').not.toContain('sanctions regulation');
    }
  });

  it('are in the resource’s notice and in the message of a missed eu lookup, on eu alone', async () => {
    await mirrorWithCheck(checkOf());
    expect(await readDesignation('eu', 'FX-3003')).toMatchObject({ notice: EU_NEWER });
    const missed = 'designation with entry ID, reference number, or UN reference number "NOPE".';
    await expect(readDesignation('eu', 'NOPE')).rejects.toMatchObject({
      message: `No eu ${missed} ${EU_NEWER}`,
    });
    const wire = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'NOPE' });
    expect((wire.structuredContent as { error: { message: string } }).error.message).toBe(
      `No eu ${missed} ${EU_NEWER}`,
    );
    await expect(readDesignation('uk', 'NOPE')).rejects.toMatchObject({
      message: `No uk ${missed}`,
    });
  });

  describe('on sanctions_list_sources', () => {
    const LABEL = 'EU sanctions regulations published after this document:';
    async function euRow() {
      const result = await runToolContract(listSourcesTool, {});
      const { sources } = result.structuredContent as {
        sources: { code: string; newerRegulations?: unknown }[];
      };
      expect(sources.filter((row) => row.newerRegulations).map((row) => row.code)).toEqual(
        sources.find((row) => row.code === 'eu')?.newerRegulations ? ['eu'] : [],
      );
      const lines = textOf(result).split('\n');
      return {
        newer: sources.find((row) => row.code === 'eu')?.newerRegulations,
        said: lines.filter((line) => line.includes(LABEL)),
      };
    }

    it('names each one with its day and link, and when they were looked up', async () => {
      await mirrorWithCheck(checkOf(COUNTED.slice(1, 3)));
      expect(await euRow()).toEqual({
        newer: {
          checkedAt: '2026-12-31T04:02:00.000Z',
          regulations: [
            {
              number: '2026/2829',
              publishedOn: '2026-12-17',
              url: 'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R2829',
            },
            {
              number: '2026/2836',
              publishedOn: '2026-12-21',
              url: 'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R2836',
            },
          ],
        },
        said: [
          `**${LABEL}** at least 2, last looked up 2026-12-31T04:02:00.000Z: [2026/2829](<https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R2829>) (2026-12-17), [2026/2836](<https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R2836>) (2026-12-21)`,
        ],
      });
    });

    it('tells none found from a look-up that never finished', async () => {
      await mirrorWithCheck(checkOf([]));
      expect(await euRow()).toEqual({
        newer: { checkedAt: '2026-12-31T04:02:00.000Z', regulations: [] },
        said: [`**${LABEL}** none found, last looked up 2026-12-31T04:02:00.000Z`],
      });
      await seeded?.cleanup();
      await mirrorWithCheck();
      expect(await euRow()).toEqual({
        newer: undefined,
        said: [`**${LABEL}** unknown, no look-up for them has finished`],
      });
    });
  });
});

describe('an empty identifier screen', () => {
  it('says no stored designation matched, in the notice and in the content heading', async () => {
    await currentMirror();
    const result = await runToolContract(screenIdentifierTool, { value: 'ZZ99887766' });
    expect(noticeOf(result)).toMatch(
      /^No stored designation on the selected lists publishes an identifier matching "ZZ99887766"/,
    );
    expect(textOf(result)).toContain('**No stored designation publishes a matching identifier.**');
  });
});

describe('a designation that is not found on a list that is not current', () => {
  const missing =
    'No eu designation with entry ID, reference number, or UN reference number "NOPE".';

  it.each([
    ['behind', () => mirrorBehindOn('eu'), behind('eu')],
    [
      'unrecorded',
      async () => {
        const service = await currentMirror();
        ((await service.designations.raw()) as SqliteHandle).exec('DELETE FROM source_harvest');
      },
      'eu has no recorded harvest of its own; the last refresh in which every list succeeded finished 2026-12-01.',
    ],
    [
      'not stored',
      async () => {
        const service = await currentMirror();
        ((await service.designations.raw()) as SqliteHandle).exec(
          "DELETE FROM designation WHERE source = 'eu'",
        );
      },
      'eu has no stored entries, so it was not searched.',
    ],
  ] as const)(
    'says so, and that the miss shows no delisting: %s',
    async (_state, arrange, says) => {
      await arrange();
      const message = `${missing} ${says} This miss does not show a delisting.`;
      const wire = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'NOPE' });
      expect(wire.isError).toBe(true);
      expect(wire.structuredContent).toMatchObject({
        error: { message, data: { reason: 'designation_not_found' } },
      });
      expect(textOf(wire)).toContain(message);
      await expect(readDesignation('eu', 'NOPE')).rejects.toMatchObject({ message });
    },
  );

  it('keeps the bare message on a list that is current', async () => {
    await mirrorBehindOn('un');
    const wire = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'NOPE' });
    expect(wire.structuredContent).toMatchObject({ error: { message: missing } });
    await expect(readDesignation('eu', 'NOPE')).rejects.toMatchObject({ message: missing });
  });
});

describe('what a result over an OFAC list says of the removal records (#143)', () => {
  const GROUP =
    "ofacRemovals holds entries that OFAC has removed from its lists; hits does not count them. A removal is not a clearance. OFAC also removes duplicate entries, and lists some parties again under a new entry ID, so check hits and screen the party's other names before reading it as delisted.";
  const NOT_LOADED =
    "OFAC's removal records are not loaded here, so an entry that OFAC listed and later removed looks the same as one it never listed. Whoever runs this server can load them with npx -y @cyanheads/sanctions-screening-mcp-server mirror refresh (in the Docker image or a clone: bun run mirror:refresh).";
  const UNREAD =
    '2 of 3 OFAC change files have not been read yet, so some OFAC removals may not be shown.';
  const BEHIND =
    "OFAC's removal records were last checked 2026-11-30, so a removal published since then is not shown.";
  const START_NAME =
    "OFAC's removal records start on 2023-03-21 and are never searched for approximate matches, so an entry removed before then is not shown, and one under another spelling may not be.";
  const START_IDENTIFIER =
    "OFAC's removal records start on 2023-03-21, so an entry removed before then is not shown.";
  const EMPTY_NAME =
    'No potential match for "Zzqxwv Qqpzm" across the selected lists (mode: fuzzy). This is NOT a clearance — the entity may be listed under a name variant the mirror does not index, or under a transliteration. Try a broader name, or verify directly against the official source.';
  const EMPTY_IDENTIFIER =
    'No stored designation on the selected lists publishes an identifier matching "ZZ99887766" (type: any). This is NOT a clearance — a list may print the identifier only in free-text remarks or notes, bundle it with other numbers in one field, or file it under another label. Screen the holder\'s name with sanctions_screen_name, or verify directly against the official source.';

  type State = 'behind' | 'current' | 'not loaded' | 'unread' | 'unread and behind';

  /** Put the current mirror's removal records in `state`: the fixture's one change file read, and nothing newer known. */
  async function arrange(service: SeededService['service'], state: State): Promise<void> {
    if (state === 'not loaded') {
      // As a mirror an earlier release wrote opens: the tables exist, and hold nothing.
      const handle = (await service.designations.raw()) as SqliteHandle;
      for (const table of [
        'ofac_change_file',
        'ofac_change_check',
        'ofac_removal',
        'ofac_removal_name',
        'ofac_removal_identifier',
      ]) {
        handle.exec(`DELETE FROM ${table}`);
      }
      return;
    }
    const unread = [
      { publicationId: 3, uploadedAt: '2026-11-29T10:00:00' },
      { publicationId: 5, uploadedAt: '2026-11-30T10:00:00' },
    ];
    await service.recordChangePublications(
      state.startsWith('unread') ? unread : [],
      state.endsWith('behind') ? '2026-11-30T12:00:00.000Z' : DAY_1.end,
    );
  }

  it.each([
    ['current', undefined],
    ['not loaded', NOT_LOADED],
    ['unread', UNREAD],
    ['behind', BEHIND],
    ['unread and behind', `${UNREAD} ${BEHIND}`],
  ] as [State, string | undefined][])(
    'reads as one paragraph on every kind of result: %s',
    async (state, says) => {
      await arrange(await currentMirror(), state);
      const paragraph = (...sentences: (string | false | undefined)[]) =>
        sentences.filter(Boolean).join(' ') || undefined;
      const loaded = state !== 'not loaded';
      const name = async (input: Parameters<typeof runToolContract<typeof screenNameTool>>[1]) =>
        noticeOf(await runToolContract(screenNameTool, input));
      const identifier = async (value: string) =>
        noticeOf(await runToolContract(screenIdentifierTool, { value }));

      expect(await name({ name: 'Ivan Testovich Volkov' }), 'name hit').toBe(says);
      expect(await identifier('X1234567'), 'identifier hit').toBe(says);
      // Another spelling finds only approximate hits, and the removals are not held to it.
      expect(await name({ name: 'Ivan Testovich Volkow' }), 'approximate hits').toBe(
        paragraph(says, loaded && START_NAME),
      );
      expect(await name({ name: 'Zzqxwv Qqpzm' }), 'empty name screen').toBe(
        paragraph(EMPTY_NAME, says, loaded && START_NAME),
      );
      expect(await identifier('ZZ99887766'), 'empty identifier screen').toBe(
        paragraph(EMPTY_IDENTIFIER, says, loaded && START_IDENTIFIER),
      );
      // A later page holds no group, so nothing is said of one or of what it lacks.
      expect(await name({ name: 'Ivan Testovich Volkov', offset: 7 }), 'past the end').toBe(
        paragraph(
          'Offset 7 is past the end of this result set, which holds 1 potential match(es) — a lower bound: more may exist beyond it. Re-request from offset 0 and page forward with nextOffset.',
          says,
        ),
      );
      if (loaded) {
        expect(await identifier('TEST-DMP-1'), 'identifier removal').toBe(
          paragraph(EMPTY_IDENTIFIER.replace('ZZ99887766', 'TEST-DMP-1'), GROUP, says),
        );
        expect(
          await name({ name: 'Delisted Mixer Protocol', sources: ['ofac_sdn'], minScore: 1 }),
          'name removal',
        ).toBe(
          paragraph(EMPTY_NAME.replace('Zzqxwv Qqpzm', 'Delisted Mixer Protocol'), GROUP, says),
        );
      }

      for (const sources of [['eu'], ['uk', 'un', 'bis_el']] as SourceCode[][]) {
        const others = [
          await name({ name: 'Zzqxwv Qqpzm', sources }),
          noticeOf(await runToolContract(screenIdentifierTool, { value: 'ZZ99887766', sources })),
        ];
        expect(others.join(' '), `${sources} alone`).not.toMatch(
          /removal|ofacRemovals|change file/,
        );
      }
    },
  );

  it('says it after what the lists’ own states say, and contradicts none of it', async () => {
    const service = await mirrorBehindOn('ofac_sdn');
    await arrange(service, 'unread and behind');
    expect(
      noticeOf(
        await runToolContract(screenNameTool, {
          name: 'Delisted Mixer Protocol',
          minScore: 1,
          limit: 500,
        }),
      ),
    ).toBe(
      `Requested limit 500 clamped to 100 records. ${EMPTY_NAME.replace('Zzqxwv Qqpzm', 'Delisted Mixer Protocol')} ${behind('ofac_sdn')} ${GROUP} ${UNREAD} ${BEHIND}`,
    );
  });

  it('counts one unread file in the singular', async () => {
    const service = await currentMirror();
    await service.recordChangePublications(
      [{ publicationId: 3, uploadedAt: '2026-11-29T10:00:00' }],
      DAY_1.end,
    );
    expect(noticeOf(await runToolContract(screenIdentifierTool, { value: 'X1234567' }))).toBe(
      '1 of 2 OFAC change files has not been read yet, so some OFAC removals may not be shown.',
    );
  });

  it('is not said where a result describes current listings alone', async () => {
    await arrange(await currentMirror(), 'not loaded');
    const others = [
      await runToolContract(getDesignationTool, { source: 'ofac_sdn', entryId: 'FX-1001' }),
      await runToolContract(listDesignationsTool, { sources: ['ofac_sdn'] }),
      await runToolContract(getEntityTool, { lei: LEI }),
      await runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true }),
    ];
    expect(others.map(noticeOf)).toEqual(others.map(() => undefined));
  });

  describe('when a lookup misses', () => {
    const missing =
      'No ofac_sdn designation with entry ID, reference number, or UN reference number "NOPE".';
    const NONE = "OFAC's removal records, which start on 2023-03-21, hold no such entry.";

    /** The message of a missed OFAC lookup, the same from the tool and from the resource. */
    async function missOf(entryId: string): Promise<string> {
      const wire = await runToolContract(getDesignationTool, { source: 'ofac_sdn', entryId });
      const { error } = wire.structuredContent as { error: { message: string } };
      expect(textOf(wire).replaceAll('\\', '')).toContain(error.message);
      await expect(readDesignation('ofac_sdn', entryId)).rejects.toMatchObject({
        message: error.message,
      });
      return error.message;
    }

    it.each([
      ['current', NONE],
      ['not loaded', NOT_LOADED],
      ['unread', `${NONE} ${UNREAD}`],
      ['behind', `${NONE} ${BEHIND}`],
      ['unread and behind', `${NONE} ${UNREAD} ${BEHIND}`],
    ] as [State, string][])('says what the records can show: %s', async (state, says) => {
      await arrange(await currentMirror(), state);
      expect(await missOf('NOPE')).toBe(`${missing} ${says}`);
    });

    it('reads a miss on a list left behind as no delisting, and a removal as what it is', async () => {
      await mirrorBehindOn('ofac_sdn');
      expect(await missOf('NOPE')).toBe(
        `${missing} ${NONE} ${behind('ofac_sdn')} This miss does not show a delisting.`,
      );
      expect(await missOf('FX-1101')).toBe(
        `${missing.replace('NOPE', 'FX-1101')} OFAC removed entry FX-1101 (Delisted Mixer Protocol, type organization, program TEST-CYBER, TEST-PROGRAM, designated 2022-08-08) from ofac_sdn on 2023-03-21. ${behind('ofac_sdn')}`,
      );
    });
  });
});

describe('sanctions://designation/{source}/{entryId}', () => {
  it('carries the tool’s notice, and no such key when there is nothing to say', async () => {
    await mirrorBehindOn('eu');
    expect(await readDesignation('eu', 'FX-3003')).toMatchObject({ notice: behind('eu') });
    expect(await readDesignation('un', 'FX-6006')).not.toHaveProperty('notice');
  });
});

describe('a list an earlier release harvested', () => {
  it('is named, with what its entries may lack, wherever those fields are shown', async () => {
    await mirrorFromV080();
    const unread: Partial<Record<SourceCode, string | undefined>> = {
      eu: EU_UNREAD,
      uk: UK_UNREAD,
      un: UN_UNREAD,
      ofac_sdn:
        'ofac_sdn was last harvested by an earlier version of this server, so document validity, notes on identifiers, document dates, and remarks may be missing from its entries until its next successful refresh.',
      bis_el: undefined,
    };
    for (const [source, entryId] of [
      ['eu', 'FX-3003'],
      ['uk', 'FX-4004'],
      ['un', 'FX-6006'],
      ['ofac_sdn', 'FX-1001'],
      ['bis_el', 'HARVEST-1'],
    ] as const) {
      expect(noticeOf(await runToolContract(getDesignationTool, { source, entryId })), source).toBe(
        unread[source],
      );
      expect(((await readDesignation(source, entryId)) as { notice?: string }).notice, source).toBe(
        unread[source],
      );
    }

    const identifiers = `${OFAC_UNREAD} ${EU_UNREAD} ${UK_UNREAD} ${UN_UNREAD}`;
    expect(
      noticeOf(await runToolContract(screenIdentifierTool, { value: 'X1234567' })),
      'identifier hit',
    ).toBe(identifiers);
    expect(
      noticeOf(await runToolContract(screenIdentifierTool, { value: 'ZZ99887766' }))?.endsWith(
        `${identifiers} OFAC's removal records start on 2023-03-21, so an entry removed before then is not shown.`,
      ),
      'identifier miss',
    ).toBe(true);
    expect(noticeOf(await runToolContract(getEntityTool, { lei: LEI }))).toBe(identifiers);
    expect(
      noticeOf(await runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true })),
    ).toBe(identifiers);
  });

  it('is named on a name screen whose page shows a name type that list may have left unmarked', async () => {
    await mirrorFromV080();
    const service = seeded?.service;
    const primaryName = async (source: SourceCode, entryId: string) =>
      (await service?.getDesignation(source, entryId))?.primaryName ?? '';
    for (const [source, entryId, unread] of [
      ['uk', 'FX-4004', UK_UNREAD],
      ['un', 'FX-6006', UN_UNREAD],
    ] as const) {
      const name = await primaryName(source, entryId);
      const hit = await runToolContract(screenNameTool, { name, sources: [source] });
      expect(noticeOf(hit), source).toBe(unread);
      // The mark changes no match, so a page without a hit from the list has nothing to say.
      const miss = await runToolContract(screenNameTool, {
        name: 'Zzqxwv Qqpzm',
        sources: [source],
      });
      expect(noticeOf(miss), source).not.toContain('earlier version');
    }
  });

  it('is not named where none of those fields is shown', async () => {
    await mirrorFromV080();
    const others = [
      await runToolContract(screenNameTool, { name: 'Katarina Beispiel' }),
      await runToolContract(listDesignationsTool, {}),
      await runToolContract(traceOwnershipTool, { lei: LEI }),
    ];
    expect(others.map(noticeOf)).toEqual(others.map(() => undefined));
    // A list whose identifiers gained nothing is not named to a lookup over it alone.
    const lookup = await runToolContract(screenIdentifierTool, {
      value: '1234567',
      sources: ['bis_el'],
    });
    expect(noticeOf(lookup)).not.toContain('earlier version');
  });

  it('is named by 0.9.5 harvests on identifiers and whole records, and never on a name screen', async () => {
    const service = await currentMirror();
    stampParserV1((await service.designations.raw()) as SqliteHandle);
    const { ofac, eu, uk, un } = V095_UNREAD;
    const everyList = `${ofac} ${eu} ${uk} ${un}`;
    const shown = async (call: Promise<Result>) => noticeOf(await call);

    expect(await shown(runToolContract(screenIdentifierTool, { value: 'X1234567' }))).toBe(
      everyList,
    );
    expect(await shown(runToolContract(getEntityTool, { lei: LEI }))).toBe(everyList);
    expect(await shown(runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true }))).toBe(
      everyList,
    );
    for (const [source, entryId, unread] of [
      ['uk', 'FX-4004', uk],
      ['un', 'FX-6006', un],
      ['eu', 'FX-3003', eu],
    ] as const) {
      expect(await shown(runToolContract(getDesignationTool, { source, entryId })), source).toBe(
        unread,
      );
      expect(((await readDesignation(source, entryId)) as { notice?: string }).notice, source).toBe(
        unread,
      );
      const name = (await service.getDesignation(source, entryId))?.primaryName ?? '';
      expect(
        await shown(runToolContract(screenNameTool, { name, sources: [source] })),
        `${source} name screen`,
      ).toBeUndefined();
    }
  });

  it('is named by 0.9.6 harvests for ofac_sdn, ofac_consolidated, eu, and un on identifier and record surfaces, and never on a name screen (#194)', async () => {
    const service = await currentMirror();
    stampParserV2((await service.designations.raw()) as SqliteHandle);
    const shown = async (call: Promise<Result>) => noticeOf(await call);

    expect(await shown(runToolContract(screenIdentifierTool, { value: 'X1234567' }))).toBe(
      V096_ALL_UNREAD,
    );
    expect(await shown(runToolContract(getEntityTool, { lei: LEI }))).toBe(V096_ALL_UNREAD);
    expect(await shown(runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true }))).toBe(
      V096_ALL_UNREAD,
    );
    expect(
      await shown(
        runToolContract(listDesignationsTool, {
          sources: ['ofac_sdn'],
          identifierType: 'passport',
          includeIdentifiers: true,
        }),
      ),
    ).toBe(v096Single('ofac_sdn'));
    expect(
      await shown(
        runToolContract(listDesignationsTool, {
          sources: ['ofac_sdn'],
          identifierType: 'passport',
          includeIdentifiers: false,
        }),
      ),
    ).toBeUndefined();
    for (const [source, entryId, unread] of [
      ['ofac_sdn', 'FX-1001', v096Single('ofac_sdn')],
      ['eu', 'FX-3003', v096Single('eu')],
      ['un', 'FX-6006', v096Single('un')],
      ['uk', 'FX-4004', undefined],
    ] as const) {
      expect(await shown(runToolContract(getDesignationTool, { source, entryId })), source).toBe(
        unread,
      );
      expect(((await readDesignation(source, entryId)) as { notice?: string }).notice, source).toBe(
        unread,
      );
      const name = (await service.getDesignation(source, entryId))?.primaryName ?? '';
      expect(
        await shown(runToolContract(screenNameTool, { name, sources: [source] })),
        `${source} name screen`,
      ).toBeUndefined();
    }
  });

  it('is named on a listing only where the page shows identifiers', async () => {
    const service = await currentMirror();
    stampParserV1((await service.designations.raw()) as SqliteHandle);
    const listing = async (input: object) =>
      noticeOf(await runToolContract(listDesignationsTool, input));
    const uk = { sources: ['uk'], identifierType: 'imo' };

    expect(await listing({ ...uk, includeIdentifiers: true })).toBe(V095_UNREAD.uk);
    expect(await listing(uk)).toBeUndefined();
    expect(await listing({ ...uk, includeIdentifiers: false })).toBeUndefined();
    expect(await listing({ ...uk, sources: ['bis_el'], includeIdentifiers: true })).not.toContain(
      'earlier version',
    );
    expect(await listing({ ...uk, includeIdentifiers: true, offset: 9 })).not.toContain(
      'earlier version',
    );
  });

  it('follows the harvest notice for the same list', async () => {
    const service = await mirrorFromV080();
    await recordRun(service, { ...DAY_2, start: '2026-12-03T04:00:00.000Z' }, 'error', [
      ...harvested(
        DAY_2,
        SOURCE_CODES.filter((code) => code !== 'eu'),
      ),
      ...failed('eu'),
    ]);
    expect(
      noticeOf(await runToolContract(getDesignationTool, { source: 'eu', entryId: 'FX-3003' })),
    ).toBe(`${behind('eu').replace('2026-12-01', '2026-12-02')} ${EU_UNREAD}`);
  });
});

describe('withheld-removals and local-copy notices on tools (#152, #159)', () => {
  it('surfaces mutable-ID withheld wording on ca and lasting-ID wording on eu across list_sources and screen_name', async () => {
    const service = await currentMirror();
    await recordRun(
      service,
      DAY_2,
      'complete',
      harvested(DAY_2).map((outcome) =>
        outcome.source === 'ca' || outcome.source === 'eu' ? { ...outcome, withheld: 50 } : outcome,
      ),
    );
    const sources = (await runToolContract(listSourcesTool, {})).structuredContent as {
      coverageNotice?: string;
    };
    expect(sources.coverageNotice).toContain(
      'eu still holds 50 entries that its latest document leaves out, kept because they were more than half of the list, so a match on eu may be a party it no longer lists.',
    );
    expect(sources.coverageNotice).toContain(
      'ca still holds 50 entries that its latest document leaves out, kept because they were more than half of the list, so a match on ca may be an earlier copy under another ID or a party it no longer lists.',
    );

    const screenCa = await runToolContract(screenNameTool, {
      name: 'Fictional ca Party',
      sources: ['ca'],
    });
    expect(noticeOf(screenCa)).toBe(
      'ca still holds 50 entries that its latest document leaves out, kept because they were more than half of the list, so a match on ca may be an earlier copy under another ID or a party it no longer lists.',
    );
  });

  it('reports fromLocalCopy on list_sources and emits the behind notice when an unchanged local copy fails', async () => {
    const service = await currentMirror();
    const copy = { mtimeMs: Date.parse('2026-03-01T12:00:00.000Z'), sha256: 'f'.repeat(64) };
    await recordRun(
      service,
      DAY_1,
      'complete',
      harvested(DAY_1).map((o) =>
        o.source === 'ca' ? { ...o, harvestedAt: '2026-03-01T12:00:00.000Z', localCopy: copy } : o,
      ),
    );
    const rest = SOURCE_CODES.filter((code) => code !== 'ca');
    await recordRun(service, DAY_2, 'error', [...harvested(DAY_2, rest), ...failed('ca')]);

    const listResult = await runToolContract(listSourcesTool, {});
    const payload = listResult.structuredContent as {
      sources: { code: string; fromLocalCopy?: true; lastHarvestedAt?: string }[];
    };
    expect(payload.sources.find((s) => s.code === 'ca')).toMatchObject({
      lastHarvestedAt: '2026-03-01T12:00:00.000Z',
      fromLocalCopy: true,
    });
    expect(textOf(listResult)).toContain(
      '**Last harvested:** 2026-03-01T12:00:00.000Z (from a local copy)',
    );

    const screenResult = await runToolContract(screenNameTool, {
      name: 'Fictional ca Party',
      sources: ['ca'],
    });
    expect(noticeOf(screenResult)).toBe(
      'ca was last harvested 2026-03-01 and its latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    );
  });
});
