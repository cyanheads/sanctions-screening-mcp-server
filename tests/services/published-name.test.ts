/**
 * @fileoverview Reading a published name cell. The shapes are those that Homeland
 * Security, the Defense Department, and FinCEN print in their tables and notices;
 * some of the names in them are invented.
 * @module tests/services/published-name.test
 */

import { describe, expect, it } from 'vitest';
import {
  companyKey,
  divideCompanies,
  isLegalForm,
  NOT_A_NAME,
  parentheses,
  readNameCell,
} from '@/services/screening/published-name.js';
import { expectLinearTime } from './_linear-time.js';

const names = (cell: string) => {
  const { name, aliases } = readNameCell(cell);
  return [name, ...aliases.map((alias) => `${alias.nameType} ${alias.name}`)];
};

describe('readNameCell', () => {
  it.each<[string, string[]]>([
    ['Bank of Dandong', ['Bank of Dandong']],
    [
      'Contemporary Amperex Technology Co., Ltd. (CATL)',
      ['Contemporary Amperex Technology Co., Ltd.', 'aka CATL'],
    ],
    // Two parentheses, and one labelled.
    [
      'Yangtze Memory Technologies Co., Ltd. (YMTC)(formerly known as Wuhan Xinxin)',
      ['Yangtze Memory Technologies Co., Ltd.', 'aka YMTC', 'fka Wuhan Xinxin'],
    ],
    // A labelled name with a short name of its own.
    [
      'AVIC Heavy Machinery (formerly Zhengzhou Coal Mining Machinery Limited (ZEMIC))',
      ['AVIC Heavy Machinery', 'fka Zhengzhou Coal Mining Machinery Limited', 'fka ZEMIC'],
    ],
    ['Quectel Wireless (also known as Quectel)', ['Quectel Wireless', 'aka Quectel']],
    // Part of the name: a parenthesis inside it, or one that holds a legal form.
    ['China State Construction (Group) Co', ['China State Construction (Group) Co']],
    ['CloudWalk Technology Co. (Limited)', ['CloudWalk Technology Co. (Limited)']],
    // One that opens the cell, or never closes, is not read.
    ['(CITECO)', ['(CITECO)']],
    ['Intercam (Banco', ['Intercam (Banco']],
    ['  Al-Huda\u00a0Bank \n (AHB) ', ['Al-Huda Bank', 'aka AHB']],
    [
      'China Communications Construction Group (Limited) (CCCG)',
      ['China Communications Construction Group (Limited)', 'aka CCCG'],
    ],
    [
      'Kashgar Construction Engineering (Group) (KCEG)',
      ['Kashgar Construction Engineering (Group)', 'aka KCEG'],
    ],
    // What stands beside the parenthesis is not part of the name.
    [
      '360 Security Technology Inc. (Qihoo 360).',
      ['360 Security Technology Inc.', 'aka Qihoo 360'],
    ],
  ])('reads %j', (cell, expected) => {
    expect(names(cell)).toEqual(expected);
  });

  // Every shape of alias list that Homeland Security has printed.
  it.each<[string, string[]]>([
    [
      'KTK Group (including three aliases: Jiangsu Jinchuang Group; Jiangsu Jinchuang Holding Group; and KTK Holding)',
      [
        'KTK Group',
        'aka Jiangsu Jinchuang Group',
        'aka Jiangsu Jinchuang Holding Group',
        'aka KTK Holding',
      ],
    ],
    [
      'Hetian Taida Apparel Co., Ltd (and one alias: Hetian TEDA Garment)',
      ['Hetian Taida Apparel Co., Ltd', 'aka Hetian TEDA Garment'],
    ],
    // A label holds for every name up to the next one.
    [
      'Kuitun Yadasi Textile Co., Ltd. (also known as Kuitun Yadaxi Textile Co., Ltd.; and formerly known as Xinjiang Tianmian Foundation Textile Co., Ltd.; and Xinjiang Tianhong Jiye Textile Co., Ltd.)',
      [
        'Kuitun Yadasi Textile Co., Ltd.',
        'aka Kuitun Yadaxi Textile Co., Ltd.',
        'fka Xinjiang Tianmian Foundation Textile Co., Ltd.',
        'fka Xinjiang Tianhong Jiye Textile Co., Ltd.',
      ],
    ],
    // No semicolon before the label, or between two names.
    [
      'Jiangsu Meike Solar Technology Co., Ltd. (also known as Meike Co. and formerly known as Jiangsu Gaozhao New Energy Development Co., Ltd.)',
      [
        'Jiangsu Meike Solar Technology Co., Ltd.',
        'aka Meike Co.',
        'fka Jiangsu Gaozhao New Energy Development Co., Ltd.',
      ],
    ],
    [
      'Jiangyin Lianyun Co. Ltd. (also known as Jiangyin Intermodal Transport Co. and Jiangyin United Transport Co.)',
      [
        'Jiangyin Lianyun Co. Ltd.',
        'aka Jiangyin Intermodal Transport Co.',
        'aka Jiangyin United Transport Co.',
      ],
    ],
    // Only the stated number shows that this `and` divides, and that the next does not.
    [
      'Aksu Huafu Textiles Co.—(including two aliases: Akesu Huafu and Aksu Huafu Dyed Melange Yarn)',
      ['Aksu Huafu Textiles Co.', 'aka Akesu Huafu', 'aka Aksu Huafu Dyed Melange Yarn'],
    ],
    [
      'Nanjing Synergy Textiles Co., Ltd. (including two aliases: Nanjing Xinyi Cotton Textile Printing and Dyeing; and Nanjing Xinyi Cotton Textile).',
      [
        'Nanjing Synergy Textiles Co., Ltd.',
        'aka Nanjing Xinyi Cotton Textile Printing and Dyeing',
        'aka Nanjing Xinyi Cotton Textile',
      ],
    ],
    // `and` and commas inside a name.
    [
      'Inner Mongolia Xuanda Food Co., Ltd. (also known as Xuanda Food; and formerly known as Wuyuan County Xuanda Cereals, Oils and Foods Co., Ltd.)',
      [
        'Inner Mongolia Xuanda Food Co., Ltd.',
        'aka Xuanda Food',
        'fka Wuyuan County Xuanda Cereals, Oils and Foods Co., Ltd.',
      ],
    ],
    // A parenthesis inside an alias.
    [
      'The TNN Development Limited (also known as Dehui (Dalian) International Trade Co., Ltd.)',
      ['The TNN Development Limited', 'aka Dehui (Dalian) International Trade Co., Ltd.'],
    ],
  ])('divides the aliases of %j', (cell, expected) => {
    expect(names(cell)).toEqual(expected);
  });

  it.each<[string, number | undefined, number]>([
    ['X Co. (including three aliases: A; B; and C)', 3, 3],
    ['X Co. (and 2 aliases: A; B)', 2, 2],
    // One that no division reaches is reported beside what was read.
    ['X Co. (including four aliases: Iron and Steel; B)', 4, 2],
    ['X Co. (including several aliases: A; B)', undefined, 2],
    ['X Co. (also known as A; B)', undefined, 2],
  ])('reports the number of aliases stated in %j', (cell, stated, read) => {
    const { aliases, statedAliases } = readNameCell(cell);
    expect(statedAliases).toBe(stated);
    expect(aliases).toHaveLength(read);
  });

  it.each<[string, (length: number) => string]>([
    ['parentheses that end it', (length) => `X${' (A)'.repeat(length / 4)}`],
    [
      'parentheses inside each other',
      (length) => `X ${'(formerly A '.repeat(length / 13)}${')'.repeat(length / 13)}`,
    ],
    ['repeated ands', (length) => `X (including two aliases: ${'and '.repeat(length / 4)})`],
    [
      'repeated commas and forms',
      (length) => `X (and X subsidiaries: ${'Ltd., '.repeat(length / 6)}B)`,
    ],
    [
      'bare unparsed clauses with forms',
      (length) => `X (including ${'A Ltd. and '.repeat(length / 11)}B)`,
    ],
    ['multi-company includes', (length) => `X (includes ${'A Ltd. and '.repeat(length / 11)}B)`],
    [
      'semicolons before unparsed label',
      (length) => `X (also known as ${'A; '.repeat(length / 3)}and its subsidiaries)`,
    ],
  ])(
    'reads a cell of %s in linear time',
    async (_shape, build) => {
      await expectLinearTime(readNameCell, build, 80_000, 500);
    },
    0,
  );

  it('keeps the other parties a cell includes apart from its aliases', () => {
    expect(
      readNameCell('Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)'),
    ).toEqual({
      name: 'Commercial Bank of Syria',
      aliases: [],
      includes: [
        {
          name: 'Syrian Lebanese Commercial Bank',
          aliases: [],
          includes: [],
          subsidiaries: [],
          unparsed: [],
        },
      ],
      subsidiaries: [],
      unparsed: [],
    });
  });

  it('reads each subsidiary as a cell of its own', () => {
    const { aliases, name, subsidiaries } = readNameCell(
      'Aviation Industry Corporation of China Ltd. (AVIC)(and subsidiaries: AVIC Chengdu Aircraft Co., Ltd., Continental Aerospace Technologies, Inc., AVIC Heavy Limited (formerly X Limited (ZEMIC)))',
    );
    expect(name).toBe('Aviation Industry Corporation of China Ltd.');
    expect(aliases).toEqual([{ name: 'AVIC', nameType: 'aka' }]);
    expect(subsidiaries).toEqual([
      {
        name: 'AVIC Chengdu Aircraft Co., Ltd.',
        aliases: [],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
      {
        name: 'Continental Aerospace Technologies, Inc.',
        aliases: [],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
      {
        name: 'AVIC Heavy Limited',
        aliases: [
          { name: 'X Limited', nameType: 'fka' },
          { name: 'ZEMIC', nameType: 'fka' },
        ],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
    ]);
  });
  it('keeps non-name bracket clauses in unparsed without leaking trailing names into aliases', () => {
    for (const [cell, expectedName, expectedAliases, expectedUnparsed] of [
      ['Example Bank (and its subsidiaries)', 'Example Bank', [], ['and its subsidiaries']],
      ['Example Bank (and affiliates)', 'Example Bank', [], ['and affiliates']],
      ['Example Bank (and its affiliates)', 'Example Bank', [], ['and its affiliates']],
      [
        'Example Bank (and its subsidiaries and affiliates)',
        'Example Bank',
        [],
        ['and its subsidiaries and affiliates'],
      ],
      ['Example Bank (including subsidiaries)', 'Example Bank', [], ['including subsidiaries']],
      [
        'Example Bank (including Tau Co., Ltd. and Rho Co., Ltd.)',
        'Example Bank',
        [],
        ['including Tau Co., Ltd. and Rho Co., Ltd.'],
      ],
      [
        'Example Bank (including Tau Co., Ltd.; and Rho Co., Ltd.)',
        'Example Bank',
        [],
        ['including Tau Co., Ltd.; and Rho Co., Ltd.'],
      ],
      [
        'Sigma Co., Ltd. (and its subsidiaries, including Tau Co., Ltd., and Rho Co., Ltd.)',
        'Sigma Co., Ltd.',
        [],
        ['and its subsidiaries, including Tau Co., Ltd., and Rho Co., Ltd.'],
      ],
      [
        'Example Bank (also known as EB; and its subsidiaries)',
        'Example Bank',
        [{ name: 'EB', nameType: 'aka' }],
        ['its subsidiaries'],
      ],
      [
        'Example Bank (also known as EB; and including Tau Co., Ltd. and Rho Co., Ltd.)',
        'Example Bank',
        [{ name: 'EB', nameType: 'aka' }],
        ['including Tau Co., Ltd. and Rho Co., Ltd.'],
      ],
      [
        'Example Bank (EB) (and its subsidiaries)',
        'Example Bank',
        [{ name: 'EB', nameType: 'aka' }],
        ['and its subsidiaries'],
      ],
      [
        'Example Bank (formerly Old Bank (and its affiliates))',
        'Example Bank',
        [{ name: 'Old Bank', nameType: 'fka' }],
        ['and its affiliates'],
      ],
      [
        'Example Bank (Beta; Gamma)',
        'Example Bank',
        [
          { name: 'Beta', nameType: 'aka' },
          { name: 'Gamma', nameType: 'aka' },
        ],
        [],
      ],
      [
        'Example Bank (EB; formerly Old Bank)',
        'Example Bank',
        [
          { name: 'EB', nameType: 'aka' },
          { name: 'Old Bank', nameType: 'fka' },
        ],
        [],
      ],
    ] as const) {
      const reading = readNameCell(cell);
      expect(reading.name, cell).toBe(expectedName);
      expect(reading.aliases, cell).toEqual(expectedAliases);
      expect(reading.unparsed, cell).toEqual(expectedUnparsed);
    }
  });

  it('divides and parses multi-company and aliased includes clauses', () => {
    const reading = readNameCell(
      'Sigma Co., Ltd. (includes Tau (Shanghai) Co., Ltd. (Tau), Rho Co., Ltd. (formerly Old Rho (OR)), Upsilon Co., Ltd. (and its affiliates))',
    );
    expect(reading.name).toBe('Sigma Co., Ltd.');
    expect(reading.aliases).toEqual([]);
    expect(reading.includes).toEqual([
      {
        name: 'Tau (Shanghai) Co., Ltd.',
        aliases: [{ name: 'Tau', nameType: 'aka' }],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
      {
        name: 'Rho Co., Ltd.',
        aliases: [
          { name: 'Old Rho', nameType: 'fka' },
          { name: 'OR', nameType: 'fka' },
        ],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
      {
        name: 'Upsilon Co., Ltd.',
        aliases: [],
        includes: [],
        subsidiaries: [],
        unparsed: ['and its affiliates'],
      },
    ]);
  });

  it('keeps nested non-name brackets on subsidiaries in unparsed instead of aliases', () => {
    const reading = readNameCell(
      'Sigma Co., Ltd. (formerly Old Sigma) (and subsidiaries: Tau (Shanghai) Co., Ltd. (Tau), Upsilon Co., Ltd. (and its affiliates), Omega Co., Ltd. (includes GrandSub Co., Ltd.))',
    );
    expect(reading.aliases).toEqual([{ name: 'Old Sigma', nameType: 'fka' }]);
    expect(reading.subsidiaries).toEqual([
      {
        name: 'Tau (Shanghai) Co., Ltd.',
        aliases: [{ name: 'Tau', nameType: 'aka' }],
        includes: [],
        subsidiaries: [],
        unparsed: [],
      },
      {
        name: 'Upsilon Co., Ltd.',
        aliases: [],
        includes: [],
        subsidiaries: [],
        unparsed: ['and its affiliates'],
      },
      {
        name: 'Omega Co., Ltd.',
        aliases: [],
        includes: [],
        subsidiaries: [],
        unparsed: ['includes GrandSub Co., Ltd.'],
      },
    ]);
  });
});

describe('divideCompanies', () => {
  it('gives a legal form, or text after the parent’s short name, back to the name before it', () => {
    expect(
      divideCompanies('SMIC, Americas, SMIC Holdings Co., Ltd., and SMIC Beijing Inc', ['SMIC']),
    ).toEqual(['SMIC, Americas', 'SMIC Holdings Co., Ltd.', 'SMIC Beijing Inc']);
  });

  it('divides at a period standing alone', () => {
    expect(divideCompanies('Lingyun Industrial Co., Ltd. . Kiekert USA Inc.')).toEqual([
      'Lingyun Industrial Co., Ltd.',
      'Kiekert USA Inc.',
    ]);
  });

  it('divides at an `and` after a legal form, and at no other', () => {
    expect(
      divideCompanies('CCCC Design and Consulting Co., Ltd. and Zhenhua Shipping Co. Ltd.'),
    ).toEqual(['CCCC Design and Consulting Co., Ltd.', 'Zhenhua Shipping Co. Ltd.']);
  });

  it('keeps a comma inside parentheses, and drops an empty item', () => {
    expect(divideCompanies('Alpha Co (A, B), , Beta Co')).toEqual(['Alpha Co (A, B)', 'Beta Co']);
  });
});

describe('the name helpers', () => {
  it('finds the outermost parentheses, and none that never closes', () => {
    expect(parentheses('A (b (c)) d) (e) (f')).toEqual([
      { start: 2, end: 9, text: 'b (c)' },
      { start: 13, end: 16, text: 'e' },
    ]);
  });

  it('knows a legal form from a name', () => {
    expect(['Ltd.', 'Co., Ltd.', 'Limited', 'CATL', ''].map(isLegalForm)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('gives one key to a name whose legal form is spelled two ways', () => {
    expect(companyKey('Novogene Company Limited')).toBe(companyKey('Novogene Co., Ltd.'));
    expect(companyKey('Novogene Co., Ltd.')).not.toBe(companyKey('Novogen Co., Ltd.'));
  });

  it('flags non-name labels with NOT_A_NAME and accepts plain company names', () => {
    for (const label of [
      'and its subsidiaries',
      'and affiliates',
      'including Tau Co., Ltd.',
      'formerly Old Co.',
      'also known as X',
      'note: something',
      'a; b',
      '• bullet',
    ]) {
      expect(NOT_A_NAME.test(label), label).toBe(true);
    }
    for (const name of [
      'Example Bank',
      'China Iron and Steel Group',
      'Affiliated Hospital of Medical University',
      'Syrian Lebanese Commercial Bank',
    ]) {
      expect(NOT_A_NAME.test(name), name).toBe(false);
    }
  });
});
