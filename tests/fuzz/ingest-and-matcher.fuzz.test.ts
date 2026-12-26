/**
 * @fileoverview Deterministic fuzz coverage for XML ingest and fuzzy matching.
 * Exercises hostile text, malformed/truncated records, invalid UTF-8, one-edit
 * variants of public designation names, and a name's own word wrapped in
 * legal forms, without network access.
 * @module tests/fuzz/ingest-and-matcher.fuzz.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseLeiLevel1,
  streamLeiLevel1FromBytes,
  streamLeiLevel1FromText,
} from '@/services/screening/gleif-ingest.js';
import { createRejections } from '@/services/screening/ingest-validation.js';
import { PLAIN_FORMS } from '@/services/screening/legal-forms.js';
import { readName } from '@/services/screening/name-reading.js';
import { matchName, prepareName, soundKeys } from '@/services/screening/name-scoring.js';
import {
  createHarvestState,
  parseEu,
  parseOfac,
  parseUk,
  parseUn,
  streamOfacFromText,
} from '@/services/screening/sanctions-ingest.js';
import {
  buildFtsMatch,
  comparisonForms,
  doubleMetaphone,
  fold,
  foldedTokens,
  jaro,
  jaroWinkler,
  tokenize,
} from '@/services/screening/text-matching.js';
import type {
  AddressRecord,
  DesignationPayload,
  DobRecord,
  FeatureRecord,
  IdentifierRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';
import { SOURCE_CODES } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { requireCompleteDocument } from '@/services/screening/xml-stream.js';
import { freshService, type SeededService } from '../services/_helpers.js';

const adversarialStrings = [
  '',
  '\0',
  '\u0000\u0001\u001f',
  '__proto__ constructor prototype',
  'NEAR OR NOT AND * " ^',
  '<!DOCTYPE x [<!ENTITY y "boom">]><x>&y;</x>',
  '../../../etc/passwd',
  'محمد Владимирович 李小龍',
  'A'.repeat(20_000),
  '\u202eabc\u202c',
] as const;

describe('text matcher fuzz invariants', () => {
  it('keeps folding, phonetics, and similarity bounded for hostile Unicode', () => {
    const random = mulberry32(0x5a17c0de);
    const values = [
      ...adversarialStrings,
      ...Array.from({ length: 400 }, () => randomUnicode(random, 80)),
    ];

    for (const value of values) {
      const normalized = fold(value);
      const reversed = [...normalized].reverse().join('');
      // Letters and digits of any script, single-spaced — no marks, no case, no final sigma.
      expect(normalized).toMatch(/^(?:[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*)?$/u);
      expect(normalized).not.toMatch(/[\p{M}ς]/u);
      expect(normalized).toBe(normalized.toLowerCase());
      expect(doubleMetaphone(normalized)).toMatch(/^(?:[A-Z]+(?: [A-Z]+)*)?$/);
      expect(jaro(normalized, reversed)).toBeGreaterThanOrEqual(0);
      expect(jaro(normalized, reversed)).toBeLessThanOrEqual(1);
      expect(jaroWinkler(normalized, reversed)).toBeGreaterThanOrEqual(0);
      expect(jaroWinkler(normalized, reversed)).toBeLessThanOrEqual(1);
      expect(jaro(normalized, reversed)).toBeCloseTo(jaro(reversed, normalized), 12);

      const match = buildFtsMatch(value);
      if (match)
        expect(match.split(' AND ').every((token) => /^"[\p{L}\p{N}]+"$/u.test(token))).toBe(true);
    }
  });

  it('never counts more of a query than it holds, and accounts for all of it in the same name', () => {
    const random = mulberry32(0x0098_c0de);
    // One-letter edits of sound-alike words, so query and name words compete for pairs.
    const words = ['Qasim', 'Kassem', 'Naim', 'Nasim', 'Young', 'Yong', 'Wong'].flatMap((word) => [
      word,
      ...oneEditVariants(word),
    ]);
    const names = [
      ...adversarialStrings,
      ...Array.from({ length: 200 }, () => randomUnicode(random, 40)),
      ...Array.from({ length: 400 }, () =>
        Array.from(
          { length: 1 + Math.floor(random() * 6) },
          () => words[Math.floor(random() * words.length)],
        ).join(' '),
      ),
    ];
    const soundKey = soundKeys();
    for (const owner of ['entity', 'person'] as const) {
      for (const [i, value] of names.entries()) {
        const query = prepareName(readName(value, owner));
        const other = prepareName(readName(names[(i * 7 + 3) % names.length] ?? '', owner));
        const typed = tokenize(fold(value)).length;
        const match = matchName(query, other, 0.85, soundKey);
        if (match) {
          expect(match.score, value).toBeLessThanOrEqual(1);
          expect(match.covered, value).toBeLessThanOrEqual(typed);
          expect(match.phonetic, value).toBeLessThanOrEqual(match.covered);
        }
        const itself = matchName(query, query, 0.85, soundKey);
        if (typed > 0) {
          expect(itself, value).toMatchObject({
            complete: true,
            covered: typed,
            phonetic: 0,
            score: 1,
          });
        } else expect(itself, value).toBeUndefined();
      }
    }
  });

  it('pairs each romanized token with the native word it spells, word by word', () => {
    const random = mulberry32(0x0098_a119);
    // Raw words that each fold to one token; the signs alone romanize to nothing, and
    // `ꚜ` `ꚝ` `𞁥` fold to a sign but romanize as themselves.
    const VOCABULARY = [
      ...['Мэр', 'Мер', 'Семён', 'Семен', 'Андрей', 'Андреи', 'Объект', 'АО', 'Мир', 'й', 'Ё'],
      ...['Ъ', 'ь', 'Ъь', 'ъ́', 'Almaz', 'x', '7', 'ее́', 'ꚜ', 'ꚝ', '\u{1E065}'],
    ];
    const SEPARATORS = [' ', '-', ' — ', '.', '\n', '«', '  '];
    /** Whether `word`'s romanization keeps a token: read beside a word that always does. */
    const romanizes = (word: string) =>
      tokenize(comparisonForms(`${word} я`).at(-1) ?? '').length === 2;
    for (let i = 0; i < 3_000; i++) {
      const rawWords = Array.from(
        { length: 1 + Math.floor(random() * 6) },
        () => VOCABULARY[Math.floor(random() * VOCABULARY.length)] ?? '',
      );
      const raw = rawWords
        .map((word, k) =>
          k === 0 ? word : `${SEPARATORS[Math.floor(random() * SEPARATORS.length)]}${word}`,
        )
        .join('');
      const tokens = foldedTokens(raw);
      expect(
        tokens.map(({ text }) => text),
        raw,
      ).toEqual(tokenize(fold(raw)));
      if (/[ꚜꚝ\u{1E065}]/u.test(raw)) continue;
      expect(
        tokens.filter(({ latin }) => latin !== '').map(({ text }) => text),
        raw,
      ).toEqual(rawWords.filter(romanizes).map(fold));
      expect(
        tokens.flatMap(({ latin }) => (latin === '' ? [] : [latin])),
        raw,
      ).toEqual(
        tokenize(comparisonForms(raw).at(-1) ?? '').filter((word) => !/^[ъь]+$/.test(word)),
      );
    }
  });
});

/** A `<DocumentedName>` body — the smallest advanced-schema name a party can carry. */
const OFAC_NAME_PART =
  '<DocumentedNamePart><NamePartValue>No Ref</NamePartValue></DocumentedNamePart>';

/** Matches a `crypto.randomUUID()` value anywhere in a designation id. */
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/*
 * One well-formed record beside a sibling with no stable source identifier, per
 * source. The valid record must survive every parse unchanged; the sibling must
 * never contribute a record — a minted id would differ on each harvest.
 */
const MIXED_OFAC_STANDARD_XML = `<sdnList>
  <sdnEntry><uid>77</uid><firstName>Valid</firstName><lastName>Person</lastName><sdnType>Individual</sdnType></sdnEntry>
  <sdnEntry><firstName>Missing</firstName><lastName>Identifier</lastName></sdnEntry>
</sdnList>`;

const MIXED_OFAC_ADVANCED_XML = `<Sanctions>
  <ReferenceValueSets><AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues></ReferenceValueSets>
  <DistinctParties>
    <DistinctParty FixedRef="2674">
      <Profile ID="2674"><Identity><Alias AliasTypeID="1403" Primary="true">
        <DocumentedName><DocumentedNamePart><NamePartValue>ABBAS Abu</NamePartValue></DocumentedNamePart></DocumentedName>
      </Alias></Identity></Profile>
    </DistinctParty>
    <DistinctParty>
      <Profile><Identity><Alias AliasTypeID="1403" Primary="true">
        <DocumentedName>${OFAC_NAME_PART}</DocumentedName>
      </Alias></Identity></Profile>
    </DistinctParty>
  </DistinctParties>
</Sanctions>`;

const MIXED_EU_XML = `<export>
  <sanctionEntity logicalId="13"><subjectType code="person"/><nameAlias wholeName="Saddam Hussein Al-Tikriti"/></sanctionEntity>
  <sanctionEntity><subjectType code="person"/><nameAlias wholeName="Acme SA"/></sanctionEntity>
</export>`;

const MIXED_UK_XML = `<Designations>
  <Designation><UniqueID>AFG0001</UniqueID><Names><Name><Name6>HAJI KHAIRULLAH MONEY EXCHANGE</Name6></Name></Names></Designation>
  <Designation><Names><Name><Name6>Acme Ltd</Name6></Name></Names></Designation>
</Designations>`;

const MIXED_UN_XML = `<CONSOLIDATED_LIST><INDIVIDUALS>
  <INDIVIDUAL><DATAID>6907993</DATAID><FIRST_NAME>ERIC</FIRST_NAME><SECOND_NAME>BADEGE</SECOND_NAME></INDIVIDUAL>
  <INDIVIDUAL><FIRST_NAME>NO</FIRST_NAME><SECOND_NAME>ID</SECOND_NAME></INDIVIDUAL>
</INDIVIDUALS></CONSOLIDATED_LIST>`;

describe('ingest parser fuzz invariants', () => {
  it('does not turn adversarial content under unknown roots into source records', () => {
    const random = mulberry32(0x1badb002);
    const values = [
      ...adversarialStrings,
      ...Array.from({ length: 200 }, () => randomUnicode(random, 120)),
    ];
    for (const value of values) {
      const doc = parseXml<Record<string, unknown>>(
        `<root><noise>${escapeXml(value)}</noise></root>`,
      );
      expect(parseOfac(doc, 'ofac_sdn')).toHaveLength(0);
      expect(parseEu(doc)).toHaveLength(0);
      expect(parseUk(doc)).toHaveLength(0);
      expect(parseUn(doc)).toHaveLength(0);
      expect(parseLeiLevel1(doc)).toHaveLength(0);
    }
  });

  it('drops truncated streaming records rather than emitting partial entities', async () => {
    const truncated =
      '<LEIData><LEIRecords><LEIRecord><LEI>5493001KJTIIGC8Y1R12</LEI><Entity><LegalName>Partial';
    expect(await collect(streamLeiLevel1FromText(chunks(truncated, 1)))).toHaveLength(0);
    expect(await collect(streamLeiLevel1FromText(chunks(truncated, 7)))).toHaveLength(0);
  });

  it('rejects source-shaped records with missing IDs, names, or truncated XML', () => {
    const invalid = [
      '<sdnList><sdnEntry><firstName>Test</firstName><lastName>Person</lastName></sdnEntry></sdnList>',
      '<sdnList><sdnEntry><uid>42</uid></sdnEntry></sdnList>',
      '<sdnList><sdnEntry><uid>1</uid><firstName>Truncated',
    ];
    for (const xml of invalid) {
      expect(parseOfac(parseXml(xml), 'ofac_sdn'), xml).toHaveLength(0);
    }
    // Advanced schema: a party carrying neither FixedRef nor ID.
    expect(
      parseOfac(
        parseXml(
          `<Sanctions><DistinctParties><DistinctParty><Profile><Identity><Alias Primary="true"><DocumentedName>${OFAC_NAME_PART}</DocumentedName></Alias></Identity></Profile></DistinctParty></DistinctParties></Sanctions>`,
        ),
        'ofac_sdn',
      ),
    ).toHaveLength(0);
    expect(
      parseEu(
        parseXml(
          '<export><sanctionEntity><nameAlias wholeName="Acme SA"/></sanctionEntity></export>',
        ),
      ),
    ).toHaveLength(0);
    expect(
      parseUk(
        parseXml(
          '<Designations><Designation><Names><Name><Name6>Acme Ltd</Name6></Name></Names></Designation></Designations>',
        ),
      ),
    ).toHaveLength(0);
    expect(
      parseUn(
        parseXml(
          '<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><FIRST_NAME>NO</FIRST_NAME><SECOND_NAME>ID</SECOND_NAME></INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>',
        ),
      ),
    ).toHaveLength(0);
    expect(
      parseLeiLevel1(
        parseXml(
          '<LEIData><LEIRecords><LEIRecord><LEI>5493001KJTIIGC8Y1R12</LEI><Entity/></LEIRecord></LEIRecords></LEIData>',
        ),
      ),
    ).toHaveLength(0);
  });

  it('parses the same payload twice into identical records, entry ids included', () => {
    const cases: [label: string, expectedIds: string[], parse: () => NormalizedDesignation[]][] = [
      ['ofac standard', ['77'], () => parseOfac(parseXml(MIXED_OFAC_STANDARD_XML), 'ofac_sdn')],
      ['ofac advanced', ['2674'], () => parseOfac(parseXml(MIXED_OFAC_ADVANCED_XML), 'ofac_sdn')],
      ['eu', ['13'], () => parseEu(parseXml(MIXED_EU_XML))],
      ['uk', ['AFG0001'], () => parseUk(parseXml(MIXED_UK_XML))],
      ['un', ['6907993'], () => parseUn(parseXml(MIXED_UN_XML))],
    ];
    for (const [label, expectedIds, parse] of cases) {
      const first = parse();
      const second = parse();
      // The malformed sibling is dropped; the valid record beside it survives.
      expect(
        first.map((d) => d.sourceEntryId),
        label,
      ).toEqual(expectedIds);
      // A re-harvest must re-derive the same primary keys, or the mirror's
      // upsert-only apply inserts a duplicate row instead of updating.
      expect(second, label).toEqual(first);
      expect(
        first.every((d) => !UUID_PATTERN.test(d.id)),
        label,
      ).toBe(true);
    }
  });

  it('rejects invalid UTF-8 instead of indexing replacement-character names', async () => {
    const prefix = new TextEncoder().encode(
      '<LEIData><LEIRecords><LEIRecord><LEI>5493001KJTIIGC8Y1R12</LEI><Entity><LegalName>',
    );
    const suffix = new TextEncoder().encode(
      '</LegalName></Entity></LEIRecord></LEIRecords></LEIData>',
    );
    async function* bytes(): AsyncGenerator<Uint8Array> {
      yield Uint8Array.from([...prefix, 0xc3, 0x28, ...suffix]);
    }
    expect(await collect(streamLeiLevel1FromBytes(bytes()))).toHaveLength(0);
  });

  it('resolves OFAC cross-references, feature identifiers, descriptive features, and birthdates the same buffered and streamed', async () => {
    const random = mulberry32(0x0fac22);
    for (let round = 0; round < 40; round++) {
      const doc = randomOfacCrossReferenceDocument(random);
      const rejections = createRejections();
      const buffered = parseOfac(parseXml(doc.xml), 'ofac_sdn', rejections);

      // Every party ingests; a bad reference is never a rejection.
      expect(
        buffered.map((d) => d.sourceEntryId),
        `round ${round}`,
      ).toEqual(doc.partyIds);
      expect(rejections, `round ${round}`).toEqual({ missingIdentifier: 0, unusableName: 0 });
      for (const [index, designation] of buffered.entries()) {
        const expected = doc.expected[index];
        expect(designation.payload.addresses, `round ${round} party ${index}`).toEqual(
          expected?.addresses,
        );
        expect(designation.payload.nationalities, `round ${round} party ${index}`).toEqual(
          expected?.nationalities,
        );
        expect(designation.payload.identifiers, `round ${round} party ${index}`).toEqual(
          expected?.identifiers,
        );
        expect(designation.payload.datesOfBirth, `round ${round} party ${index}`).toEqual(
          expected?.datesOfBirth,
        );
        expect(designation.payload.features, `round ${round} party ${index}`).toEqual(
          expected?.features,
        );
      }

      const streamed: NormalizedDesignation[] = [];
      const state = createHarvestState();
      for await (const record of streamOfacFromText(
        chunks(doc.xml, 1 + (round % 13)),
        'ofac_sdn',
        state,
      )) {
        streamed.push(record);
      }
      expect(streamed, `round ${round} streamed`).toEqual(buffered);
    }
  });

  it('keeps GLEIF Level 1 output identical across repeat parses, dropping unusable records', () => {
    const xml = `<LEIData><LEIRecords>
      <LEIRecord><LEI>5493001KJTIIGC8Y1R12</LEI><Entity><LegalName>Fictional Trading Company LLC</LegalName></Entity></LEIRecord>
      <LEIRecord><LEI>529900T8BM49AURSDO55</LEI><Entity/></LEIRecord>
      <LEIRecord><Entity><LegalName>No LEI Co</LegalName></Entity></LEIRecord>
    </LEIRecords></LEIData>`;
    const first = parseLeiLevel1(parseXml(xml));
    expect(first.map((e) => e.lei)).toEqual(['5493001KJTIIGC8Y1R12']);
    expect(parseLeiLevel1(parseXml(xml))).toEqual(first);
  });
});

describe('document completeness fuzzing', () => {
  it('passes every complete document at any chunking, and fails every cut that ends before its root closes or inside a trailing section', async () => {
    const random = mulberry32(0xc105ed);
    for (let round = 0; round < 60; round++) {
      const doc = randomRootedDocument(random);
      const size = 1 + Math.floor(random() * 17);
      expect(await completeness(doc.text, size), `round ${round} chunk ${size}`).toBe('complete');
      expect(await completeness(doc.text, 65_536), `round ${round}`).toBe('complete');

      for (let cut = 0; cut < doc.text.length; cut++) {
        const expected = doc.completeCuts.has(cut) ? 'complete' : 'truncated';
        expect(
          await completeness(doc.text.slice(0, cut), 65_536),
          `round ${round} cut ${cut}`,
        ).toBe(expected);
      }
    }
  });
});

describe('OFAC standard identifier fuzzing', () => {
  it('keeps only the identifier classes the advanced schema reads, whatever else idList carries', () => {
    const random = mulberry32(0x5d11d);
    const kept = ['Passport', 'Tax ID No.', 'Website', 'Digital Currency Address - ZZZ'];
    const dropped = [
      'Gender',
      'Target Type',
      'Organization Type:',
      'Listing Date (EO 99999 Directive 9):',
      'Aircraft Model',
      'ID',
    ];
    for (let round = 0; round < 200; round++) {
      const types = Array.from({ length: 1 + Math.floor(random() * 8) }, () => {
        const pool = random() < 0.4 ? kept : random() < 0.5 ? dropped : null;
        return pool
          ? (pool[Math.floor(random() * pool.length)] as string)
          : randomUnicode(random, 24) || 'Other';
      });
      const ids = types
        .map((type, i) => `<id><idType>${escapeXml(type)}</idType><idNumber>N${i}</idNumber></id>`)
        .join('');
      const [record] = parseOfac(
        parseXml(
          `<sdnList><sdnEntry><uid>1</uid><lastName>FUZZ CO</lastName><idList>${ids}</idList></sdnEntry></sdnList>`,
        ),
        'ofac_sdn',
      );
      const expected = types.flatMap((type, i) =>
        kept.includes(type) ? [{ type, value: `N${i}` }] : [],
      );
      expect(record?.payload.identifiers, `round ${round}: ${JSON.stringify(types)}`).toEqual(
        expected,
      );
    }
  });
});

describe('near-miss designation fuzzing', () => {
  let standalone: SeededService | undefined;

  afterEach(async () => {
    await standalone?.cleanup();
  });

  it('keeps one-edit variants above the floor and unrelated names out', async () => {
    standalone = await freshService();
    const designations: NormalizedDesignation[] = [
      designation('ofac_sdn', 'FUZZ-1', 'MADURO MOROS Nicolas'),
      designation('eu', 'FUZZ-2', 'Saddam Hussein Al-Tikriti'),
    ];
    await standalone.service.ingestDesignations(designations);
    await standalone.service.markSanctionsReady(designations.length);

    for (const [entryId, name] of [
      ['FUZZ-1', 'MADURO MOROS Nicolas'],
      ['FUZZ-2', 'Saddam Hussein Al-Tikriti'],
    ] as const) {
      for (const query of oneEditVariants(name).slice(0, 40)) {
        const result = await standalone.service.screenName(
          {
            query,
            entityType: 'any',
            matchMode: 'fuzzy',
            sources: [...SOURCE_CODES],
            limit: 10,
          },
          createMockContext(),
        );
        const hit = result.hits.find((candidate) => candidate.sourceEntryId === entryId);
        expect(hit, query).toBeDefined();
        expect(hit?.score, query).toBeGreaterThanOrEqual(0.85);
        expect(result.hits[0]?.sourceEntryId, query).toBe(entryId);
      }
    }

    const unrelated = await standalone.service.screenName(
      {
        query: 'Giorgi Ivanov',
        entityType: 'any',
        matchMode: 'fuzzy',
        sources: [...SOURCE_CODES],
        limit: 10,
      },
      createMockContext(),
    );
    expect(unrelated.hits).toHaveLength(0);
  });
});

describe('admission beside legal forms', () => {
  let standalone: SeededService | undefined;

  afterEach(async () => {
    await standalone?.cleanup();
  });

  it('admits a one-edit variant of a name’s own word, never a lookalike sharing only its forms (sanctions names)', async () => {
    standalone = await freshService();
    const cases = formCases(mulberry32(0x55_5704), 40);
    const designations = cases.flatMap((c, round) =>
      [c.target, ...c.lookalikes].map((name, i) =>
        designation('ofac_sdn', `SL${round}-${i}`, name),
      ),
    );
    await standalone.service.ingestDesignations(designations);
    await standalone.service.markSanctionsReady(designations.length);

    for (const [round, c] of cases.entries()) {
      const result = await standalone.service.screenName(
        {
          query: c.query,
          entityType: 'any',
          matchMode: 'fuzzy',
          sources: [...SOURCE_CODES],
          minScore: FORM_FUZZ_FLOOR,
          limit: 100,
        },
        createMockContext(),
      );
      const admitted = result.hits.map((hit) => hit.sourceEntryId);
      expect(admitted, `${c.query} → ${c.target}`).toContain(`SL${round}-0`);
      for (const [i, lookalike] of c.lookalikes.entries()) {
        expect(admitted, `${c.query} admitted ${lookalike}`).not.toContain(`SL${round}-${i + 1}`);
      }
    }
  });

  it('admits a one-edit variant of a name’s own word, never a lookalike sharing only its forms (GLEIF names)', async () => {
    standalone = await freshService();
    const cases = formCases(mulberry32(0x55_1e15), 40);
    const lei = (round: number, i: number) => `${`SL${round}L${i}`.padEnd(18, '0')}42`;
    const entities = cases.flatMap((c, round) =>
      [c.target, ...c.lookalikes].map((legalName, i) => ({
        lei: lei(round, i),
        legalName,
        otherNames: [],
        status: 'ISSUED',
      })),
    );
    await standalone.service.ingestLeiEntities(entities);
    await standalone.service.markLeiReady(entities.length, undefined, { namesIndexed: true });

    for (const [round, c] of cases.entries()) {
      const result = await standalone.service.resolveEntity(
        {
          query: c.query,
          matchMode: 'fuzzy',
          status: 'any',
          minScore: FORM_FUZZ_FLOOR,
          limit: 100,
        },
        createMockContext(),
      );
      const admitted = result.matches.map((match) => match.lei);
      expect(admitted, `${c.query} → ${c.target}`).toContain(lei(round, 0));
      for (const [i, lookalike] of c.lookalikes.entries()) {
        expect(admitted, `${c.query} admitted ${lookalike}`).not.toContain(lei(round, i + 1));
      }
    }
  });
});

function designation(
  source: NormalizedDesignation['source'],
  sourceEntryId: string,
  primaryName: string,
): NormalizedDesignation {
  return {
    id: `${source}:${sourceEntryId}`,
    source,
    sourceEntryId,
    entityType: 'person',
    primaryName,
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  };
}

function oneEditVariants(value: string): string[] {
  const alphabet = 'aeikmnorstuv';
  const variants: string[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!/[A-Za-z]/.test(value[index] ?? '')) continue;
    const replacement = alphabet[index % alphabet.length] ?? 'x';
    if (replacement.toLowerCase() === value[index]?.toLowerCase()) continue;
    variants.push(`${value.slice(0, index)}${replacement}${value.slice(index + 1)}`);
  }
  return variants;
}

/** The Jaro-Winkler floor the form property screens at — the configured default, pinned. */
const FORM_FUZZ_FLOOR = 0.85;

interface FormCase {
  /** Names that share every form of the query and its blocking prefix, and nothing else. */
  lookalikes: string[];
  /** A one-edit variant of the target's own word among one to three forms. */
  query: string;
  /** That word, with up to two forms of its own. */
  target: string;
}

/**
 * Cases for how a form counts toward admission (#55). Each round draws a name's own
 * word — 7–11 letters under a three-letter prefix no other round uses, below the
 * floor against every form — and queries a one-edit variant of it among one
 * to three random forms. Its lookalikes carry every one of those tokens
 * beside a different word under the same prefix, so the prefix block pools them
 * and the admission gate alone decides. The edit falls past the prefix to keep the
 * target in that block: this property is about admission, not blocking. A
 * lookalike whose word is near the variant, or whose whole name is near the whole
 * query (the whole-string arm, which counts every token by design), shares more
 * than the forms and is redrawn.
 */
function formCases(random: () => number, rounds: number): FormCase[] {
  const letters = [...'abcdefghijklmnopqrstuvwxyz'];
  const forms = PLAIN_FORMS.filter((form) => fold(form) === form);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const capitalize = (value: string) => `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
  const shuffle = (items: string[]): string[] => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j] as string, items[i] as string];
    }
    return items;
  };
  const word = (prefix: string): string => {
    const length = 7 + Math.floor(random() * 5);
    let value = prefix;
    while (value.length < length) value += pick(letters);
    return value;
  };
  const someForms = (count: number): string[] => {
    const tokens = new Set<string>();
    while (tokens.size < count) tokens.add(pick(forms));
    return [...tokens].map((token) => token.toUpperCase());
  };
  const oneEdit = (value: string): string => {
    const at = 3 + Math.floor(random() * (value.length - 3));
    const other = pick(letters.filter((letter) => letter !== value[at]));
    const substituted = `${value.slice(0, at)}${other}${value.slice(at + 1)}`;
    switch (pick(['substitute', 'delete', 'insert', 'transpose'] as const)) {
      case 'delete':
        return `${value.slice(0, at)}${value.slice(at + 1)}`;
      case 'insert':
        return `${value.slice(0, at)}${other}${value.slice(at)}`;
      case 'transpose': {
        const next = value[at + 1];
        return next && next !== value[at]
          ? `${value.slice(0, at)}${next}${value[at]}${value.slice(at + 2)}`
          : substituted;
      }
      default:
        return substituted;
    }
  };

  const prefixes = new Set<string>();
  const cases: FormCase[] = [];
  while (cases.length < rounds) {
    const prefix = Array.from({ length: 3 }, () => pick(letters)).join('');
    if (prefixes.has(prefix)) continue;
    const own = word(prefix);
    const variant = oneEdit(own);
    if (
      forms.some(
        (token) =>
          jaroWinkler(own, token) >= FORM_FUZZ_FLOOR ||
          jaroWinkler(variant, token) >= FORM_FUZZ_FLOOR,
      )
    ) {
      continue;
    }
    prefixes.add(prefix);
    // A one-edit variant past the prefix stays well inside the floor of its word.
    expect(jaroWinkler(variant, own), variant).toBeGreaterThanOrEqual(FORM_FUZZ_FLOOR);

    const queryForms = someForms(1 + Math.floor(random() * 3));
    const query = shuffle([capitalize(variant), ...queryForms]).join(' ');
    const targetForms = someForms(Math.floor(random() * 3));
    const target = shuffle([capitalize(own), ...targetForms]).join(' ');
    const lookalikes: string[] = [];
    while (lookalikes.length < 4) {
      const other = word(prefix);
      const name = shuffle([capitalize(other), ...queryForms]).join(' ');
      if (
        jaroWinkler(variant, other) >= FORM_FUZZ_FLOOR ||
        comparisonForms(query).some((queryForm) =>
          comparisonForms(name).some(
            (nameForm) => jaroWinkler(queryForm, nameForm) >= FORM_FUZZ_FLOOR,
          ),
        )
      ) {
        continue;
      }
      lookalikes.push(name);
    }
    cases.push({ lookalikes, query, target });
  }
  return cases;
}

interface CrossReferenceDocument {
  /** Per party, the detail groups a correct resolution produces. */
  expected: (Pick<
    DesignationPayload,
    'addresses' | 'datesOfBirth' | 'identifiers' | 'nationalities'
  > & { features: FeatureRecord[] })[];
  partyIds: string[];
  xml: string;
}

/**
 * An OFAC advanced document whose parties point at a random mix of published,
 * never-published, placeholder, and partial `<Location>`s and `<IDRegDocument>`s,
 * carry a random mix of identifier-class and descriptive text, lookup, and
 * location features, and publish Birthdates and a descriptive date in every
 * `DatePeriod` shape OFAC uses — with the detail groups a correct resolution
 * yields computed alongside it.
 */
function randomOfacCrossReferenceDocument(random: () => number): CrossReferenceDocument {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const countries = new Map([
    ['1', 'Aland'],
    ['2', 'Borduria'],
    ['3', 'Carpania'],
  ]);
  const part = (type: string, value: string, primary = true) =>
    `<LocationPart LocPartTypeID="${type}"><LocationPartValue Primary="${primary}"><Comment /><Value>${value}</Value></LocationPartValue></LocationPart>`;

  // Location IDs 1–6 may be published; 7 and 8 never are.
  const rendered = new Map<string, AddressRecord>();
  const locations: string[] = [];
  for (let id = 1; id <= 6; id++) {
    const lid = String(id);
    const countryId = pick(['1', '2', '3']);
    const country = countries.get(countryId) as string;
    switch (pick(['full', 'name', 'undetermined', 'partial', 'placeholder-country', 'absent'])) {
      case 'full':
        locations.push(
          `<Location ID="${lid}"><LocationCountry CountryID="${countryId}" />${part('1454', `City ${lid}`)}${part('1451', `${lid} Main St`)}</Location>`,
        );
        rendered.set(lid, { full: `${lid} Main St, City ${lid}, ${country}`, country });
        break;
      case 'name':
        locations.push(`<Location ID="${lid}">${part('1', country)}</Location>`);
        rendered.set(lid, { full: country });
        break;
      case 'undetermined':
        locations.push(`<Location ID="${lid}"><LocationAreaCode AreaCodeID="9" /></Location>`);
        break;
      case 'partial':
        locations.push(
          `<Location ID="${lid}"><LocationCountry CountryID="77" />${part('1454', 'Variant Only', false)}</Location>`,
        );
        break;
      case 'placeholder-country':
        locations.push(
          `<Location ID="${lid}"><LocationCountry CountryID="9" />${part('1456', `PC-${lid}`)}</Location>`,
        );
        rendered.set(lid, { full: `PC-${lid}` });
        break;
    }
  }

  const documents: string[] = [];
  const parties: string[] = [];
  const partyIds: string[] = [];
  const expected: CrossReferenceDocument['expected'] = [];
  for (let p = 1; p <= 4; p++) {
    const identityId = `70${p}`;
    const identifiers: IdentifierRecord[] = [];
    const documentCount = Math.floor(random() * 4);
    for (let d = 0; d < documentCount; d++) {
      const number = `N${p}-${Math.floor(random() * 3)}`;
      switch (pick(['good', 'good-no-country', 'no-number', 'unknown-type', 'orphan'])) {
        case 'good':
          documents.push(
            `<IDRegDocument IDRegDocTypeID="1570" IdentityID="${identityId}" IssuedBy-CountryID="2"><IDRegistrationNo>${number}</IDRegistrationNo></IDRegDocument>`,
          );
          identifiers.push({ type: 'Passport', value: number, country: 'Borduria' });
          break;
        case 'good-no-country':
          documents.push(
            `<IDRegDocument IDRegDocTypeID="1570" IdentityID="${identityId}" IssuedBy-CountryID="9"><IDRegistrationNo>${number}</IDRegistrationNo></IDRegDocument>`,
          );
          identifiers.push({ type: 'Passport', value: number });
          break;
        case 'no-number':
          documents.push(
            `<IDRegDocument IDRegDocTypeID="1570" IdentityID="${identityId}"><Comment /></IDRegDocument>`,
          );
          break;
        case 'unknown-type':
          documents.push(
            `<IDRegDocument IDRegDocTypeID="999" IdentityID="${identityId}"><IDRegistrationNo>${number}</IDRegistrationNo></IDRegDocument>`,
          );
          break;
        case 'orphan':
          documents.push(
            `<IDRegDocument IDRegDocTypeID="1570" IdentityID="9999"><IDRegistrationNo>${number}</IDRegistrationNo></IDRegDocument>`,
          );
          break;
      }
    }

    const features: string[] = [];
    const addresses: AddressRecord[] = [];
    const nationalities: string[] = [];
    // Descriptive features, in document order: a location, text, lookup, or date.
    const descriptive: FeatureRecord[] = [];
    const featureCount = Math.floor(random() * 5);
    for (let f = 0; f < featureCount; f++) {
      const lid = String(1 + Math.floor(random() * 8));
      const kind = pick(['nationality', 'address', 'registration'] as const);
      const typeId = { nationality: '10', address: '25', registration: '365' }[kind];
      features.push(
        `<Feature FeatureTypeID="${typeId}"><FeatureVersion><VersionLocation LocationID="${lid}" /></FeatureVersion></Feature>`,
      );
      const target = rendered.get(lid);
      if (!target) continue;
      if (kind === 'nationality') nationalities.push(target.full);
      if (kind === 'address') addresses.push(target);
      if (kind === 'registration') {
        descriptive.push({ type: 'Nationality of Registration', value: target.full });
      }
    }

    // Text features: identifier-class labels land after the documents, in document
    // order; a descriptive label is a feature, and a lookup is one when its
    // reference resolves; an unresolved type or reference, or an empty value, adds
    // nothing.
    const featureIdentifiers: IdentifierRecord[] = [];
    const textCount = Math.floor(random() * 4);
    for (let t = 0; t < textCount; t++) {
      const value = `V${p}-${Math.floor(random() * 3)}`;
      const text = (typeId: string, detail: string) =>
        `<Feature FeatureTypeID="${typeId}"><FeatureVersion><VersionDetail DetailTypeID="1432">${detail}</VersionDetail></FeatureVersion></Feature>`;
      const kind = pick([
        'swift',
        'website',
        'xbt',
        'new-currency',
        'title',
        'gender',
        'unresolved-gender',
        'unresolved',
        'empty',
      ]);
      switch (kind) {
        case 'swift':
          features.push(text('13', value));
          featureIdentifiers.push({ type: 'SWIFT/BIC', value });
          break;
        case 'website':
          features.push(text('14', value));
          featureIdentifiers.push({ type: 'Website', value });
          break;
        case 'xbt':
          features.push(text('344', value));
          featureIdentifiers.push({ type: 'Digital Currency Address - XBT', value });
          break;
        case 'new-currency':
          features.push(text('4000', value));
          featureIdentifiers.push({ type: 'Digital Currency Address - NEWC', value });
          break;
        case 'title':
          features.push(text('26', value));
          descriptive.push({ type: 'Title', value });
          break;
        case 'gender':
        case 'unresolved-gender':
          features.push(
            `<Feature FeatureTypeID="224"><FeatureVersion><VersionDetail DetailTypeID="1431" DetailReferenceID="${kind === 'gender' ? '91526' : '99999'}" /></FeatureVersion></Feature>`,
          );
          if (kind === 'gender') descriptive.push({ type: 'Gender', value: 'Male' });
          break;
        case 'unresolved':
          features.push(text('7777', value));
          break;
        case 'empty':
          features.push(
            '<Feature FeatureTypeID="14"><FeatureVersion><VersionDetail DetailTypeID="1432" /></FeatureVersion></Feature>',
          );
          break;
      }
    }

    // Birthdates, and the same DatePeriod shapes as a descriptive date.
    const datesOfBirth: DobRecord[] = [];
    const birthCount = Math.floor(random() * 3);
    for (let b = 0; b < birthCount; b++) {
      const birth = randomOfacBirthdate(random, pick);
      if (random() < 0.5) {
        features.push(birth.xml);
        datesOfBirth.push(birth.expected);
      } else {
        features.push(birth.xml.replace('FeatureTypeID="8"', 'FeatureTypeID="125"'));
        const { date, circa } = birth.expected;
        if (date) {
          descriptive.push({
            type: 'Aircraft Manufacture Date',
            value: date,
            ...(circa ? { circa } : {}),
          });
        }
      }
    }

    const fixedRef = `900${p}`;
    partyIds.push(fixedRef);
    parties.push(
      `<DistinctParty FixedRef="${fixedRef}"><Profile ID="${fixedRef}"><Identity ID="${identityId}"><Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>Party ${p}</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>${features.join('')}</Profile></DistinctParty>`,
    );
    expected.push({
      addresses: uniqueJson(addresses),
      identifiers: uniqueJson([...identifiers, ...featureIdentifiers]),
      datesOfBirth: uniqueJson(datesOfBirth),
      nationalities: uniqueJson(nationalities),
      features: uniqueJson(descriptive),
    });
  }

  const xml = `<Sanctions>
    <ReferenceValueSets>
      <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
      <CountryValues>${[...countries].map(([id, name]) => `<Country ID="${id}">${name}</Country>`).join('')}<Country ID="9">undetermined</Country></CountryValues>
      <DetailReferenceValues><DetailReference ID="91526">Male</DetailReference></DetailReferenceValues>
      <FeatureTypeValues>
        <FeatureType ID="8">Birthdate</FeatureType>
        <FeatureType ID="10">Nationality Country</FeatureType>
        <FeatureType ID="13">SWIFT/BIC</FeatureType>
        <FeatureType ID="14">Website</FeatureType>
        <FeatureType ID="25">Location</FeatureType>
        <FeatureType ID="26">Title</FeatureType>
        <FeatureType ID="125">Aircraft Manufacture Date</FeatureType>
        <FeatureType ID="224">Gender</FeatureType>
        <FeatureType ID="344">Digital Currency Address - XBT</FeatureType>
        <FeatureType ID="365">Nationality of Registration</FeatureType>
        <FeatureType ID="4000">Digital Currency Address - NEWC</FeatureType>
      </FeatureTypeValues>
      <IDRegDocTypeValues><IDRegDocType ID="1570">Passport</IDRegDocType></IDRegDocTypeValues>
      <LocPartTypeValues><LocPartType ID="1">Unknown</LocPartType><LocPartType ID="1451">ADDRESS1</LocPartType><LocPartType ID="1454">CITY</LocPartType><LocPartType ID="1456">POSTAL CODE</LocPartType></LocPartTypeValues>
    </ReferenceValueSets>
    <Locations>${locations.join('')}</Locations>
    <IDRegDocuments>${documents.join('')}</IDRegDocuments>
    <DistinctParties>${parties.join('')}</DistinctParties>
  </Sanctions>`;
  return { expected, partyIds, xml };
}

/**
 * One Birthdate `<Feature>` in a random `DatePeriod` shape OFAC publishes — a day,
 * a month, a year, a range of day points, of month windows, or of year windows —
 * each maybe approximate, with the ISO 8601 date a correct read yields.
 */
function randomOfacBirthdate(
  random: () => number,
  pick: <T>(items: readonly T[]) => T,
): { expected: DobRecord; xml: string } {
  const year = 1930 + Math.floor(random() * 60);
  const month = 1 + Math.floor(random() * 12);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = 1 + Math.floor(random() * last);
  const pad = (n: number) => String(n).padStart(2, '0');
  const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
  const point = (tag: string, ymd: string) => {
    const [y, m, d] = ymd.split('-');
    return `<${tag}><Year>${y}</Year><Month>${Number(m)}</Month><Day>${Number(d)}</Day></${tag}>`;
  };
  const approximate = random() < 0.3;
  const period = (start: [string, string], end: [string, string]) =>
    `<Feature FeatureTypeID="8"><FeatureVersion><DatePeriod CalendarTypeID="1">
      <Start Approximate="${approximate}">${point('From', start[0])}${point('To', start[1])}</Start>
      <End Approximate="${approximate}">${point('From', end[0])}${point('To', end[1])}</End>
    </DatePeriod></FeatureVersion></Feature>`;
  const later = year + 1 + Math.floor(random() * 3);
  let xml: string;
  let date: string;
  switch (pick(['day', 'month', 'year', 'day-range', 'month-range', 'year-range'])) {
    case 'day': {
      const d = iso(year, month, day);
      xml = period([d, d], [d, d]);
      date = d;
      break;
    }
    case 'month':
      xml = period(
        [iso(year, month, 1), iso(year, month, 1)],
        [iso(year, month, last), iso(year, month, last)],
      );
      date = `${year}-${pad(month)}`;
      break;
    case 'year':
      xml = period([`${year}-01-01`, `${year}-01-01`], [`${year}-12-31`, `${year}-12-31`]);
      date = String(year);
      break;
    case 'day-range': {
      const from = iso(year, month, day);
      const to = iso(later, month, 1);
      xml = period([from, from], [to, to]);
      date = `${from}/${to}`;
      break;
    }
    case 'month-range': {
      const endLast = new Date(Date.UTC(later, month, 0)).getUTCDate();
      xml = period(
        [iso(year, month, 1), iso(year, month, last)],
        [iso(later, month, 1), iso(later, month, endLast)],
      );
      date = `${year}-${pad(month)}/${later}-${pad(month)}`;
      break;
    }
    default:
      xml = period([`${year}-01-01`, `${year}-12-31`], [`${later}-01-01`, `${later}-12-31`]);
      date = `${year}/${later}`;
  }
  return { xml, expected: approximate ? { date, circa: true } : { date } };
}

/** The completeness verdict for `text` fed in `size`-character chunks. */
async function completeness(text: string, size: number): Promise<'complete' | 'truncated'> {
  try {
    for await (const _chunk of requireCompleteDocument(chunks(text, size), 'fuzz'));
  } catch (err) {
    expect((err as Error).message, text).toMatch(/truncated|root element/);
    return 'truncated';
  }
  return 'complete';
}

/**
 * A random document rooted at `r` (or a namespaced name) with markup, text, and
 * comment / CDATA / instruction sections in content — every section holding a
 * decoy root end tag — then the root close, then an epilog of whitespace,
 * comments, and instructions. `completeCuts` is every prefix length that is a
 * complete document: the full text and each cut in the epilog that falls outside
 * a comment or instruction.
 */
function randomRootedDocument(random: () => number): { completeCuts: Set<number>; text: string } {
  const root = random() < 0.5 ? 'r' : 'ns:Root.List';
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const dashes = () => '-'.repeat(Math.floor(random() * 4));
  const content = [
    () => 'text &amp; more',
    () => '<a b="1">x</a>',
    () => '<rr/>',
    () => `<${root}x/>`,
    () => `<!-- ${dashes()} </${root}> ${dashes()} -->`,
    () => `<![CDATA[ ]] </${root}> ] ]]>`,
    () => `<?pi </${root}> ?>`,
    () => `</${root}x>`,
  ];
  const epilog = [' ', '\n\t', `<!-- ${dashes()} </${root}> -->`, `<?pi </${root}> ??>`];
  let text = `${random() < 0.5 ? '<?xml version="1.0"?>\n<!-- p -->' : ''}<${root} a="1">`;
  for (let i = Math.floor(random() * 8); i > 0; i--) text += pick(content)();
  text += `</${root}${pick(['', ' ', '\n '])}>`;
  const completeCuts = new Set([text.length]);
  for (let i = Math.floor(random() * 6); i > 0; i--) {
    const token = pick(epilog);
    const whitespace = token.trim() === '';
    for (let at = 1; at <= token.length; at++) {
      if (whitespace || at === token.length) completeCuts.add(text.length + at);
    }
    text += token;
  }
  return { completeCuts, text };
}

/** Exact-duplicate collapse in first-seen order — the expected-value side of the dedupe rule. */
function uniqueJson<T>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomUnicode(random: () => number, maxLength: number): string {
  const length = Math.floor(random() * maxLength);
  const ranges = [
    [0x00, 0x7f],
    [0x300, 0x36f],
    [0x400, 0x4ff],
    [0x600, 0x6ff],
    [0x2000, 0x206f],
  ] as const;
  return Array.from({ length }, () => {
    const range = ranges[Math.floor(random() * ranges.length)] ?? ranges[0];
    const codePoint = range[0] + Math.floor(random() * (range[1] - range[0] + 1));
    return String.fromCodePoint(codePoint);
  }).join('');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function* chunks(value: string, size: number): AsyncGenerator<string> {
  for (let index = 0; index < value.length; index += size) {
    yield value.slice(index, index + size);
  }
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}
