/**
 * @fileoverview How a list's published program text divides into programs, what a
 * caller's text is equal to and contained in, and the values and counts read back
 * from a real SQLite mirror.
 * @module tests/services/program-values.test
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  askedPrograms,
  compareProgram,
  type ListPrograms,
  programFilter,
  readListPrograms,
} from '@/services/screening/program-values.js';
import type { SourceCode } from '@/services/screening/types.js';
import { type SeededService, seededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

/** Whether an entry of `source` published under `cell` is one `text` asks for. */
const matches = (source: SourceCode, cell: string, text: string) =>
  programFilter(askedPrograms(text))(source, cell);

/** `state_acn` prints U+0092 where the title has an apostrophe. */
const CAATSA = 'Countering America\u{92}s Adversaries Through Sanctions Act (CAATSA) Section 231';

describe('programFilter', () => {
  it.each<[SourceCode, string, string]>([
    ['ofac_sdn', 'DPRK3', 'DPRK3'],
    ['ofac_sdn', 'DPRK3, CYBER2', ' cyber2 '],
    ['ofac_consolidated', 'UKRAINE-EO13662, RUSSIA-EO14024', 'Russia EO14024'],
    ['state_acn', 'Export-Import Bank Act; Chemical Act', 'export import bank act'],
    // A CSL program holding commas is one program.
    [
      'state_acn',
      'Iran, North Korea, and Syria Act; Chemical Act',
      'Iran, North Korea, and Syria Act',
    ],
    [
      'state_acn',
      CAATSA,
      "Countering America's Adversaries Through Sanctions Act (CAATSA) Section 231",
    ],
    [
      'state_acn',
      CAATSA,
      'countering america’s adversaries through sanctions act caatsa section 231',
    ],
    ['dhs_uflpa', 'Section 2(d)(2)(B)(i); Section 2(d)(2)(B)(ii)', 'Section 2(d)(2)(B)(ii)'],
    ['uk', 'Regulations 2019, Part 2; Schedule 1', 'regulations 2019 part 2 schedule 1'],
    ['uk', 'The Côte d’Ivoire Regulations', "the cote d'ivoire regulations"],
    ['un', 'Taliban', 'TALIBAN'],
    // One program written twice, or beside a part that names nothing, is one program.
    ['ofac_sdn', 'SDGT', 'SDGT, sdgt'],
    ['ofac_sdn', 'SDGT', 'SDGT, —'],
  ])('on %s, %j is found by %j', (source, cell, text) => {
    expect(matches(source, cell, text)).toBe(true);
  });

  it.each<[SourceCode, string, string]>([
    // Never part of a value.
    ['ofac_sdn', 'DPRK3', 'DPRK'],
    ['uk', 'The Russia (Sanctions) (EU Exit) Regulations 2019', 'Russia'],
    ['uk', 'Regulations 2019, Part 2; Schedule 1', 'Part 2'],
    ['state_acn', 'Iran, North Korea, and Syria Act', 'Iran'],
    // Letters run together are another word.
    ['ofac_sdn', 'RUSSIA-EO14024', 'RUSSIAEO14024'],
    // Several programs are not one.
    ['ofac_sdn', 'DPRK3, CYBER2', 'DPRK3, CYBER2'],
    ['state_acn', 'Act A; Act B', 'Act A; Act B'],
    // Text with no letter or digit names none, not even itself.
    ['un', 'Taliban', '—'],
    ['un', '—', '—'],
    ['un', '', '—'],
  ])('on %s, %j is not found by %j', (source, cell, text) => {
    expect(matches(source, cell, text)).toBe(false);
  });
});

describe('compareProgram', () => {
  const program = (value: string, entries = 1) => ({
    value,
    entries,
    folded: value.toLowerCase().replaceAll('-', ' '),
  });
  const LISTS: ListPrograms[] = [
    {
      source: 'ofac_sdn',
      programs: [program('RUSSIA-EO14024', 5), program('SDGT'), program('UKRAINE-EO13662', 2)],
    },
    { source: 'uk', programs: [program('Belarus rules'), program('Russia rules', 3)] },
    { source: 'bis_el', programs: [] },
  ];
  const read = (text: string) => {
    const { containing, equal, ...rest } = compareProgram(askedPrograms(text), LISTS);
    const values = (lists: ListPrograms[]) =>
      lists.map(({ source, programs }) => [source, ...programs.map(({ value }) => value)]);
    return { equal: values(equal), containing: values(containing), ...rest };
  };

  it('names the values containing the text, only on the lists that have one', () => {
    expect(read('russia')).toMatchObject({
      equal: [],
      containing: [
        ['ofac_sdn', 'RUSSIA-EO14024'],
        ['uk', 'Russia rules'],
      ],
      severalOn: [],
      published: LISTS,
    });
    expect(read('belarus')).toMatchObject({ containing: [['uk', 'Belarus rules']] });
    expect(read('Narnia')).toMatchObject({ equal: [], containing: [] });
  });

  it('finds the value equal to the text on each list that publishes it', () => {
    expect(read('sdgt')).toMatchObject({ equal: [['ofac_sdn', 'SDGT']], severalOn: [] });
  });

  it('reads several programs by the delimiter of each list, and equals none with them', () => {
    expect(read('UKRAINE-EO13662, RUSSIA-EO14024')).toMatchObject({
      equal: [],
      containing: [['ofac_sdn', 'RUSSIA-EO14024', 'UKRAINE-EO13662']],
      severalOn: ['ofac_sdn'],
    });
    // The CSL delimiter divides nothing on OFAC, and bis_el publishes nothing to divide.
    expect(read('SDGT; Russia rules')).toMatchObject({
      equal: [],
      containing: [],
      severalOn: [],
    });
  });

  it('finds text with no letter or digit in no program', () => {
    expect(read('—')).toMatchObject({ equal: [], containing: [], severalOn: [] });
    expect(read('—, …')).toMatchObject({ equal: [], containing: [], severalOn: [] });
  });

  it('costs no more than linear time in the text', { timeout: 0 }, async () => {
    const compare = (text: string) => {
      const asked = askedPrograms(text);
      programFilter(asked)('ofac_sdn', 'SDGT, IRAN');
      return compareProgram(asked, LISTS);
    };
    const shapes: [string, (length: number) => string][] = [
      ['one word', (n) => 'x'.repeat(n)],
      [
        'programs that differ',
        (n) => Array.from({ length: n / 8 }, (_, i) => `p${100_000 + i}`).join(', '),
      ],
      ['bare delimiters', (n) => ', '.repeat(n / 2)],
      ['punctuation', (n) => '-'.repeat(n)],
      ['line breaks', (n) => '  \r\n'.repeat(n / 4)],
      ['one line, then a break', (n) => `${'(a) '.repeat(n / 4)}\ny`],
    ];
    for (const [, build] of shapes) await expectLinearTime(compare, build, 320_000, 1_000);
  });
});

describe('readListPrograms', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededService();
    await seeded.service.ingestDesignations(
      (
        [
          ['ofac_sdn', '1', 'SDGT, IRAN'],
          ['ofac_sdn', '2', 'IRAN'],
          ['ofac_sdn', '3', 'Iran, IRAN'],
          ['ofac_sdn', '4', undefined],
          ['ofac_consolidated', '2', 'IRAN'],
          ['bis_el', '5', undefined],
          ['state_acn', '6', 'Act B; Act A, amended'],
        ] as const
      ).map(([source, sourceEntryId, program]) => ({
        id: `${source}:${sourceEntryId}`,
        source,
        sourceEntryId,
        entityType: 'organization',
        primaryName: `Program Holder ${sourceEntryId}`,
        ...(program ? { program } : {}),
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      })),
    );
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('counts the entries carrying each program per list, one entry once', async () => {
    const handle = await seeded.service.designations.raw();
    const lists = readListPrograms(
      handle,
      " AND d.source IN ('ofac_sdn', 'ofac_consolidated', 'bis_el', 'bis_dpl', 'state_acn')",
    );
    expect(
      lists.map(({ source, programs }) => [
        source,
        programs.map(({ value, entries }) => `${value.toLowerCase()} ${entries}`),
      ]),
    ).toEqual([
      ['ofac_sdn', ['iran 3', 'sdgt 1', 'test-program 2']],
      ['ofac_consolidated', ['iran 1', 'test-cons 1']],
      // Stored entries and no program, unlike bis_dpl, which has no entry at all.
      ['bis_el', []],
      ['state_acn', ['act a, amended 1', 'act b 1']],
    ]);
  });

  it('reads every list without a source filter', async () => {
    const lists = readListPrograms(await seeded.service.designations.raw(), '');
    expect(lists.map(({ source }) => source)).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'uk',
      'un',
      'bis_el',
      'state_acn',
    ]);
  });
});
