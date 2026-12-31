/**
 * @fileoverview The published-country → ISO 3166-1 alpha-2 fold behind the
 * cross-reference's country gates (`country-codes.ts`): list spellings resolve,
 * deprecated and unknown values never do, hostile text yields a code or nothing,
 * and the fold stays linear in its input. Also which country a listing is of.
 * @module tests/services/country-codes.test
 */

import { describe, expect, it } from 'vitest';
import {
  countryCodeOf,
  isListedIn,
  type ListingWhereabouts,
} from '@/services/screening/country-codes.js';
import type { SourceCode } from '@/services/screening/types.js';

describe('countryCodeOf', () => {
  it('resolves each spelling the lists publish to one code', () => {
    const spellings: [string, string][] = [
      ['Russia', 'RU'],
      ['RUSSIAN FEDERATION', 'RU'],
      ['IRAN (ISLAMIC REPUBLIC OF)', 'IR'],
      ['Iran, Islamic Republic of', 'IR'],
      ['Korea, North', 'KP'],
      ['Bahamas, The', 'BS'],
      ['Burma', 'MM'],
      ['UAE', 'AE'],
      ["Côte d'Ivoire", 'CI'],
      ['Kosovo', 'XK'],
      // Canada's program, and the UK, UN, BIS, OFAC, and development banks' countries.
      ['Myanmar (Burma)', 'MM'],
      ['Congo (Democratic Republic)', 'CD'],
      ['Occupied Palestinian Territories', 'PS'],
      ['West Bank', 'PS'],
      ['Region: Gaza', 'PS'],
      ['Region: Northern Mali', 'ML'],
      ['St Kitts and Nevis', 'KN'],
      ['St Lucia', 'LC'],
      ['DPRK', 'KP'],
      ['PRC', 'CN'],
      ['UK', 'GB'],
      ['China, Hong Kong Special Administrative Region', 'HK'],
      ['Taiwan (Republic of China)', 'TW'],
      // The ends of addresses in Regulation 833/2014, one of them after a postcode.
      ['Republic of T\u{fc}rkiye', 'TR'],
      ['Islamic Republic of Iran', 'IR'],
      ['Kyrgyz Republic', 'KG'],
      ['Republic of Uzbekistan', 'UZ'],
      ['560066 Republic of India', 'IN'],
      ['Socialist Republic of Vietnam', 'VN'],
      ['Republic of Kazakhstan', 'KZ'],
      ['Democratic Socialist Republic of Sri Lanka', 'LK'],
      ['Republic of Serbia', 'RS'],
      ['Kingdom of Thailand', 'TH'],
      ['United Arab Emirates (UAE)', 'AE'],
      ['Republic of Armenia', 'AM'],
      ['Republic of Singapore', 'SG'],
      ['People\u{2019}s Republic of China', 'CN'],
      ['Russian Federation.', 'RU'],
    ];
    for (const [published, code] of spellings) {
      expect(countryCodeOf(published), published).toBe(code);
    }
  });

  it('never resolves to a deprecated code, whatever the runtime name data says', () => {
    expect(countryCodeOf('Germany')).toBe('DE');
    expect(countryCodeOf('Russia')).toBe('RU');
    expect(countryCodeOf('Turkey')).toBe('TR');
    expect(countryCodeOf('Türkiye')).toBe('TR');
  });

  it('reads a two-letter value only when the table holds it', () => {
    expect(countryCodeOf(' ru ')).toBe('RU');
    // `NM` is the state of an address in the United States.
    for (const value of ['XX', 'SU', 'DD', 'NM']) {
      expect(countryCodeOf(value), value).toBeUndefined();
    }
  });

  it('returns nothing for a value that stands for no one code, never a guess', () => {
    for (const value of [
      '',
      'Atlantis',
      'crimea (occupied)',
      'SERBIA AND MONTENEGRO',
      'NETHERLANDS ANTILLES',
      'former Soviet Union',
      "CONGO, People's Republic of",
      'Republic of China',
      '141402',
      'Moscow',
    ]) {
      expect(countryCodeOf(value), value).toBeUndefined();
    }
  });

  it('answers hostile text with a code or nothing', () => {
    const random = mulberry32(0xc0de2a);
    const values = [
      '\0',
      '__proto__',
      'constructor',
      'hasOwnProperty',
      '&&&&',
      `R${'́'.repeat(50)}ussia`,
      ...Array.from({ length: 300 }, () => randomText(random, 40)),
    ];
    for (const value of values) {
      const code = countryCodeOf(value);
      if (code !== undefined) expect(code).toMatch(/^[A-Z]{2}$/);
    }
  });

  it('folds in time linear in the input, even a long run of combining marks', () => {
    // High-class marks then low-class ones: NFKD's canonical reordering of the run
    // is an insertion sort, so normalizing it before the marks are dropped is quadratic.
    const reversedMarks = (length: number) => `a${'́'.repeat(length / 2)}${'̖'.repeat(length / 2)}`;
    const cpuMs = (value: string): number => {
      const start = process.threadCpuUsage();
      countryCodeOf(value);
      const spent = process.threadCpuUsage(start);
      return Math.max((spent.user + spent.system) / 1000, 0.05);
    };
    cpuMs(reversedMarks(5_000));
    const ratio = cpuMs(reversedMarks(80_000)) / cpuMs(reversedMarks(5_000));
    expect(ratio).toBeLessThan(64);
  });
});

describe('isListedIn', () => {
  const listing = (
    source: SourceCode,
    payload: Partial<ListingWhereabouts['payload']> = {},
    program: string | null = null,
  ): ListingWhereabouts => ({
    source,
    program,
    payload: { addresses: [], features: [], identifiers: [], nationalities: [], ...payload },
  });
  const ending = (end: string) => ({ addresses: [{ full: `4 Lenina Str., Moscow, ${end}` }] });
  const registered = (value: string, type = 'Country of registration') => ({
    features: [
      { type: 'Entry into force', value: '2026-08-13' },
      { type, value },
    ],
  });

  it.each([
    ['an address', listing('uk', { addresses: [{ full: 'x' }, { full: 'y', country: 'Russia' }] })],
    ['an identifier', listing('un', { identifiers: [{ type: 'INN', value: '1', country: 'RU' }] })],
    ['a nationality', listing('eu', { nationalities: ['CHAD', 'RUSSIAN FEDERATION'] })],
    ['the program Canada prints', listing('ca', {}, 'Russia')],
    ['the end of an address in the regulation', listing('eu_833', ending('Russian Federation'))],
    ['the registration in the regulation', listing('eu_833', registered('Russian Federation'))],
    [
      'a place in it',
      listing('eu_833', registered('Skolkovo/Moscow, Russia', 'Place of registration')),
    ],
    ['one of two', listing('eu_833', registered('United Kingdom/Russia'))],
  ])('knows the country by %s', (_by, held) => {
    expect(isListedIn('RU', held)).toBe(true);
  });

  it.each(['III', 'V', 'VI', 'XII', 'XIII', 'XIV', 'XIX'])(
    'counts Annex %s, of Russian banks and state companies, as Russia’s',
    (annex) => {
      expect(isListedIn('RU', listing('eu_833', {}, `Annex ${annex}: restrictions`))).toBe(true);
    },
  );

  it.each([
    ['another country', listing('uk', { nationalities: ['Belarus'] })],
    ['none at all', listing('ofac_sdn')],
    ['none, as Canada prints for its terrorist entities', listing('ca_terror')],
    ['an address without its country', listing('ofac_sdn', ending('Russian Federation'))],
    ['a program that is no country', listing('ca', {}, 'Extremist Settler Violence')],
    ['the program of another list', listing('uk', {}, 'Russia')],
    ['the end of an address in the regulation that is a city', listing('eu_833', ending('Samara'))],
    ['one that is a building', listing('eu_833', ending('Russian Federation, Building 8'))],
    ['one that is another country', listing('eu_833', ending('Hong Kong'))],
    ['a registration elsewhere', listing('eu_833', registered('Mongolia'))],
    ['a registration on another list', listing('uk', registered('Russia'))],
    ['the annex of broadcasters', listing('eu_833', {}, 'Annex XV: broadcasting ban')],
    ['an annex of several countries', listing('eu_833', {}, 'Annex XLV: transaction ban')],
    ['an annex the server knows nothing of', listing('eu_833', {}, 'Annex LX')],
  ])('does not take it from %s', (_from, held) => {
    expect(isListedIn('RU', held)).toBe(false);
  });

  it('takes an entry of the regulation without an address for no other country’s company', () => {
    expect(isListedIn('LT', listing('eu_833', {}, 'Annex XIV: transaction ban'))).toBe(false);
    expect(isListedIn('MN', listing('eu_833', registered('Mongolia')))).toBe(true);
  });
});

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomText(random: () => number, length: number): string {
  const ranges = [
    [0x20, 0x7e],
    [0xc0, 0x24f],
    [0x300, 0x36f],
    [0x400, 0x4ff],
    [0x600, 0x6ff],
  ] as const;
  return Array.from({ length }, () => {
    const range = ranges[Math.floor(random() * ranges.length)] ?? ranges[0];
    return String.fromCodePoint(range[0] + Math.floor(random() * (range[1] - range[0] + 1)));
  }).join('');
}
