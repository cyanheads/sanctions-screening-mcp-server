/**
 * @fileoverview The identifier index as the service reads it: which stored
 * identifiers a lookup, a category listing, and the entity cross-reference reach
 * under each category's keys. The label table and the key rules themselves are
 * tabled in `identifier-matching.test`; these run over records as the lists
 * publish them, through the real store.
 * @module tests/services/identifier-index.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type CrossReferenceEntity,
  crossReferenceEntity,
} from '@/services/screening/cross-reference.js';
import type { IdentifierCategory } from '@/services/screening/identifier-matching.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import {
  type EntityType,
  type IdentifierRecord,
  type NormalizedDesignation,
  SOURCE_CODES,
  type SourceCode,
} from '@/services/screening/types.js';
import { freshService, type SeededService } from './_helpers.js';

let seeded: SeededService;
let svc: ScreeningService;

beforeEach(async () => {
  seeded = await freshService();
  svc = seeded.service;
});

afterEach(async () => {
  await seeded.cleanup();
});

function publishing(
  id: `${SourceCode}:${string}`,
  entityType: EntityType,
  primaryName: string,
  identifiers: IdentifierRecord[],
): NormalizedDesignation {
  const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
  return {
    id,
    source,
    sourceEntryId,
    entityType,
    primaryName,
    payload: { aliases: [], identifiers, addresses: [], datesOfBirth: [], nationalities: [] },
  };
}

/** The designations `value` reaches, each with the published values that matched. */
async function lookUp(value: string, type: IdentifierCategory | 'any' = 'any') {
  const hits = await svc.screenIdentifier({ value, type, sources: [...SOURCE_CODES] });
  return Object.fromEntries(
    hits.map((hit) => [
      `${hit.source}:${hit.sourceEntryId}`,
      hit.matchedIdentifiers.map((identifier) => identifier.value),
    ]),
  );
}

describe('a note a list prints on an identifier', () => {
  const PASSPORT: IdentifierRecord = { type: 'Passport', value: 'D0009871' };
  const EXPIRED = 'Expires on 27 January 2024.';
  const BOOKLET = 'Booklet A2310071.';

  /** Each designation the lookup reaches, with its matched identifiers whole. */
  async function matchedOf(value: string) {
    const hits = await svc.screenIdentifier({ value, type: 'any', sources: [...SOURCE_CODES] });
    return Object.fromEntries(
      hits.map((hit) => [`${hit.source}:${hit.sourceEntryId}`, hit.matchedIdentifiers]),
    );
  }

  it('comes back with the identifier that matched, and only with that one', async () => {
    await svc.ingestDesignations([
      publishing('uk:N-1', 'person', 'Alder Finch', [
        { ...PASSPORT, note: EXPIRED },
        { type: 'Passport', value: 'D0009872' },
      ]),
    ]);
    expect(await matchedOf('D0009871')).toEqual({ 'uk:N-1': [{ ...PASSPORT, note: EXPIRED }] });
    expect(await matchedOf('D0009872')).toEqual({
      'uk:N-1': [{ type: 'Passport', value: 'D0009872' }],
    });
  });

  it('never decides which designation matches, or under which category', async () => {
    await svc.ingestDesignations([
      publishing('uk:N-2', 'person', 'Birch Heron', [
        { ...PASSPORT, note: 'Previous passport A2310071.' },
      ]),
    ]);
    expect(await matchedOf('A2310071')).toEqual({});
    expect(await lookUp('D0009871', 'passport')).toEqual({ 'uk:N-2': ['D0009871'] });
    expect(await lookUp('D0009871', 'national_id')).toEqual({});
  });

  it('makes one number with two notes two identifiers', async () => {
    const noted: IdentifierRecord[] = [
      { ...PASSPORT, note: EXPIRED },
      { ...PASSPORT, note: BOOKLET },
    ];
    await svc.ingestDesignations([publishing('uk:N-3', 'person', 'Cedar Wren', noted)]);
    expect(await matchedOf('D0009871')).toEqual({ 'uk:N-3': noted });
  });

  it("survives the merge of an OFAC party's two records, an equal one listed once", async () => {
    const noted: IdentifierRecord = { ...PASSPORT, note: 'Expired' };
    await svc.ingestDesignations([
      publishing('ofac_sdn:N-4', 'person', 'Dogwood Lark', [noted]),
      publishing('ofac_consolidated:N-4', 'person', 'Dogwood Lark', [noted, PASSPORT]),
    ]);
    expect(await matchedOf('D0009871')).toEqual({ 'ofac_sdn:N-4': [noted, PASSPORT] });
  });
});

describe('document issue and expiration dates in the identifier index (#194)', () => {
  const dated: IdentifierRecord = {
    type: 'Passport',
    value: 'DT990011',
    country: 'France',
    issueDate: '2012-07-31',
    issueDateCirca: true,
    validFrom: '2022-07-30',
    expirationDate: '2025-07-31',
    expirationDateCirca: true,
    validity: 'knownExpired',
    note: 'Renewed',
  };
  const regA: IdentifierRecord = {
    type: 'Registration Number',
    value: '1027802718437',
    country: 'RUSSIAN FEDERATION',
    issueDate: '2002-09-20',
  };
  const regB: IdentifierRecord = {
    type: 'Registration Number',
    value: '1027802718437',
    country: 'RUSSIAN FEDERATION',
    issueDate: '2001-11-01',
  };
  const undated: IdentifierRecord = { type: 'Passport', value: 'DT990022' };

  it('round-trips every date field through lookup, listing, and cross-reference while omitting them on undated rows', async () => {
    await svc.ingestDesignations([
      publishing('eu:174984', 'organization', 'Dated Entity', [regA, regB]),
      publishing('ofac_sdn:D-1', 'person', 'Dated Holder', [dated, undated]),
    ]);
    const hits = await svc.screenIdentifier({
      value: 'DT990011',
      type: 'passport',
      sources: ['ofac_sdn'],
    });
    expect(hits.map((h) => h.matchedIdentifiers)).toEqual([[dated]]);

    const plainHits = await svc.screenIdentifier({
      value: 'DT990022',
      type: 'passport',
      sources: ['ofac_sdn'],
    });
    expect(plainHits[0]?.matchedIdentifiers).toEqual([undated]);
    expect(Object.keys(plainHits[0]?.matchedIdentifiers[0] ?? {})).toEqual(['type', 'value']);

    const euHits = await svc.screenIdentifier({
      value: '1027802718437',
      type: 'any',
      sources: ['eu'],
    });
    expect(euHits[0]?.matchedIdentifiers).toEqual([regA, regB]);

    const listing = await svc.listDesignations({
      sources: ['ofac_sdn'],
      identifierType: 'passport',
      includeIdentifiers: true,
      limit: 10,
    });
    expect(listing.designations[0]?.matchingIdentifierCount).toBe(2);
    expect(listing.designations[0]?.matchingIdentifiers).toEqual([dated, undated]);

    const entity: CrossReferenceEntity = {
      lei: '253400DATEDENTITY000',
      legalName: 'Unlisted Entity',
      alternateNames: [],
      jurisdiction: 'RU',
      registrationAuthorityEntityId: '1027802718437',
    };
    const xref = await crossReferenceEntity(svc, entity, 10, createMockContext());
    expect(xref.hits.map((h) => h.matchedIdentifiers)).toEqual([[regA, regB]]);
  });

  it("keeps same-number identifiers with different dates distinct across an OFAC party's two records", async () => {
    const first: IdentifierRecord = {
      type: 'Passport',
      value: 'OFAC-D1',
      issueDate: '1997-10-17',
    };
    const second: IdentifierRecord = {
      type: 'Passport',
      value: 'OFAC-D1',
      issueDate: '2002-05-01',
    };
    await svc.ingestDesignations([
      publishing('ofac_sdn:D-2', 'person', 'Split Dates', [first]),
      publishing('ofac_consolidated:D-2', 'person', 'Split Dates', [first, second]),
    ]);
    const hits = await svc.screenIdentifier({
      value: 'OFAC-D1',
      type: 'passport',
      sources: ['ofac_sdn', 'ofac_consolidated'],
    });
    expect(hits.map((h) => h.matchedIdentifiers)).toEqual([[first, second]]);
    const listing = await svc.listDesignations({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      identifierType: 'passport',
      includeIdentifiers: true,
      limit: 10,
    });
    expect(listing.designations[0]?.matchingIdentifierCount).toBe(2);
    expect(listing.designations[0]?.matchingIdentifiers).toEqual([first, second]);
  });
});

describe('personal identity numbers under local labels', () => {
  /** Two Turkish companies and a Romanian one hold their company number under a personal-ID label. */
  const ROMANIAN = publishing('ofac_sdn:54874', 'organization', 'NEST WISE TRADING S.R.L.', [
    { type: 'Registration Number', value: 'J13/1574/2023', country: 'Romania' },
    { type: 'C.U.I.', value: '46944830', country: 'Romania' },
  ]);
  const EDISA = publishing('ofac_sdn:54324', 'organization', 'Edisa Dis Ticaret Limited Sirketi', [
    { type: 'Registration Number', value: '175445-5', country: 'Turkey' },
    { type: 'Turkish Identification Number', value: '0324082587500001', country: 'Turkey' },
  ]);
  const SELFPLAST = publishing(
    'ofac_sdn:58404',
    'organization',
    'SELFPLAST PLASTIK AMBALAJ SANAYI DIS TICARET LIMITED SIRKETI',
    [
      { type: 'Business Registration Number', value: '799134-0', country: 'Turkey' },
      { type: 'Turkish Identification Number', value: '0760047003100019', country: 'Turkey' },
    ],
  );

  beforeEach(async () => {
    await svc.ingestDesignations([
      publishing('ofac_sdn:P-1', 'person', 'Marisol Quintal Abreu', [
        { type: 'Cedula No.', value: '6095803', country: 'Colombia' },
      ]),
      publishing('eu:P-2', 'person', 'Dorian Whitlock', [
        { type: 'Social Security Number', value: '548-91-5411', country: 'UNITED STATES' },
      ]),
      publishing('ofac_sdn:P-3', 'person', 'Ines Quintal Abreu', [
        { type: 'R.F.C.', value: 'QUAI-821122-H87', country: 'Mexico' },
      ]),
      ROMANIAN,
      EDISA,
      SELFPLAST,
    ]);
  });

  it('finds the number under national_id as well as any', async () => {
    const holder = { 'ofac_sdn:P-1': ['6095803'] };
    expect(await lookUp('6095803')).toEqual(holder);
    expect(await lookUp('6095803', 'national_id')).toEqual(holder);
    expect(await lookUp('548915411', 'national_id')).toEqual({ 'eu:P-2': ['548-91-5411'] });
  });

  it('leaves a tax number out of national_id, and in any', async () => {
    expect(await lookUp('QUAI821122H87', 'national_id')).toEqual({});
    expect(await lookUp('QUAI821122H87')).toEqual({ 'ofac_sdn:P-3': ['QUAI-821122-H87'] });
  });

  it('lists every holder under identifierType national_id', async () => {
    const listed = await svc.listDesignations({
      sources: [...SOURCE_CODES],
      identifierType: 'national_id',
      limit: 50,
    });
    expect(
      listed.designations.map((d) => [`${d.source}:${d.sourceEntryId}`, d.matchingIdentifierCount]),
    ).toEqual([
      ['ofac_sdn:54324', 1],
      ['ofac_sdn:54874', 1],
      ['ofac_sdn:58404', 1],
      ['ofac_sdn:P-1', 1],
      ['eu:P-2', 1],
    ]);
  });

  it.each([
    ['46944830', 'RO', ROMANIAN],
    ['0324082587500001', 'TR', EDISA],
    ['0760047003100019', 'TR', SELFPLAST],
  ])(
    'does not reach company number %s as a GLEIF registration number, which reads non-document labels alone',
    async (value, jurisdiction, holder) => {
      const crossReference = (entityId: string) => {
        const entity: CrossReferenceEntity = {
          lei: '5493001KJTIIGC8Y1R12',
          legalName: 'Quorvale Unlisted Holding',
          alternateNames: [],
          jurisdiction,
          registrationAuthorityEntityId: entityId,
        };
        return crossReferenceEntity(svc, entity, 25, createMockContext());
      };
      expect((await crossReference(value)).hits).toEqual([]);
      // The lookup by value still finds the company, and so does its own registration number.
      expect(await lookUp(value)).toEqual({ [holder.id]: [value] });
      const own = holder.payload.identifiers[0]?.value ?? '';
      expect((await crossReference(own)).hits.map((hit) => hit.sourceEntryId)).toEqual([
        holder.sourceEntryId,
      ]);
    },
  );
});

describe('an OFAC party on both lists', () => {
  it('keeps every identifier either record publishes, one listed by both once, a marked and an unmarked one apart', async () => {
    const passport = { type: 'Passport', value: 'K7700112', country: 'Mexico' };
    const taxId = { type: 'Tax ID No.', value: 'K-7700112', country: 'Mexico' };
    const marked = { ...passport, validity: 'Fraudulent' };
    await svc.ingestDesignations([
      publishing('ofac_sdn:BOTH-1', 'person', 'Two List Holder', [passport]),
      publishing('ofac_consolidated:BOTH-1', 'person', 'Two List Holder', [
        passport,
        marked,
        taxId,
      ]),
    ]);
    const hits = await svc.screenIdentifier({
      value: 'K7700112',
      type: 'any',
      sources: [...SOURCE_CODES],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      source: 'ofac_sdn',
      sources: ['ofac_sdn', 'ofac_consolidated'],
    });
    expect(hits[0]?.matchedIdentifiers).toEqual([passport, marked, taxId]);
  });
});

describe('a label or separator around the number', () => {
  const PASSPORT = 'Passport';
  const REGISTRATION = 'Business Registration Number';

  beforeEach(async () => {
    await svc.ingestDesignations([
      publishing('ofac_sdn:46610', 'vessel', 'NS Champion', [
        { type: 'Vessel Registration Identification', value: 'IMO 9299719' },
      ]),
      publishing('uk:RUS2659', 'vessel', 'OTLA', [{ type: 'IMO Number', value: 'IMO9299719' }]),
      // The same seven digits as another kind of number.
      publishing('eu:IMO-TWIN', 'organization', 'Seven Digit Holding', [
        { type: 'Registration Number', value: '9299719' },
      ]),
      publishing('ofac_sdn:16085', 'organization', 'DAEDONG CREDIT BANK', [
        { type: 'SWIFT/BIC', value: 'DCBKKPPY' },
      ]),
      publishing('eu:107842', 'organization', 'Taedong Credit Bank', [
        { type: 'SWIFT BIC', value: 'DCBK KPPY' },
      ]),
      publishing('ofac_sdn:27307', 'organization', 'LAZARUS GROUP', [
        {
          type: 'Digital Currency Address - ETH',
          value: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96',
        },
        {
          type: 'Digital Currency Address - BCH',
          value: 'qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq',
        },
        {
          type: 'Digital Currency Address - XBT',
          value: '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL',
        },
      ]),
      publishing('uk:RUS3815', 'person', 'Maksim Vladimirovich FILCHENKOV', [
        { type: 'National Identifier', value: 'INN: 673007530451' },
      ]),
      publishing('uk:RUS0232', 'organization', 'Bank Rossiya', [
        { type: REGISTRATION, value: 'License number: 328' },
        { type: REGISTRATION, value: 'INN: 7831000122' },
        { type: REGISTRATION, value: 'OGRN: 1027800000084' },
      ]),
      publishing('ofac_sdn:16681', 'organization', 'BANK ROSSIYA', [
        { type: 'Tax ID No.', value: '7831000122', country: 'Russia' },
        { type: 'Registration ID', value: '1027800000084', country: 'Russia' },
      ]),
      publishing('eu:135338', 'organization', 'Bank Rossiya', [
        { type: 'National Fiscal Code', value: '7831000122' },
      ]),
      publishing('uk:RUS1709', 'organization', 'JSC PLANT UNIVERSALMASH', [
        { type: REGISTRATION, value: 'TIN - 7805060220' },
      ]),
      publishing('eu:154720', 'organization', 'Plant Universalmash', [
        { type: 'National Fiscal Code', value: '7805060220', country: 'RUSSIAN FEDERATION' },
      ]),
      publishing('un:2786469', 'person', 'ALY SOLIMAN MASSOUD ABDUL SAYED', [
        { type: PASSPORT, value: 'Libyan Passport No. 96/184442', country: 'Libya' },
      ]),
      publishing('uk:AQD0135', 'person', 'Aly Soliman Massoud ABDUL SAYED', [
        { type: PASSPORT, value: '96/184442' },
      ]),
      publishing('un:690757', 'person', 'AISHA MUAMMAR MUHAMMED ABU MINYAR QADHAFI', [
        { type: PASSPORT, value: 'Libya 428720' },
      ]),
      publishing('ofac_sdn:11275', 'person', 'PO Kong', [
        { type: 'National ID No.', value: 'K357514(4)', country: 'Hong Kong' },
      ]),
      publishing('uk:RUS3148', 'organization', 'Aeza Group LLC', [
        { type: REGISTRATION, value: '7813654490 - TIN' },
        { type: REGISTRATION, value: '1217800095248 - OGRN' },
      ]),
      publishing('uk:RUS3080', 'organization', 'JSC BBR Bank', [
        { type: REGISTRATION, value: 'SWIFT CODE: BADJRUMM' },
        { type: REGISTRATION, value: 'TIN: 3900001002' },
      ]),
      publishing('uk:RUS3620', 'organization', 'EVROFINANCE MOSNARBANK', [
        { type: REGISTRATION, value: 'BIC 044525204' },
      ]),
      publishing('uk:RUS3703', 'organization', 'Shipmanagement Private Limited', [
        { type: REGISTRATION, value: '0427410 (IMO Company Number)' },
      ]),
      publishing('uk:RUS1501', 'person', 'Aelita Leonidovna MAMAKOVA', [
        { type: 'National Identifier', value: 'OGRNIP: 321547600026521' },
        { type: 'National Identifier', value: 'TIN: 041104686952' },
      ]),
      publishing('uk:RUS2423', 'organization', 'Bundled Fields LLC', [
        { type: REGISTRATION, value: 'INN: 7719898900 \nOGRN: 5147746464234' },
        { type: 'Phone Number', value: 'Fax +7 (495) 967-8133' },
        { type: 'Website', value: 'https://bundled.example/7719898900' },
      ]),
    ]);
  });

  const VESSEL = { 'ofac_sdn:46610': ['IMO 9299719'], 'uk:RUS2659': ['IMO9299719'] };
  const BANK = { 'ofac_sdn:16085': ['DCBKKPPY'], 'eu:107842': ['DCBK KPPY'] };
  const ETH = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96';
  const ROSSIYA = {
    'ofac_sdn:16681': ['7831000122'],
    'eu:135338': ['7831000122'],
    'uk:RUS0232': ['INN: 7831000122'],
  };

  it.each([
    'IMO 9299719',
    'imo-9299719',
    'IMO: 9299719',
    'IMO#9299719',
    'IMO No. 9299719',
    'IMO number 9299719',
    'IMO–9299719',
  ])(
    'finds the vessels from %j, and never the company number of the same digits',
    async (value) => {
      expect(await lookUp(value)).toEqual(VESSEL);
      expect(await lookUp(value, 'imo')).toEqual(VESSEL);
    },
  );

  it('finds every holder of the bare digits', async () => {
    expect(await lookUp('9299719')).toEqual({ ...VESSEL, 'eu:IMO-TWIN': ['9299719'] });
  });

  it.each([
    'DCBKKPPY',
    'BIC DCBKKPPY',
    'BIC: DCBKKPPY',
    'SWIFT code DCBKKPPYXXX',
    'SWIFT/BIC: DCBK KPPY',
  ])('finds the banks from %j', async (value) => {
    expect(await lookUp(value)).toEqual(BANK);
    expect(await lookUp(value, 'swift_bic')).toEqual(BANK);
  });

  it.each([
    [ETH, ETH],
    [`ethereum:${ETH}`, ETH],
    [`ETH ${ETH.toLowerCase()}`, ETH],
    [
      'bitcoincash:qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq',
      'qpf2cphc5dkuclkqur7lhj2yuqq9pk3hmukle77vhq',
    ],
    ['bitcoin:12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL', '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL'],
  ])('finds the wallet from %j', async (value, published) => {
    expect(await lookUp(value)).toEqual({ 'ofac_sdn:27307': [published] });
    expect(await lookUp(value, 'digital_currency_address')).toEqual({
      'ofac_sdn:27307': [published],
    });
  });

  it('keeps a base58 wallet case-sensitive behind its scheme', async () => {
    expect(await lookUp('bitcoin:12ankp2idkuhede2yfpdd4dfgenrutkupl')).toEqual({});
  });

  it.each([
    '7831000122',
    'INN: 7831000122',
    'INN 7831000122',
    'TIN - 7831000122',
    'ИНН 7831000122',
  ])(
    'finds every list that publishes the number from %j, whoever printed a label',
    async (value) => {
      expect(await lookUp(value)).toEqual(ROSSIYA);
    },
  );

  it.each([
    ['673007530451', { 'uk:RUS3815': ['INN: 673007530451'] }],
    ['7805060220', { 'eu:154720': ['7805060220'], 'uk:RUS1709': ['TIN - 7805060220'] }],
    ['96/184442', { 'uk:AQD0135': ['96/184442'], 'un:2786469': ['Libyan Passport No. 96/184442'] }],
    [
      'Passport No. 96184442',
      { 'uk:AQD0135': ['96/184442'], 'un:2786469': ['Libyan Passport No. 96/184442'] },
    ],
    ['428720', { 'un:690757': ['Libya 428720'] }],
    ['K3575144', { 'ofac_sdn:11275': ['K357514(4)'] }],
    ['1217800095248', { 'uk:RUS3148': ['1217800095248 - OGRN'] }],
    ['OGRN 1217800095248', { 'uk:RUS3148': ['1217800095248 - OGRN'] }],
    ['044525204', { 'uk:RUS3620': ['BIC 044525204'] }],
  ])('finds the labelled value from %j', async (value, expected) => {
    expect(await lookUp(value)).toEqual(expected);
  });

  it('still finds a labelled value from the whole text, listed once', async () => {
    expect(await lookUp('Libyan Passport No. 96/184442', 'passport')).toEqual({
      'uk:AQD0135': ['96/184442'],
      'un:2786469': ['Libyan Passport No. 96/184442'],
    });
    expect(await lookUp('INN: 673007530451', 'national_id')).toEqual({
      'uk:RUS3815': ['INN: 673007530451'],
    });
  });

  it('files a value whose own label names a category under that category', async () => {
    const code = { 'uk:RUS3080': ['SWIFT CODE: BADJRUMM'] };
    expect(await lookUp('BADJRUMM')).toEqual(code);
    expect(await lookUp('BADJRUMMXXX', 'swift_bic')).toEqual(code);
    expect(await lookUp('SWIFT code: BADJRUMM')).toEqual(code);
    // Another bank's labelled code shares only the label.
    expect(await lookUp('SWIFT code: ABCDRUMM')).toEqual({});
    expect(await lookUp('0427410', 'imo')).toEqual({
      'uk:RUS3703': ['0427410 (IMO Company Number)'],
    });
    // A bank number under a BIC label is no SWIFT/BIC code.
    expect(await lookUp('044525204', 'swift_bic')).toEqual({});
  });

  it('searches a labelled number under the named type alone, whatever the label names', async () => {
    expect(await lookUp('Passport No. 96/184442', 'national_id')).toEqual({});
    expect(await lookUp('IMO: 9299719', 'passport')).toEqual({});
    expect(await lookUp('INN: 9299719', 'imo')).toEqual(VESSEL);
  });

  it.each(['7719898900', '5147746464234', 'INN: 7719898900', '+7 (495) 967-8133', '74959678133'])(
    'does not match %j inside a bundled, phone, or website value',
    async (value) => {
      expect(await lookUp(value)).toEqual({});
    },
  );

  it('counts a labelled identifier once per designation', async () => {
    const { designations } = await svc.listDesignations({
      sources: ['uk'],
      identifierType: 'national_id',
      limit: 50,
    });
    expect(designations.map((d) => [d.sourceEntryId, d.matchingIdentifierCount])).toEqual([
      ['RUS1501', 2],
      ['RUS3815', 1],
    ]);
  });

  it('reads both key columns through their indexes, never the category index', async () => {
    const handle = await svc.designations.raw();
    const plans: string[] = [];
    const prepare = handle.prepare.bind(handle);
    handle.prepare = ((sql: string) => {
      if (sql.includes('number_key')) {
        const holes = sql.split('?').length - 1;
        plans.push(
          ...prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...Array.from({ length: holes }, () => 'X'))
            .map((row) => row.detail),
        );
      }
      return prepare(sql);
    }) as typeof handle.prepare;
    try {
      await lookUp('INN: 7831000122');
    } finally {
      handle.prepare = prepare as typeof handle.prepare;
    }
    const plan = plans.join('\n');
    expect(plan).toContain('idx_identifier_key');
    expect(plan).toContain('idx_identifier_number_key');
    expect(plan).not.toContain('idx_identifier_category');
    expect(plan).not.toMatch(/SCAN (?:i|designation_identifier|d)\b/);
  });
});
