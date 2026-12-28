/**
 * @fileoverview Small synthetic fixture mirror — a handful of designations (one
 * per source, with aliases and transliteration-class variants), an entry OFAC has
 * removed, plus a couple of GLEIF entities, an ownership relationship, and an entity
 * that files reporting exceptions instead of naming its parents. Lets `bun run test` exercise the
 * matching engine, the tools, and ownership tracing WITHOUT downloading the real
 * multi-source corpus (which loads out-of-band via `mirror init`). The names
 * here are invented for testing — they are NOT real sanctions designations.
 * @module services/screening/fixtures
 */

import type {
  NormalizedDesignation,
  NormalizedLeiEntity,
  NormalizedLeiRelationship,
  NormalizedReportingException,
  OfacChangeFile,
} from '@/services/screening/types.js';

/** Invented designations spanning all five sources, with aliases for fuzzy tests. */
export const FIXTURE_DESIGNATIONS: NormalizedDesignation[] = [
  {
    id: 'ofac_sdn:FX-1001',
    source: 'ofac_sdn',
    sourceEntryId: 'FX-1001',
    entityType: 'person',
    primaryName: 'Ivan Testovich Volkov',
    program: 'TEST-PROGRAM',
    designationDate: '2021-03-15',
    payload: {
      // 'Volkov' / 'Wolkow' is a transliteration-class pair for the phonetic test.
      aliases: [
        { name: 'Ivan Wolkow', nameType: 'aka' },
        { name: 'I. T. Volkov', nameType: 'aka' },
        { name: 'Vanya Volkov', nameType: 'low-quality-aka' },
      ],
      identifiers: [
        { type: 'Passport', value: 'X1234567', country: 'Testland' },
        // Feature-backed identifiers: the currency code rides in the type, and
        // the address keeps its case — case-significant for this base58 address,
        // case-insensitive for the mixed-case hex one.
        { type: 'Digital Currency Address - XBT', value: '1TestFixtureAddrNotReaL9xYz' },
        {
          type: 'Digital Currency Address - ETH',
          value: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
        },
      ],
      addresses: [{ full: '1 Test Street, Testograd, Testland', country: 'Testland' }],
      datesOfBirth: [{ date: '1970-01-01', place: 'Testograd' }],
      nationalities: ['Testland'],
      remarks: 'Synthetic test designation — not a real person.',
    },
  },
  {
    id: 'ofac_consolidated:FX-2002',
    source: 'ofac_consolidated',
    sourceEntryId: 'FX-2002',
    entityType: 'organization',
    primaryName: 'Fictional Trading Company LLC',
    program: 'TEST-CONS',
    designationDate: '2022-06-01',
    payload: {
      aliases: [
        { name: 'Fictional Trading Co', nameType: 'aka' },
        { name: 'FTC LLC', nameType: 'aka' },
      ],
      identifiers: [{ type: 'SWIFT/BIC', value: 'FTCOTL2X' }],
      addresses: [{ full: '99 Commerce Way, Testopolis', country: 'Testland' }],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'eu:FX-3003',
    source: 'eu',
    sourceEntryId: 'FX-3003',
    entityType: 'person',
    primaryName: 'Katarina Beispiel',
    program: 'EU-TEST-REGIME',
    designationDate: '2023-02-20',
    referenceNumber: 'EU.3003.30',
    // Shared with eu:FX-9009, as the EU publishes KPi.045 on two designations: a
    // lookup by it is ambiguous.
    unReferenceNumber: 'QDi.939',
    payload: {
      aliases: [{ name: 'Katarina Example', nameType: 'aka' }],
      identifiers: [],
      addresses: [],
      datesOfBirth: [{ date: '1985-05-05' }],
      nationalities: ['Beispielland'],
    },
  },
  {
    id: 'uk:FX-4004',
    source: 'uk',
    sourceEntryId: 'FX-4004',
    entityType: 'vessel',
    primaryName: 'MV Phantom Voyager',
    program: 'UK-TEST-SHIPPING',
    designationDate: '2024-09-10',
    payload: {
      aliases: [{ name: 'Phantom Voyager', nameType: 'aka' }],
      identifiers: [{ type: 'IMO Number', value: '1234567' }],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
      // Ship details describe the vessel; only its IMO number identifies it.
      features: [
        { type: 'CurrentBelievedFlagOfShip', value: 'Testland' },
        { type: 'TypeOfShip', value: 'Bulk Carrier' },
      ],
    },
  },
  {
    // Transliteration-class case: published as "Mohammed", queryable as
    // "Muhammad" — the two share a Double-Metaphone key (MHMT), which is how the
    // phonetic fallback catches a romanization the strict/JW paths would miss.
    id: 'un:FX-6006',
    source: 'un',
    sourceEntryId: 'FX-6006',
    entityType: 'person',
    primaryName: 'Mohammed Al-Testi',
    program: 'UN-TEST-1267',
    designationDate: '2019-04-12',
    referenceNumber: 'QDi.606',
    payload: {
      aliases: [{ name: 'Mohammed Testi', nameType: 'aka' }],
      identifiers: [],
      addresses: [],
      // A day, and a year the source flags approximate.
      datesOfBirth: [{ date: '1975-07-07' }, { date: '1974', circa: true }],
      nationalities: ['Testland'],
    },
  },
  {
    // Phonetic-only transliteration case for the minScore-floor regression:
    // the query "Katharina Petrov" shares this entry's whole Double-Metaphone
    // column ("K0RN PTRF") but no exact token, so its best score (~0.78) sits
    // below the default fuzzy floor. It is seeded into the candidate pool by the
    // phonetic key, then admitted ONLY when it clears `minScore` — before the
    // floor was enforced uniformly, the phonetic bypass surfaced it regardless.
    id: 'un:FX-7007',
    source: 'un',
    sourceEntryId: 'FX-7007',
    entityType: 'person',
    primaryName: 'Catherine Pyotrov',
    program: 'UN-TEST-1267',
    designationDate: '2018-08-08',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [{ date: '1980-03-03' }],
      nationalities: ['Testland'],
      remarks: 'Synthetic transliteration-class test entry — not a real person.',
    },
  },
  {
    id: 'un:FX-5005',
    source: 'un',
    sourceEntryId: 'FX-5005',
    entityType: 'organization',
    primaryName: 'Imaginary Front Organisation',
    program: 'UN-TEST-1267',
    designationDate: '2020-11-30',
    payload: {
      aliases: [
        { name: 'Imaginary Front Org', nameType: 'aka' },
        { name: 'IFO', nameType: 'low-quality-aka' },
      ],
      identifiers: [],
      addresses: [{ full: 'PO Box 1, Nowhere City' }],
      datesOfBirth: [],
      nationalities: [],
      remarks: 'Synthetic UN test entry.',
    },
  },
  {
    // Single-token false-positive guard (issue #4). A SHORT low-quality-aka whose
    // folded form ("noni") a longer, unrelated query token scores near — JW of
    // "nonexistent" vs "noni" is 0.8515, above the 0.85 fuzzy floor. Mirrors the
    // live OFAC low-quality-aka "Noni". The regression: a multi-token nonsense
    // query ("Zzqxwv Nonexistent Qqpzm") must NOT admit this entry on that one
    // token pair — only 1 of 3 query tokens is explained (coverage 1/3), below the
    // half-of-query admission gate — even though the pair itself clears the floor.
    id: 'ofac_sdn:FX-8008',
    source: 'ofac_sdn',
    sourceEntryId: 'FX-8008',
    entityType: 'person',
    primaryName: 'Mateo Restrepo Cardoza',
    program: 'TEST-PROGRAM',
    designationDate: '2021-11-05',
    payload: {
      aliases: [{ name: 'Noni', nameType: 'low-quality-aka' }],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
      remarks: 'Synthetic single-token false-positive test entry — not a real person.',
    },
  },
  {
    // Whole-string prefix-inflation guard (issue #8). A SHORT single-token
    // low-quality-aka ("Ferdinand") that is a bare prefix of a longer, unrelated
    // multi-token query. Jaro-Winkler's shared-prefix boost inflates the
    // whole-string similarity of "ferdinand aquino delgado" vs "ferdinand" to
    // 0.875 — above the 0.85 floor — even though token coverage is 1/3 and the
    // strings' length ratio is only 0.375. Mirrors the live OFAC first-name
    // low-quality-aka pattern (a bare "Nicolas" alias). The regression: such a
    // query must NOT admit this entry on the inflated whole-string score alone;
    // the length-ratio guard on the whole-string arm blocks it (0.375 < 0.5),
    // while the token arm rejects it for coverage 1/3. The primary name shares no
    // whole-string or ≥half-coverage support with the query, so the entry is
    // absent entirely.
    id: 'eu:FX-9009',
    source: 'eu',
    sourceEntryId: 'FX-9009',
    entityType: 'person',
    primaryName: 'Aurelio Ferdinand Castellanos',
    program: 'EU-TEST-REGIME',
    designationDate: '2023-07-19',
    unReferenceNumber: 'QDi.939',
    payload: {
      aliases: [{ name: 'Ferdinand', nameType: 'low-quality-aka' }],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
      remarks: 'Synthetic whole-string prefix-inflation test entry — not a real person.',
    },
  },
  {
    // Spacing/concatenation recall the whole-string arm exists for (issue #8). The
    // folded name "van der berg shipping" queried as its space-stripped
    // concatenation "vanderbergshipping" scores 0.9667 whole-string but only 0.806
    // on the best token pair (no candidate token clears the floor against the
    // single concatenated query token), so the TOKEN arm cannot admit it — only the
    // whole-string arm can. The two strings keep near-equal length (ratio 0.857 ≥
    // 0.5), so the issue #8 length guard preserves this recall: a concatenated form
    // of a real multi-word name still admits.
    id: 'uk:FX-1010',
    source: 'uk',
    sourceEntryId: 'FX-1010',
    entityType: 'organization',
    primaryName: 'Van Der Berg Shipping',
    program: 'UK-TEST-SHIPPING',
    designationDate: '2024-04-02',
    // The UN listing this UK designation implements, carried by it alone.
    unReferenceNumber: 'QDe.110',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
      remarks: 'Synthetic spacing/concatenation recall test entry — not a real organization.',
    },
  },
];

/**
 * One invented change file, holding one invented entry removed from the SDN List, so
 * a seeded mirror reads as one that has loaded OFAC's removals. The archive numbers
 * no publication 2, and the date is early enough that a real load into the same
 * mirror still lists the archive from its first year.
 */
export const FIXTURE_CHANGE_FILES: OfacChangeFile[] = [
  {
    publicationId: 2,
    publishedDate: '2023-03-21',
    rejected: 0,
    removedFromOneList: 0,
    removals: [
      {
        id: 'ofac_sdn:FX-1101',
        source: 'ofac_sdn',
        sourceEntryId: 'FX-1101',
        entityType: 'organization',
        primaryName: 'Delisted Mixer Protocol',
        program: 'TEST-CYBER, TEST-PROGRAM',
        designationDate: '2022-08-08',
        removalDate: '2023-03-21',
        aliases: [{ name: 'DMP Exchange', nameType: 'aka' }],
        identifiers: [
          {
            type: 'Digital Currency Address - ETH',
            value: '0xFeDcBa9876543210fEdCbA9876543210FeDcBa98',
          },
          { type: 'Registration Number', value: 'TEST-DMP-1', country: 'Testland' },
        ],
      },
    ],
  },
];

/**
 * Invented GLEIF entities for resolution + tracing: a parent and a subsidiary; a
 * nominee company that reports no parent relationship, only exceptions, and a
 * retired, inactive sibling of it that names it as its successor; and an entity
 * whose Cyrillic legal name no Latin query reaches, found only through its
 * previous legal name and transliteration. Each carries its entity status.
 */
export const FIXTURE_LEI_ENTITIES: NormalizedLeiEntity[] = [
  {
    lei: '5493001KJTIIGC8Y1R12',
    legalName: 'Fictional Trading Company LLC',
    otherNames: ['Fictional Trading Co'],
    alternateNames: [{ name: 'Fictional Trading Co', type: 'PREVIOUS_LEGAL_NAME' }],
    jurisdiction: 'US',
    status: 'ISSUED',
    entityStatus: 'ACTIVE',
    legalAddress: '99 Commerce Way, Testopolis, US',
    headquartersAddress: '99 Commerce Way, Testopolis, US',
    registrationAuthorityId: 'RA000665',
    registrationAuthorityEntityId: 'TEST-REG-1',
    lastUpdate: '2026-01-15T10:00:00Z',
  },
  {
    lei: '529900T8BM49AURSDO55',
    legalName: 'Testland Holdings PLC',
    otherNames: ['Testland Holdings'],
    alternateNames: [{ name: 'Testland Holdings', type: 'TRADING_OR_OPERATING_NAME' }],
    jurisdiction: 'GB',
    status: 'ISSUED',
    entityStatus: 'ACTIVE',
    legalAddress: '1 Holding Square, London, GB',
    headquartersAddress: '1 Holding Square, London, GB',
    registrationAuthorityId: 'RA000585',
    registrationAuthorityEntityId: 'TEST-REG-2',
    lastUpdate: '2026-01-10T10:00:00Z',
  },
  {
    lei: '254900SPRNGTRUST0028',
    legalName: 'Qorvath Nominee Services Ltd',
    otherNames: [],
    jurisdiction: 'NG',
    status: 'LAPSED',
    entityStatus: 'ACTIVE',
    lastUpdate: '2026-02-01T10:00:00Z',
  },
  {
    lei: '254900SPRNGRETIRD042',
    legalName: 'Qorvath Nominee Services Holdings Ltd',
    otherNames: [],
    jurisdiction: 'NG',
    status: 'RETIRED',
    entityStatus: 'INACTIVE',
    successors: [{ lei: '254900SPRNGTRUST0028' }],
    lastUpdate: '2026-02-01T10:00:00Z',
  },
  {
    lei: '253400ZORNEFTPAO0042',
    legalName: 'Публичное акционерное общество "Нефтяная компания "Зорнефть"',
    otherNames: ['Zorneft Oil Company'],
    alternateNames: [
      { name: 'Zorneft Oil Company', type: 'PREVIOUS_LEGAL_NAME' },
      { name: 'PAO NK ZORNEFT', type: 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME' },
    ],
    jurisdiction: 'RU',
    status: 'ISSUED',
    entityStatus: 'ACTIVE',
    lastUpdate: '2026-02-01T10:00:00Z',
  },
];

/** Testland Holdings PLC ultimately consolidates Fictional Trading Company LLC. */
export const FIXTURE_LEI_RELATIONSHIPS: NormalizedLeiRelationship[] = [
  {
    childLei: '5493001KJTIIGC8Y1R12',
    parentLei: '529900T8BM49AURSDO55',
    relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
    relationshipStatus: 'ACTIVE',
    relationshipPeriod: '2020-01-01',
  },
];

/**
 * Qorvath Nominee Services Ltd publishes no parent relationship: it files a
 * reporting exception at both levels instead, so a trace reads its parents as
 * exceptions with these reasons rather than as absent.
 */
export const FIXTURE_REPORTING_EXCEPTIONS: NormalizedReportingException[] = [
  {
    lei: '254900SPRNGTRUST0028',
    category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
    reasons: ['NATURAL_PERSONS'],
  },
  {
    lei: '254900SPRNGTRUST0028',
    category: 'ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT',
    reasons: ['NATURAL_PERSONS', 'NO_KNOWN_PERSON'],
  },
];
