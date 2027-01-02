/**
 * @fileoverview The identifier label table and the per-category key rules that
 * `sanctions_screen_identifier` compares on: every published label a parser
 * emits lands in the right category, and a stored value and a caller's spelling
 * of it reduce to the same key exactly when they name the same identifier.
 * @module tests/services/identifier-matching.test
 */

import { describe, expect, it } from 'vitest';
import {
  identifierKey,
  identifierProbes,
  mergeIdentifiers,
  publishedKeys,
} from '@/services/screening/identifier-matching.js';
import { labelledNumber } from '@/services/screening/labelled-number.js';
import type { IdentifierRecord } from '@/services/screening/types.js';
import { expectLinearTime } from './_linear-time.js';

/** The category of a published label, over a value that names none unless one is given. */
const identifierCategory = (label: string, value = 'X1') => publishedKeys(label, value).category;

describe('the category of a published identifier', () => {
  it.each([
    ['Vessel Registration Identification', 'imo'],
    ['IMO Number', 'imo'],
    ['IMO (vessel identification)', 'imo'],
    ['SWIFT BIC', 'swift_bic'],
    ['SWIFT/BIC', 'swift_bic'],
    ['Digital Currency Address - XBT', 'digital_currency_address'],
    ['Digital Currency Address - USDT', 'digital_currency_address'],
    ['Passport', 'passport'],
    ['Diplomatic Passport', 'passport'],
    ['National passport', 'passport'],
    ['British National Overseas Passport', 'passport'],
    ['Stateless Person Passport', 'passport'],
    ['Número de pasaporte', 'passport'],
    ['Numéro de passeport', 'passport'],
    ['National ID No.', 'national_id'],
    ['National identification card', 'national_id'],
    ['National Identifier', 'national_id'],
    ['National Identification Number', 'national_id'],
    ['Tazkira National ID Card', 'national_id'],
    // Personal identity numbers OFAC publishes under their local names.
    ['C.U.R.P.', 'national_id'],
    ['Cedula No.', 'national_id'],
    ['D.N.I.', 'national_id'],
    ['National Foreign ID Number', 'national_id'],
    ['Personal ID Card', 'national_id'],
    ['C.U.I.', 'national_id'],
    ['Turkish Identification Number', 'national_id'],
    ["Citizen's Card Number", 'national_id'],
    ['SSN', 'national_id'],
    ['Numero de Identidad', 'national_id'],
    ['Kenyan ID No.', 'national_id'],
    ['Moroccan Personal ID No.', 'national_id'],
    ['Bosnian Personal ID No.', 'national_id'],
    ['CNP (Personal Numerical Code)', 'national_id'],
    ['N.I.E.', 'national_id'],
    ['Tarjeta de Identidad', 'national_id'],
    ['Federal ID Card', 'national_id'],
    ['Social Security Number', 'national_id'],
  ])('maps the published label %j to %s', (label, category) => {
    expect(identifierCategory(label)).toBe(category);
  });

  it('collapses whitespace in a label, line breaks included', () => {
    expect(identifierCategory('National Identification\nNumber')).toBe('national_id');
    expect(identifierCategory('  SWIFT   BIC ')).toBe('swift_bic');
  });

  it.each([
    'MMSI',
    'Vessel Call Sign',
    'Tax ID No.',
    'Website',
    'Email Address',
    'Temporary Travel Document',
    'Digital Currency Address - ',
    // Tax numbers.
    'R.F.C.',
    'RFC',
    'C.U.I.T.',
    'NIT #',
    'Italian Fiscal Code',
    // Labels that also, or mostly, carry company numbers.
    'Identification Number',
    'UAE Identification',
    'Other identification number',
    'United Nations Social Security Number',
    // Electoral registers.
    'I.F.E.',
    'Credencial electoral',
    'Electoral Registry No.',
    'LE Number',
    'Election Card Number',
    // Residence and refugee status, and documents that aren't an identity number.
    'Residency Number',
    "Resident's Permit",
    'Refugee ID Card',
    'Stateless Person ID Card',
    'Romanian Permanent Resident',
    'C.U.I.P.',
    'Birth Certificate Number',
    'Birth certificate',
    "Driver's License No.",
    'Driving licence',
    'Pilot License Number',
    'Cartilla de Servicio Militar Nacional',
    'Military Registration Number',
    'Travel Document Number',
    'Refugee Travel Document',
    "Seafarer's Identification Document",
  ])('files %j under other', (label) => {
    expect(identifierCategory(label)).toBe('other');
  });

  it.each([
    ['Identification Number', 'IMO 1790183', 'imo'],
    ['Company Number', 'ｉｍｏ １７９０１８３', 'imo'],
    ['Registration Number', 'IMO-5342883', 'imo'],
    ['Registration Number', '5342883', 'other'],
    ['Identification Number', 'IMO 1790183 / 5342883', 'other'],
    ['Identification Number', 'IMO 1790183X', 'other'],
    ['Passport', 'IMO 1790183', 'passport'],
    ['National ID No.', 'IMO 1790183', 'national_id'],
    ['SWIFT BIC', 'IMO 1790183', 'swift_bic'],
    ['Digital Currency Address - XBT', 'IMO 1790183', 'digital_currency_address'],
  ])('classifies %s with value %s as %s', (label, value, category) => {
    expect(identifierCategory(label, value)).toBe(category);
  });
});

describe('publishedKeys', () => {
  it.each([
    ['National Identifier', 'INN: 673007530451', 'national_id', 'INN673007530451', '673007530451'],
    [
      'Passport',
      'Libyan Passport No. 96/184442',
      'passport',
      'LIBYANPASSPORTNO96184442',
      '96184442',
    ],
    ['Business Registration Number', 'BIC 044525204', 'other', 'BIC044525204', '044525204'],
  ])(
    'keys %s %j under the whole value and the number alone',
    (label, value, category, key, numberKey) => {
      expect(publishedKeys(label, value)).toEqual({ category, key, numberKey });
    },
  );

  it.each([
    ['Business Registration Number', 'SWIFT CODE: BADJRUMM', 'swift_bic', 'BADJRUMM'],
    ['Vessel Registration Identification', 'IMO 9187629', 'imo', '9187629'],
    ['Tax ID No.', '7831000122', 'other', '7831000122'],
    ['Phone Number', 'Fax +7 (495) 967-8133', 'other', 'FAX74959678133'],
    ['Fax Number', 'Tel. No. 74959678133', 'other', 'TELNO74959678133'],
    ['Website', 'https: //site.example/1', 'other', 'HTTPSSITEEXAMPLE1'],
    ['Email Address', 'Email: a1@site.example', 'other', 'EMAILA1@SITEEXAMPLE'],
  ])('keys %s %j once', (label, value, category, key) => {
    expect(publishedKeys(label, value)).toEqual({ category, key });
  });
});

describe('identifierKey', () => {
  it('drops every dash, `,:#()+`, and characters that print as nothing', () => {
    expect(identifierKey('national_id', 'K357514(4)')).toBe('K3575144');
    expect(identifierKey('other', '+7 (495)\u{2013}718\u{2212}84\u{2011}11')).toBe('74957188411');
    expect(identifierKey('other', 'BE 454,419,759')).toBe('BE454419759');
    expect(identifierKey('passport', '\u{FEFF}L\u{200B}19\u{AD}16\u{2060}09')).toBe('L191609');
  });

  it('folds case, spacing, and the separators - . / for every non-wallet category', () => {
    expect(identifierKey('passport', ' l 191-609 ')).toBe('L191609');
    expect(identifierKey('national_id', 'V-6.557.495')).toBe(identifierKey('other', 'V6557495'));
    expect(identifierKey('other', '54401-2288025-9')).toBe('5440122880259');
  });

  it('normalizes compatibility forms before comparing (full-width digits, NBSP)', () => {
    expect(identifierKey('passport', 'Ｌ １９１６０９')).toBe('L191609');
  });

  it('drops a leading IMO from an IMO number, with or without a space', () => {
    expect(identifierKey('imo', 'IMO 7406784')).toBe('7406784');
    expect(identifierKey('imo', 'IMO  7406784')).toBe('7406784');
    expect(identifierKey('imo', 'imo7406784')).toBe('7406784');
    expect(identifierKey('imo', '7406784')).toBe('7406784');
    expect(identifierKey('imo', 'IMO')).toBe('');
  });

  it('compares a SWIFT/BIC on its first eight characters', () => {
    expect(identifierKey('swift_bic', 'SCERIRTHXXX')).toBe('SCERIRTH');
    expect(identifierKey('swift_bic', 'DCBK KPPY')).toBe('DCBKKPPY');
    expect(identifierKey('swift_bic', 'scerirthksh')).toBe(identifierKey('swift_bic', 'SCERIRTH'));
  });

  it('folds an EIP-55 hex address to lowercase', () => {
    const checksummed = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    expect(identifierKey('digital_currency_address', checksummed)).toBe(
      identifierKey('digital_currency_address', checksummed.toLowerCase()),
    );
  });

  it.each([
    'bc1qv7k70u2zynvem59u88ctdlaw7hc735d8xep9rq',
    'ltc1qr8ntsedq8tv0svmxqhzvdcdl5k7kntdmnhwep7',
    'bnb136ns6lfw4zs5hg4n85vdthaad7hq5m4gtkgf23',
    'qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq',
  ])('folds the case-insensitive encoding %s in either case', (address) => {
    expect(identifierKey('digital_currency_address', address.toUpperCase())).toBe(address);
    expect(identifierKey('digital_currency_address', address)).toBe(address);
  });

  it('matches a cashaddr with or without its bitcoincash: prefix', () => {
    expect(
      identifierKey(
        'digital_currency_address',
        'bitcoincash:qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq',
      ),
    ).toBe('qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq');
  });

  it('keeps a base58 address case-significant — one flipped letter is another address', () => {
    const base58 = '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL';
    expect(identifierKey('digital_currency_address', ` ${base58} `)).toBe(base58);
    expect(identifierKey('digital_currency_address', base58.replace('a', 'A'))).not.toBe(base58);
    // A mixed-case string that happens to start like bech32 is not bech32.
    expect(identifierKey('digital_currency_address', 'bc1QmixedCase')).toBe('bc1QmixedCase');
  });
});

describe('identifier normalization CPU', () => {
  it.each([
    { make: (n: number) => '1'.repeat(n), largest: 320_000 },
    { make: (n: number) => `${'§1 x'.repeat(n / 4)}\ny`, largest: 80_000 },
    { make: (n: number) => '  \r\n'.repeat(n / 4), largest: 80_000 },
    { make: (n: number) => 'IMO '.repeat(n / 4), largest: 80_000 },
  ])(
    'bounds CPU across increasing input sizes (maximum $largest)',
    ({ make, largest }) => {
      const baseline = make(5_000);
      const measure = (input: string, repeats: number): number => {
        const start = process.threadCpuUsage();
        for (let i = 0; i < repeats; i++) identifierCategory('Registration Number', input);
        const elapsed = process.threadCpuUsage(start);
        return (elapsed.user + elapsed.system) / repeats;
      };
      measure(baseline, 64);
      for (let size = 10_000; size <= largest; size *= 2) {
        const input = make(size);
        const samples = Array.from({ length: 5 }, () => {
          const small = measure(baseline, 32);
          const large = measure(input, 4);
          return { large, growth: large / small };
        });
        expect(Math.min(...samples.map(({ large }) => large))).toBeLessThan(100_000);
        expect(Math.min(...samples.map(({ growth }) => growth))).toBeLessThan(256);
      }
    },
    0,
  );
});

describe('keys of text as long as a caller makes it', () => {
  const shapes: [label: string, make: (n: number) => string][] = [
    ['accented text', (n) => `a${'\u0316\u0301'.repeat(n / 2)}`],
    ['accented text after a wallet prefix', (n) => `0x1${'\u0316\u0301'.repeat(n / 2)}`],
    ['full-width digits', (n) => '１'.repeat(n)],
  ];
  const reads: [name: string, read: (text: string) => unknown][] = [
    ['identifierProbes', (text) => identifierProbes(text, 'any')],
    ['publishedKeys', (text) => publishedKeys('Digital Currency Address - ETH', text)],
    ['labelledNumber', labelledNumber],
  ];

  const cases = reads.flatMap(([name, read]) =>
    shapes.map(([label, make]) => ({ label, make, name, read })),
  );

  it.each(cases)(
    '$name grows linearly on $label',
    async ({ make, read }) => {
      await expectLinearTime(read, make, 80_000, 1_000);
    },
    0,
  );

  it('keeps every mark a published value carries', () => {
    const key = (value: string) => publishedKeys('Registration Number', value).key;
    expect(key('E\u0301-12')).toEqual(key('É12'));
    expect(key('Е\u0308 12')).not.toEqual(key('Е12'));
  });
});

describe('identifierProbes', () => {
  it('probes every category, each under its own rule, for type any', () => {
    expect(identifierProbes('IMO 7406784', 'any')).toEqual([
      { category: 'imo', key: '7406784' },
      { category: 'swift_bic', key: 'IMO74067' },
      { category: 'digital_currency_address', key: 'IMO7406784' },
      { category: 'passport', key: 'IMO7406784' },
      { category: 'national_id', key: 'IMO7406784' },
      { category: 'other', key: 'IMO7406784' },
    ]);
  });

  it('probes only the named category otherwise', () => {
    expect(identifierProbes('l191609', 'passport')).toEqual([
      { category: 'passport', key: 'L191609' },
    ]);
  });

  it('probes the non-document labels alone for other — never a document, IMO, BIC, or wallet', () => {
    // An LEI's first eight characters would otherwise reach a BIC8, and an `IMO`
    // prefix an IMO number: the cross-reference's lookups run as `other` only.
    expect(identifierProbes('253400DYLWR5A6YAWJ69', 'other')).toEqual([
      { category: 'other', key: '253400DYLWR5A6YAWJ69' },
    ]);
    expect(identifierProbes('HRB 14604', 'other')).toEqual([
      { category: 'other', key: 'HRB14604' },
    ]);
  });

  it('drops a probe whose key is empty, and returns none for a value of separators only', () => {
    expect(identifierProbes('IMO', 'imo')).toEqual([]);
    expect(identifierProbes('IMO', 'any').map((p) => p.category)).not.toContain('imo');
    expect(identifierProbes('---', 'any')).toEqual([]);
    expect(identifierProbes(' ./- ', 'swift_bic')).toEqual([]);
    expect(identifierProbes('　', 'any')).toEqual([]);
  });
});

describe('mergeIdentifiers', () => {
  const base: IdentifierRecord = {
    type: 'Registration Number',
    value: '1027802718437',
    country: 'RUSSIAN FEDERATION',
  };

  it('collapses exact duplicates including dates, and keeps records differing in any date field distinct (#194)', () => {
    const datedA: IdentifierRecord = { ...base, issueDate: '2002-09-20' };
    const datedB: IdentifierRecord = { ...base, issueDate: '2001-11-01' };
    const circaIssue: IdentifierRecord = { ...datedA, issueDateCirca: true };
    const validFrom: IdentifierRecord = { ...datedA, validFrom: '2002-10-01' };
    const expiry: IdentifierRecord = { ...datedA, expirationDate: '2012-09-20' };
    const circaExpiry: IdentifierRecord = { ...expiry, expirationDateCirca: true };

    expect(mergeIdentifiers([datedA], [datedA])).toEqual([datedA]);
    expect(
      mergeIdentifiers(
        [base, datedA],
        [datedA, datedB, circaIssue, validFrom, expiry, circaExpiry],
      ),
    ).toEqual([base, datedA, datedB, circaIssue, validFrom, expiry, circaExpiry]);
  });
});
