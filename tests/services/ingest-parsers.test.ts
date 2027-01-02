/**
 * @fileoverview Parser tests for the sanctions + GLEIF ingesters against small
 * captured-shape XML samples. Exercises the normalization mapping (not the
 * network) so the parse path is covered without a live download.
 *
 * The samples here mirror the REAL source shapes, which are attribute-bearing
 * (OFAC advanced, EU) — so they go through the server-local `parseXml`
 * (`ignoreAttributes: false`), NOT the framework's attribute-dropping parser.
 * Element-based shapes (UK, UN, GLEIF) are covered too.
 * @module tests/services/ingest-parsers.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openGleifFileFromBytes,
  parseLeiLevel1,
  parseLeiLevel2,
  streamLeiLevel1FromBytes,
  streamLeiLevel1FromText,
  streamLeiLevel2FromBytes,
  streamLeiLevel2FromText,
} from '@/services/screening/gleif-ingest.js';
import { createRejections } from '@/services/screening/ingest-validation.js';
import {
  buildSanctionsIngesters,
  createHarvestState,
  type HarvestState,
  parseEu,
  parseOfac,
  parseOfacRelationships,
  parseUk,
  parseUn,
  streamEuFromText,
  streamOfacFromText,
  streamUkFromText,
  streamUnFromText,
  toDesignationRow,
} from '@/services/screening/sanctions-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { leiFile, repexFile, rrFile } from './_gleif-publication.js';
import { expectLinearTime } from './_linear-time.js';

// ─── OFAC advanced schema (attribute-driven) ────────────────────────────────────

/** One OFAC `<From>`/`<To>` point. */
const ofacPoint = (tag: 'From' | 'To', ymd: string) => {
  const [year, month, day] = ymd.split('-');
  return `<${tag}><Year>${year}</Year><Month>${Number(month)}</Month><Day>${Number(day)}</Day></${tag}>`;
};

/**
 * One OFAC Birthdate `<Feature>` in the published shape: `Start` and `End`, each
 * a `From`…`To` window of full Year/Month/Day points, and `Approximate` on both.
 */
const ofacBirthdate = (
  start: [from: string, to: string],
  end: [from: string, to: string],
  approximate = false,
) => `<Feature FeatureTypeID="8"><FeatureVersion><Comment /><DatePeriod CalendarTypeID="1" YearFixed="false" MonthFixed="false" DayFixed="false">
  <Start Approximate="${approximate}" YearFixed="false" MonthFixed="false" DayFixed="false">${ofacPoint('From', start[0])}${ofacPoint('To', start[1])}</Start>
  <End Approximate="${approximate}" YearFixed="false" MonthFixed="false" DayFixed="false">${ofacPoint('From', end[0])}${ofacPoint('To', end[1])}</End>
</DatePeriod><VersionDetail DetailTypeID="1430" /></FeatureVersion></Feature>`;

/** An OFAC text `<Feature>` — the shape every identifier-class feature publishes. */
const ofacText = (typeId: string, value: string) =>
  `<Feature FeatureTypeID="${typeId}"><FeatureVersion ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1432">${value}</VersionDetail></FeatureVersion></Feature>`;

const ofacParty = (ref: string, identityId: string, name: string, features: string[]) =>
  `<DistinctParty FixedRef="${ref}"><Profile ID="${ref}" PartySubTypeID="4"><Identity ID="${identityId}" Primary="true">
    <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>${name}</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
  </Identity>${features.join('\n')}</Profile></DistinctParty>`;

/**
 * A trimmed but real-shaped OFAC advanced document: reference value sets +
 * one Individual DistinctParty (with a primary "Name" alias and an A.K.A.,
 * a Birthdate feature) + a matching SanctionsEntry carrying the programme and
 * designation date. All the load-bearing data is in XML attributes.
 */
const OFAC_ADVANCED_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ADVANCED_XML">
  <ReferenceValueSets>
    <AliasTypeValues>
      <AliasType ID="1400">A.K.A.</AliasType>
      <AliasType ID="1401">F.K.A.</AliasType>
      <AliasType ID="1403">Name</AliasType>
    </AliasTypeValues>
    <FeatureTypeValues>
      <FeatureType ID="8">Birthdate</FeatureType>
      <FeatureType ID="9">Place of Birth</FeatureType>
    </FeatureTypeValues>
    <ListValues><List ID="1550">SDN List</List></ListValues>
    <PartySubTypeValues>
      <PartySubType ID="1" PartyTypeID="4">Vessel</PartySubType>
      <PartySubType ID="2" PartyTypeID="4">Aircraft</PartySubType>
      <PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType>
      <PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType>
    </PartySubTypeValues>
  </ReferenceValueSets>
  <DistinctParties>
    <DistinctParty FixedRef="2674">
      <Profile ID="2674" PartySubTypeID="4">
        <Identity ID="4420" Primary="true">
          <Alias AliasTypeID="1400" Primary="false" LowQuality="false">
            <DocumentedName ID="1">
              <DocumentedNamePart><NamePartValue>ZAYDAN</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
          <Alias AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="2">
              <DocumentedNamePart><NamePartValue>ABBAS</NamePartValue></DocumentedNamePart>
              <DocumentedNamePart><NamePartValue>Abu</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
        </Identity>
        <Feature FeatureTypeID="8">
          <FeatureVersion ID="1">
            <DatePeriod CalendarTypeID="1">
              <Start Approximate="false">
                <From><Year>1948</Year><Month>12</Month><Day>10</Day></From>
                <To><Year>1948</Year><Month>12</Month><Day>10</Day></To>
              </Start>
              <End Approximate="false">
                <From><Year>1948</Year><Month>12</Month><Day>10</Day></From>
                <To><Year>1948</Year><Month>12</Month><Day>10</Day></To>
              </End>
            </DatePeriod>
          </FeatureVersion>
        </Feature>
      </Profile>
    </DistinctParty>
    <DistinctParty FixedRef="4238">
      <Profile ID="4238" PartySubTypeID="1">
        <Identity ID="9001" Primary="true">
          <Alias AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="3">
              <DocumentedNamePart><NamePartValue>MAR AZUL</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
        </Identity>
      </Profile>
    </DistinctParty>
  </DistinctParties>
  <SanctionsEntries>
    <SanctionsEntry ID="2674" ProfileID="2674" ListID="1550">
      <EntryEvent ID="1" EntryEventTypeID="1">
        <Date><Year>1995</Year><Month>1</Month><Day>23</Day></Date>
      </EntryEvent>
      <SanctionsMeasure ID="1" SanctionsTypeID="1"><Comment>SDGT</Comment></SanctionsMeasure>
    </SanctionsEntry>
    <SanctionsEntry ID="4238" ProfileID="4238" ListID="1550">
      <EntryEvent ID="2" EntryEventTypeID="1">
        <Date><Year>1989</Year><Month>1</Month><Day>5</Day></Date>
      </EntryEvent>
      <SanctionsMeasure ID="2" SanctionsTypeID="1"><Comment>CUBA</Comment></SanctionsMeasure>
    </SanctionsEntry>
  </SanctionsEntries>
</Sanctions>`;

describe('OFAC advanced parser', () => {
  it('extracts id, entity type, primary name, alias, programme and date from attributes', () => {
    const doc = parseXml<Record<string, unknown>>(OFAC_ADVANCED_XML);
    const designations = parseOfac(doc, 'ofac_sdn');
    expect(designations).toHaveLength(2);

    const person = designations.find((d) => d.sourceEntryId === '2674');
    expect(person).toBeDefined();
    expect(person?.id).toBe('ofac_sdn:2674'); // stable FixedRef id, not a random UUID
    expect(person?.entityType).toBe('person'); // PartySubTypeID 4 → PartyType 1 (Individual)
    expect(person?.primaryName).toBe('ABBAS Abu'); // the Primary "Name" alias
    expect(person?.program).toBe('SDGT'); // from the SanctionsEntry measure comment
    expect(person?.designationDate).toBe('1995-01-23'); // composed from EntryEvent date
    // The non-primary alias is carried as an a.k.a.
    expect(person?.payload.aliases.some((a) => a.name === 'ZAYDAN' && a.nameType === 'aka')).toBe(
      true,
    );
    // Birthdate feature extracted.
    expect(person?.payload.datesOfBirth.some((d) => d.date === '1948-12-10')).toBe(true);
  });

  it('classifies a vessel from its PartySubTypeID', () => {
    const doc = parseXml<Record<string, unknown>>(OFAC_ADVANCED_XML);
    const designations = parseOfac(doc, 'ofac_sdn');
    const vessel = designations.find((d) => d.sourceEntryId === '4238');
    expect(vessel?.entityType).toBe('vessel'); // PartySubTypeID 1 → "Vessel"
    expect(vessel?.primaryName).toBe('MAR AZUL');
    expect(vessel?.program).toBe('CUBA');
  });

  it('drops attributes (and so finds nothing) under the framework default parser', () => {
    // Regression guard: this is exactly why the server needs its own parser. The
    // framework's xmlParser ignores attributes; parsing the same doc with
    // attributes stripped yields no usable entry ids / types.
    const { XMLParser } = require('fast-xml-parser');
    const attrsOff = new XMLParser({ processEntities: false }); // ignoreAttributes defaults true
    const doc = attrsOff.parse(OFAC_ADVANCED_XML) as Record<string, unknown>;
    const designations = parseOfac(doc, 'ofac_sdn');
    // Without attributes every entity type collapses to unknown (no PartySubTypeID).
    expect(designations.every((d) => d.entityType === 'unknown')).toBe(true);
  });
});

// ─── EU consolidated (attribute-driven) ─────────────────────────────────────────

const EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  <sanctionEntity designationDate="2003-05-23" logicalId="13" euReferenceNumber="EU.27.28">
    <regulation regulationType="regulation" programme="IRQ" publicationDate="2003-07-08"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias firstName="Saddam" lastName="Hussein Al-Tikriti" wholeName="Saddam Hussein Al-Tikriti" strong="true"/>
    <nameAlias wholeName="Abu Ali" strong="false"/>
    <birthdate birthdate="1937-04-28"/>
    <citizenship countryDescription="Iraq"/>
  </sanctionEntity>
  <sanctionEntity logicalId="99" euReferenceNumber="EU.99.1">
    <regulation programme="UKR" publicationDate="2022-03-01"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Example Front LLC" strong="true"/>
  </sanctionEntity>
</export>`;

describe('EU parser', () => {
  it('parses attribute-borne names, type, programme and date (zero rows when attrs are dropped)', () => {
    const doc = parseXml<Record<string, unknown>>(EU_XML);
    const designations = parseEu(doc);
    expect(designations).toHaveLength(2);

    const person = designations.find((d) => d.sourceEntryId === '13');
    expect(person?.primaryName).toBe('Saddam Hussein Al-Tikriti');
    expect(person?.entityType).toBe('person');
    expect(person?.program).toBe('IRQ');
    // The entity's own designation date, not the regulation's publication date.
    expect(person?.designationDate).toBe('2003-05-23');
    expect(person?.payload.aliases.some((a) => a.name === 'Abu Ali')).toBe(true);
    expect(person?.payload.nationalities).toContain('Iraq');

    const org = designations.find((d) => d.sourceEntryId === '99');
    expect(org?.entityType).toBe('organization'); // subjectType code "enterprise"
  });

  it('yields no designations when attributes are stripped (the bug this guards)', () => {
    const { XMLParser } = require('fast-xml-parser');
    const attrsOff = new XMLParser({ processEntities: false });
    const doc = attrsOff.parse(EU_XML) as Record<string, unknown>;
    expect(parseEu(doc)).toHaveLength(0);
  });
});

// ─── EU primary name (issue #93) ────────────────────────────────────────────────
//
// The EU file publishes no primary name: every name is a `<nameAlias>`, in the
// languages the list translates it into, in no fixed language order. The entities
// below are the published ones (aliases trimmed, document order kept); the last is
// eu 181035 without its `function` alias.

/** One published `<nameAlias>`, with the attributes the list always writes. */
const euAlias = (
  wholeName: string,
  {
    language = '',
    fn = '',
    strong = 'true',
  }: { fn?: string; language?: string; strong?: string } = {},
) =>
  `<nameAlias firstName="" middleName="" lastName="" wholeName="${wholeName}" function="${fn}" title="" nameLanguage="${language}" strong="${strong}" regulationLanguage="en"/>`;

const euEntity = (id: string, subject: 'person' | 'enterprise', aliases: string[]) =>
  `<sanctionEntity designationDetails="" unitedNationId="" logicalId="${id}">
    <subjectType code="${subject}" classificationCode="${subject === 'person' ? 'P' : 'E'}"/>
    ${aliases.join('\n    ')}
  </sanctionEntity>`;

const PRIMARY_EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  ${euEntity('327', 'enterprise', [
    euAlias('Αφγανική Επιτροπή Στήριξης', { language: 'EL' }),
    euAlias('Comité de soutien afghan', { language: 'FR' }),
    euAlias('Afghan Support Committee', {
      language: 'EN',
      fn: 'Associated with the Revival of Islamic Heritage Society.',
    }),
    euAlias('ASC', { language: 'EN' }),
  ])}
  ${euEntity('135909', 'person', [
    euAlias('Влади́мир Влади́мирович ПУ́ТИН'),
    euAlias('Vladimir Vladimirovitj PUTIN', { language: 'SV' }),
    euAlias('Vladimir Vladimirovich POUTINE', { language: 'FR' }),
    euAlias('Vladimir Vladimirovich PUTIN', { fn: 'President of the Russian Federation' }),
  ])}
  ${euEntity('7341', 'person', [
    euAlias('Ігор Миколайович БЕЗЛЕР', { language: 'UK' }),
    euAlias('Игорь Николаевич БЕЗЛЕР', { language: 'RU' }),
    euAlias('Igor Nikolaevich BEREGOVOY'),
    euAlias('Ihor Mykolayovych BEZLER'),
    euAlias('Bes (le diable)', { language: 'FR' }),
    euAlias('Igor Nikolaevich BEZLER', {
      fn: 'One of the former leaders of the self-proclaimed militia of Horlivka.',
    }),
    euAlias('Bes (devil)', { language: 'EN' }),
  ])}
  ${euEntity('154265', 'person', [
    euAlias('Leonid Vladimirovitj CHARTJENKO', { language: 'SV' }),
    euAlias('Leonid Vladimirovič CHARČENKO', { language: 'SK' }),
    euAlias('Крот', { language: 'RU' }),
    euAlias('Krot', { language: 'EN' }),
    euAlias('Leonid Vladimirovich KHARCHENKO', {
      fn: 'Head of the Krot Reconnaissance Battalion',
    }),
  ])}
  ${euEntity('160143', 'enterprise', [
    euAlias('АО НПО “Курганприбор”', { language: 'RU' }),
    euAlias('Kurganpribor Kutató- és Termelőtársaság Rt.', { language: 'HU' }),
    euAlias('JSC NPO Kurganpribor', { language: 'EN' }),
  ])}
  ${euEntity('202', 'enterprise', [
    euAlias('Ταξιαρχία Μαρτύρων του Al-Aqsa', { language: 'EL' }),
    euAlias('Brigade des martyrs d’Al-Aqsa', { language: 'FR' }),
    euAlias('Бригади на мъчениците от Ал-Акса', { language: 'BG' }),
    euAlias("Al-Aqsa Martyrs' Brigade"),
    euAlias('Al-Aqsa-martyrernas brigad', { language: 'SV' }),
  ])}
  ${euEntity('205', 'enterprise', [
    euAlias('Μπάμπαρ Χαλσά', { language: 'EL' }),
    euAlias('Babbar Khalsa', { language: 'PA' }),
    euAlias('Бабар Калса', { language: 'BG' }),
    euAlias('Μπάμπαρ Χαλσά', { language: 'EL' }),
    euAlias('Babbar Jalsa', { language: 'ES' }),
  ])}
  ${euEntity('154674', 'enterprise', [
    euAlias('ЧВК “Патриот”', { language: 'RU' }),
    euAlias('empresa militar privada Patriot'),
    euAlias('Prywatna Firma Wojskowa Patriot', { language: 'PL' }),
    euAlias('PMC Patriot', { language: 'EN' }),
  ])}
  ${euEntity('150133', 'enterprise', [
    euAlias('Российская Национальная Перестраховочная Компания', { language: 'RU' }),
    euAlias('Rosyjski Państwowy Zakład Reasekuracji S.A.', { language: 'PL' }),
    euAlias('RNPK'),
    euAlias('Russian National Reinsurance Company JSC', { language: 'EN' }),
  ])}
  ${euEntity('206', 'enterprise', [
    euAlias("Gama'a al-Islamiyya"),
    euAlias('Jamaat al-islamiyya', { language: 'SV' }),
    euAlias("Al-Gama'a al-Islamiyya"),
    euAlias('IG', { language: 'EN' }),
    euAlias('Ισλαμική Ομάδα', { language: 'EL' }),
    euAlias('Islamic Group', { language: 'EN' }),
  ])}
  ${euEntity('3187', 'person', [
    euAlias('Sylvestre Mudacumura', {
      fn: 'a) FDLR-FOCA Commander, b) FDLR-FOCA Lieutenant General',
    }),
    euAlias('Radja'),
    euAlias('Pharaoh', { language: 'EN' }),
    euAlias('Bernard Mupenzi', { fn: 'FDLR-FOCA Commander' }),
  ])}
  ${euEntity('119656', 'person', [
    euAlias('Руслан Александрович РОМАШКИН'),
    euAlias('Ruslan Alexandrovich ROMASHKІN', {
      fn: 'Head of the Service of the Control Point of the Federal Security Service.',
    }),
  ])}
  ${euEntity('181035', 'enterprise', [
    euAlias('АО “СНПЗ”', { language: 'EN' }),
    euAlias('Open Joint-Stock Oil And Gas Company Syzran', { language: 'EN' }),
    euAlias('OJSC Syzran Refinery', { language: 'EN' }),
    euAlias('Акционерное общество “Сызранский нефтеперерабатывающий завод”', { language: 'RU' }),
  ])}
</export>`;

/** Every name the fixture publishes per entity, in document order. */
function publishedEuNames(xml: string): Map<string, string[]> {
  const root = parseXml<{ export: { sanctionEntity: Record<string, unknown>[] } }>(xml).export;
  return new Map(
    root.sanctionEntity.map((e) => [
      String(e['@_logicalId']),
      (e.nameAlias as Record<string, string>[]).map((a) => a['@_wholeName']!),
    ]),
  );
}

describe('EU primary name (issue #93)', () => {
  const parsed = () => parseEu(parseXml(PRIMARY_EU_XML));
  const primaryOf = (id: string) => byEntryId(parsed(), id).primaryName;

  it.each([
    ['327', 'Afghan Support Committee'],
    ['135909', 'Vladimir Vladimirovich PUTIN'],
    ['7341', 'Igor Nikolaevich BEZLER'],
    // The first alias is Latin, but the function names the main entry.
    ['154265', 'Leonid Vladimirovich KHARCHENKO'],
  ])('eu %s leads with the Latin-script alias that carries a function: %s', (id, name) => {
    expect(primaryOf(id)).toBe(name);
  });

  it.each([
    // Each step alone: EN over a first Latin alias, untagged over one, then the first Latin alias.
    ['160143', 'JSC NPO Kurganpribor'],
    ['202', "Al-Aqsa Martyrs' Brigade"],
    ['205', 'Babbar Khalsa'],
    // EN over an untagged alias published before it.
    ['154674', 'PMC Patriot'],
    // EN over both an untagged alias and an earlier Latin alias in another language.
    ['150133', 'Russian National Reinsurance Company JSC'],
  ])(
    'eu %s, whose first alias is not Latin and no alias carries a function: EN, then untagged, then first Latin — %s',
    (id, name) => {
      expect(primaryOf(id)).toBe(name);
    },
  );

  it.each([
    ['206', "Gama'a al-Islamiyya"],
    ['3187', 'Sylvestre Mudacumura'],
  ])('eu %s keeps its Latin first alias over an EN nickname or acronym: %s', (id, name) => {
    expect(primaryOf(id)).toBe(name);
  });

  it('keeps the first alias of an entity with no Latin-script alias, a homoglyph spelling included', () => {
    // `ROMASHKІN` carries a Cyrillic `І`, so it is not a Latin-script name.
    expect(primaryOf('119656')).toBe('Руслан Александрович РОМАШКИН');
  });

  it('reads the script from the name, never from its language tag', () => {
    // The first alias is tagged EN but written in Cyrillic.
    expect(primaryOf('181035')).toBe('Open Joint-Stock Oil And Gas Company Syzran');
  });

  it('keeps every published name: the former first alias stays an alias, the rest in document order', () => {
    const published = publishedEuNames(PRIMARY_EU_XML);
    const records = parsed();
    expect(records).toHaveLength(published.size);
    for (const record of records) {
      const names = published.get(record.sourceEntryId)!;
      const picked = names.indexOf(record.primaryName);
      expect(picked, record.sourceEntryId).toBeGreaterThanOrEqual(0);
      expect(
        record.payload.aliases.map((a) => a.name),
        record.sourceEntryId,
      ).toEqual(names.filter((_, i) => i !== picked));
    }
    expect(byEntryId(records, '205').payload.aliases).toEqual([
      { name: 'Μπάμπαρ Χαλσά', nameType: 'aka' },
      { name: 'Бабар Калса', nameType: 'aka' },
      { name: 'Μπάμπαρ Χαλσά', nameType: 'aka' },
      { name: 'Babbar Jalsa', nameType: 'aka' },
    ]);
  });

  it('types the demoted first alias by its own strength', () => {
    const [d] = parseEu(
      parseXml(
        `<export>${euEntity('9', 'enterprise', [
          euAlias('ПАО “Пример”', { strong: 'false' }),
          euAlias('Primer PJSC', { language: 'EN' }),
        ])}</export>`,
      ),
    );
    expect(d?.primaryName).toBe('Primer PJSC');
    expect(d?.payload.aliases).toEqual([{ name: 'ПАО “Пример”', nameType: 'low-quality-aka' }]);
  });

  it('streams the same primary names the buffered parser picks, at every chunk size', async () => {
    const oracle = parsed();
    for (const size of CHUNK_SIZES) {
      const { records } = await streamAll(streamEuFromText, PRIMARY_EU_XML, size);
      expect(records, `chunk size ${size}`).toEqual(oracle);
    }
  });
});

describe('EU primary-name selection CPU', () => {
  /*
   * Selection tests the script of every alias's text. Each shape keeps every
   * alias usable and in play: no letter at all, a Latin run that ends in a
   * Cyrillic letter (so no alias qualifies and every tier scans every alias), and
   * the two line-break shapes.
   */
  const entityOf = (name: string) => ({
    export: {
      sanctionEntity: {
        '@_logicalId': '1',
        nameAlias: [
          { '@_wholeName': name },
          { '@_wholeName': name, '@_function': 'Director' },
          { '@_wholeName': name, '@_nameLanguage': 'EN' },
          { '@_wholeName': name },
        ],
      },
    },
  });
  it.each([
    { label: 'a digit run', make: (n: number) => '1'.repeat(n), largest: 320_000 },
    {
      label: 'a Latin run ending in Cyrillic',
      make: (n: number) => `${'x'.repeat(n)}я`,
      largest: 80_000,
    },
    {
      label: 'one long line ending in a break',
      make: (n: number) => `${'x'.repeat(n)}\ny`,
      largest: 80_000,
    },
    {
      label: 'breaks throughout',
      make: (n: number) => `x${'  \r\n'.repeat(n / 4)}y`,
      largest: 80_000,
    },
  ])(
    'bounds CPU on $label across increasing input sizes',
    ({ make, largest }) => {
      const baseline = entityOf(make(5_000));
      const measure = (doc: Record<string, unknown>, repeats: number): number => {
        const start = process.threadCpuUsage();
        for (let i = 0; i < repeats; i++) parseEu(doc);
        const elapsed = process.threadCpuUsage(start);
        return (elapsed.user + elapsed.system) / repeats;
      };
      measure(baseline, 64);
      for (let size = 10_000; size <= largest; size *= 2) {
        const doc = entityOf(make(size));
        const samples = Array.from({ length: 5 }, () => {
          const small = measure(baseline, 32);
          const large = measure(doc, 4);
          return { large, growth: large / small };
        });
        expect(Math.min(...samples.map(({ large }) => large)), `CPU µs at ${size}`).toBeLessThan(
          100_000,
        );
        expect(Math.min(...samples.map(({ growth }) => growth)), `growth at ${size}`).toBeLessThan(
          256,
        );
      }
    },
    0,
  );
});

// ─── UK (element-based) ─────────────────────────────────────────────────────────

const UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <DateGenerated>10/06/2026</DateGenerated>
  <Designation>
    <LastUpdated>16/04/2026</LastUpdated>
    <DateDesignated>29/06/2012</DateDesignated>
    <UniqueID>AFG0001</UniqueID>
    <RegimeName>Afghanistan</RegimeName>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <Names>
      <Name><Name6>HAJI KHAIRULLAH MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Haji Alim Hawala</Name6><NameType>Alias</NameType></Name>
    </Names>
  </Designation>
</Designations>`;

describe('UK parser', () => {
  it('normalizes an element-based designation with its alias', () => {
    const doc = parseXml<Record<string, unknown>>(UK_XML);
    const designations = parseUk(doc);
    expect(designations).toHaveLength(1);
    const d = designations[0]!;
    expect(d.sourceEntryId).toBe('AFG0001');
    expect(d.primaryName).toBe('HAJI KHAIRULLAH MONEY EXCHANGE');
    expect(d.entityType).toBe('organization');
    expect(d.program).toBe('Afghanistan');
    expect(d.payload.aliases.some((a) => a.name === 'Haji Alim Hawala')).toBe(true);
  });
});

// ─── UN (element-based) ─────────────────────────────────────────────────────────

const UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST>
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6907993</DATAID>
      <FIRST_NAME>ERIC</FIRST_NAME>
      <SECOND_NAME>BADEGE</SECOND_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE>
      <LISTED_ON>2012-12-31</LISTED_ON>
      <NATIONALITY><VALUE>Democratic Republic of the Congo</VALUE></NATIONALITY>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>6908100</DATAID>
      <FIRST_NAME>EXAMPLE UN ENTITY</FIRST_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE>
      <LISTED_ON>2013-01-01</LISTED_ON>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

describe('UN parser', () => {
  it('parses individuals and entities with programme, date and nationality', () => {
    const doc = parseXml<Record<string, unknown>>(UN_XML);
    const designations = parseUn(doc);
    expect(designations).toHaveLength(2);

    const person = designations.find((d) => d.sourceEntryId === '6907993');
    expect(person?.entityType).toBe('person');
    expect(person?.primaryName).toBe('ERIC BADEGE');
    expect(person?.program).toBe('DRC');
    expect(person?.designationDate).toBe('2012-12-31');
    expect(person?.payload.nationalities).toContain('Democratic Republic of the Congo');

    const org = designations.find((d) => d.sourceEntryId === '6908100');
    expect(org?.entityType).toBe('organization');
    expect(org?.primaryName).toBe('EXAMPLE UN ENTITY');
  });
});

// ─── UK and UN native-script names (issue #87) ──────────────────────────────────
//
// Published records, trimmed to their names. UK RUS1644 also publishes an empty
// <NonLatinName>; SHK0001 carries the leading line break the list writes on some
// names, and U+FFFD what a lossy decode leaves of an undecodable byte.

const NATIVE_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation>
    <UniqueID>GAC0076</UniqueID><OFSIGroupID>16850</OFSIGroupID>
    <Names><Name><Name1>Levan</Name1><Name6>Murusidze</Name6><NameType>Primary Name</NameType></Name></Names>
    <NonLatinNames>
      <NonLatinName>
        <NameNonLatinScript>ლევან მურუსიძე</NameNonLatinScript>
        <NonLatinScriptType>Georgian</NonLatinScriptType>
        <NonLatinScriptLanguage>Georgian</NonLatinScriptLanguage>
      </NonLatinName>
    </NonLatinNames>
    <IndividualEntityShip>Individual</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>GHR0179</UniqueID>
    <Names>
      <Name><Name1>Zhi</Name1><Name6>Chen</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name1>Zhi</Name1><Name6>CHEN</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Vincent</Name6><NameType>Alias</NameType></Name>
    </Names>
    <NonLatinNames>
      <NonLatinName><NameNonLatinScript>ចេន ហ្ស៊ី</NameNonLatinScript><NonLatinScriptType>Khmer</NonLatinScriptType></NonLatinName>
      <NonLatinName><NameNonLatinScript>陈志</NameNonLatinScript><NonLatinScriptType>Chinese</NonLatinScriptType></NonLatinName>
    </NonLatinNames>
    <IndividualEntityShip>Individual</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>AQD0007</UniqueID>
    <Names>
      <Name><Name6>AL MOULATHAMOUN</Name6><NameType>Primary name</NameType></Name>
      <Name><Name6>Les Enturbannes</Name6><NameType>Alias</NameType></Name>
    </Names>
    <NonLatinNames>
      <NonLatinName><NameNonLatinScript>الملثمون</NameNonLatinScript></NonLatinName>
      <NonLatinName><NameNonLatinScript>Les Enturbannés</NameNonLatinScript></NonLatinName>
    </NonLatinNames>
    <IndividualEntityShip>Entity</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>RUS1644</UniqueID>
    <Names><Name><Name1>God</Name1><Name2>Semenovich</Name2><Name6>NISANOV</Name6><NameType>Primary Name</NameType></Name></Names>
    <NonLatinNames>
      <NonLatinName>
        <NameNonLatinScript>Год Семёнович Нисанов </NameNonLatinScript>
        <NonLatinScriptType>Cyrillic</NonLatinScriptType>
      </NonLatinName>
      <NonLatinName><NonLatinScriptType>Cyrillic</NonLatinScriptType><NonLatinScriptLanguage>Russian</NonLatinScriptLanguage></NonLatinName>
    </NonLatinNames>
    <IndividualEntityShip>Individual</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>SHK0001</UniqueID>
    <Names><Name><Name1>Adalbi</Name1><Name6>SHKHAGOSHEV</Name6><NameType>Primary name</NameType></Name></Names>
    <NonLatinNames>
      <NonLatinName><NameNonLatinScript>
Шхагошев Адальби Люлевич</NameNonLatinScript></NonLatinName>
      <NonLatinName><NameNonLatinScript>Шхаго�ев</NameNonLatinScript></NonLatinName>
      <NonLatinName><NameNonLatinScript>   </NameNonLatinScript></NonLatinName>
    </NonLatinNames>
    <IndividualEntityShip>Individual</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>AFG0001</UniqueID>
    <Names><Name><Name6>HAJI KHAIRULLAH MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
  </Designation>
</Designations>`;

const NATIVE_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST>
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6908048</DATAID>
      <FIRST_NAME>SADDAM</FIRST_NAME><SECOND_NAME>HUSSEIN</SECOND_NAME><THIRD_NAME>AL-TIKRITI</THIRD_NAME>
      <REFERENCE_NUMBER>IQi.001</REFERENCE_NUMBER>
      <NAME_ORIGINAL_SCRIPT>صدام حسين التكريتي</NAME_ORIGINAL_SCRIPT>
      <COMMENTS1/>
      <INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>Abu Ali</ALIAS_NAME></INDIVIDUAL_ALIAS>
    </INDIVIDUAL>
    <INDIVIDUAL>
      <DATAID>6907993</DATAID>
      <FIRST_NAME>ERIC</FIRST_NAME><SECOND_NAME>BADEGE</SECOND_NAME>
      <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Eric Badegé</ALIAS_NAME></INDIVIDUAL_ALIAS>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>113236</DATAID>
      <FIRST_NAME>EGYPTIAN ISLAMIC JIHAD</FIRST_NAME>
      <REFERENCE_NUMBER>QDe.003</REFERENCE_NUMBER>
      <NAME_ORIGINAL_SCRIPT>الجهاد الاسلامي المصري</NAME_ORIGINAL_SCRIPT>
      <ENTITY_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Egyptian Al-Jihad</ALIAS_NAME></ENTITY_ALIAS>
    </ENTITY>
    <ENTITY>
      <DATAID>113237</DATAID>
      <FIRST_NAME>UNDECODED ORIGINAL</FIRST_NAME>
      <NAME_ORIGINAL_SCRIPT>الجهاد�</NAME_ORIGINAL_SCRIPT>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

describe('UK and UN native-script names (issue #87)', () => {
  it('UK: appends each NameNonLatinScript as an aka after the Names block, primary unchanged', () => {
    const records = parseUk(parseXml(NATIVE_UK_XML));
    expect(byEntryId(records, 'GAC0076')).toMatchObject({
      primaryName: 'Levan Murusidze',
      payload: { aliases: [{ name: 'ლევან მურუსიძე', nameType: 'aka' }] },
    });
    expect(byEntryId(records, 'GHR0179').payload.aliases).toEqual([
      { name: 'Zhi CHEN', nameType: 'aka' },
      { name: 'Vincent', nameType: 'aka' },
      { name: 'ចេន ហ្ស៊ី', nameType: 'aka' },
      { name: '陈志', nameType: 'aka' },
    ]);
  });

  it('UK: stores a Latin spelling the Names block strips of its diacritics, as published', () => {
    expect(byEntryId(parseUk(parseXml(NATIVE_UK_XML)), 'AQD0007').payload.aliases).toEqual([
      { name: 'Les Enturbannes', nameType: 'aka' },
      { name: 'الملثمون', nameType: 'aka' },
      { name: 'Les Enturbannés', nameType: 'aka' },
    ]);
  });

  it('UK: adds nothing for an empty, blank, or undecodable NameNonLatinScript, and trims a published line break', () => {
    const records = parseUk(parseXml(NATIVE_UK_XML));
    expect(byEntryId(records, 'RUS1644').payload.aliases).toEqual([
      { name: 'Год Семёнович Нисанов', nameType: 'aka' },
    ]);
    expect(byEntryId(records, 'SHK0001').payload.aliases).toEqual([
      { name: 'Шхагошев Адальби Люлевич', nameType: 'aka' },
    ]);
    expect(byEntryId(records, 'AFG0001').payload.aliases).toEqual([]);
  });

  it('UN: appends NAME_ORIGINAL_SCRIPT typed primary after the aliases, primary unchanged', () => {
    const records = parseUn(parseXml(NATIVE_UN_XML));
    expect(byEntryId(records, '6908048')).toMatchObject({
      primaryName: 'SADDAM HUSSEIN AL-TIKRITI',
      payload: {
        aliases: [
          { name: 'Abu Ali', nameType: 'low-quality-aka' },
          { name: 'صدام حسين التكريتي', nameType: 'primary' },
        ],
      },
    });
    expect(byEntryId(records, '113236').payload.aliases).toEqual([
      { name: 'Egyptian Al-Jihad', nameType: 'aka' },
      { name: 'الجهاد الاسلامي المصري', nameType: 'primary' },
    ]);
  });

  it('UN: a record without the element, or with an undecodable one, parses as before', () => {
    const records = parseUn(parseXml(NATIVE_UN_XML));
    expect(byEntryId(records, '6907993').payload.aliases).toEqual([
      { name: 'Eric Badegé', nameType: 'aka' },
    ]);
    expect(byEntryId(records, '113237').payload.aliases).toEqual([]);
  });

  it.each([
    ['UK', NATIVE_UK_XML, parseUk, streamUkFromText],
    ['UN', NATIVE_UN_XML, parseUn, streamUnFromText],
  ] as const)(
    '%s: streams the same native-script names the buffered parser reads',
    async (_label, xml, parse, stream) => {
      const oracle = parse(parseXml(xml));
      for (const size of CHUNK_SIZES) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `chunk size ${size}`).toEqual(oracle);
      }
    },
  );
});

describe('sanctions parser sparsity and alias quality', () => {
  it('preserves multiple OFAC standard aliases and weak-alias provenance', () => {
    const doc = parseXml<Record<string, unknown>>(`
      <sdnList>
        <sdnEntry>
          <uid>12345</uid>
          <firstName>Example</firstName><lastName>Person</lastName>
          <sdnType>Individual</sdnType>
          <akaList>
            <aka><category>strong</category><firstName>Example</firstName><lastName>Alias</lastName></aka>
            <aka><category>weak</category><lastName>Shortname</lastName></aka>
          </akaList>
          <idList><id><idType>Passport</idType><idNumber>P123</idNumber></id></idList>
          <addressList><address><city>Test City</city><country>Testland</country></address></addressList>
          <dateOfBirthList><dateOfBirthItem><dateOfBirth>1980-01-02</dateOfBirth></dateOfBirthItem></dateOfBirthList>
          <nationalityList><nationality><country>Testland</country></nationality></nationalityList>
          <unexpected><nested>ignored</nested></unexpected>
        </sdnEntry>
      </sdnList>
    `);
    const [designation] = parseOfac(doc, 'ofac_sdn');
    expect(designation).toMatchObject({
      sourceEntryId: '12345',
      entityType: 'person',
      primaryName: 'Example Person',
    });
    expect(designation?.payload.aliases).toEqual([
      { name: 'Example Alias', nameType: 'aka' },
      { name: 'Shortname', nameType: 'low-quality-aka' },
    ]);
    expect(designation?.payload.identifiers).toEqual([{ type: 'Passport', value: 'P123' }]);
    expect(designation?.payload.addresses).toEqual([
      { full: 'Test City, Testland', country: 'Testland' },
    ]);
    expect(designation?.payload.datesOfBirth).toEqual([{ date: '1980-01-02' }]);
    expect(designation?.payload.nationalities).toEqual(['Testland']);
  });

  it('preserves UN high/low aliases and sparse document fields', () => {
    const doc = parseXml<Record<string, unknown>>(`
      <CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
        <DATAID>67890</DATAID><FIRST_NAME>PUBLIC</FIRST_NAME><SECOND_NAME>EXAMPLE</SECOND_NAME>
        <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Public Alias</ALIAS_NAME></INDIVIDUAL_ALIAS>
        <INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>P. Example</ALIAS_NAME></INDIVIDUAL_ALIAS>
        <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>X1</NUMBER></INDIVIDUAL_DOCUMENT>
        <UNEXPECTED_FIELD>ignored</UNEXPECTED_FIELD>
      </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>
    `);
    const [designation] = parseUn(doc);
    expect(designation?.payload.aliases).toEqual([
      { name: 'Public Alias', nameType: 'aka' },
      { name: 'P. Example', nameType: 'low-quality-aka' },
    ]);
    expect(designation?.payload.identifiers).toEqual([{ type: 'Passport', value: 'X1' }]);
    expect(designation?.payload.addresses).toEqual([]);
    expect(designation?.payload.datesOfBirth).toEqual([]);
  });

  it('types each UK name by its AliasStrength: low quality is weak, good quality and none are aka', () => {
    const doc = parseXml<Record<string, unknown>>(`
      <Designations><Designation>
        <UniqueID>AFG0009</UniqueID>
        <Names>
          <Name><Name6>ABDUL GHANI</Name6><NameType>Primary Name</NameType></Name>
          <Name><Name6>BARADAR AKHUND</Name6><NameType>Alias</NameType><AliasStrength>Good quality a.k.a</AliasStrength></Name>
          <Name><Name6>Mudir</Name6><NameType>Alias</NameType><AliasStrength>Low quality a.k.a</AliasStrength></Name>
          <Name><Name6>GHANI</Name6><NameType>Primary Name Variation</NameType><AliasStrength>Low quality a.k.a</AliasStrength></Name>
          <Name><Name6>Baradar</Name6><NameType>Alias</NameType><AliasStrength/></Name>
          <Name><Name6>Brother</Name6><NameType>Alias</NameType></Name>
        </Names>
        <NonLatinNames><NonLatinName><NameNonLatinScript>عبدالغنی برادر</NameNonLatinScript></NonLatinName></NonLatinNames>
        <IndividualEntityShip>Individual</IndividualEntityShip>
      </Designation></Designations>
    `);
    const [designation] = parseUk(doc);
    expect(designation?.primaryName).toBe('ABDUL GHANI');
    expect(designation?.payload.aliases).toEqual([
      { name: 'BARADAR AKHUND', nameType: 'aka' },
      { name: 'Mudir', nameType: 'low-quality-aka' },
      { name: 'GHANI', nameType: 'low-quality-aka' },
      { name: 'Baradar', nameType: 'aka' },
      { name: 'Brother', nameType: 'aka' },
      { name: 'عبدالغنی برادر', nameType: 'aka' },
    ]);
  });

  it('types a UN alias by its QUALITY: f.k.a. is a former name, Low is weak, every other value is aka', () => {
    const doc = parseXml<Record<string, unknown>>(`
      <CONSOLIDATED_LIST><ENTITIES><ENTITY>
        <DATAID>690752</DATAID><FIRST_NAME>TANCHON COMMERCIAL BANK</FIRST_NAME><REFERENCE_NUMBER>KPe.003</REFERENCE_NUMBER>
        <ENTITY_ALIAS><QUALITY>f.k.a.</QUALITY><ALIAS_NAME>CHANGGWANG CREDIT BANK</ALIAS_NAME></ENTITY_ALIAS>
        <ENTITY_ALIAS><QUALITY>a.k.a.</QUALITY><ALIAS_NAME>Tanchon Bank</ALIAS_NAME></ENTITY_ALIAS>
        <ENTITY_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>TCB</ALIAS_NAME></ENTITY_ALIAS>
        <ENTITY_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Danchon Bank</ALIAS_NAME></ENTITY_ALIAS>
        <ENTITY_ALIAS><QUALITY/><ALIAS_NAME>Tanchon</ALIAS_NAME></ENTITY_ALIAS>
      </ENTITY></ENTITIES></CONSOLIDATED_LIST>
    `);
    expect(parseUn(doc)[0]?.payload.aliases).toEqual([
      { name: 'CHANGGWANG CREDIT BANK', nameType: 'fka' },
      { name: 'Tanchon Bank', nameType: 'aka' },
      { name: 'TCB', nameType: 'low-quality-aka' },
      { name: 'Danchon Bank', nameType: 'aka' },
      { name: 'Tanchon', nameType: 'aka' },
    ]);
  });

  it('types an OFAC standard f.k.a. as a former name, unless the list calls it weak', () => {
    const doc = parseXml<Record<string, unknown>>(`
      <sdnList><sdnEntry>
        <uid>9640</uid><lastName>EXAMPLE TRADING</lastName><sdnType>Entity</sdnType>
        <akaList>
          <aka><uid>1</uid><type>a.k.a.</type><category>strong</category><lastName>EXAMPLE CO</lastName></aka>
          <aka><uid>2</uid><type>f.k.a.</type><category>strong</category><lastName>FORMER TRADING</lastName></aka>
          <aka><uid>3</uid><type>f.k.a.</type><category>weak</category><lastName>FORMER</lastName></aka>
          <aka><uid>4</uid><category>strong</category><lastName>UNTYPED</lastName></aka>
        </akaList>
      </sdnEntry></sdnList>
    `);
    expect(parseOfac(doc, 'ofac_sdn')[0]?.payload.aliases).toEqual([
      { name: 'EXAMPLE CO', nameType: 'aka' },
      { name: 'FORMER TRADING', nameType: 'fka' },
      { name: 'FORMER', nameType: 'low-quality-aka' },
      { name: 'UNTYPED', nameType: 'aka' },
    ]);
  });

  it('normalizes a sparse OFAC standard entry carrying only a uid and a surname', () => {
    const [designation] = parseOfac(
      parseXml(
        '<sdnList><sdnEntry><uid>777</uid><lastName>SOLENAME</lastName></sdnEntry></sdnList>',
      ),
      'ofac_sdn',
    );
    expect(designation).toMatchObject({
      id: 'ofac_sdn:777',
      sourceEntryId: '777',
      primaryName: 'SOLENAME',
      entityType: 'unknown',
    });
  });

  it('drops entries whose source published no stable identifier', () => {
    const ofacStandard = parseOfac(
      parseXml(
        '<sdnList><sdnEntry><firstName>No</firstName><lastName>Uid</lastName></sdnEntry></sdnList>',
      ),
      'ofac_sdn',
    );
    const ofacAdvanced = parseOfac(
      parseXml(
        '<Sanctions><DistinctParties><DistinctParty><Profile><Identity><Alias Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>No Ref</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity></Profile></DistinctParty></DistinctParties></Sanctions>',
      ),
      'ofac_sdn',
    );
    const eu = parseEu(
      parseXml(
        '<export><sanctionEntity><nameAlias wholeName="Acme SA"/></sanctionEntity></export>',
      ),
    );
    const uk = parseUk(
      parseXml(
        '<Designations><Designation><Names><Name><Name6>Acme Ltd</Name6></Name></Names></Designation></Designations>',
      ),
    );
    const un = parseUn(
      parseXml(
        '<CONSOLIDATED_LIST><ENTITIES><ENTITY><FIRST_NAME>ACME UN</FIRST_NAME></ENTITY></ENTITIES></CONSOLIDATED_LIST>',
      ),
    );
    expect({ ofacStandard, ofacAdvanced, eu, uk, un }).toEqual({
      ofacStandard: [],
      ofacAdvanced: [],
      eu: [],
      uk: [],
      un: [],
    });
  });

  it('drops a name that decoded to a replacement character, and keeps it out of the aliases', () => {
    // What a lossy UTF-8 decode leaves behind for the invalid byte pair `c3 28`.
    const undecodable = '\uFFFD(';
    expect(
      parseOfac(
        parseXml(
          `<sdnList><sdnEntry><uid>801</uid><lastName>${undecodable}</lastName></sdnEntry></sdnList>`,
        ),
        'ofac_sdn',
      ),
    ).toHaveLength(0);

    const [designation] = parseOfac(
      parseXml(
        `<sdnList><sdnEntry><uid>802</uid><lastName>Readable Co</lastName><akaList><aka><lastName>${undecodable}</lastName></aka><aka><lastName>Readable Trading</lastName></aka></akaList></sdnEntry></sdnList>`,
      ),
      'ofac_sdn',
    );
    expect(designation?.payload.aliases).toEqual([{ name: 'Readable Trading', nameType: 'aka' }]);
  });

  it('drops nameless OFAC standard and GLEIF entries instead of naming them "Unknown"', () => {
    expect(
      parseOfac(parseXml('<sdnList><sdnEntry><uid>42</uid></sdnEntry></sdnList>'), 'ofac_sdn'),
    ).toEqual([]);
    expect(
      parseLeiLevel1(
        parseXml(
          '<LEIData><LEIRecords><LEIRecord><LEI>5493001KJTIIGC8Y1R12</LEI><Entity/></LEIRecord></LEIRecords></LEIData>',
        ),
      ),
    ).toEqual([]);
  });

  it('drops nameless OFAC advanced, EU, UK, and UN entries', () => {
    const ofac = parseOfac(
      parseXml(
        '<Sanctions><DistinctParties><DistinctParty FixedRef="1"><Profile/></DistinctParty></DistinctParties></Sanctions>',
      ),
      'ofac_sdn',
    );
    const eu = parseEu(
      parseXml(
        '<export><sanctionEntity logicalId="1"><subjectType code="person"/></sanctionEntity></export>',
      ),
    );
    const uk = parseUk(
      parseXml('<Designations><Designation><UniqueID>1</UniqueID></Designation></Designations>'),
    );
    const un = parseUn(
      parseXml(
        '<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>1</DATAID></INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>',
      ),
    );
    expect({ ofac, eu, uk, un }).toEqual({ ofac: [], eu: [], uk: [], un: [] });
  });
});

// ─── Detail groups already populated (pinned before issue #22) ─────────────────
//
// The groups each normalizer read before the detail-group fix, in the shape it
// read them — dates in their ISO 8601 form (issue #39). The fix widens what each
// group reads; none of these must change.

describe('sanctions detail groups — shapes that were already read', () => {
  it('OFAC advanced: one Birthdate and one Place of Birth stay one paired entry', () => {
    const [d] = parseOfac(
      parseXml(`<Sanctions>
        <ReferenceValueSets>
          <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
          <FeatureTypeValues><FeatureType ID="8">Birthdate</FeatureType><FeatureType ID="9">Place of Birth</FeatureType></FeatureTypeValues>
        </ReferenceValueSets>
        <DistinctParties><DistinctParty FixedRef="1"><Profile ID="1"><Identity ID="1">
          <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>One Person</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
          </Identity>
          ${ofacBirthdate(['1962-11-23', '1962-11-23'], ['1962-11-23', '1962-11-23'])}
          <Feature ID="2" FeatureTypeID="9"><FeatureVersion ID="2"><VersionDetail DetailTypeID="1432">Caracas, Venezuela</VersionDetail></FeatureVersion></Feature>
        </Profile></DistinctParty></DistinctParties>
      </Sanctions>`),
      'ofac_sdn',
    );
    expect(d?.payload.datesOfBirth).toEqual([{ date: '1962-11-23', place: 'Caracas, Venezuela' }]);
  });

  it('OFAC standard: identifiers, the address order, dates, and nationalities', () => {
    const [d] = parseOfac(
      parseXml(`<sdnList><sdnEntry><uid>9</uid><lastName>ORDER CO</lastName>
        <idList><id><idType>Cedula No.</idType><idNumber>5892464</idNumber><idCountry>Venezuela</idCountry></id></idList>
        <addressList><address><address1>1 Main</address1><address2>Unit 2</address2><city>Caracas</city><stateOrProvince>Capital District</stateOrProvince><postalCode>1010</postalCode><country>Venezuela</country></address></addressList>
        <dateOfBirthList><dateOfBirthItem><dateOfBirth>23 Nov 1962</dateOfBirth></dateOfBirthItem></dateOfBirthList>
        <nationalityList><nationality><country>Venezuela</country></nationality></nationalityList>
      </sdnEntry></sdnList>`),
      'ofac_sdn',
    );
    expect(d?.payload).toMatchObject({
      identifiers: [{ type: 'Cedula No.', value: '5892464', country: 'Venezuela' }],
      addresses: [
        {
          full: '1 Main, Unit 2, Caracas, Capital District, 1010, Venezuela',
          country: 'Venezuela',
        },
      ],
      datesOfBirth: [{ date: '1962-11-23' }],
      nationalities: ['Venezuela'],
    });
  });

  it('EU: a full birthdate and the citizenship country', () => {
    const [d] = parseEu(
      parseXml(`<export><sanctionEntity logicalId="1"><subjectType code="person"/>
        <nameAlias wholeName="Full Date Person" strong="true"/>
        <birthdate birthdate="1960-04-10" year="1960"/>
        <citizenship countryIso2Code="US" countryDescription="UNITED STATES"/>
      </sanctionEntity></export>`),
    );
    expect(d?.payload.datesOfBirth).toEqual([{ date: '1960-04-10' }]);
    expect(d?.payload.nationalities).toEqual(['UNITED STATES']);
  });

  it('UN: a document with its issuing country, DATE and YEAR births, and nationalities', () => {
    const [d] = parseUn(
      parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
        <DATAID>1</DATAID><FIRST_NAME>DOC</FIRST_NAME><SECOND_NAME>PERSON</SECOND_NAME>
        <NATIONALITY><VALUE>Oman</VALUE><VALUE>Yemen</VALUE></NATIONALITY>
        <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1965-12-28</DATE></INDIVIDUAL_DATE_OF_BIRTH>
        <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>APPROXIMATELY</TYPE_OF_DATE><YEAR>1966</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
        <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>03824970</NUMBER><ISSUING_COUNTRY>Oman</ISSUING_COUNTRY></INDIVIDUAL_DOCUMENT>
      </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
    );
    expect(d?.payload).toMatchObject({
      identifiers: [{ type: 'Passport', value: '03824970', country: 'Oman' }],
      datesOfBirth: [{ date: '1965-12-28' }, { date: '1966', circa: true }],
      nationalities: ['Oman', 'Yemen'],
    });
  });
});

// ─── Shapes pinned before the date and identifier reads widened ─────────────────
//
// What each normalizer already produced for a day-precision date, an exact flag,
// and a descriptive feature. Widening the date and identifier reads (issues #39,
// #40, #45) must leave every one of these unchanged.

describe('sanctions detail groups — exact dates and descriptive features stay as read', () => {
  it('OFAC advanced: a day DatePeriod with Approximate="false" is a day, with no circa flag', () => {
    const [d] = parseOfac(
      parseXml(`<Sanctions>
        <ReferenceValueSets>
          <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
          <FeatureTypeValues><FeatureType ID="8">Birthdate</FeatureType></FeatureTypeValues>
        </ReferenceValueSets>
        <DistinctParties><DistinctParty FixedRef="2674"><Profile ID="2674"><Identity ID="1">
          <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>Day Person</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
          </Identity>
          <Feature ID="1" FeatureTypeID="8"><FeatureVersion ID="1"><DatePeriod CalendarTypeID="1">
            <Start Approximate="false"><From><Year>1948</Year><Month>12</Month><Day>10</Day></From><To><Year>1948</Year><Month>12</Month><Day>10</Day></To></Start>
            <End Approximate="false"><From><Year>1948</Year><Month>12</Month><Day>10</Day></From><To><Year>1948</Year><Month>12</Month><Day>10</Day></To></End>
          </DatePeriod></FeatureVersion></Feature>
        </Profile></DistinctParty></DistinctParties>
      </Sanctions>`),
      'ofac_sdn',
    );
    expect(d?.payload.datesOfBirth).toEqual([{ date: '1948-12-10' }]);
  });

  it('OFAC advanced: descriptive text, lookup, and country features never reach identifiers', () => {
    const [d] = parseOfac(
      parseXml(`<Sanctions>
        <ReferenceValueSets>
          <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
          <FeatureTypeValues>
            <FeatureType ID="3">Vessel Flag</FeatureType>
            <FeatureType ID="4">Vessel Owner</FeatureType>
            <FeatureType ID="26">Title</FeatureType>
            <FeatureType ID="47">Aircraft Model</FeatureType>
            <FeatureType ID="224">Gender</FeatureType>
            <FeatureType ID="365">Nationality of Registration</FeatureType>
          </FeatureTypeValues>
          <IDRegDocTypeValues><IDRegDocType ID="1626">Vessel Registration Identification</IDRegDocType></IDRegDocTypeValues>
        </ReferenceValueSets>
        <IDRegDocuments><IDRegDocument IDRegDocTypeID="1626" IdentityID="9001"><IDRegistrationNo>IMO 7303803</IDRegistrationNo></IDRegDocument></IDRegDocuments>
        <DistinctParties><DistinctParty FixedRef="4238"><Profile ID="4238"><Identity ID="9001">
          <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>MAR AZUL</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
          </Identity>
          <Feature FeatureTypeID="3"><FeatureVersion><VersionDetail DetailTypeID="1432">Cuba</VersionDetail></FeatureVersion></Feature>
          <Feature FeatureTypeID="4"><FeatureVersion><VersionDetail DetailTypeID="1432">Samir de Navegacion S.A.</VersionDetail></FeatureVersion></Feature>
          <Feature FeatureTypeID="26"><FeatureVersion><VersionDetail DetailTypeID="1432">Director</VersionDetail></FeatureVersion></Feature>
          <Feature FeatureTypeID="47"><FeatureVersion><VersionDetail DetailTypeID="1432">IL-76TD</VersionDetail></FeatureVersion></Feature>
          <Feature FeatureTypeID="224"><FeatureVersion><VersionDetail DetailTypeID="1431" DetailReferenceID="91526" /></FeatureVersion></Feature>
          <Feature FeatureTypeID="365"><FeatureVersion><VersionLocation LocationID="1" /></FeatureVersion></Feature>
        </Profile></DistinctParty></DistinctParties>
      </Sanctions>`),
      'ofac_sdn',
    );
    expect(d?.payload.identifiers).toEqual([
      { type: 'Vessel Registration Identification', value: 'IMO 7303803' },
    ]);
  });

  it('EU: a full birthdate published with circa="false" carries no circa flag', () => {
    const [d] = parseEu(
      parseXml(`<export><sanctionEntity logicalId="1"><subjectType code="person"/>
        <nameAlias wholeName="Exact Date Person" strong="true"/>
        <birthdate circa="false" birthdate="1960-04-10" dayOfMonth="10" monthOfYear="4" year="1960" city="" countryIso2Code="00" countryDescription="UNKNOWN"/>
      </sanctionEntity></export>`),
    );
    expect(d?.payload.datesOfBirth).toEqual([{ date: '1960-04-10' }]);
  });

  it('UN: an EXACT date and an offset-free LISTED_ON pass through unchanged', () => {
    const [d] = parseUn(
      parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
        <DATAID>6907993</DATAID><FIRST_NAME>ERIC</FIRST_NAME><SECOND_NAME>BADEGE</SECOND_NAME>
        <LISTED_ON>2012-12-31</LISTED_ON>
        <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1971-01-01</DATE></INDIVIDUAL_DATE_OF_BIRTH>
      </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
    );
    expect(d?.designationDate).toBe('2012-12-31');
    expect(d?.payload.datesOfBirth).toEqual([{ date: '1971-01-01' }]);
  });

  it('UK: a designation that publishes no contact details keeps its document identifiers', () => {
    const [d] = parseUk(
      parseXml(`<Designations><Designation><UniqueID>RUS1000</UniqueID>
        <Names><Name><Name6>EXAMPLE TRADING LLC</Name6><NameType>Primary Name</NameType></Name></Names>
        <IndividualEntityShip>Entity</IndividualEntityShip>
        <EntityDetails><Entity><BusinessRegistrationNumbers><BusinessRegistrationNumber>1027700132195</BusinessRegistrationNumber></BusinessRegistrationNumbers></Entity></EntityDetails>
      </Designation></Designations>`),
    );
    expect(d?.payload.identifiers).toEqual([
      { type: 'Business Registration Number', value: '1027700132195' },
    ]);
  });
});

// ─── Published designation details (issue #22) ─────────────────────────────────
//
// Each source publishes identifiers, addresses, dates and places of birth, and
// nationalities; each normalizer must carry them. Absence stays absence: no
// empty, `UNKNOWN`, or `undetermined` value, no group inferred from another, and
// no date paired with a place unless the record publishes exactly one of each.

/**
 * OFAC advanced in the published cross-reference shape. `<Locations>` and
 * `<IDRegDocuments>` sit between the reference sets and the parties, and every
 * link is a numeric id resolved through `<ReferenceValueSets>`: a `Location`
 * feature's `VersionLocation` → `<Location>` parts + `LocationCountry`; a
 * Nationality/Citizenship feature → a `<Location>` whose only part is the
 * type-1 country name; an `<IDRegDocument IdentityID>` → the party's
 * `<Identity ID>`. Location 500 lists its parts out of address order and
 * carries original-script variants; Location 80 is OFAC's `undetermined`
 * placeholder; Location 424242 is never published (a dangling reference).
 */
const DETAIL_OFAC_ADVANCED_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ADVANCED_XML">
  <DateOfIssue CalendarTypeID="1"><Year>2026</Year><Month>9</Month><Day>23</Day></DateOfIssue>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1400">A.K.A.</AliasType><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <AreaCodeValues>
      <AreaCode ID="11216" CountryID="11216" Description="Venezuela" AreaCodeTypeID="1">VE</AreaCode>
      <AreaCode ID="11291" CountryID="11291" Description="undetermined" AreaCodeTypeID="1" />
    </AreaCodeValues>
    <CountryValues>
      <Country ID="11115" ISO2="JP">Japan</Country>
      <Country ID="11216" ISO2="VE">Venezuela</Country>
      <Country ID="11291">undetermined</Country>
    </CountryValues>
    <FeatureTypeValues>
      <FeatureType ID="8" FeatureTypeGroupID="1">Birthdate</FeatureType>
      <FeatureType ID="9" FeatureTypeGroupID="1">Place of Birth</FeatureType>
      <FeatureType ID="10" FeatureTypeGroupID="1">Nationality Country</FeatureType>
      <FeatureType ID="11" FeatureTypeGroupID="1">Citizenship Country</FeatureType>
      <FeatureType ID="25" FeatureTypeGroupID="1">Location</FeatureType>
      <FeatureType ID="224" FeatureTypeGroupID="1">Gender</FeatureType>
    </FeatureTypeValues>
    <IDRegDocTypeValues>
      <IDRegDocType ID="1570">Cedula No.</IDRegDocType>
      <IDRegDocType ID="1571">Passport</IDRegDocType>
    </IDRegDocTypeValues>
    <ListValues><List ID="1550">SDN List</List></ListValues>
    <LocPartTypeValues>
      <LocPartType ID="1">Unknown</LocPartType>
      <LocPartType ID="1450">REGION</LocPartType>
      <LocPartType ID="1451">ADDRESS1</LocPartType>
      <LocPartType ID="1452">ADDRESS2</LocPartType>
      <LocPartType ID="1453">ADDRESS3</LocPartType>
      <LocPartType ID="1454">CITY</LocPartType>
      <LocPartType ID="1455">STATE/PROVINCE</LocPartType>
      <LocPartType ID="1456">POSTAL CODE</LocPartType>
    </LocPartTypeValues>
    <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
    <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <Locations>
    <Location ID="80">
      <LocationAreaCode AreaCodeID="11291" />
      <FeatureVersionReference FeatureVersionID="200080" />
    </Location>
    <Location ID="34442">
      <LocationAreaCode AreaCodeID="11216" />
      <LocationCountry CountryID="11216" CountryRelevanceID="1413" />
      <LocationPart LocPartTypeID="1454">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Caracas</Value></LocationPartValue>
      </LocationPart>
      <LocationPart LocPartTypeID="1455">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Capital District</Value></LocationPartValue>
      </LocationPart>
      <FeatureVersionReference FeatureVersionID="234442" />
    </Location>
    <Location ID="186216">
      <LocationPart LocPartTypeID="1">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Venezuela</Value></LocationPartValue>
      </LocationPart>
      <FeatureVersionReference FeatureVersionID="22000" />
      <FeatureVersionReference FeatureVersionID="31000" />
      <FeatureVersionReference FeatureVersionID="31001" />
    </Location>
    <Location ID="186300">
      <LocationPart LocPartTypeID="1">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Japan</Value></LocationPartValue>
      </LocationPart>
    </Location>
    <Location ID="500">
      <LocationAreaCode AreaCodeID="11115" />
      <LocationCountry CountryID="11115" CountryRelevanceID="1413" />
      <LocationPart LocPartTypeID="1456">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>453-0015</Value></LocationPartValue>
      </LocationPart>
      <LocationPart LocPartTypeID="1454">
        <LocationPartValue Primary="false" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment>Japanese</Comment><Value>名古屋市</Value></LocationPartValue>
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Nagoya</Value></LocationPartValue>
      </LocationPart>
      <LocationPart LocPartTypeID="1452">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>Suzuki &amp; Sons Building</Value></LocationPartValue>
      </LocationPart>
      <LocationPart LocPartTypeID="1451">
        <LocationPartValue Primary="true" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment /><Value>1-117 Shukuatocho, Nakamura Ward</Value></LocationPartValue>
        <LocationPartValue Primary="false" LocPartValueTypeID="1" LocPartValueStatusID="1"><Comment>Japanese</Comment><Value>1-117 宿跡町中村区</Value></LocationPartValue>
      </LocationPart>
    </Location>
  </Locations>
  <IDRegDocuments>
    <IDRegDocument ID="14375" IDRegDocTypeID="1570" IdentityID="14494" IssuedBy-CountryID="11216" ValidityID="1">
      <Comment />
      <IDRegistrationNo>5892464</IDRegistrationNo>
      <IssuingAuthority />
      <DocumentedNameReference DocumentedNameID="29345" />
    </IDRegDocument>
    <IDRegDocument ID="20001" IDRegDocTypeID="1571" IdentityID="7000" ValidityID="1">
      <Comment />
      <IDRegistrationNo>TZ0981234</IDRegistrationNo>
    </IDRegDocument>
    <IDRegDocument ID="20002" IDRegDocTypeID="1571" IdentityID="7000" ValidityID="1">
      <Comment />
      <IDRegistrationNo>TZ0981234</IDRegistrationNo>
    </IDRegDocument>
    <IDRegDocument ID="20003" IDRegDocTypeID="1570" IdentityID="7000" IssuedBy-CountryID="11115" ValidityID="1">
      <Comment />
      <IDRegistrationNo>JP-44</IDRegistrationNo>
    </IDRegDocument>
    <IDRegDocument ID="20004" IDRegDocTypeID="1570" IdentityID="99999" IssuedBy-CountryID="11216" ValidityID="1">
      <Comment />
      <IDRegistrationNo>ORPHAN-1</IDRegistrationNo>
    </IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>
    <DistinctParty FixedRef="22790">
      <Comment />
      <Profile ID="22790" PartySubTypeID="4">
        <Identity ID="14494" FixedRef="22790" Primary="true" False="false">
          <Alias FixedRef="22790" AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="29345" FixedRef="22790" DocNameStatusID="1">
              <DocumentedNamePart><NamePartValue NamePartGroupID="57052">MADURO MOROS</NamePartValue></DocumentedNamePart>
              <DocumentedNamePart><NamePartValue NamePartGroupID="57053">Nicolas</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
        </Identity>
        <Feature ID="24258" FeatureTypeID="224">
          <FeatureVersion ID="21997" ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1431" DetailReferenceID="91526" /></FeatureVersion>
          <IdentityReference IdentityID="14494" IdentityFeatureLinkTypeID="1" />
        </Feature>
        <Feature ID="24259" FeatureTypeID="8">
          <FeatureVersion ID="21998" ReliabilityID="1">
            <Comment />
            <DatePeriod CalendarTypeID="1">
              <Start Approximate="false"><From><Year>1962</Year><Month>11</Month><Day>23</Day></From><To><Year>1962</Year><Month>11</Month><Day>23</Day></To></Start>
              <End Approximate="false"><From><Year>1962</Year><Month>11</Month><Day>23</Day></From><To><Year>1962</Year><Month>11</Month><Day>23</Day></To></End>
            </DatePeriod>
            <VersionDetail DetailTypeID="1430" />
          </FeatureVersion>
          <IdentityReference IdentityID="14494" IdentityFeatureLinkTypeID="1" />
        </Feature>
        <Feature ID="24260" FeatureTypeID="9">
          <FeatureVersion ID="21999" ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1432">Caracas, Venezuela</VersionDetail></FeatureVersion>
          <IdentityReference IdentityID="14494" IdentityFeatureLinkTypeID="1" />
        </Feature>
        <Feature ID="24261" FeatureTypeID="11">
          <FeatureVersion ID="22000" ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1433" /><VersionLocation LocationID="186216" /></FeatureVersion>
          <IdentityReference IdentityID="14494" IdentityFeatureLinkTypeID="1" />
        </Feature>
        <Feature ID="184442" FeatureTypeID="25">
          <FeatureVersion ID="234442" ReliabilityID="1"><Comment /><VersionLocation LocationID="34442" /></FeatureVersion>
          <IdentityReference IdentityID="14494" IdentityFeatureLinkTypeID="1" />
        </Feature>
      </Profile>
    </DistinctParty>
    <DistinctParty FixedRef="30001">
      <Comment />
      <Profile ID="30001" PartySubTypeID="4">
        <Identity ID="7000" FixedRef="30001" Primary="true" False="false">
          <Alias FixedRef="30001" AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="1"><DocumentedNamePart><NamePartValue>TANAKA Hiro</NamePartValue></DocumentedNamePart></DocumentedName>
          </Alias>
        </Identity>
        ${ofacBirthdate(['1970-01-02', '1970-01-02'], ['1970-01-02', '1970-01-02'])}
        ${ofacBirthdate(['1971-01-01', '1971-01-01'], ['1971-12-31', '1971-12-31'])}
        <Feature ID="32" FeatureTypeID="9">
          <FeatureVersion ID="32"><VersionDetail DetailTypeID="1432">Nagoya, Japan</VersionDetail></FeatureVersion>
        </Feature>
        <Feature ID="33" FeatureTypeID="10">
          <FeatureVersion ID="31000"><VersionLocation LocationID="186216" /></FeatureVersion>
        </Feature>
        <Feature ID="34" FeatureTypeID="11">
          <FeatureVersion ID="31001"><VersionLocation LocationID="186216" /></FeatureVersion>
        </Feature>
        <Feature ID="35" FeatureTypeID="10">
          <FeatureVersion ID="35"><VersionLocation LocationID="186300" /></FeatureVersion>
        </Feature>
        <Feature ID="36" FeatureTypeID="25">
          <FeatureVersion ID="36"><VersionLocation LocationID="500" /></FeatureVersion>
        </Feature>
        <Feature ID="37" FeatureTypeID="25">
          <FeatureVersion ID="37"><VersionLocation LocationID="80" /></FeatureVersion>
        </Feature>
        <Feature ID="38" FeatureTypeID="25">
          <FeatureVersion ID="38"><VersionLocation LocationID="424242" /></FeatureVersion>
        </Feature>
        <Feature ID="39" FeatureTypeID="25">
          <FeatureVersion ID="39"><VersionLocation LocationID="34442" /></FeatureVersion>
        </Feature>
      </Profile>
    </DistinctParty>
    <DistinctParty FixedRef="30002">
      <Comment />
      <Profile ID="30002" PartySubTypeID="4">
        <Identity ID="7001" FixedRef="30002" Primary="true" False="false">
          <Alias FixedRef="30002" AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="2"><DocumentedNamePart><NamePartValue>SPARSE Party</NamePartValue></DocumentedNamePart></DocumentedName>
          </Alias>
        </Identity>
      </Profile>
    </DistinctParty>
  </DistinctParties>
  <ProfileRelationships><ProfileRelationship ID="1" From-ProfileID="30001" To-ProfileID="22790" /></ProfileRelationships>
  <SanctionsEntries>
    <SanctionsEntry ID="1" ProfileID="22790" ListID="1550">
      <EntryEvent ID="1"><Date><Year>2017</Year><Month>7</Month><Day>31</Day></Date></EntryEvent>
      <SanctionsMeasure ID="1"><Comment>VENEZUELA</Comment></SanctionsMeasure>
    </SanctionsEntry>
  </SanctionsEntries>
</Sanctions>`;

/** EU `sanctionEntity` shapes: entity 507 as published, plus a sparse entity. */
const DETAIL_EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  <sanctionEntity designationDetails="" unitedNationId="" euReferenceNumber="EU.513.75" logicalId="507">
    <regulation regulationType="amendment" publicationDate="2003-05-20" programme="TAQA" logicalId="732" />
    <subjectType code="person" classificationCode="P"/>
    <nameAlias firstName="Abdul Rahman" middleName="" lastName="Yasin" wholeName="Abdul Rahman Yasin" strong="true" logicalId="1190"/>
    <citizenship region="" countryIso2Code="US" countryDescription="UNITED STATES" logicalId="70"/>
    <birthdate circa="false" calendarType="GREGORIAN" city="Bloomington, Indiana" zipCode="" birthdate="1960-04-10" dayOfMonth="10" monthOfYear="4" year="1960" region="" place="" countryIso2Code="US" countryDescription="UNITED STATES" logicalId="223"/>
    <birthdate circa="false" calendarType="GREGORIAN" city="" zipCode="" year="1961" region="" place="" countryIso2Code="00" countryDescription="UNKNOWN" logicalId="224"/>
    <birthdate circa="false" calendarType="GREGORIAN" city="" zipCode="" region="" place="" countryIso2Code="00" countryDescription="UNKNOWN" logicalId="225"/>
    <address city="" street="" poBox="" zipCode="" region="" place="" asAtListingTime="false" countryIso2Code="00" countryDescription="UNKNOWN" logicalId="172">
      <remark>SSN 156-92-9858 (USA)</remark>
    </address>
    <address city="Yangon" street="Corner of Ahlone road &amp; Kannar road" poBox="" zipCode="11011" region="" place="" countryIso2Code="MM" countryDescription="MYANMAR" logicalId="173"/>
    <identification diplomatic="false" knownExpired="false" knownFalse="false" number="SSN 156-92-9858" identificationTypeCode="id" identificationTypeDescription="National identification card" countryIso2Code="US" countryDescription="UNITED STATES" logicalId="428">
      <remark>(usa national identification no)</remark>
    </identification>
    <identification number="M0887925" identificationTypeCode="other" identificationTypeDescription="Other identification number" countryIso2Code="00" countryDescription="UNKNOWN" logicalId="9"/>
    <identification number="27082171" identificationTypeCode="passport" identificationTypeDescription="National passport" countryIso2Code="US" countryDescription="UNITED STATES" logicalId="8"/>
    <identification number="27082171" identificationTypeCode="passport" identificationTypeDescription="National passport" countryIso2Code="US" countryDescription="UNITED STATES" logicalId="10"/>
  </sanctionEntity>
  <sanctionEntity euReferenceNumber="EU.1.2" logicalId="600">
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Sparse Enterprise" strong="true"/>
  </sanctionEntity>
  <sanctionEntity euReferenceNumber="EU.1.3" logicalId="601">
    <subjectType code="person" classificationCode="P"/>
    <nameAlias wholeName="Resident Without Citizenship" strong="true"/>
    <birthdate birthdate="" year="" city="Minsk" region="" place="" countryIso2Code="BY" countryDescription="BELARUS"/>
    <birthdate birthdate="" dayOfMonth="" monthOfYear="3" year="1965" city="" region="" place="" countryIso2Code="00" countryDescription="UNKNOWN"/>
    <address city="Vilnius" street="" poBox="" zipCode="" region="" place="" countryIso2Code="LT" countryDescription="LITHUANIA"/>
  </sanctionEntity>
</export>`;

/** UK `Designation` shapes: AFG0055 as published, an entity, a ship, and a sparse record. */
const DETAIL_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation>
    <LastUpdated>29/04/2026</LastUpdated>
    <DateDesignated>23/02/2001</DateDesignated>
    <UniqueID>AFG0055</UniqueID>
    <Names>
      <Name><Name1>NAJIBULLAH</Name1><Name2>HAQQANI</Name2><Name6>HIDAYATULLAH</Name6><NameType>Primary Name</NameType></Name>
    </Names>
    <RegimeName>The Afghanistan (Sanctions) (EU Exit) Regulations 2020</RegimeName>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <Addresses>
      <Address><AddressLine1>Kabul</AddressLine1><AddressCountry>Afghanistan</AddressCountry></Address>
    </Addresses>
    <IndividualDetails>
      <Individual>
        <DOBs><DOB>dd/mm/1971</DOB><DOB>24/10/1972</DOB><DOB>24/10/1972</DOB></DOBs>
        <PassportDetails>
          <Passport><PassportNumber>D0009871</PassportNumber><PassportAdditionalInformation>Afghanistan diplomatic passport</PassportAdditionalInformation></Passport>
          <Passport><PassportNumber>D0009871</PassportNumber></Passport>
        </PassportDetails>
        <Nationalities><Nationality>Afghanistan</Nationality></Nationalities>
        <NationalIdentifierDetails>
          <NationalIdentifier><NationalIdentifierNumber>545167</NationalIdentifierNumber><NationalIdentifierAdditionalInformation>Afghan national ID card (tazkira)</NationalIdentifierAdditionalInformation></NationalIdentifier>
        </NationalIdentifierDetails>
        <Genders><Gender>Male</Gender></Genders>
        <BirthDetails>
          <Location><TownOfBirth>Moni village, Shigal District, Kunar Province</TownOfBirth><CountryOfBirth>Afghanistan</CountryOfBirth></Location>
        </BirthDetails>
      </Individual>
    </IndividualDetails>
  </Designation>
  <Designation>
    <UniqueID>RUS1000</UniqueID>
    <Names><Name><Name6>EXAMPLE TRADING LLC</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <Addresses>
      <Address><AddressLine1>12 Tverskaya St</AddressLine1><AddressLine2>Office 4</AddressLine2><AddressLine6>Moscow</AddressLine6><AddressPostalCode>125009</AddressPostalCode><AddressCountry>Russia</AddressCountry></Address>
    </Addresses>
    <EntityDetails><Entity><BusinessRegistrationNumbers><BusinessRegistrationNumber>1027700132195</BusinessRegistrationNumber></BusinessRegistrationNumbers></Entity></EntityDetails>
  </Designation>
  <Designation>
    <UniqueID>RUS2000</UniqueID>
    <Names><Name><Name6>SEA EXAMPLE</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <ShipDetails><Ship><IMONumbers><IMONumber>9123456</IMONumber></IMONumbers></Ship></ShipDetails>
  </Designation>
  <Designation>
    <UniqueID>SPARSE01</UniqueID>
    <Names><Name><Name6>SPARSE PERSON</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <IndividualDetails><Individual><Genders><Gender>Male</Gender></Genders></Individual></IndividualDetails>
  </Designation>
</Designations>`;

/** UN shapes: 6908002 as published, one with a `BETWEEN` range, an entity address, and a sparse record. */
const DETAIL_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST>
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6908002</DATAID>
      <FIRST_NAME>IRUTA DOUGLAS</FIRST_NAME>
      <SECOND_NAME>MPAMO</SECOND_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE>
      <LISTED_ON>2005-11-01</LISTED_ON>
      <NATIONALITY><VALUE>Democratic Republic of the Congo</VALUE></NATIONALITY>
      <INDIVIDUAL_ADDRESS><CITY>Gisenyi</CITY><COUNTRY>Rwanda</COUNTRY><NOTE>As of June 2011.</NOTE></INDIVIDUAL_ADDRESS>
      <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1965-12-28</DATE></INDIVIDUAL_DATE_OF_BIRTH>
      <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1965-12-29</DATE></INDIVIDUAL_DATE_OF_BIRTH>
      <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Bashali</CITY><STATE_PROVINCE>Masisi</STATE_PROVINCE><COUNTRY>Democratic Republic of the Congo</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
      <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Goma</CITY><COUNTRY>Democratic Republic of the Congo</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
      <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Uvira</CITY><COUNTRY>Democratic Republic of the Congo</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
      <INDIVIDUAL_DOCUMENT/>
    </INDIVIDUAL>
    <INDIVIDUAL>
      <DATAID>6908500</DATAID>
      <FIRST_NAME>RANGE</FIRST_NAME>
      <SECOND_NAME>PERSON</SECOND_NAME>
      <INDIVIDUAL_ADDRESS/>
      <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>BETWEEN</TYPE_OF_DATE><FROM_YEAR>1973</FROM_YEAR><TO_YEAR>1974</TO_YEAR></INDIVIDUAL_DATE_OF_BIRTH>
      <INDIVIDUAL_PLACE_OF_BIRTH><STREET>12 Souk Road</STREET><CITY>Sanaa</CITY><COUNTRY>Yemen</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
      <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>00514146</NUMBER><CITY_OF_ISSUE>Sanaa</CITY_OF_ISSUE><COUNTRY_OF_ISSUE>Yemen</COUNTRY_OF_ISSUE></INDIVIDUAL_DOCUMENT>
      <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>03824970</NUMBER><ISSUING_COUNTRY>Oman</ISSUING_COUNTRY><COUNTRY_OF_ISSUE>Yemen</COUNTRY_OF_ISSUE></INDIVIDUAL_DOCUMENT>
    </INDIVIDUAL>
    <INDIVIDUAL>
      <DATAID>6908600</DATAID>
      <FIRST_NAME>SPARSE</FIRST_NAME>
      <INDIVIDUAL_ADDRESS/>
      <INDIVIDUAL_DATE_OF_BIRTH/>
      <INDIVIDUAL_PLACE_OF_BIRTH/>
      <INDIVIDUAL_DOCUMENT/>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>6908402</DATAID>
      <FIRST_NAME>ADF</FIRST_NAME>
      <ENTITY_ADDRESS><STATE_PROVINCE>North Kivu </STATE_PROVINCE><COUNTRY>Democratic Republic of the Congo</COUNTRY></ENTITY_ADDRESS>
      <ENTITY_ADDRESS><STREET>Plot 4, Kampala Road</STREET><CITY>Kampala</CITY><ZIP_CODE>256</ZIP_CODE><COUNTRY>Uganda</COUNTRY><NOTE>Former office</NOTE></ENTITY_ADDRESS>
      <ENTITY_ADDRESS/>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

/** The OFAC standard projection of the same kind of record, with the lists the advanced read already carries. */
const DETAIL_OFAC_STANDARD_XML = `<?xml version="1.0" standalone="yes"?>
<sdnList xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">
  <sdnEntry>
    <uid>22790</uid>
    <firstName>Nicolas</firstName>
    <lastName>MADURO MOROS</lastName>
    <sdnType>Individual</sdnType>
    <programList><program>VENEZUELA</program><program>IRAN-CON-ARMS-EO</program></programList>
    <idList><id><uid>14375</uid><idType>Cedula No.</idType><idNumber>5892464</idNumber><idCountry>Venezuela</idCountry></id></idList>
    <addressList>
      <address><uid>34442</uid><address1>Edificio Uno</address1><address2>Piso 2</address2><address3>Oficina 3</address3><city>Caracas</city><stateOrProvince>Capital District</stateOrProvince><country>Venezuela</country></address>
    </addressList>
    <nationalityList><nationality><uid>1</uid><country>Venezuela</country><mainEntry>true</mainEntry></nationality></nationalityList>
    <citizenshipList>
      <citizenship><uid>24261</uid><country>Venezuela</country><mainEntry>true</mainEntry></citizenship>
      <citizenship><uid>24262</uid><country>Colombia</country><mainEntry>false</mainEntry></citizenship>
    </citizenshipList>
    <dateOfBirthList><dateOfBirthItem><uid>24259</uid><dateOfBirth>23 Nov 1962</dateOfBirth><mainEntry>true</mainEntry></dateOfBirthItem></dateOfBirthList>
    <placeOfBirthList><placeOfBirthItem><uid>24260</uid><placeOfBirth>Caracas, Venezuela</placeOfBirth><mainEntry>true</mainEntry></placeOfBirthItem></placeOfBirthList>
  </sdnEntry>
  <sdnEntry>
    <uid>30001</uid>
    <lastName>TWO BIRTHS</lastName>
    <dateOfBirthList>
      <dateOfBirthItem><dateOfBirth>1970</dateOfBirth></dateOfBirthItem>
      <dateOfBirthItem><dateOfBirth>1971</dateOfBirth></dateOfBirthItem>
    </dateOfBirthList>
    <placeOfBirthList><placeOfBirthItem><placeOfBirth>Nagoya, Japan</placeOfBirth></placeOfBirthItem></placeOfBirthList>
  </sdnEntry>
</sdnList>`;

/** Every detail group empty — the shape a record with none published must take. */
const NO_DETAILS = { identifiers: [], addresses: [], datesOfBirth: [], nationalities: [] };

function byEntryId(records: NormalizedDesignation[], entryId: string): NormalizedDesignation {
  const record = records.find((d) => d.sourceEntryId === entryId);
  if (!record) throw new Error(`no record ${entryId}`);
  return record;
}

describe('published designation details (issue #22)', () => {
  describe('OFAC advanced', () => {
    const records = () => parseOfac(parseXml(DETAIL_OFAC_ADVANCED_XML), 'ofac_sdn');

    it('resolves 22790 through <IDRegDocuments> and <Locations>', () => {
      expect(byEntryId(records(), '22790').payload).toMatchObject({
        identifiers: [{ type: 'Cedula No.', value: '5892464', country: 'Venezuela' }],
        addresses: [{ full: 'Caracas, Capital District, Venezuela', country: 'Venezuela' }],
        datesOfBirth: [{ date: '1962-11-23', place: 'Caracas, Venezuela' }],
        nationalities: ['Venezuela'],
      });
    });

    it('renders addresses in address order from the primary values, decoded', () => {
      expect(byEntryId(records(), '30001').payload.addresses).toEqual([
        {
          full: '1-117 Shukuatocho, Nakamura Ward, Suzuki & Sons Building, Nagoya, 453-0015, Japan',
          country: 'Japan',
        },
        { full: 'Caracas, Capital District, Venezuela', country: 'Venezuela' },
      ]);
    });

    it('drops the undetermined placeholder and a dangling LocationID, and keeps the party', () => {
      const party = byEntryId(records(), '30001');
      expect(party.payload.addresses).toHaveLength(2);
      expect(JSON.stringify(party.payload)).not.toMatch(/undetermined/i);
    });

    it('collapses a nationality published as both nationality and citizenship', () => {
      expect(byEntryId(records(), '30001').payload.nationalities).toEqual(['Venezuela', 'Japan']);
    });

    it("joins every document on the party's identity and collapses exact duplicates", () => {
      expect(byEntryId(records(), '30001').payload.identifiers).toEqual([
        { type: 'Passport', value: 'TZ0981234' },
        { type: 'Cedula No.', value: 'JP-44', country: 'Japan' },
      ]);
    });

    it('emits two dates and one place unpaired', () => {
      expect(byEntryId(records(), '30001').payload.datesOfBirth).toEqual([
        { date: '1970-01-02' },
        { date: '1971' },
        { place: 'Nagoya, Japan' },
      ]);
    });

    it('returns every group empty for a party that published none, beside one that published all', () => {
      const all = records();
      expect(byEntryId(all, '30002').payload).toMatchObject(NO_DETAILS);
      const full = byEntryId(all, '22790').payload;
      expect(
        [full.identifiers, full.addresses, full.datesOfBirth, full.nationalities].map(
          (g) => g.length,
        ),
      ).toEqual([1, 1, 1, 1]);
    });

    it('never counts a dangling reference or an orphan document as a rejection', () => {
      const rejections = createRejections();
      const all = parseOfac(parseXml(DETAIL_OFAC_ADVANCED_XML), 'ofac_sdn', rejections);
      expect(all.map((d) => d.sourceEntryId)).toEqual(['22790', '30001', '30002']);
      expect(rejections).toEqual({ missingIdentifier: 0, unusableName: 0 });
      // The orphan document (IdentityID 99999) reaches no party.
      expect(JSON.stringify(all)).not.toContain('ORPHAN-1');
      expect(byEntryId(all, '22790').payload.identifiers).toEqual([
        { type: 'Cedula No.', value: '5892464', country: 'Venezuela' },
      ]);
    });
  });

  describe('OFAC standard', () => {
    const records = () => parseOfac(parseXml(DETAIL_OFAC_STANDARD_XML), 'ofac_sdn');

    it('reads every programme from programList, joined as the advanced schema joins measures', () => {
      expect(byEntryId(records(), '22790').program).toBe('VENEZUELA, IRAN-CON-ARMS-EO');
      expect(byEntryId(records(), '30001').program).toBeUndefined();
    });

    it('reads address3, the citizenship list, and the place-of-birth list', () => {
      expect(byEntryId(records(), '22790').payload).toMatchObject({
        addresses: [
          {
            full: 'Edificio Uno, Piso 2, Oficina 3, Caracas, Capital District, Venezuela',
            country: 'Venezuela',
          },
        ],
        datesOfBirth: [{ date: '1962-11-23', place: 'Caracas, Venezuela' }],
        nationalities: ['Venezuela', 'Colombia'],
      });
    });

    it('emits two dates and one place unpaired', () => {
      expect(byEntryId(records(), '30001').payload.datesOfBirth).toEqual([
        { date: '1970' },
        { date: '1971' },
        { place: 'Nagoya, Japan' },
      ]);
    });
  });

  describe('EU', () => {
    const records = () => parseEu(parseXml(DETAIL_EU_XML));

    it('reads identification, address, and the birthplace of the same <birthdate>', () => {
      expect(byEntryId(records(), '507').payload).toMatchObject({
        identifiers: [
          {
            type: 'National identification card',
            value: 'SSN 156-92-9858',
            country: 'UNITED STATES',
          },
          { type: 'Other identification number', value: 'M0887925' },
          { type: 'National passport', value: '27082171', country: 'UNITED STATES' },
        ],
        addresses: [
          {
            full: 'Corner of Ahlone road & Kannar road, Yangon, 11011, MYANMAR',
            country: 'MYANMAR',
          },
        ],
        datesOfBirth: [
          { date: '1960-04-10', place: 'Bloomington, Indiana, UNITED STATES' },
          { date: '1961' },
        ],
        nationalities: ['UNITED STATES'],
      });
    });

    it('treats UNKNOWN as absence: no country, no placeholder-only address or birth entry', () => {
      const payload = byEntryId(records(), '507').payload;
      expect(payload.identifiers[1]).toEqual({
        type: 'Other identification number',
        value: 'M0887925',
      });
      expect(payload.addresses).toHaveLength(1);
      expect(payload.datesOfBirth).toHaveLength(2);
      expect(JSON.stringify(payload)).not.toMatch(/UNKNOWN|""/);
    });

    it('returns every group empty for an entity that published none, beside one that published all', () => {
      const all = records();
      expect(byEntryId(all, '600').payload).toMatchObject(NO_DETAILS);
      const full = byEntryId(all, '507').payload;
      expect(
        [full.identifiers, full.addresses, full.datesOfBirth, full.nationalities].map(
          (g) => g.length,
        ),
      ).toEqual([3, 1, 2, 1]);
    });
  });

  describe('UK', () => {
    const records = () => parseUk(parseXml(DETAIL_UK_XML));

    it('reads AFG0055 from the individual, address, and birth-detail paths', () => {
      expect(byEntryId(records(), 'AFG0055').payload).toMatchObject({
        identifiers: [
          // Printed once with a note and once without: two identifiers.
          { type: 'Passport', value: 'D0009871', note: 'Afghanistan diplomatic passport' },
          { type: 'Passport', value: 'D0009871' },
          {
            type: 'National Identifier',
            value: '545167',
            note: 'Afghan national ID card (tazkira)',
          },
        ],
        addresses: [{ full: 'Kabul, Afghanistan', country: 'Afghanistan' }],
        datesOfBirth: [
          { date: '1971' },
          { date: '1972-10-24' },
          { place: 'Moni village, Shigal District, Kunar Province, Afghanistan' },
        ],
        nationalities: ['Afghanistan'],
      });
    });

    it('types entity and ship identifiers by element', () => {
      expect(byEntryId(records(), 'RUS1000').payload).toMatchObject({
        identifiers: [{ type: 'Business Registration Number', value: '1027700132195' }],
        addresses: [
          {
            full: '12 Tverskaya St, Office 4, Moscow, 125009, Russia',
            country: 'Russia',
          },
        ],
        nationalities: [],
      });
      expect(byEntryId(records(), 'RUS2000').payload.identifiers).toEqual([
        { type: 'IMO Number', value: '9123456' },
      ]);
    });

    it('returns every group empty for a designation that published none, beside one that published all', () => {
      const all = records();
      expect(byEntryId(all, 'SPARSE01').payload).toMatchObject(NO_DETAILS);
      const full = byEntryId(all, 'AFG0055').payload;
      expect(
        [full.identifiers, full.addresses, full.datesOfBirth, full.nationalities].map(
          (g) => g.length,
        ),
      ).toEqual([3, 1, 3, 1]);
    });
  });

  describe('UN', () => {
    const records = () => parseUn(parseXml(DETAIL_UN_XML));

    it('reads 6908002: an address and three birthplaces unpaired from two dates', () => {
      expect(byEntryId(records(), '6908002').payload).toMatchObject({
        identifiers: [],
        addresses: [{ full: 'Gisenyi, Rwanda', country: 'Rwanda' }],
        datesOfBirth: [
          { date: '1965-12-28' },
          { date: '1965-12-29' },
          { place: 'Bashali, Masisi, Democratic Republic of the Congo' },
          { place: 'Goma, Democratic Republic of the Congo' },
          { place: 'Uvira, Democratic Republic of the Congo' },
        ],
        nationalities: ['Democratic Republic of the Congo'],
      });
    });

    it('pairs a BETWEEN range with its one place, and falls back to COUNTRY_OF_ISSUE', () => {
      expect(byEntryId(records(), '6908500').payload).toMatchObject({
        identifiers: [
          { type: 'Passport', value: '00514146', country: 'Yemen' },
          { type: 'Passport', value: '03824970', country: 'Oman' },
        ],
        addresses: [],
        datesOfBirth: [{ date: '1973/1974', place: '12 Souk Road, Sanaa, Yemen' }],
      });
    });

    it('reads entity addresses, skipping an empty one', () => {
      expect(byEntryId(records(), '6908402').payload.addresses).toEqual([
        {
          full: 'North Kivu, Democratic Republic of the Congo',
          country: 'Democratic Republic of the Congo',
        },
        { full: 'Plot 4, Kampala Road, Kampala, 256, Uganda', country: 'Uganda' },
      ]);
    });

    it('returns every group empty for a record that published none, beside one that published all', () => {
      const all = records();
      expect(byEntryId(all, '6908600').payload).toMatchObject(NO_DETAILS);
      const full = byEntryId(all, '6908500').payload;
      expect([full.identifiers, full.datesOfBirth].map((g) => g.length)).toEqual([2, 1]);
    });
  });

  it('streams the same detail groups the buffered parsers produce, at every chunk size', async () => {
    const ofacOracle = parseOfac(parseXml(DETAIL_OFAC_ADVANCED_XML), 'ofac_sdn');
    const standardOracle = parseOfac(parseXml(DETAIL_OFAC_STANDARD_XML), 'ofac_sdn');
    const flat = [
      ['EU', DETAIL_EU_XML, parseEu, streamEuFromText],
      ['UK', DETAIL_UK_XML, parseUk, streamUkFromText],
      ['UN', DETAIL_UN_XML, parseUn, streamUnFromText],
    ] as const;
    expect(byEntryId(ofacOracle, '22790').payload.identifiers).toHaveLength(1);

    for (const size of CHUNK_SIZES) {
      const ofac = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        DETAIL_OFAC_ADVANCED_XML,
        size,
      );
      expect(withDeferred(ofac.records, ofac.state), `OFAC advanced chunk ${size}`).toEqual(
        ofacOracle,
      );
      const standard = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        DETAIL_OFAC_STANDARD_XML,
        size,
      );
      expect(standard.records, `OFAC standard chunk ${size}`).toEqual(standardOracle);
      for (const [label, xml, parse, stream] of flat) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `${label} chunk ${size}`).toEqual(parse(parseXml(xml)));
      }
    }
  });

  it('treats a published "na" as absence in every detail group, never in a name or a country name', () => {
    const [un] = parseUn(
      parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
        <DATAID>690784</DATAID><FIRST_NAME>NA</FIRST_NAME><SECOND_NAME>PLACEHOLDER</SECOND_NAME><FOURTH_NAME>na</FOURTH_NAME>
        <NATIONALITY><VALUE>na</VALUE><VALUE>Namibia</VALUE></NATIONALITY>
        <INDIVIDUAL_ADDRESS><CITY>na</CITY><COUNTRY>Namibia</COUNTRY></INDIVIDUAL_ADDRESS>
        <INDIVIDUAL_DATE_OF_BIRTH><DATE>NA</DATE></INDIVIDUAL_DATE_OF_BIRTH>
        <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Na</CITY></INDIVIDUAL_PLACE_OF_BIRTH>
        <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>na</NUMBER></INDIVIDUAL_DOCUMENT>
      </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
    );
    const [uk] = parseUk(
      parseXml(`<Designations><Designation><UniqueID>UK-NA</UniqueID>
        <Names><Name><Name1>Kim</Name1><Name3>Na</Name3><NameType>Primary Name</NameType></Name></Names>
        <Addresses><Address><AddressLine1>NA</AddressLine1><AddressCountry>Namibia</AddressCountry></Address></Addresses>
        <IndividualDetails><Individual>
          <Nationalities><Nationality>NA</Nationality></Nationalities>
          <PassportDetails><Passport><PassportNumber>na</PassportNumber></Passport></PassportDetails>
        </Individual></IndividualDetails>
      </Designation></Designations>`),
    );
    const [eu] = parseEu(
      parseXml(`<export><sanctionEntity logicalId="1"><subjectType code="person"/>
        <nameAlias wholeName="Na Placeholder" strong="true"/>
        <citizenship countryIso2Code="NA" countryDescription="NAMIBIA"/>
        <citizenship countryIso2Code="00" countryDescription="na"/>
        <identification number="na" identificationTypeDescription="National passport" countryIso2Code="NA" countryDescription="NAMIBIA"/>
        <birthdate birthdate="" year="" city="NA" countryIso2Code="00" countryDescription="UNKNOWN"/>
      </sanctionEntity></export>`),
    );
    const [ofac] = parseOfac(
      parseXml(`<Sanctions>
        <ReferenceValueSets>
          <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
          <CountryValues><Country ID="11199" ISO2="NA">Namibia</Country></CountryValues>
          <FeatureTypeValues><FeatureType ID="25">Location</FeatureType></FeatureTypeValues>
          <IDRegDocTypeValues><IDRegDocType ID="1571">Passport</IDRegDocType></IDRegDocTypeValues>
          <LocPartTypeValues><LocPartType ID="1454">CITY</LocPartType></LocPartTypeValues>
        </ReferenceValueSets>
        <Locations><Location ID="1"><LocationCountry CountryID="11199" />
          <LocationPart LocPartTypeID="1454"><LocationPartValue Primary="true"><Value>NA</Value></LocationPartValue></LocationPart>
        </Location></Locations>
        <IDRegDocuments><IDRegDocument IDRegDocTypeID="1571" IdentityID="1" IssuedBy-CountryID="11199"><IDRegistrationNo>na</IDRegistrationNo></IDRegDocument></IDRegDocuments>
        <DistinctParties><DistinctParty FixedRef="5"><Profile ID="5"><Identity ID="1">
          <Alias AliasTypeID="1403" Primary="true"><DocumentedName>
            <DocumentedNamePart><NamePartValue>Na</NamePartValue></DocumentedNamePart>
            <DocumentedNamePart><NamePartValue>Tae Ho</NamePartValue></DocumentedNamePart>
          </DocumentedName></Alias></Identity>
          <Feature FeatureTypeID="25"><FeatureVersion><VersionLocation LocationID="1" /></FeatureVersion></Feature>
        </Profile></DistinctParty></DistinctParties>
      </Sanctions>`),
      'ofac_sdn',
    );

    expect(un?.primaryName).toBe('NA PLACEHOLDER na');
    expect(un?.payload).toMatchObject({
      identifiers: [],
      addresses: [{ full: 'Namibia', country: 'Namibia' }],
      datesOfBirth: [],
      nationalities: ['Namibia'],
    });
    expect(uk?.primaryName).toBe('Kim Na');
    expect(uk?.payload).toMatchObject({
      identifiers: [],
      addresses: [{ full: 'Namibia', country: 'Namibia' }],
      nationalities: [],
    });
    expect(eu?.payload).toMatchObject({
      identifiers: [],
      datesOfBirth: [],
      nationalities: ['NAMIBIA'],
    });
    expect(ofac?.primaryName).toBe('Na Tae Ho');
    expect(ofac?.payload).toMatchObject({
      identifiers: [],
      addresses: [{ full: 'Namibia', country: 'Namibia' }],
    });
  });

  it('stores no "not available" placeholder as an identifier, beside a real one (issue #67)', () => {
    // CTI0008 publishes `N/A` as a passport number; the EU writes `number="-"`.
    const [uk] = parseUk(
      parseXml(`<Designations><Designation><UniqueID>CTI0008</UniqueID>
        <Names><Name><Name6>PLACEHOLDER PASSPORT PERSON</Name6><NameType>Primary Name</NameType></Name></Names>
        <IndividualEntityShip>Individual</IndividualEntityShip>
        <IndividualDetails><Individual>
          <PassportDetails>
            <Passport><PassportNumber>N/A</PassportNumber></Passport>
            <Passport><PassportNumber>n.a.</PassportNumber></Passport>
            <Passport><PassportNumber>D0009871</PassportNumber></Passport>
          </PassportDetails>
          <NationalIdentifierDetails><NationalIdentifier><NationalIdentifierNumber>N/A</NationalIdentifierNumber></NationalIdentifier></NationalIdentifierDetails>
        </Individual></IndividualDetails>
      </Designation></Designations>`),
    );
    const [eu] = parseEu(
      parseXml(`<export><sanctionEntity logicalId="177685"><subjectType code="enterprise"/>
        <nameAlias wholeName="Dash Number Company" strong="true"/>
        <identification number="-" identificationTypeCode="regnumber" identificationTypeDescription="Registration Number" countryDescription="IRAN (ISLAMIC REPUBLIC OF)"/>
        <identification number="10380236940" identificationTypeCode="regnumber" identificationTypeDescription="Registration Number" countryDescription="IRAN (ISLAMIC REPUBLIC OF)"/>
      </sanctionEntity></export>`),
    );
    expect(uk?.payload.identifiers).toEqual([{ type: 'Passport', value: 'D0009871' }]);
    expect(eu?.payload.identifiers).toEqual([
      {
        type: 'Registration Number',
        value: '10380236940',
        country: 'IRAN (ISLAMIC REPUBLIC OF)',
      },
    ]);
  });

  it('never infers a nationality from an address or a birthplace country', () => {
    const records = [
      byEntryId(parseEu(parseXml(DETAIL_EU_XML)), '601'),
      byEntryId(parseUk(parseXml(DETAIL_UK_XML)), 'RUS1000'),
      byEntryId(parseUn(parseXml(DETAIL_UN_XML)), '6908500'),
      byEntryId(parseUn(parseXml(DETAIL_UN_XML)), '6908402'),
    ];
    for (const record of records) {
      // Each publishes a country in an address or a birthplace, and no nationality.
      const countries = [
        ...record.payload.addresses.map((a) => a.full),
        ...record.payload.datesOfBirth.map((d) => d.place),
      ];
      expect(countries.length, record.sourceEntryId).toBeGreaterThan(0);
      expect(record.payload.nationalities, record.sourceEntryId).toEqual([]);
    }
    expect(byEntryId(parseEu(parseXml(DETAIL_EU_XML)), '601').payload).toMatchObject({
      addresses: [{ full: 'Vilnius, LITHUANIA', country: 'LITHUANIA' }],
      // A year and month with no full date keep the published month.
      datesOfBirth: [{ place: 'Minsk, BELARUS' }, { date: '1965-03' }],
    });
  });
});

// ─── Published precision, designation dates, and feature identifiers ────────────
// (issues #39, #40, #45)
//
// A date of birth is ISO 8601 at the precision the source published — a day, a
// month, a year, or an interval whose ends keep their own precision — with
// `circa: true` where the source flags it approximate. A designation date is the
// source's own, as YYYY-MM-DD. OFAC's identifier-class features and the UK's
// contact details are identifiers, stored verbatim.

/**
 * OFAC advanced parties reproducing the published Birthdate shapes of SDN 2679
 * (two years), 8868 (a range of year windows), 7782 (an approximate year), 8594
 * (a month), 16605 and 15962 (ranges of day points), 23470 (a range of month
 * windows), and 7929 (an approximate day); party 40001 carries all of them at
 * once. Parties 906, 24003, and 18150 reproduce the identifier-class features of
 * the same SDN entries; 50001 publishes only features that identify nothing.
 */
const PRECISION_OFAC_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ADVANCED_XML">
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="11247">United Kingdom</Country></CountryValues>
    <FeatureTypeValues>
      <FeatureType ID="1" FeatureTypeGroupID="1">Vessel Call Sign</FeatureType>
      <FeatureType ID="3" FeatureTypeGroupID="1">Vessel Flag</FeatureType>
      <FeatureType ID="8" FeatureTypeGroupID="1">Birthdate</FeatureType>
      <FeatureType ID="9" FeatureTypeGroupID="1">Place of Birth</FeatureType>
      <FeatureType ID="13" FeatureTypeGroupID="1">SWIFT/BIC</FeatureType>
      <FeatureType ID="14" FeatureTypeGroupID="1">Website</FeatureType>
      <FeatureType ID="21" FeatureTypeGroupID="1">Email Address</FeatureType>
      <FeatureType ID="26" FeatureTypeGroupID="1">Title</FeatureType>
      <FeatureType ID="47" FeatureTypeGroupID="1">Aircraft Model</FeatureType>
      <FeatureType ID="50" FeatureTypeGroupID="1">Aircraft Manufacturer's Serial Number (MSN)</FeatureType>
      <FeatureType ID="64" FeatureTypeGroupID="1">Aircraft Tail Number</FeatureType>
      <FeatureType ID="344" FeatureTypeGroupID="1">Digital Currency Address - XBT</FeatureType>
      <FeatureType ID="345" FeatureTypeGroupID="1">Digital Currency Address - ETH</FeatureType>
      <FeatureType ID="992" FeatureTypeGroupID="1">Digital Currency Address - TRX</FeatureType>
      <FeatureType ID="4000" FeatureTypeGroupID="1">Digital Currency Address - NEWC</FeatureType>
      <FeatureType ID="4001" FeatureTypeGroupID="1">Digital Currency Address</FeatureType>
    </FeatureTypeValues>
    <IDRegDocTypeValues><IDRegDocType ID="1583">Company Number</IDRegDocType></IDRegDocTypeValues>
    <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="1" IDRegDocTypeID="1583" IdentityID="4267" IssuedBy-CountryID="11247"><Comment /><IDRegistrationNo>01074897</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>
    ${ofacParty('2679', '2679', 'TWO YEARS', [
      ofacBirthdate(['1938-01-01', '1938-01-01'], ['1938-12-31', '1938-12-31']),
      ofacBirthdate(['1936-01-01', '1936-01-01'], ['1936-12-31', '1936-12-31']),
      ofacText('9', 'Cairo, Egypt'),
    ])}
    ${ofacParty('8868', '8868', 'YEAR RANGE', [
      ofacBirthdate(['1955-01-01', '1955-12-31'], ['1957-01-01', '1957-12-31']),
      ofacText('9', 'Baghdad, Iraq'),
    ])}
    ${ofacParty('7782', '7782', 'CIRCA YEAR', [
      ofacBirthdate(['1951-01-01', '1951-01-01'], ['1951-12-31', '1951-12-31'], true),
      ofacText('9', 'Mosul, Iraq'),
    ])}
    ${ofacParty('8594', '8594', 'ONE MONTH', [
      ofacBirthdate(['1946-08-01', '1946-08-01'], ['1946-08-31', '1946-08-31']),
    ])}
    ${ofacParty('16605', '16605', 'DAY RANGE', [
      ofacBirthdate(['1946-09-26', '1946-09-26'], ['1946-12-07', '1946-12-07']),
    ])}
    ${ofacParty('15962', '15962', 'TWO YEAR DAY RANGE', [
      ofacBirthdate(['1961-01-01', '1961-01-01'], ['1962-12-31', '1962-12-31']),
    ])}
    ${ofacParty('23470', '23470', 'MONTH RANGE', [
      ofacBirthdate(['1962-03-01', '1962-03-31'], ['1963-02-01', '1963-02-28']),
    ])}
    ${ofacParty('7929', '7929', 'CIRCA DAY', [
      ofacBirthdate(['1966-07-07', '1966-07-07'], ['1966-07-07', '1966-07-07'], true),
    ])}
    ${ofacParty('40001', '40001', 'EVERY SHAPE', [
      ofacBirthdate(['1970-02-03', '1970-02-03'], ['1970-02-03', '1970-02-03']),
      ofacBirthdate(['1971-02-01', '1971-02-01'], ['1971-02-28', '1971-02-28']),
      ofacBirthdate(['1972-01-01', '1972-01-01'], ['1972-12-31', '1972-12-31'], true),
      ofacBirthdate(['1973-01-01', '1973-12-31'], ['1975-01-01', '1975-12-31']),
      ofacBirthdate(['1972-01-01', '1972-01-01'], ['1972-12-31', '1972-12-31']),
      ofacText('9', 'Tehran, Iran'),
    ])}
    ${ofacParty('906', '4267', 'HAVANA INTERNATIONAL BANK', [
      ofacText('13', 'HAVIGB2L'),
      ofacText('14', 'www.havanaintbank.co.uk'),
      ofacText('14', 'www.hib.uk.com'),
    ])}
    ${ofacParty('24003', '24003', 'WALLET PERSON', [
      ofacText('21', 'info@example.test'),
      ofacText('344', '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL'),
      ofacText('345', '0x1CAb8177E2A6e6f6b7A2aC4E7C8e1b37B7aB2F0D'),
      ofacText('992', 'TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81'),
      ofacText('344', '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL'),
      ofacText('9', 'Moscow, Russia'),
    ])}
    ${ofacParty('18150', '18150', 'EP-MMH', [
      ofacText('50', '391'),
      ofacText('64', 'EP-MMH'),
      ofacText('47', 'A300B4-605R'),
    ])}
    ${ofacParty('50001', '50001', 'NOTHING IDENTIFYING', [
      ofacText('26', 'Director'),
      ofacText('3', 'Iran'),
      ofacText('7777', 'UNRESOLVED-FEATURE'),
      '<Feature FeatureTypeID="14"><FeatureVersion><VersionDetail DetailTypeID="1432" /></FeatureVersion></Feature>',
      ofacText('4001', 'NO-CURRENCY-CODE'),
      ofacText('4000', 'NewChainAddr9'),
      ofacText('1', 'CL2192'),
    ])}
  </DistinctParties>
</Sanctions>`;

describe('OFAC advanced — birthdates at published precision (issue #39)', () => {
  const records = () => parseOfac(parseXml(PRECISION_OFAC_XML), 'ofac_sdn');

  it.each([
    ['2679', [{ date: '1938' }, { date: '1936' }, { place: 'Cairo, Egypt' }]],
    ['8868', [{ date: '1955/1957', place: 'Baghdad, Iraq' }]],
    ['7782', [{ date: '1951', circa: true, place: 'Mosul, Iraq' }]],
    ['8594', [{ date: '1946-08' }]],
    ['16605', [{ date: '1946-09-26/1946-12-07' }]],
    ['15962', [{ date: '1961-01-01/1962-12-31' }]],
    ['23470', [{ date: '1962-03/1963-02' }]],
    ['7929', [{ date: '1966-07-07', circa: true }]],
  ] as const)('%s → %j', (entryId, datesOfBirth) => {
    expect(byEntryId(records(), entryId).payload.datesOfBirth).toEqual(datesOfBirth);
  });

  it('keeps every shape a party publishes, and keeps a circa year distinct from the same exact year', () => {
    expect(byEntryId(records(), '40001').payload.datesOfBirth).toEqual([
      { date: '1970-02-03' },
      { date: '1971-02' },
      { date: '1972', circa: true },
      { date: '1973/1975' },
      { date: '1972' },
      { place: 'Tehran, Iran' },
    ]);
  });

  it('streams the same birthdates at every chunk size', async () => {
    const oracle = records();
    for (const size of CHUNK_SIZES) {
      const { records: streamed, state } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        PRECISION_OFAC_XML,
        size,
      );
      expect(withDeferred(streamed, state), `chunk size ${size}`).toEqual(oracle);
    }
  });
});

describe('OFAC advanced — identifier-class features (issue #40)', () => {
  const records = () => parseOfac(parseXml(PRECISION_OFAC_XML), 'ofac_sdn');

  it('appends SWIFT/BIC and websites after the identity documents, labels verbatim, no country', () => {
    expect(byEntryId(records(), '906').payload.identifiers).toEqual([
      { type: 'Company Number', value: '01074897', country: 'United Kingdom' },
      { type: 'SWIFT/BIC', value: 'HAVIGB2L' },
      { type: 'Website', value: 'www.havanaintbank.co.uk' },
      { type: 'Website', value: 'www.hib.uk.com' },
    ]);
  });

  it('keeps each digital-currency code in the type, the address case-exact, and collapses a duplicate', () => {
    expect(byEntryId(records(), '24003').payload.identifiers).toEqual([
      { type: 'Email Address', value: 'info@example.test' },
      { type: 'Digital Currency Address - XBT', value: '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL' },
      {
        type: 'Digital Currency Address - ETH',
        value: '0x1CAb8177E2A6e6f6b7A2aC4E7C8e1b37B7aB2F0D',
      },
      { type: 'Digital Currency Address - TRX', value: 'TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81' },
    ]);
  });

  it('reads the aircraft serial and tail numbers, but not the model', () => {
    expect(byEntryId(records(), '18150').payload.identifiers).toEqual([
      { type: "Aircraft Manufacturer's Serial Number (MSN)", value: '391' },
      { type: 'Aircraft Tail Number', value: 'EP-MMH' },
    ]);
  });

  it('adds nothing for a label outside the allow-list, an unresolved type, or an empty value', () => {
    // A currency OFAC adds later still lands, by its label prefix.
    expect(byEntryId(records(), '50001').payload.identifiers).toEqual([
      { type: 'Digital Currency Address - NEWC', value: 'NewChainAddr9' },
      { type: 'Vessel Call Sign', value: 'CL2192' },
    ]);
  });

  it('reads the same features on the Consolidated list', () => {
    const [d] = parseOfac(
      parseXml(`<Sanctions>
        <ReferenceValueSets>
          <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
          <FeatureTypeValues><FeatureType ID="13">SWIFT/BIC</FeatureType></FeatureTypeValues>
        </ReferenceValueSets>
        <DistinctParties>${ofacParty('15268', '15268', 'CHINA CONSTRUCTION BANK EXAMPLE', [ofacText('13', 'CKLBCNBJ')])}</DistinctParties>
      </Sanctions>`),
      'ofac_consolidated',
    );
    expect(d).toMatchObject({
      id: 'ofac_consolidated:15268',
      payload: { identifiers: [{ type: 'SWIFT/BIC', value: 'CKLBCNBJ' }] },
    });
  });

  it('streams the same identifiers at every chunk size', async () => {
    const oracle = records();
    expect(byEntryId(oracle, '24003').payload.identifiers).toHaveLength(4);
    for (const size of CHUNK_SIZES) {
      const { records: streamed, state } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_consolidated', s),
        PRECISION_OFAC_XML,
        size,
      );
      expect(withDeferred(streamed, state), `chunk size ${size}`).toEqual(
        parseOfac(parseXml(PRECISION_OFAC_XML), 'ofac_consolidated'),
      );
    }
  });
});

describe('OFAC standard — display dates as ISO 8601 (issue #39)', () => {
  it.each([
    ['26 Aug 1988', { date: '1988-08-26' }],
    ['07 Jul 1966', { date: '1966-07-07' }],
    ['Aug 1946', { date: '1946-08' }],
    ['1938', { date: '1938' }],
    ['circa 1951', { date: '1951', circa: true }],
    ['circa 07 Jul 1966', { date: '1966-07-07', circa: true }],
    ['1955 to 1957', { date: '1955/1957' }],
    ['26 Sep 1946 to 07 Dec 1946', { date: '1946-09-26/1946-12-07' }],
    ['Mar 1962 to Feb 1963', { date: '1962-03/1963-02' }],
    // No ISO form: kept whole, as published.
    ['circa 1979-1982', { date: 'circa 1979-1982' }],
    ['31 Foo 1970', { date: '31 Foo 1970' }],
  ] as const)('%j → %j', (published, dob) => {
    const [d] = parseOfac(
      parseXml(
        `<sdnList><sdnEntry><uid>1</uid><lastName>DATED</lastName><dateOfBirthList><dateOfBirthItem><dateOfBirth>${published}</dateOfBirth></dateOfBirthItem></dateOfBirthList></sdnEntry></sdnList>`,
      ),
      'ofac_sdn',
    );
    expect(d?.payload.datesOfBirth).toEqual([dob]);
  });
});

/**
 * Two parties as one OFAC publication writes them in both schemas: the vessel
 * 15036 as published on 2026-09-23 (trimmed), and a person whose `idList` mixes
 * identity documents, identifier-class entries, and descriptive notes, with a
 * date in its remarks.
 */
const PAIR_OFAC_STANDARD_XML = `<?xml version="1.0" standalone="yes"?>
<sdnList>
  <sdnEntry>
    <uid>15036</uid><lastName>ARTAVIL</lastName><sdnType>Vessel</sdnType>
    <remarks>(Linked To: NATIONAL IRANIAN TANKER COMPANY)</remarks>
    <programList><program>IRAN</program></programList>
    <idList>
      <id><uid>8045</uid><idType>Vessel Registration Identification</idType><idNumber>IMO 9187629</idNumber></id>
      <id><uid>8114</uid><idType>MMSI</idType><idNumber>572469210</idNumber></id>
      <id><uid>111445</uid><idType>Former Vessel Flag</idType><idNumber>Malta</idNumber></id>
      <id><uid>112992</uid><idType>Former Vessel Flag</idType><idNumber>Tuvalu</idNumber></id>
      <id><uid>119227</uid><idType>Additional Sanctions Information -</idType><idNumber>Subject to Secondary Sanctions</idNumber></id>
    </idList>
    <vesselInfo>
      <callSign>T2EU4</callSign><vesselType>Crude/Oil Products Tanker</vesselType><vesselFlag>Iran</vesselFlag>
      <tonnage>99144</tonnage><grossRegisteredTonnage>56068</grossRegisteredTonnage>
    </vesselInfo>
  </sdnEntry>
  <sdnEntry>
    <uid>90001</uid><firstName>Remark</firstName><lastName>DATED</lastName><sdnType>Individual</sdnType>
    <remarks>alt. Registration Number 12 Mar 2014; listed 2015-06-07.</remarks>
    <idList>
      <id><uid>1</uid><idType>Passport</idType><idNumber>P7654321</idNumber><idCountry>Testland</idCountry></id>
      <id><uid>2</uid><idType>Gender</idType><idNumber>Male</idNumber></id>
      <id><uid>3</uid><idType>Secondary sanctions risk:</idType><idNumber>section 1(b) of Executive Order 13224, as amended by Executive Order 13886</idNumber></id>
      <id><uid>4</uid><idType>Website</idType><idNumber>www.example.test</idNumber></id>
      <id><uid>5</uid><idType>Organization Established Date</idType><idNumber>01 Jan 2001</idNumber></id>
      <id><uid>6</uid><idType>Digital Currency Address - XBT</idType><idNumber>12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL</idNumber></id>
      <id><uid>7</uid><idType>Listing Date (EO 14024 Directive 2):</idType><idNumber>24 Feb 2022</idNumber></id>
    </idList>
  </sdnEntry>
</sdnList>`;

const PAIR_OFAC_ADVANCED_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="1">Testland</Country></CountryValues>
    <FeatureTypeValues>
      <FeatureType ID="1">Vessel Call Sign</FeatureType>
      <FeatureType ID="3">Vessel Flag</FeatureType>
      <FeatureType ID="5">Vessel Tonnage</FeatureType>
      <FeatureType ID="14">Website</FeatureType>
      <FeatureType ID="24">Former Vessel Flag</FeatureType>
      <FeatureType ID="125">Additional Sanctions Information -</FeatureType>
      <FeatureType ID="224">Gender</FeatureType>
      <FeatureType ID="345">Digital Currency Address - XBT</FeatureType>
      <FeatureType ID="504">Secondary sanctions risk:</FeatureType>
      <FeatureType ID="646">Organization Established Date</FeatureType>
      <FeatureType ID="700">Listing Date (EO 14024 Directive 2):</FeatureType>
    </FeatureTypeValues>
    <IDRegDocTypeValues>
      <IDRegDocType ID="1571">Passport</IDRegDocType>
      <IDRegDocType ID="1626">Vessel Registration Identification</IDRegDocType>
      <IDRegDocType ID="91264">MMSI</IDRegDocType>
    </IDRegDocTypeValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="8045" IDRegDocTypeID="1626" IdentityID="6780"><IDRegistrationNo>IMO 9187629</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="8114" IDRegDocTypeID="91264" IdentityID="6780"><IDRegistrationNo>572469210</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="1" IDRegDocTypeID="1571" IdentityID="9001" IssuedBy-CountryID="1"><IDRegistrationNo>P7654321</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>
    ${ofacParty('15036', '6780', 'ARTAVIL', [
      ofacText('1', 'T2EU4'),
      ofacText('24', 'Malta'),
      ofacText('5', '99,144'),
      ofacText('24', 'Tuvalu'),
      ofacText('3', 'Iran'),
      ofacText('125', 'Subject to Secondary Sanctions'),
    ])}
    ${ofacParty('90001', '9001', 'Remark DATED', [
      ofacText('224', 'Male'),
      ofacText('504', 'section 1(b) of Executive Order 13224, as amended by Executive Order 13886'),
      ofacText('14', 'www.example.test'),
      ofacText('646', '01 Jan 2001'),
      ofacText('345', '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL'),
      ofacText('700', '24 Feb 2022'),
    ])}
  </DistinctParties>
</Sanctions>`;

describe('OFAC standard — the identifier classes the advanced schema reads (issue #46)', () => {
  const standard = () => parseOfac(parseXml(PAIR_OFAC_STANDARD_XML), 'ofac_sdn');
  const advanced = () => parseOfac(parseXml(PAIR_OFAC_ADVANCED_XML), 'ofac_sdn');

  /** Identifiers as `type = value`, country aside, sorted — the parity the two schemas share. */
  const typedValues = (d: NormalizedDesignation) =>
    d.payload.identifiers.map((i) => `${i.type} = ${i.value}`).sort();

  it('keeps identity documents and the vessel call sign, and drops vessel descriptors', () => {
    expect(byEntryId(standard(), '15036').payload.identifiers).toEqual([
      { type: 'Vessel Registration Identification', value: 'IMO 9187629' },
      { type: 'MMSI', value: '572469210' },
      { type: 'Vessel Call Sign', value: 'T2EU4' },
    ]);
  });

  it('drops gender, sanctions notes, and organization and listing dates from idList', () => {
    expect(byEntryId(standard(), '90001').payload.identifiers).toEqual([
      { type: 'Passport', value: 'P7654321', country: 'Testland' },
      { type: 'Website', value: 'www.example.test' },
      { type: 'Digital Currency Address - XBT', value: '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL' },
    ]);
  });

  it('carries the same identifiers, by type and value, as the advanced projection of each party', () => {
    for (const entryId of ['15036', '90001']) {
      expect(typedValues(byEntryId(standard(), entryId)), entryId).toEqual(
        typedValues(byEntryId(advanced(), entryId)),
      );
    }
  });

  it('reads no designation date out of free-text remarks', () => {
    const party = byEntryId(standard(), '90001');
    expect(party.designationDate).toBeUndefined();
    expect(party.payload.remarks).toBe('alt. Registration Number 12 Mar 2014; listed 2015-06-07.');
    expect(byEntryId(standard(), '15036').designationDate).toBeUndefined();
  });

  it('streams the same records at every chunk size', async () => {
    const oracle = standard();
    for (const size of CHUNK_SIZES) {
      const { records } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        PAIR_OFAC_STANDARD_XML,
        size,
      );
      expect(records, `chunk size ${size}`).toEqual(oracle);
    }
  });
});

/** UK designations: RUS0251's dates, placeholder DOBs, an undated record, and contact details. */
const PRECISION_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation>
    <LastUpdated>09/04/2025</LastUpdated>
    <DateDesignated>25/02/2022</DateDesignated>
    <UniqueID>RUS0251</UniqueID>
    <Names><Name><Name1>Vladimir</Name1><Name6>PUTIN</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <IndividualDetails><Individual>
      <DOBs><DOB>07/10/1952</DOB></DOBs>
      <BirthDetails><Location><TownOfBirth>Leningrad</TownOfBirth><CountryOfBirth>Russia</CountryOfBirth></Location></BirthDetails>
    </Individual></IndividualDetails>
  </Designation>
  <Designation>
    <DateDesignated>20/05/2025</DateDesignated>
    <UniqueID>PLACEHOLDERS</UniqueID>
    <Names><Name><Name6>PLACEHOLDER PERSON</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <IndividualDetails><Individual>
      <DOBs><DOB>dd/mm/1952</DOB><DOB>dd/08/1961</DOB><DOB>1968</DOB><DOB>15/08/19yy</DOB><DOB>31/13/1970</DOB><DOB>00/00/1975</DOB><DOB>00/06/1980</DOB></DOBs>
    </Individual></IndividualDetails>
  </Designation>
  <Designation>
    <LastUpdated>16/04/2026</LastUpdated>
    <UniqueID>UNDATED</UniqueID>
    <Names><Name><Name6>UNDATED ENTITY</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
  </Designation>
  <Designation>
    <DateDesignated>29/06/2012</DateDesignated>
    <UniqueID>AFG0001</UniqueID>
    <Names><Name><Name6>HAJI KHAIRULLAH MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <EntityDetails><Entity><BusinessRegistrationNumbers><BusinessRegistrationNumber>1027700132195</BusinessRegistrationNumber></BusinessRegistrationNumbers></Entity></EntityDetails>
    <PhoneNumbers>
      <PhoneNumber>-103495</PhoneNumber>
      <PhoneNumber>0202-104748</PhoneNumber>
      <PhoneNumber>0202-104748</PhoneNumber>
    </PhoneNumbers>
    <EmailAddresses><EmailAddress>Helmand_Exchange_MSP@yahoo.com</EmailAddress><EmailAddress>Unknown</EmailAddress></EmailAddresses>
    <Websites><Website>http://ghu.by</Website><Website>  </Website></Websites>
  </Designation>
</Designations>`;

describe('UK — dates as ISO 8601 and contact details as identifiers (issues #39, #45)', () => {
  const records = () => parseUk(parseXml(PRECISION_UK_XML));

  it('RUS0251: designated 2022-02-25, born 1952-10-07', () => {
    expect(byEntryId(records(), 'RUS0251')).toMatchObject({
      designationDate: '2022-02-25',
      payload: { datesOfBirth: [{ date: '1952-10-07', place: 'Leningrad, Russia' }] },
    });
  });

  it('reads a placeholder component as absent, and keeps a value with no ISO form as published', () => {
    expect(byEntryId(records(), 'PLACEHOLDERS').payload.datesOfBirth).toEqual([
      { date: '1952' },
      { date: '1961-08' },
      { date: '1968' },
      { date: '15/08/19yy' },
      { date: '31/13/1970' },
      // `00` is the list's other placeholder for an unknown day or month (RUS1683).
      { date: '1975' },
      { date: '1980-06' },
    ]);
  });

  it('publishes no designation date where DateDesignated is absent, never the last-update date', () => {
    expect(byEntryId(records(), 'UNDATED').designationDate).toBeUndefined();
  });

  it('adds phone numbers, emails, and websites verbatim after the document identifiers', () => {
    expect(byEntryId(records(), 'AFG0001').payload.identifiers).toEqual([
      { type: 'Business Registration Number', value: '1027700132195' },
      { type: 'Phone Number', value: '-103495' },
      { type: 'Phone Number', value: '0202-104748' },
      { type: 'Email Address', value: 'Helmand_Exchange_MSP@yahoo.com' },
      { type: 'Website', value: 'http://ghu.by' },
    ]);
  });

  it('streams the same records at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records: streamed } = await streamAll(streamUkFromText, PRECISION_UK_XML, size);
      expect(streamed, `chunk size ${size}`).toEqual(records());
    }
  });
});

/** UN records: 6908457's offset LISTED_ON and 6908006's approximate year. */
const PRECISION_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST><INDIVIDUALS>
  <INDIVIDUAL>
    <DATAID>6908457</DATAID><FIRST_NAME>OFFSET</FIRST_NAME><SECOND_NAME>LISTING</SECOND_NAME>
    <LISTED_ON>2015-07-01-04:00</LISTED_ON>
    <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1966-01-01</DATE></INDIVIDUAL_DATE_OF_BIRTH>
  </INDIVIDUAL>
  <INDIVIDUAL>
    <DATAID>6908006</DATAID><FIRST_NAME>APPROXIMATE</FIRST_NAME><SECOND_NAME>YEAR</SECOND_NAME>
    <LISTED_ON>2009-03-03</LISTED_ON>
    <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1962-03-17</DATE></INDIVIDUAL_DATE_OF_BIRTH>
    <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>APPROXIMATELY</TYPE_OF_DATE><YEAR>1966</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
    <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><YEAR>1966</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
    <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>APPROXIMATELY</TYPE_OF_DATE></INDIVIDUAL_DATE_OF_BIRTH>
    <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Kabul</CITY><COUNTRY>Afghanistan</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
  </INDIVIDUAL>
</INDIVIDUALS></CONSOLIDATED_LIST>`;

describe('UN — listing date without its offset, approximate years flagged (issue #39)', () => {
  const records = () => parseUn(parseXml(PRECISION_UN_XML));

  it('6908457: LISTED_ON 2015-07-01-04:00 → 2015-07-01', () => {
    expect(byEntryId(records(), '6908457').designationDate).toBe('2015-07-01');
  });

  it('6908006: an APPROXIMATELY year is circa, an EXACT year of the same value is not', () => {
    expect(byEntryId(records(), '6908006').payload.datesOfBirth).toEqual([
      { date: '1962-03-17' },
      { date: '1966', circa: true },
      { date: '1966' },
      { place: 'Kabul, Afghanistan' },
    ]);
  });

  it('streams the same records at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records: streamed } = await streamAll(streamUnFromText, PRECISION_UN_XML, size);
      expect(streamed, `chunk size ${size}`).toEqual(records());
    }
  });
});

/** EU entities: 521's circa year ranges, 201's own designation date, 117053's open range. */
const PRECISION_EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  <sanctionEntity designationDate="2001-01-25" designationDetails="" unitedNationId="" euReferenceNumber="EU.502.12" logicalId="521">
    <regulation regulationType="amendment" publicationDate="2017-03-09" programme="AFG"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias wholeName="Haji Ahmad Jan" strong="true"/>
    <birthdate circa="true" calendarType="GREGORIAN" city="Kandahar province" zipCode="" yearRangeFrom="1953" yearRangeTo="1958" region="" place="" countryIso2Code="AF" countryDescription="AFGHANISTAN"/>
    <birthdate circa="true" calendarType="GREGORIAN" city="Tirin Kot District, Uruzgan Province" zipCode="" yearRangeFrom="1953" yearRangeTo="1958" region="" place="" countryIso2Code="AF" countryDescription="AFGHANISTAN"/>
  </sanctionEntity>
  <sanctionEntity designationDate="2002-06-18" euReferenceNumber="EU.3502.46" logicalId="201">
    <regulation regulationType="amendment" publicationDate="2025-01-31" programme="TERR"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Example Organisation 201" strong="true"/>
  </sanctionEntity>
  <sanctionEntity euReferenceNumber="EU.9.9" logicalId="117053">
    <regulation regulationType="regulation" publicationDate="2024-01-01" programme="ERI"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias wholeName="Open Range Person" strong="true"/>
    <birthdate circa="false" calendarType="GREGORIAN" city="" zipCode="" yearRangeTo="1980" region="" place="" countryIso2Code="ER" countryDescription="ERITREA"/>
    <birthdate circa="true" year="1957" city="" countryIso2Code="00" countryDescription="UNKNOWN"/>
    <birthdate circa="true" city="Tadamon" region="Rif Dimashq" place="" countryIso2Code="SY" countryDescription="SYRIAN ARAB REPUBLIC"/>
  </sanctionEntity>
</export>`;

describe('EU — ranges, circa, and the entity designation date (issue #39)', () => {
  const records = () => parseEu(parseXml(PRECISION_EU_XML));

  it('521: two circa year ranges, each with its own birthplace', () => {
    expect(byEntryId(records(), '521').payload.datesOfBirth).toEqual([
      { date: '1953/1958', circa: true, place: 'Kandahar province, AFGHANISTAN' },
      {
        date: '1953/1958',
        circa: true,
        place: 'Tirin Kot District, Uruzgan Province, AFGHANISTAN',
      },
    ]);
  });

  it("reads the entity's own designationDate, never the latest regulation's publication date", () => {
    const all = records();
    expect(byEntryId(all, '521').designationDate).toBe('2001-01-25');
    expect(byEntryId(all, '201').designationDate).toBe('2002-06-18');
    expect(byEntryId(all, '117053').designationDate).toBeUndefined();
  });

  it('keeps a one-sided range open, a circa year flagged, and a place-only circa entry unflagged', () => {
    expect(byEntryId(records(), '117053').payload.datesOfBirth).toEqual([
      { date: '../1980', place: 'ERITREA' },
      { date: '1957', circa: true },
      { place: 'Tadamon, Rif Dimashq, SYRIAN ARAB REPUBLIC' },
    ]);
  });

  it('streams the same records at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records: streamed } = await streamAll(streamEuFromText, PRECISION_EU_XML, size);
      expect(streamed, `chunk size ${size}`).toEqual(records());
    }
  });
});

// ─── Designation date and legal basis per list (issues #63, #66) ───────────────
//
// An OFAC party has one <SanctionsEntry> per list it is on, each with one
// <EntryEvent> per legal basis. Its designation date is the earliest event date
// over the entries on the lists its source publishes — the SDN List for
// `ofac_sdn`, every other list for `ofac_consolidated` — and its legal basis is
// every LegalBasisShortRef those events cite, in document order, duplicates
// collapsed. The programme is read from every entry, as before.

/** One `<EntryEvent>`: a full date and the legal basis it cites. */
const ofacEvent = (ymd: string, legalBasisId: string) => {
  const [year, month, day] = ymd.split('-');
  return `<EntryEvent ID="1" EntryEventTypeID="1" LegalBasisID="${legalBasisId}"><Comment /><Date CalendarTypeID="1"><Year>${year}</Year><Month>${Number(month)}</Month><Day>${Number(day)}</Day></Date></EntryEvent>`;
};

/** One `<SanctionsEntry>` on `listId`: its events, then its programme measures. */
const ofacEntry = (profileId: string, listId: string, events: string[], programs: string[]) =>
  `<SanctionsEntry ID="${profileId}" ProfileID="${profileId}" ListID="${listId}">${events.join('')}${programs.map((p) => `<SanctionsMeasure ID="1" SanctionsTypeID="1"><Comment>${p}</Comment></SanctionsMeasure>`).join('')}</SanctionsEntry>`;

/**
 * Parties 17022, 34741, 35096, 9640, and 15268 with the entries the 2026-10-02
 * OFAC publication gives them, in its order (every SDN List entry, then the
 * other lists). 60001 has an entry whose events disagree and cite only an
 * `Unknown` and an unpublished legal basis, plus an entry on an unpublished
 * list; 60002 is on an unpublished list only.
 */
const ENTRY_OFAC_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <LegalBasisValues>
      <LegalBasis ID="1" LegalBasisShortRef="Unknown" LegalBasisTypeID="1" SanctionsProgramID="1">Unknown</LegalBasis>
      <LegalBasis ID="91262" LegalBasisShortRef="General License 4 Under EO 13224 (Terrorism)" LegalBasisTypeID="1" SanctionsProgramID="1">General License 4 Under EO 13224 (Terrorism)</LegalBasis>
      <LegalBasis ID="91414" LegalBasisShortRef="CISADA" LegalBasisTypeID="1" SanctionsProgramID="1">CISADA</LegalBasis>
      <LegalBasis ID="91503" LegalBasisShortRef="Executive Order 13662 (Ukraine)" LegalBasisTypeID="1" SanctionsProgramID="1">Executive Order 13662 (Ukraine)</LegalBasis>
      <LegalBasis ID="92049" LegalBasisShortRef="Executive Order 14024 (Russia)" LegalBasisTypeID="1" SanctionsProgramID="1">Executive Order 14024 (Russia)</LegalBasis>
    </LegalBasisValues>
    <ListValues>
      <List ID="1550">SDN List</List>
      <List ID="91243">Non-SDN Palestinian Legislative Council List</List>
      <List ID="91507">Sectoral Sanctions Identifications List</List>
      <List ID="91512">Consolidated List</List>
      <List ID="91763">CAPTA List</List>
    </ListValues>
    <PartySubTypeValues><PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType></PartySubTypeValues>
  </ReferenceValueSets>
  <DistinctParties>
    ${['17022', '34741', '35096', '9640', '15268', '60001', '60002'].map((ref) => ofacParty(ref, ref, `PARTY ${ref}`, [])).join('\n')}
  </DistinctParties>
  <SanctionsEntries>
    ${ofacEntry('17022', '1550', [ofacEvent('2025-10-22', '91503'), ofacEvent('2025-10-22', '92049')], ['UKRAINE-EO13662', 'RUSSIA-EO14024'])}
    ${ofacEntry('34741', '1550', [ofacEvent('2024-02-23', '91503'), ofacEvent('2024-02-23', '92049')], ['RUSSIA-EO14024', 'UKRAINE-EO13662'])}
    ${ofacEntry('35096', '1550', [ofacEvent('2022-02-25', '92049')], ['RUSSIA-EO14024'])}
    ${ofacEntry('60001', '1550', [ofacEvent('2019-05-02', '1'), ofacEvent('2018-03-01', '424242')], ['SDGT'])}
    ${ofacEntry('60001', '777777', [ofacEvent('2001-01-01', '92049')], [])}
    ${ofacEntry('9640', '91243', [ofacEvent('2006-04-12', '91262')], ['NS-PLC'])}
    ${ofacEntry('17022', '91507', [ofacEvent('2014-07-16', '91503'), ofacEvent('2014-07-16', '92049')], ['UKRAINE-EO13662', 'RUSSIA-EO14024'])}
    ${ofacEntry('9640', '91512', [ofacEvent('2014-10-10', '91262')], ['NS-PLC'])}
    ${ofacEntry('15268', '91512', [ofacEvent('2014-10-10', '91414')], ['561-Related'])}
    ${ofacEntry('17022', '91512', [ofacEvent('2014-10-10', '91503'), ofacEvent('2014-10-10', '92049')], ['UKRAINE-EO13662', 'RUSSIA-EO14024'])}
    ${ofacEntry('15268', '91763', [ofacEvent('2019-03-14', '91414')], ['561-Related'])}
    ${ofacEntry('60002', '777777', [ofacEvent('2020-01-01', '92049')], ['ORPHAN-LIST'])}
  </SanctionsEntries>
</Sanctions>`;

describe('OFAC advanced — designation date and legal basis from the source lists (issues #63, #66)', () => {
  /** `entryId → [designationDate, legalBasis, program]` for one source's parse. */
  const columns = (source: 'ofac_sdn' | 'ofac_consolidated') =>
    Object.fromEntries(
      parseOfac(parseXml(ENTRY_OFAC_XML), source).map((d) => [
        d.sourceEntryId,
        [d.designationDate, d.legalBasis, d.program],
      ]),
    );
  const UKRAINE_RUSSIA = 'Executive Order 13662 (Ukraine); Executive Order 14024 (Russia)';

  it('ofac_sdn: the SDN List entry, read across all of its events', () => {
    expect(columns('ofac_sdn')).toEqual({
      '17022': ['2025-10-22', UKRAINE_RUSSIA, 'UKRAINE-EO13662, RUSSIA-EO14024'],
      '34741': ['2024-02-23', UKRAINE_RUSSIA, 'RUSSIA-EO14024, UKRAINE-EO13662'],
      '35096': ['2022-02-25', 'Executive Order 14024 (Russia)', 'RUSSIA-EO14024'],
      // Events that disagree give their earliest date; an `Unknown` or unpublished
      // legal basis is no legal basis, and an entry on an unpublished list adds nothing.
      '60001': ['2018-03-01', undefined, 'SDGT'],
      // Published on no SDN List entry: no date and no legal basis, the programme as read.
      '9640': [undefined, undefined, 'NS-PLC'],
      '15268': [undefined, undefined, '561-Related'],
      '60002': [undefined, undefined, 'ORPHAN-LIST'],
    });
  });

  it('ofac_consolidated: the earliest entry on any list but the SDN List', () => {
    expect(columns('ofac_consolidated')).toEqual({
      '17022': ['2014-07-16', UKRAINE_RUSSIA, 'UKRAINE-EO13662, RUSSIA-EO14024'],
      '9640': ['2006-04-12', 'General License 4 Under EO 13224 (Terrorism)', 'NS-PLC'],
      '15268': ['2014-10-10', 'CISADA', '561-Related'],
      '34741': [undefined, undefined, 'RUSSIA-EO14024, UKRAINE-EO13662'],
      '35096': [undefined, undefined, 'RUSSIA-EO14024'],
      '60001': [undefined, undefined, 'SDGT'],
      '60002': [undefined, undefined, 'ORPHAN-LIST'],
    });
  });

  it.each(['ofac_sdn', 'ofac_consolidated'] as const)(
    '%s: streams the same dates and legal bases at every chunk size',
    async (source) => {
      const oracle = parseOfac(parseXml(ENTRY_OFAC_XML), source);
      expect(oracle.some((d) => d.legalBasis?.includes('; '))).toBe(true);
      for (const size of CHUNK_SIZES) {
        const { records, state } = await streamAll(
          (chunks, s) => streamOfacFromText(chunks, source, s),
          ENTRY_OFAC_XML,
          size,
        );
        expect(withDeferred(records, state), `chunk size ${size}`).toEqual(oracle);
      }
    },
  );
});

describe('EU, UK, and UN legal basis (issue #66)', () => {
  it("EU: each entity-level regulation's numberTitle, verbatim, not a detail's regulationSummary", () => {
    const [eu, bare] = parseEu(
      parseXml(`<export>
        <sanctionEntity designationDate="2014-03-17" euReferenceNumber="EU.3506.3" logicalId="7290">
          <regulation regulationType="amendment" publicationDate="2023-03-14" numberTitle="2023/571 (OJ L75 I)" programme="UKR" logicalId="172660"/>
          <subjectType code="person" classificationCode="P"/>
          <nameAlias wholeName="Vladimir Michailovich DZHABAROV" strong="true">
            <regulationSummary regulationType="amendment" numberTitle="2020/398 (OJ L78)"/>
          </nameAlias>
        </sanctionEntity>
        <sanctionEntity logicalId="1"><regulation programme="IRQ"/><subjectType code="person"/><nameAlias wholeName="No Number Title" strong="true"/></sanctionEntity>
      </export>`),
    );
    expect(eu?.legalBasis).toBe('2023/571 (OJ L75 I)');
    expect(eu?.program).toBe('UKR');
    expect(bare?.legalBasis).toBeUndefined();
  });

  it('UK: the RegimeName the designation is made under', () => {
    const [uk] = parseUk(parseXml(DETAIL_UK_XML));
    expect(uk?.legalBasis).toBe('The Afghanistan (Sanctions) (EU Exit) Regulations 2020');
    expect(byEntryId(parseUk(parseXml(DETAIL_UK_XML)), 'RUS1000').legalBasis).toBeUndefined();
  });

  it('UN: publishes no per-designation legal instrument, so none is set', () => {
    expect(parseUn(parseXml(DETAIL_UN_XML)).map((d) => d.legalBasis)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

// ─── Descriptive features (issue #64) ───────────────────────────────────────────
//
// Values a list publishes to describe a party rather than identify it land in
// `features`, typed by the source's own label, in document order, duplicates
// collapsed: every OFAC feature no other group reads, in each of its four value
// shapes, and every UK ship detail but the IMO number. Matching never reads them.

/** An OFAC lookup `<Feature>`: its value is a `<DetailReference>` label. */
const ofacLookup = (typeId: string, referenceId: string) =>
  `<Feature FeatureTypeID="${typeId}"><FeatureVersion ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1431" DetailReferenceID="${referenceId}" /></FeatureVersion></Feature>`;

/** An OFAC `<Feature>` whose value is a `<Location>`, beside the empty detail OFAC publishes with it. */
const ofacLocated = (typeId: string, locationId: string) =>
  `<Feature FeatureTypeID="${typeId}"><FeatureVersion ReliabilityID="1"><Comment /><VersionDetail DetailTypeID="1433" /><VersionLocation LocationID="${locationId}" /></FeatureVersion></Feature>`;

/**
 * Vessels 52251 and 4238 and organization 3751 with the features the 2026-10-02
 * publication gives them, in its order, and 70001 with one feature of each
 * remaining shape: a country `<Location>`, an approximate date, an unresolved
 * feature type, an unresolved lookup, an empty value, and a repeated value.
 */
const FEATURE_OFAC_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="11065" ISO2="CU">Cuba</Country></CountryValues>
    <DetailReferenceValues>
      <DetailReference ID="704">General Cargo</DetailReference>
      <DetailReference ID="705">Tug</DetailReference>
      <DetailReference ID="91948">Mining of other non-ferrous metal ores</DetailReference>
      <DetailReference ID="92764">See Section 11 of Executive Order 14024.</DetailReference>
    </DetailReferenceValues>
    <FeatureTypeValues>
      <FeatureType ID="1">Vessel Call Sign</FeatureType>
      <FeatureType ID="2">VESSEL TYPE</FeatureType>
      <FeatureType ID="3">Vessel Flag</FeatureType>
      <FeatureType ID="4">Vessel Owner</FeatureType>
      <FeatureType ID="6">Vessel Gross Registered Tonnage</FeatureType>
      <FeatureType ID="25">Location</FeatureType>
      <FeatureType ID="26">Title</FeatureType>
      <FeatureType ID="224">Gender</FeatureType>
      <FeatureType ID="365">Nationality of Registration</FeatureType>
      <FeatureType ID="504">Secondary sanctions risk:</FeatureType>
      <FeatureType ID="646">Organization Established Date</FeatureType>
      <FeatureType ID="647">Organization Type:</FeatureType>
    </FeatureTypeValues>
    <LocPartTypeValues><LocPartType ID="1">Unknown</LocPartType><LocPartType ID="1454">CITY</LocPartType></LocPartTypeValues>
    <PartySubTypeValues>
      <PartySubType ID="1" PartyTypeID="4">Vessel</PartySubType>
      <PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType>
    </PartySubTypeValues>
  </ReferenceValueSets>
  <Locations>
    <Location ID="2237"><LocationCountry CountryID="11065" /><LocationPart LocPartTypeID="1454"><LocationPartValue Primary="true"><Value>Havana</Value></LocationPartValue></LocationPart></Location>
    <Location ID="186120"><LocationPart LocPartTypeID="1"><LocationPartValue Primary="true"><Value>Korea, North</Value></LocationPartValue></LocationPart></Location>
  </Locations>
  <DistinctParties>
    ${ofacParty('52251', '43843', 'OCEAN 28', [
      ofacLookup('504', '92764'),
      ofacLookup('2', '704'),
      ofacText('1', '3E6850'),
      ofacText('3', 'Panama'),
    ])}
    ${ofacParty('4238', '1663', 'MAR AZUL', [
      ofacText('1', 'CL2192'),
      ofacText('3', 'Cuba'),
      ofacText('4', 'Samir de Navegacion S.A.'),
      ofacText('6', '212'),
      ofacLookup('2', '705'),
      ofacLocated('25', '2237'),
    ])}
    ${ofacParty('3751', '4443', 'EXAMPLE MINING ORGANIZATION', [
      ofacBirthdate(['1994-01-01', '1994-01-01'], ['1994-12-31', '1994-12-31']).replace(
        'FeatureTypeID="8"',
        'FeatureTypeID="646"',
      ),
      ofacLookup('647', '91948'),
    ])}
    ${ofacParty('70001', '70001', 'EVERY OTHER SHAPE', [
      ofacLocated('365', '186120'),
      ofacLocated('365', '424242'),
      ofacBirthdate(['2001-02-03', '2001-02-03'], ['2001-02-03', '2001-02-03'], true).replace(
        'FeatureTypeID="8"',
        'FeatureTypeID="646"',
      ),
      ofacText('7777', 'UNRESOLVED-TYPE'),
      ofacLookup('224', '99999999'),
      '<Feature FeatureTypeID="26"><FeatureVersion><VersionDetail DetailTypeID="1432" /></FeatureVersion></Feature>',
      ofacText('26', 'Director'),
      ofacText('26', 'Director'),
    ])}
    ${ofacParty('70002', '70002', 'NO FEATURES', [])}
  </DistinctParties>
</Sanctions>`;

/**
 * UK ship DPR0075 as published (its owner with a trailing space; its designation
 * source and measure ahead of its ship details), and RUS2000 with an IMO number only.
 */
const FEATURE_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation>
    <UniqueID>DPR0075</UniqueID>
    <Names><Name><Name6>Petrel 8</Name6><NameType>Primary name</NameType></Name></Names>
    <RegimeName>The Democratic People's Republic of Korea (Sanctions) (EU Exit) Regulations 2019</RegimeName>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <DesignationSource>UN</DesignationSource>
    <SanctionsImposed>Prohibition of port entry</SanctionsImposed>
    <ShipDetails>
      <Ship>
        <IMONumbers><IMONumber>IMO9562233</IMONumber></IMONumbers>
        <CurrentOwnerOperators><CurrentOwnerOperator>Global United Shipping India </CurrentOwnerOperator></CurrentOwnerOperators>
        <CurrentBelievedFlagOfShips><CurrentBelievedFlagOfShip>Comoros</CurrentBelievedFlagOfShip></CurrentBelievedFlagOfShips>
        <PreviousFlags><PreviousFlag>India</PreviousFlag></PreviousFlags>
        <TypeOfShipDetails><TypeOfShip>Bulk Carrier</TypeOfShip></TypeOfShipDetails>
        <TonnageOfShipDetails><TonnageOfShip>7078</TonnageOfShip></TonnageOfShipDetails>
        <LengthOfShipDetails><LengthOfShip>134.5</LengthOfShip></LengthOfShipDetails>
        <YearsBuilt><YearBuilt>2011</YearBuilt></YearsBuilt>
        <PreviousOwnerOperators><PreviousOwnerOperator>Example Ship Management</PreviousOwnerOperator><PreviousOwnerOperator>N/A</PreviousOwnerOperator></PreviousOwnerOperators>
      </Ship>
    </ShipDetails>
  </Designation>
  <Designation>
    <UniqueID>RUS2000</UniqueID>
    <Names><Name><Name6>SEA EXAMPLE</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <ShipDetails><Ship><IMONumbers><IMONumber>9123456</IMONumber></IMONumbers></Ship></ShipDetails>
  </Designation>
</Designations>`;

describe('descriptive features (issue #64)', () => {
  const ofac = (source: 'ofac_sdn' | 'ofac_consolidated' = 'ofac_sdn') =>
    parseOfac(parseXml(FEATURE_OFAC_XML), source);

  it('52251: a lookup note, a lookup type, and a text flag, in document order; identifiers unchanged', () => {
    const vessel = byEntryId(ofac(), '52251');
    expect(vessel.payload.features).toEqual([
      { type: 'Secondary sanctions risk:', value: 'See Section 11 of Executive Order 14024.' },
      { type: 'VESSEL TYPE', value: 'General Cargo' },
      { type: 'Vessel Flag', value: 'Panama' },
    ]);
    expect(vessel.payload.identifiers).toEqual([{ type: 'Vessel Call Sign', value: '3E6850' }]);
  });

  it('4238: flag, owner, tonnage, and type; its Location feature stays an address', () => {
    const vessel = byEntryId(ofac(), '4238');
    expect(vessel.payload.features).toEqual([
      { type: 'Vessel Flag', value: 'Cuba' },
      { type: 'Vessel Owner', value: 'Samir de Navegacion S.A.' },
      { type: 'Vessel Gross Registered Tonnage', value: '212' },
      { type: 'VESSEL TYPE', value: 'Tug' },
    ]);
    expect(vessel.payload.addresses).toEqual([{ full: 'Havana, Cuba', country: 'Cuba' }]);
    expect(vessel.payload.identifiers).toEqual([{ type: 'Vessel Call Sign', value: 'CL2192' }]);
  });

  it('3751: a date at its published precision and a lookup type', () => {
    expect(byEntryId(ofac(), '3751').payload.features).toEqual([
      { type: 'Organization Established Date', value: '1994' },
      { type: 'Organization Type:', value: 'Mining of other non-ferrous metal ores' },
    ]);
  });

  it('a location and an approximate date; nothing for an unresolved type, lookup, or location, or an empty value; a repeat collapses', () => {
    expect(byEntryId(ofac(), '70001').payload.features).toEqual([
      { type: 'Nationality of Registration', value: 'Korea, North' },
      { type: 'Organization Established Date', value: '2001-02-03', circa: true },
      { type: 'Title', value: 'Director' },
    ]);
    expect(byEntryId(ofac(), '70002').payload.features).toEqual([]);
  });

  // Addresses are left out: 4238 publishes Cuba as its flag and in its address.
  it('never puts a feature value in identifiers, nationalities, or names', () => {
    for (const party of ofac()) {
      const elsewhere = JSON.stringify({
        aliases: party.payload.aliases,
        primaryName: party.primaryName,
        identifiers: party.payload.identifiers,
        nationalities: party.payload.nationalities,
      });
      for (const feature of party.payload.features ?? []) {
        expect(elsewhere, `${party.sourceEntryId} ${feature.type}`).not.toContain(feature.value);
      }
    }
  });

  it.each(['ofac_sdn', 'ofac_consolidated'] as const)(
    '%s: streams the same text, lookup, date, and location features at every chunk size',
    async (source) => {
      const oracle = ofac(source);
      expect(oracle.flatMap((d) => d.payload.features)).toHaveLength(12);
      for (const size of CHUNK_SIZES) {
        const { records, state } = await streamAll(
          (chunks, s) => streamOfacFromText(chunks, source, s),
          FEATURE_OFAC_XML,
          size,
        );
        expect(withDeferred(records, state), `chunk size ${size}`).toEqual(oracle);
      }
    },
  );

  it('UK DPR0075: every ship detail but the IMO number, typed by element, after its designation source and measure; the IMO number still an identifier', () => {
    const records = parseUk(parseXml(FEATURE_UK_XML));
    const ship = byEntryId(records, 'DPR0075');
    expect(ship.payload.features).toEqual([
      { type: 'DesignationSource', value: 'UN' },
      { type: 'SanctionsImposed', value: 'Prohibition of port entry' },
      { type: 'CurrentOwnerOperator', value: 'Global United Shipping India' },
      { type: 'CurrentBelievedFlagOfShip', value: 'Comoros' },
      { type: 'PreviousFlag', value: 'India' },
      { type: 'TypeOfShip', value: 'Bulk Carrier' },
      { type: 'TonnageOfShip', value: '7078' },
      { type: 'LengthOfShip', value: '134.5' },
      { type: 'YearBuilt', value: '2011' },
      { type: 'PreviousOwnerOperator', value: 'Example Ship Management' },
    ]);
    expect(ship.payload.identifiers).toEqual([{ type: 'IMO Number', value: 'IMO9562233' }]);
    expect(byEntryId(records, 'RUS2000').payload.features).toEqual([]);
  });

  it('UK: streams the same ship details at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records } = await streamAll(streamUkFromText, FEATURE_UK_XML, size);
      expect(records, `chunk size ${size}`).toEqual(parseUk(parseXml(FEATURE_UK_XML)));
    }
  });

  it('EU entities with no function, UN records with no DESIGNATION, and the OFAC standard schema carry no features', () => {
    for (const records of [
      parseEu(parseXml(DETAIL_EU_XML)),
      parseUn(parseXml(DETAIL_UN_XML)),
      parseOfac(parseXml(PAIR_OFAC_STANDARD_XML), 'ofac_sdn'),
    ]) {
      expect(records.map((d) => d.payload.features)).toEqual(records.map(() => []));
    }
  });
});

// ─── Sanctions streaming ingest (issue #13) ─────────────────────────────────────
//
// Each sanctions source now streams: the document is scanned for complete record
// elements and each is parsed alone, so a 120 MB OFAC document is never resident.
// The buffered whole-document parsers above are the equivalence oracle — a
// streamed parse must produce byte-identical normalized records, and the same
// per-source rejection tallies, for the same input. Documents are fed at awkward
// chunk sizes (down to 1) so every record boundary is split across chunks.

/**
 * A multi-record OFAC advanced document with the real element order: reference
 * sets, the `<Locations>` and `<IDRegDocuments>` blocks the parties cross-
 * reference, parties, relationships, then the programme block. Carries nesting
 * depth (Profile → Identity → Alias → DocumentedName → DocumentedNamePart,
 * repeated at three levels), two dropped siblings, one profile's entries on two
 * lists, an orphan entry, several locations per party, a location shared by
 * two parties, a dangling `LocationID`, and an orphan document.
 */
const MULTI_OFAC_ADVANCED_XML = `<?xml version="1.0" encoding="utf-8"?>
<Sanctions xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ADVANCED_XML">
  <DateOfIssue><Year>2026</Year><Month>7</Month><Day>27</Day></DateOfIssue>
  <ReferenceValueSets>
    <AliasTypeValues>
      <AliasType ID="1400">A.K.A.</AliasType>
      <AliasType ID="1401">F.K.A.</AliasType>
      <AliasType ID="1403">Name</AliasType>
    </AliasTypeValues>
    <CountryValues>
      <Country ID="11065" ISO2="CU">Cuba</Country>
      <Country ID="11126" ISO2="IL">Israel</Country>
      <Country ID="11291">undetermined</Country>
    </CountryValues>
    <FeatureTypeValues>
      <FeatureType ID="8">Birthdate</FeatureType>
      <FeatureType ID="9">Place of Birth</FeatureType>
      <FeatureType ID="10">Nationality Country</FeatureType>
      <FeatureType ID="25">Location</FeatureType>
      <FeatureType ID="3">Vessel Flag</FeatureType>
    </FeatureTypeValues>
    <IDRegDocTypeValues>
      <IDRegDocType ID="1571">Passport</IDRegDocType>
      <IDRegDocType ID="1626">Vessel Registration Identification</IDRegDocType>
    </IDRegDocTypeValues>
    <ListValues>
      <List ID="1550">SDN List</List>
      <List ID="1551">Sectoral Sanctions Identifications List</List>
    </ListValues>
    <LocPartTypeValues>
      <LocPartType ID="1">Unknown</LocPartType>
      <LocPartType ID="1450">REGION</LocPartType>
      <LocPartType ID="1451">ADDRESS1</LocPartType>
      <LocPartType ID="1454">CITY</LocPartType>
    </LocPartTypeValues>
    <PartySubTypeValues>
      <PartySubType ID="1" PartyTypeID="4">Vessel</PartySubType>
      <PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType>
    </PartySubTypeValues>
    <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <Locations>
    <Location ID="1">
      <LocationAreaCode AreaCodeID="11065" />
      <LocationCountry CountryID="11065" CountryRelevanceID="1413" />
      <LocationPart LocPartTypeID="1454"><LocationPartValue Primary="true"><Comment /><Value>Havana</Value></LocationPartValue></LocationPart>
      <LocationPart LocPartTypeID="1451"><LocationPartValue Primary="true"><Comment /><Value>Calle 23 &amp; L</Value></LocationPartValue></LocationPart>
      <FeatureVersionReference FeatureVersionID="10" />
      <FeatureVersionReference FeatureVersionID="20" />
    </Location>
    <Location ID="2">
      <LocationCountry CountryID="11126" CountryRelevanceID="1413" />
      <LocationPart LocPartTypeID="1450"><LocationPartValue Primary="true"><Comment /><Value>Gaza</Value></LocationPartValue></LocationPart>
    </Location>
    <Location ID="3"><LocationAreaCode AreaCodeID="11291" /></Location>
    <Location ID="4">
      <LocationPart LocPartTypeID="1"><LocationPartValue Primary="true"><Comment /><Value>Cuba</Value></LocationPartValue></LocationPart>
    </Location>
  </Locations>
  <IDRegDocuments>
    <IDRegDocument ID="1" IDRegDocTypeID="1571" IdentityID="4420" IssuedBy-CountryID="11126" ValidityID="1"><Comment /><IDRegistrationNo>X1</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="2" IDRegDocTypeID="1626" IdentityID="9001" ValidityID="1"><Comment /><IDRegistrationNo>IMO 7303803</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="3" IDRegDocTypeID="1571" IdentityID="4420" IssuedBy-CountryID="11065" ValidityID="2"><Comment /><IDRegistrationNo>X2</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="4" IDRegDocTypeID="1571" IdentityID="123456" ValidityID="1"><Comment /><IDRegistrationNo>ORPHAN</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>
    <DistinctParty FixedRef="2674">
      <Profile ID="2674" PartySubTypeID="4">
        <Identity ID="4420" Primary="true">
          <Alias AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="2">
              <DocumentedNamePart><NamePartValue>ABBAS</NamePartValue></DocumentedNamePart>
              <DocumentedNamePart><NamePartValue>Abu</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
          <Alias AliasTypeID="1400" Primary="false" LowQuality="false">
            <DocumentedName ID="1">
              <DocumentedNamePart><NamePartValue>ZAYDAN</NamePartValue></DocumentedNamePart>
            </DocumentedName>
            <DocumentedName ID="3">
              <DocumentedNamePart><NamePartValue>Muhammad Abbas</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
          <Alias AliasTypeID="1401" Primary="false" LowQuality="true">
            <DocumentedName ID="4">
              <DocumentedNamePart><NamePartValue>Abu Abbas</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
        </Identity>
        ${ofacBirthdate(['1948-12-10', '1948-12-10'], ['1948-12-10', '1948-12-10'])}
        <Feature FeatureTypeID="9">
          <FeatureVersion ID="2"><VersionDetail DetailTypeID="1432">Safed, Israel</VersionDetail></FeatureVersion>
        </Feature>
        <Feature FeatureTypeID="25"><FeatureVersion ID="10"><VersionLocation LocationID="1" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="25"><FeatureVersion ID="11"><VersionLocation LocationID="3" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="25"><FeatureVersion ID="12"><VersionLocation LocationID="777" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="25"><FeatureVersion ID="13"><VersionLocation LocationID="2" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="10"><FeatureVersion ID="14"><VersionLocation LocationID="4" /></FeatureVersion></Feature>
      </Profile>
    </DistinctParty>
    <DistinctParty>
      <Profile PartySubTypeID="4"><Identity><Alias AliasTypeID="1403" Primary="true">
        <DocumentedName><DocumentedNamePart><NamePartValue>No Fixed Ref</NamePartValue></DocumentedNamePart></DocumentedName>
      </Alias></Identity></Profile>
    </DistinctParty>
    <DistinctParty FixedRef="4238">
      <Profile ID="4238" PartySubTypeID="1">
        <Identity ID="9001" Primary="true">
          <Alias AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="5"><DocumentedNamePart><NamePartValue>MAR AZUL</NamePartValue></DocumentedNamePart></DocumentedName>
          </Alias>
        </Identity>
        <Feature FeatureTypeID="25"><FeatureVersion ID="20"><VersionLocation LocationID="1" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="3"><FeatureVersion ID="21"><VersionLocation LocationID="4" /></FeatureVersion></Feature>
      </Profile>
    </DistinctParty>
    <DistinctParty FixedRef="5000"><Profile ID="5000" PartySubTypeID="4"/></DistinctParty>
  </DistinctParties>
  <ProfileRelationships><ProfileRelationship ID="1" From="2674" To="4238"/></ProfileRelationships>
  <SanctionsEntries>
    <SanctionsEntry ID="1" ProfileID="2674" ListID="1550">
      <EntryEvent ID="1"><Date><Year>1995</Year><Month>1</Month><Day>23</Day></Date></EntryEvent>
      <SanctionsMeasure ID="1"><Comment>SDGT</Comment></SanctionsMeasure>
      <SanctionsMeasure ID="2"><Comment>SDT</Comment></SanctionsMeasure>
    </SanctionsEntry>
    <SanctionsEntry ID="2" ProfileID="4238" ListID="1550">
      <EntryEvent ID="2"><Date><Year>1989</Year><Month>1</Month><Day>5</Day></Date></EntryEvent>
      <SanctionsMeasure ID="3"><Comment>CUBA</Comment></SanctionsMeasure>
    </SanctionsEntry>
    <SanctionsEntry ID="3" ProfileID="2674" ListID="1551">
      <EntryEvent ID="3"><Date><Year>2001</Year><Month>9</Month><Day>11</Day></Date></EntryEvent>
    </SanctionsEntry>
    <SanctionsEntry ID="4" ProfileID="99999" ListID="1550">
      <SanctionsMeasure ID="4"><Comment>ORPHAN</Comment></SanctionsMeasure>
    </SanctionsEntry>
  </SanctionsEntries>
</Sanctions>`;

/** The OFAC standard schema, which a URL override can still point the ingest at. */
const MULTI_OFAC_STANDARD_XML = `<?xml version="1.0"?><sdnList>
  <sdnEntry>
    <uid>12345</uid><firstName>Example</firstName><lastName>Person</lastName><sdnType>Individual</sdnType>
    <programList><program>SDGT</program><program>SDT</program></programList>
    <akaList>
      <aka><category>strong</category><firstName>Example</firstName><lastName>Alias</lastName></aka>
      <aka><category>weak</category><lastName>Shortname</lastName></aka>
    </akaList>
    <idList><id><idType>Passport</idType><idNumber>P123</idNumber><idCountry>Testland</idCountry></id></idList>
    <addressList><address><address1>1 Test Way</address1><city>Test City</city><country>Testland</country></address></addressList>
    <dateOfBirthList><dateOfBirthItem><dateOfBirth>1980-01-02</dateOfBirth></dateOfBirthItem></dateOfBirthList>
    <nationalityList><nationality><country>Testland</country></nationality></nationalityList>
    <remarks>Designated on 2015-06-07 under the programme.</remarks>
  </sdnEntry>
  <sdnEntry><firstName>Missing</firstName><lastName>Uid</lastName></sdnEntry>
  <sdnEntry><uid>777</uid></sdnEntry>
  <sdnEntry><uid>778</uid><lastName>SOLENAME</lastName></sdnEntry>
</sdnList>`;

const MULTI_EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  <sanctionEntity logicalId="13" euReferenceNumber="EU.27.28">
    <regulation regulationType="regulation" programme="IRQ" publicationDate="2003-07-08"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias firstName="Saddam" lastName="Hussein Al-Tikriti" wholeName="Saddam Hussein Al-Tikriti" strong="true"/>
    <nameAlias wholeName="Abu Ali" strong="false"/>
    <nameAlias firstName="Saddam" lastName="Hussein"/>
    <birthdate birthdate="1937-04-28"/>
    <birthdate birthdate="1937-04-29"/>
    <citizenship countryDescription="Iraq"/>
    <citizenship countryDescription="Société Générale"/>
  </sanctionEntity>
  <sanctionEntity euReferenceNumber="EU.99.9">
    <subjectType code="enterprise"/>
    <nameAlias wholeName="Reference Number Only Ltd" strong="true"/>
  </sanctionEntity>
  <sanctionEntity><nameAlias wholeName="No Identifier SA"/></sanctionEntity>
  <sanctionEntity logicalId="77"><subjectType code="person"/></sanctionEntity>
</export>`;

const MULTI_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <DateGenerated>10/06/2026</DateGenerated>
  <Designation>
    <LastUpdated>16/04/2026</LastUpdated><DateDesignated>29/06/2012</DateDesignated>
    <UniqueID>AFG0001</UniqueID><RegimeName>Afghanistan</RegimeName>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <Names>
      <Name><Name6>HAJI KHAIRULLAH MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Haji Alim Hawala</Name6><NameType>Alias</NameType></Name>
      <Name><Name1>Abdul</Name1><Name2>Satar</Name2><Name6>Abdul Manan</Name6><NameType>Alias</NameType></Name>
    </Names>
    <Addresses>
      <Address><AddressLine1>Chaman</AddressLine1><AddressCountry>Pakistan</AddressCountry></Address>
      <Address><AddressLine1>Kandahar</AddressLine1><AddressCountry>Afghanistan</AddressCountry></Address>
    </Addresses>
    <OtherInformation>Money exchange business.</OtherInformation>
  </Designation>
  <Designation>
    <OFSIGroupID>UK-GRP-2</OFSIGroupID><GroupType>Ship</GroupType>
    <Names><Names><WholeName>Ignored Nested</WholeName></Names><Name><WholeName>MV Example</WholeName></Name></Names>
  </Designation>
  <Designation><Names><Name><Name6>No Identifier Ltd</Name6></Name></Names></Designation>
  <Designation><UniqueID>UK-EMPTY</UniqueID></Designation>
</Designations>`;

const MULTI_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST>
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6907993</DATAID>
      <FIRST_NAME>ERIC</FIRST_NAME><SECOND_NAME>BADEGE</SECOND_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE><LISTED_ON>2012-12-31</LISTED_ON>
      <COMMENTS1>Colonel in the armed forces.</COMMENTS1>
      <NATIONALITY><VALUE>Democratic Republic of the Congo</VALUE></NATIONALITY>
      <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Eric Badegé</ALIAS_NAME></INDIVIDUAL_ALIAS>
      <INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>E. Badege</ALIAS_NAME></INDIVIDUAL_ALIAS>
      <INDIVIDUAL_DATE_OF_BIRTH><DATE>1971-01-01</DATE></INDIVIDUAL_DATE_OF_BIRTH>
      <INDIVIDUAL_DATE_OF_BIRTH><YEAR>1972</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
      <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>X1</NUMBER><ISSUING_COUNTRY>DRC</ISSUING_COUNTRY></INDIVIDUAL_DOCUMENT>
    </INDIVIDUAL>
    <INDIVIDUAL><FIRST_NAME>NO</FIRST_NAME><SECOND_NAME>DATAID</SECOND_NAME></INDIVIDUAL>
    <INDIVIDUAL><DATAID>6907994</DATAID></INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>6908100</DATAID><FIRST_NAME>EXAMPLE UN ENTITY</FIRST_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE><LISTED_ON>2013-01-01</LISTED_ON>
      <ENTITY_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Example Trading</ALIAS_NAME></ENTITY_ALIAS>
    </ENTITY>
    <ENTITY><REFERENCE_NUMBER>UN-REF-9</REFERENCE_NUMBER><FIRST_NAME>REFERENCE ONLY</FIRST_NAME></ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

/** Chunk sizes that split every record boundary and multi-byte character. */
const CHUNK_SIZES = [1, 3, 7, 64, 1_000_000] as const;

async function streamAll(
  stream: (
    chunks: AsyncIterable<string>,
    state: HarvestState,
  ) => AsyncGenerator<NormalizedDesignation>,
  xml: string,
  size: number,
): Promise<{ records: NormalizedDesignation[]; state: HarvestState }> {
  const state = createHarvestState();
  const records = await collect(stream(chunkStr(xml, size), state));
  return { records, state };
}

/**
 * The streamed OFAC record as the mirror ends up holding it: the party as
 * emitted, plus the programme columns the deferred join applies afterwards.
 * Every column is nullable, so absence stays absence.
 */
function withDeferred(
  records: NormalizedDesignation[],
  state: HarvestState,
): NormalizedDesignation[] {
  return records.map((record) => {
    const fields = state.deferredFields.get(record.sourceEntryId);
    return {
      ...record,
      ...(fields?.program ? { program: fields.program } : {}),
      ...(fields?.legalBasis ? { legalBasis: fields.legalBasis } : {}),
      ...(fields?.designationDate ? { designationDate: fields.designationDate } : {}),
    };
  });
}

describe('sanctions streaming ingest — equivalence with the buffered parsers', () => {
  it('OFAC advanced: streamed records match, once the deferred programme join lands', async () => {
    const rejections = createRejections();
    const oracle = parseOfac(parseXml(MULTI_OFAC_ADVANCED_XML), 'ofac_sdn', rejections);
    expect(oracle.map((d) => d.sourceEntryId)).toEqual(['2674', '4238']);
    expect(oracle[0]?.program).toBe('SDGT, SDT');
    // The second entry for profile 2674 is on another list and publishes only a
    // date: the SDN List entry dates the party, and the programme stays in place.
    expect(oracle[0]?.designationDate).toBe('1995-01-23');
    expect(rejections).toEqual({ missingIdentifier: 1, unusableName: 1 });
    // The cross-referenced groups resolve on the oracle, so the equality below
    // compares populated groups rather than two empty ones.
    expect(oracle.map((d) => d.payload)).toMatchObject([
      {
        identifiers: [
          { type: 'Passport', value: 'X1', country: 'Israel' },
          { type: 'Passport', value: 'X2', country: 'Cuba' },
        ],
        addresses: [
          { full: 'Calle 23 & L, Havana, Cuba', country: 'Cuba' },
          { full: 'Gaza, Israel', country: 'Israel' },
        ],
        datesOfBirth: [{ date: '1948-12-10', place: 'Safed, Israel' }],
        nationalities: ['Cuba'],
      },
      {
        identifiers: [{ type: 'Vessel Registration Identification', value: 'IMO 7303803' }],
        addresses: [{ full: 'Calle 23 & L, Havana, Cuba', country: 'Cuba' }],
        datesOfBirth: [],
        // A Vessel Flag feature targets a country Location too, but is not a nationality.
        nationalities: [],
      },
    ]);

    for (const size of CHUNK_SIZES) {
      const { records, state } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        MULTI_OFAC_ADVANCED_XML,
        size,
      );
      expect(withDeferred(records, state), `chunk size ${size}`).toEqual(oracle);
      expect(state.rejections, `chunk size ${size}`).toEqual(rejections);
      // The orphan programme entry is carried, and patches nothing downstream.
      expect(state.deferredFields.get('99999')).toEqual({ program: 'ORPHAN' });
    }
  });

  it('OFAC standard: streamed records match the buffered parse', async () => {
    const rejections = createRejections();
    const oracle = parseOfac(parseXml(MULTI_OFAC_STANDARD_XML), 'ofac_sdn', rejections);
    expect(oracle.map((d) => d.sourceEntryId)).toEqual(['12345', '778']);
    expect(oracle.map((d) => d.program)).toEqual(['SDGT, SDT', undefined]);
    expect(rejections).toEqual({ missingIdentifier: 1, unusableName: 1 });

    for (const size of CHUNK_SIZES) {
      const { records, state } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        MULTI_OFAC_STANDARD_XML,
        size,
      );
      expect(records, `chunk size ${size}`).toEqual(oracle);
      expect(state.rejections, `chunk size ${size}`).toEqual(rejections);
      expect(state.deferredFields.size).toBe(0);
    }
  });

  it.each([
    ['EU', MULTI_EU_XML, parseEu, streamEuFromText, ['13', 'EU.99.9']],
    ['UK', MULTI_UK_XML, parseUk, streamUkFromText, ['AFG0001', 'UK-GRP-2']],
    ['UN', MULTI_UN_XML, parseUn, streamUnFromText, ['6907993', '6908100', 'UN-REF-9']],
  ] as const)(
    '%s: streamed records match the buffered parse across chunk boundaries',
    async (_label, xml, parse, stream, expectedIds) => {
      const rejections = createRejections();
      const oracle = parse(parseXml(xml), rejections);
      expect(oracle.map((d) => d.sourceEntryId)).toEqual(expectedIds);
      expect(rejections.missingIdentifier + rejections.unusableName).toBeGreaterThan(0);

      for (const size of CHUNK_SIZES) {
        const { records, state } = await streamAll(stream, xml, size);
        expect(records, `chunk size ${size}`).toEqual(oracle);
        expect(state.rejections, `chunk size ${size}`).toEqual(rejections);
      }
    },
  );
});

describe("sanctions streaming ingest — the document's own date (#88)", () => {
  const streamOfac = (chunks: AsyncIterable<string>, state: HarvestState) =>
    streamOfacFromText(chunks, 'ofac_sdn', state);
  /** The OFAC fixture with its `<DateOfIssue>` replaced by `dateOfIssue`. */
  const ofacIssuedOn = (dateOfIssue: string) =>
    MULTI_OFAC_ADVANCED_XML.replace(/<DateOfIssue>[\s\S]*?<\/DateOfIssue>/, dateOfIssue);
  /** The UK fixture with its `<DateGenerated>` replaced by `dateGenerated`. */
  const ukGeneratedOn = (dateGenerated: string) =>
    MULTI_UK_XML.replace(/<DateGenerated>[\s\S]*?<\/DateGenerated>/, dateGenerated);

  it('OFAC: reads <DateOfIssue> as a zero-padded ISO date at every chunk size, and still streams every party', async () => {
    for (const size of CHUNK_SIZES) {
      const { records, state } = await streamAll(streamOfac, MULTI_OFAC_ADVANCED_XML, size);
      expect(state.publishedAt, `chunk size ${size}`).toBe('2026-07-27');
      expect(records.map((d) => d.sourceEntryId)).toEqual(['2674', '4238']);
    }
  });

  it.each([
    [
      'an unpadded day, as CONS_ADVANCED.XML publishes it',
      '<DateOfIssue CalendarTypeID="1"><Year>2026</Year><Month>11</Month><Day>4</Day></DateOfIssue>',
      '2026-11-04',
    ],
    [
      'a year and month only, at that precision',
      '<DateOfIssue><Year>2026</Year><Month>11</Month></DateOfIssue>',
      '2026-11',
    ],
    [
      'a day with no month, at the year alone',
      '<DateOfIssue><Year>2026</Year><Day>4</Day></DateOfIssue>',
      '2026',
    ],
  ])('OFAC: reads %s', async (_label, dateOfIssue, publishedAt) => {
    const { state } = await streamAll(streamOfac, ofacIssuedOn(dateOfIssue), 7);
    expect(state.publishedAt).toBe(publishedAt);
  });

  it.each([
    [
      'an impossible day',
      '<DateOfIssue><Year>2026</Year><Month>2</Month><Day>30</Day></DateOfIssue>',
    ],
    ['no year', '<DateOfIssue><Month>11</Month><Day>4</Day></DateOfIssue>'],
    ['an empty element', '<DateOfIssue/>'],
    ['no element at all', ''],
  ])('OFAC: reads no date from %s, and still streams every party', async (_label, dateOfIssue) => {
    const { records, state } = await streamAll(streamOfac, ofacIssuedOn(dateOfIssue), 64);
    expect(state.publishedAt).toBeUndefined();
    expect(records.map((d) => d.sourceEntryId)).toEqual(['2674', '4238']);
  });

  it('OFAC standard schema: dates nothing (its publish date is out of scope)', async () => {
    const { state } = await streamAll(streamOfac, MULTI_OFAC_STANDARD_XML, 64);
    expect(state.publishedAt).toBeUndefined();
  });

  it('UK: reads <DateGenerated> DD/MM/YYYY as YYYY-MM-DD at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records, state } = await streamAll(streamUkFromText, MULTI_UK_XML, size);
      expect(state.publishedAt, `chunk size ${size}`).toBe('2026-06-10');
      expect(records.map((d) => d.sourceEntryId)).toEqual(['AFG0001', 'UK-GRP-2']);
    }
  });

  it.each([
    ['a month that does not exist', '<DateGenerated>17/13/2026</DateGenerated>'],
    ['text', '<DateGenerated>yesterday</DateGenerated>'],
    ['an empty element', '<DateGenerated></DateGenerated>'],
    ['a self-closing element', '<DateGenerated/>'],
    ['no element at all', ''],
  ])(
    'UK: reads no date from %s, and still streams every designation',
    async (_label, dateGenerated) => {
      const { records, state } = await streamAll(
        streamUkFromText,
        ukGeneratedOn(dateGenerated),
        64,
      );
      expect(state.publishedAt).toBeUndefined();
      expect(records.map((d) => d.sourceEntryId)).toEqual(['AFG0001', 'UK-GRP-2']);
    },
  );

  it('UK: keeps a date already published as ISO 8601', async () => {
    const { state } = await streamAll(
      streamUkFromText,
      ukGeneratedOn('<DateGenerated>2026-11-17</DateGenerated>'),
      64,
    );
    expect(state.publishedAt).toBe('2026-11-17');
  });
});

describe("sanctions ingester — a re-harvest reports its own document's date (#88)", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Serve `body` for every download the ingester opens. */
  const serve = (body: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    );

  const EU_ROOT = '<export xmlns="http://eu.europa.ec/fpi/fsd/export">';

  it.each([
    [
      'eu',
      'its root generationDate',
      MULTI_EU_XML.replace(
        EU_ROOT,
        '<export xmlns="http://eu.europa.ec/fpi/fsd/export" generationDate="2026-10-23T17:05:43.888+02:00" globalFileId="185833">',
      ),
      MULTI_EU_XML,
      '2026-10-23T17:05:43.888+02:00',
    ],
    [
      'uk',
      'its <DateGenerated> header',
      MULTI_UK_XML,
      MULTI_UK_XML.replace(/<DateGenerated>[\s\S]*?<\/DateGenerated>/, ''),
      '2026-06-10',
    ],
  ] as const)(
    '%s: reports no date for a document without %s, harvested after one that had it',
    async (source, _dateCarrier, dated, undated, publishedAt) => {
      const ingesters = buildSanctionsIngesters();
      try {
        const ingester = ingesters.find((candidate) => candidate.source === source)!;
        serve(dated);
        await collect(ingester.harvest(new AbortController().signal));
        expect(ingester.report().publishedAt).toBe(publishedAt);

        serve(undated);
        expect(await collect(ingester.harvest(new AbortController().signal))).not.toHaveLength(0);
        expect(ingester.report().publishedAt).toBeUndefined();
      } finally {
        ingesters.dispose();
      }
    },
  );
});

describe('sanctions streaming ingest — document boundaries', () => {
  it.each([
    ['EU', streamEuFromText, '<export></export>'],
    [
      'UK',
      streamUkFromText,
      '<Designations><DateGenerated>10/06/2026</DateGenerated></Designations>',
    ],
    ['UN', streamUnFromText, '<CONSOLIDATED_LIST><INDIVIDUALS/><ENTITIES/></CONSOLIDATED_LIST>'],
  ] as const)('%s: an empty document yields nothing', async (_label, stream, xml) => {
    for (const size of [1, 4, 1_000_000]) {
      expect((await streamAll(stream, xml, size)).records).toHaveLength(0);
    }
  });

  it('an empty OFAC document yields nothing and defers nothing', async () => {
    const { records, state } = await streamAll(
      (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
      '<Sanctions><ReferenceValueSets/><DistinctParties/><SanctionsEntries/></Sanctions>',
      4,
    );
    expect(records).toHaveLength(0);
    expect(state.deferredFields.size).toBe(0);
    expect(state.rejections).toEqual({ missingIdentifier: 0, unusableName: 0 });
  });

  it('a single record with no siblings is emitted whole', async () => {
    const xml =
      '<export><sanctionEntity logicalId="solo"><subjectType code="person"/><nameAlias wholeName="Solo Person"/></sanctionEntity></export>';
    for (const size of [1, 5, 1_000_000]) {
      const { records } = await streamAll(streamEuFromText, xml, size);
      expect(
        records.map((d) => d.primaryName),
        `chunk size ${size}`,
      ).toEqual(['Solo Person']);
    }
  });

  it('drops a truncated trailing record but keeps the complete ones before it', async () => {
    const truncated = `${MULTI_EU_XML.slice(0, MULTI_EU_XML.indexOf('<sanctionEntity euReferenceNumber'))}<sanctionEntity logicalId="cut"><nameAlias wholeName="Never Clo`;
    for (const size of [1, 9, 1_000_000]) {
      const { records } = await streamAll(streamEuFromText, truncated, size);
      expect(
        records.map((d) => d.sourceEntryId),
        `chunk size ${size}`,
      ).toEqual(['13']);
    }
  });

  it('drops an OFAC party whose closing tag never arrives', async () => {
    const cut = MULTI_OFAC_ADVANCED_XML.slice(
      0,
      MULTI_OFAC_ADVANCED_XML.indexOf('<DistinctParty>'),
    );
    const { records, state } = await streamAll(
      (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
      `${cut}<DistinctParty FixedRef="9"><Profile ID="9"`,
      7,
    );
    expect(records.map((d) => d.sourceEntryId)).toEqual(['2674']);
    // Truncation is not a rejection — the record was never seen whole.
    expect(state.rejections).toEqual({ missingIdentifier: 0, unusableName: 0 });
  });

  it('never mistakes a container element for the record it contains', async () => {
    // <DistinctParties>, <SanctionsEntries>, <INDIVIDUALS>, <ENTITIES>, and the
    // <Designations> root all prefix a record name they must not match.
    const { records } = await streamAll(streamUnFromText, MULTI_UN_XML, 3);
    expect(records.map((d) => d.entityType)).toEqual(['person', 'organization', 'organization']);
    const uk = await streamAll(streamUkFromText, MULTI_UK_XML, 3);
    expect(uk.records.map((d) => d.sourceEntryId)).toEqual(['AFG0001', 'UK-GRP-2']);
  });
});

// ─── GLEIF (element-based) ──────────────────────────────────────────────────────

const LEI_L1_XML = `<?xml version="1.0" encoding="UTF-8"?>
<LEIData>
  <LEIRecords>
    <LEIRecord>
      <LEI>5493001KJTIIGC8Y1R12</LEI>
      <Entity>
        <LegalName>Fictional Trading Company LLC</LegalName>
        <LegalJurisdiction>US</LegalJurisdiction>
        <LegalAddress>
          <FirstAddressLine>99 Commerce Way</FirstAddressLine>
          <City>Testopolis</City>
          <Country>US</Country>
        </LegalAddress>
      </Entity>
      <Registration>
        <RegistrationStatus>ISSUED</RegistrationStatus>
        <LastUpdateDate>2026-01-15T10:00:00Z</LastUpdateDate>
      </Registration>
    </LEIRecord>
  </LEIRecords>
</LEIData>`;

const LEI_L2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<RelationshipData>
  <RelationshipRecords>
    <RelationshipRecord>
      <Relationship>
        <StartNode><NodeID>5493001KJTIIGC8Y1R12</NodeID></StartNode>
        <EndNode><NodeID>529900T8BM49AURSDO55</NodeID></EndNode>
        <RelationshipType>IS_ULTIMATELY_CONSOLIDATED_BY</RelationshipType>
        <RelationshipStatus>ACTIVE</RelationshipStatus>
      </Relationship>
    </RelationshipRecord>
  </RelationshipRecords>
</RelationshipData>`;

describe('GLEIF Level 1 parser', () => {
  it('normalizes an LEI record', () => {
    const doc = parseXml<Record<string, unknown>>(LEI_L1_XML);
    const entities = parseLeiLevel1(doc);
    expect(entities).toHaveLength(1);
    const e = entities[0]!;
    expect(e.lei).toBe('5493001KJTIIGC8Y1R12');
    expect(e.legalName).toBe('Fictional Trading Company LLC');
    expect(e.jurisdiction).toBe('US');
    expect(e.status).toBe('ISSUED');
    expect(e.legalAddress).toContain('99 Commerce Way');
  });
});

describe('GLEIF Level 2 parser', () => {
  it('normalizes a relationship record', () => {
    const doc = parseXml<Record<string, unknown>>(LEI_L2_XML);
    const rels = parseLeiLevel2(doc);
    expect(rels).toHaveLength(1);
    const r = rels[0]!;
    expect(r.childLei).toBe('5493001KJTIIGC8Y1R12');
    expect(r.parentLei).toBe('529900T8BM49AURSDO55');
    expect(r.relationshipType).toBe('IS_ULTIMATELY_CONSOLIDATED_BY');
    expect(r.relationshipStatus).toBe('ACTIVE');
  });

  it('returns an empty array for a document with no relationship records', () => {
    const doc = parseXml<Record<string, unknown>>(
      '<RelationshipData><RelationshipRecords></RelationshipRecords></RelationshipData>',
    );
    expect(parseLeiLevel2(doc)).toHaveLength(0);
  });
});

// ─── GLEIF namespace-prefixed real-corpus shape (issue #7) ──────────────────────
//
// Real GLEIF golden-copy and delta files are namespace-prefixed on EVERY element —
// `lei:` (LEI-CDF) / `rr:` (RR-CDF), inner fields included — unlike the synthetic
// fixtures above. `removeNSPrefix: true` on the shared parser strips the prefix at
// parse time so the unprefixed reads in parseOneLei / parseOneRelationship still
// resolve. Before the fix these documents parsed to zero records, "Unknown" legal
// names, and dropped relationships. The fixtures are prefixed throughout, including
// `xml:lang` on the name/address elements (which removeNSPrefix folds to `lang`).

const LEI_L1_FULLY_PREFIXED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<lei:LEIData xmlns:lei="http://www.gleif.org/data/schema/leidata/2016">
  <lei:LEIRecords>
    <lei:LEIRecord>
      <lei:LEI>5493001KJTIIGC8Y1R12</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">Fictional Trading Company LLC</lei:LegalName>
        <lei:OtherEntityNames>
          <lei:OtherEntityName xml:lang="en" type="PREVIOUS_LEGAL_NAME">Fictional Trading Co</lei:OtherEntityName>
          <lei:OtherEntityName xml:lang="en" type="TRADING_OR_OPERATING_NAME">FTC LLC</lei:OtherEntityName>
        </lei:OtherEntityNames>
        <lei:LegalAddress xml:lang="en">
          <lei:FirstAddressLine>99 Commerce Way</lei:FirstAddressLine>
          <lei:City>Testopolis</lei:City>
          <lei:Region>US-NY</lei:Region>
          <lei:Country>US</lei:Country>
          <lei:PostalCode>10001</lei:PostalCode>
        </lei:LegalAddress>
        <lei:HeadquartersAddress xml:lang="en">
          <lei:FirstAddressLine>1 HQ Plaza</lei:FirstAddressLine>
          <lei:City>Testopolis</lei:City>
          <lei:Country>US</lei:Country>
        </lei:HeadquartersAddress>
        <lei:RegistrationAuthority>
          <lei:RegistrationAuthorityID>RA000665</lei:RegistrationAuthorityID>
          <lei:RegistrationAuthorityEntityID>FTC-REG-1</lei:RegistrationAuthorityEntityID>
        </lei:RegistrationAuthority>
        <lei:LegalJurisdiction>US</lei:LegalJurisdiction>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
      <lei:Registration>
        <lei:LastUpdateDate>2026-01-15T10:00:00Z</lei:LastUpdateDate>
        <lei:RegistrationStatus>ISSUED</lei:RegistrationStatus>
      </lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>529900T8BM49AURSDO55</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="fr">Société Générale Placement SA</lei:LegalName>
        <lei:LegalAddress xml:lang="fr">
          <lei:FirstAddressLine>29 Boulevard Haussmann</lei:FirstAddressLine>
          <lei:City>Paris</lei:City>
          <lei:Country>FR</lei:Country>
          <lei:PostalCode>75009</lei:PostalCode>
        </lei:LegalAddress>
        <lei:LegalJurisdiction>FR</lei:LegalJurisdiction>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
      <lei:Registration>
        <lei:LastUpdateDate>2026-02-01T08:00:00Z</lei:LastUpdateDate>
        <lei:RegistrationStatus>ISSUED</lei:RegistrationStatus>
      </lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>213800MINIMAL00000X1</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">Minimal Holdings Ltd</lei:LegalName>
        <lei:LegalJurisdiction>GB</lei:LegalJurisdiction>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
    </lei:LEIRecord>
  </lei:LEIRecords>
</lei:LEIData>`;

const RR_L2_FULLY_PREFIXED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rr:RelationshipData xmlns:rr="http://www.gleif.org/data/schema/rr/2016">
  <rr:RelationshipRecords>
    <rr:RelationshipRecord>
      <rr:Relationship>
        <rr:StartNode><rr:NodeID>5493001KJTIIGC8Y1R12</rr:NodeID><rr:NodeIDType>LEI</rr:NodeIDType></rr:StartNode>
        <rr:EndNode><rr:NodeID>529900T8BM49AURSDO55</rr:NodeID><rr:NodeIDType>LEI</rr:NodeIDType></rr:EndNode>
        <rr:RelationshipType>IS_ULTIMATELY_CONSOLIDATED_BY</rr:RelationshipType>
        <rr:RelationshipPeriods><rr:RelationshipPeriod><rr:StartDate>2020-01-01T00:00:00Z</rr:StartDate><rr:PeriodType>RELATIONSHIP_PERIOD</rr:PeriodType></rr:RelationshipPeriod></rr:RelationshipPeriods>
        <rr:RelationshipStatus>ACTIVE</rr:RelationshipStatus>
      </rr:Relationship>
    </rr:RelationshipRecord>
    <rr:RelationshipRecord>
      <rr:Relationship>
        <rr:StartNode><rr:NodeID>213800MINIMAL00000X1</rr:NodeID><rr:NodeIDType>LEI</rr:NodeIDType></rr:StartNode>
        <rr:EndNode><rr:NodeID>529900T8BM49AURSDO55</rr:NodeID><rr:NodeIDType>LEI</rr:NodeIDType></rr:EndNode>
        <rr:RelationshipType>IS_DIRECTLY_CONSOLIDATED_BY</rr:RelationshipType>
        <rr:RelationshipStatus>ACTIVE</rr:RelationshipStatus>
      </rr:Relationship>
    </rr:RelationshipRecord>
  </rr:RelationshipRecords>
</rr:RelationshipData>`;

describe('GLEIF namespace-prefixed corpus (issue #7)', () => {
  it('DOM parseLeiLevel1 yields complete records with real legal names (never "Unknown")', () => {
    const entities = parseLeiLevel1(parseXml(LEI_L1_FULLY_PREFIXED_XML));
    expect(entities).toHaveLength(3);
    expect(entities.every((e) => e.legalName !== 'Unknown')).toBe(true);

    const full = entities.find((e) => e.lei === '5493001KJTIIGC8Y1R12')!;
    expect(full.legalName).toBe('Fictional Trading Company LLC');
    expect(full.otherNames).toEqual(['Fictional Trading Co', 'FTC LLC']);
    expect(full.jurisdiction).toBe('US');
    expect(full.status).toBe('ISSUED');
    expect(full.legalAddress).toContain('99 Commerce Way');
    expect(full.headquartersAddress).toContain('1 HQ Plaza');
    expect(full.registrationAuthorityId).toBe('RA000665');
    expect(full.lastUpdate).toBe('2026-01-15T10:00:00Z');

    // xml:lang on the name element (folded to `lang` by removeNSPrefix) doesn't
    // disturb the multibyte legal-name text read.
    expect(entities.find((e) => e.lei === '529900T8BM49AURSDO55')?.legalName).toBe(
      'Société Générale Placement SA',
    );
    // Sparse record: no Registration, so no registration status — never the
    // EntityStatus vocabulary (ACTIVE / INACTIVE) in its place (#23).
    expect(entities.find((e) => e.lei === '213800MINIMAL00000X1')).not.toHaveProperty('status');
  });

  it('DOM parseLeiLevel2 retains relationships with correct child/parent LEIs', () => {
    const rels = parseLeiLevel2(parseXml(RR_L2_FULLY_PREFIXED_XML));
    expect(rels).toHaveLength(2);

    const ultimate = rels.find((r) => r.relationshipType === 'IS_ULTIMATELY_CONSOLIDATED_BY')!;
    expect(ultimate.childLei).toBe('5493001KJTIIGC8Y1R12');
    expect(ultimate.parentLei).toBe('529900T8BM49AURSDO55');
    expect(ultimate.relationshipStatus).toBe('ACTIVE');
    expect(ultimate.relationshipPeriod).toBe('2020-01-01T00:00:00Z');

    const direct = rels.find((r) => r.relationshipType === 'IS_DIRECTLY_CONSOLIDATED_BY')!;
    expect(direct.childLei).toBe('213800MINIMAL00000X1');
    expect(direct.parentLei).toBe('529900T8BM49AURSDO55');
  });

  it('parses to ZERO records when namespace prefixes are preserved (the pre-fix failure mode)', () => {
    // The GLEIF counterpart to the OFAC/EU attribute guards above: with prefixes
    // preserved, every element key stays `lei:`/`rr:`-prefixed, so the unprefixed
    // reads reach nothing and the record lists come back empty — exactly the bug
    // that `removeNSPrefix` fixes.
    const { XMLParser } = require('fast-xml-parser');
    const nsPreserved = new XMLParser({ ignoreAttributes: false, processEntities: false });
    expect(parseLeiLevel1(nsPreserved.parse(LEI_L1_FULLY_PREFIXED_XML))).toHaveLength(0);
    expect(parseLeiLevel2(nsPreserved.parse(RR_L2_FULLY_PREFIXED_XML))).toHaveLength(0);
  });
});

// ─── GLEIF download containers (ZIP stored entry) ───────────────────────────────

describe('GLEIF stored-ZIP container', () => {
  it('reads the XML entry of a stored (uncompressed) ZIP on the streaming path', async () => {
    // A minimal ZIP (stored, no compression) wrapping one XML file, by hand:
    // local file header + filename + data.
    const name = Buffer.from('lei.xml');
    const data = Buffer.from(LEI_L1_XML, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lfh.writeUInt16LE(0, 8); // method 0 = stored
    lfh.writeUInt32LE(data.length, 18); // compressed size
    lfh.writeUInt32LE(data.length, 22); // uncompressed size
    lfh.writeUInt16LE(name.length, 26);
    lfh.writeUInt16LE(0, 28);
    const zip = Buffer.concat([lfh, name, data]);
    expect(await collect(streamLeiLevel1FromBytes(chunkBytes(zip, 7)))).toEqual(
      parseLeiLevel1(parseXml(LEI_L1_XML)),
    );
  });
});

// ─── GLEIF streaming ingest (issue #6) ──────────────────────────────────────────
//
// The streaming golden-copy path must emit the SAME normalized records as the
// buffered DOM parser (parseLeiLevel1 / parseLeiLevel2) — the DOM path is the
// equivalence oracle. Multi-record documents are fed at awkward chunk sizes (down
// to 1) to exercise record boundaries split across chunks and multi-byte UTF-8
// characters split across the streaming TextDecoder.

/** A multi-record L1 document: a full record (other names, both addresses), one
 *  carrying multi-byte UTF-8 in its legal name, and a minimal one (LEI + name). */
const MULTI_L1_XML = `<?xml version="1.0" encoding="UTF-8"?>
<LEIData>
  <LEIRecords>
    <LEIRecord>
      <LEI>5493001KJTIIGC8Y1R12</LEI>
      <Entity>
        <LegalName>Fictional Trading Company LLC</LegalName>
        <OtherEntityNames>
          <OtherEntityName>Fictional Trading Co</OtherEntityName>
          <OtherEntityName>FTC LLC</OtherEntityName>
        </OtherEntityNames>
        <LegalAddress><FirstAddressLine>99 Commerce Way</FirstAddressLine><City>Testopolis</City><Country>US</Country></LegalAddress>
        <HeadquartersAddress><FirstAddressLine>1 HQ Plaza</FirstAddressLine><City>Testopolis</City><Country>US</Country></HeadquartersAddress>
        <LegalJurisdiction>US</LegalJurisdiction>
      </Entity>
      <Registration><RegistrationStatus>ISSUED</RegistrationStatus><LastUpdateDate>2026-01-15T10:00:00Z</LastUpdateDate></Registration>
    </LEIRecord>
    <LEIRecord>
      <LEI>529900T8BM49AURSDO55</LEI>
      <Entity>
        <LegalName>Société Générale Café Frères SA</LegalName>
        <LegalJurisdiction>FR</LegalJurisdiction>
      </Entity>
      <Registration><RegistrationStatus>LAPSED</RegistrationStatus></Registration>
    </LEIRecord>
    <LEIRecord>
      <LEI>213800MINIMAL00000X1</LEI>
      <Entity><LegalName>Minimal Co</LegalName></Entity>
    </LEIRecord>
  </LEIRecords>
</LEIData>`;

const MULTI_L2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<RelationshipData>
  <RelationshipRecords>
    <RelationshipRecord><Relationship>
      <StartNode><NodeID>5493001KJTIIGC8Y1R12</NodeID></StartNode>
      <EndNode><NodeID>529900T8BM49AURSDO55</NodeID></EndNode>
      <RelationshipType>IS_ULTIMATELY_CONSOLIDATED_BY</RelationshipType>
      <RelationshipStatus>ACTIVE</RelationshipStatus>
      <RelationshipPeriods><RelationshipPeriod><StartDate>2020-01-01</StartDate></RelationshipPeriod></RelationshipPeriods>
    </Relationship></RelationshipRecord>
    <RelationshipRecord><Relationship>
      <StartNode><NodeID>213800MINIMAL00000X1</NodeID></StartNode>
      <EndNode><NodeID>529900T8BM49AURSDO55</NodeID></EndNode>
      <RelationshipType>IS_DIRECTLY_CONSOLIDATED_BY</RelationshipType>
    </Relationship></RelationshipRecord>
  </RelationshipRecords>
</RelationshipData>`;

/** A `lei:`-prefixed record tag with unprefixed inner elements — the scanner must
 *  find the prefixed record boundary; parseOneLei normalizes the inner fields. */
const LEI_L1_PREFIXED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<lei:LEIData xmlns:lei="http://www.gleif.org/data/schema/leidata/2016">
  <lei:LEIRecords>
    <lei:LEIRecord>
      <LEI>PREFIX0000000000000X</LEI>
      <Entity><LegalName>Prefixed Record Co</LegalName><LegalJurisdiction>DE</LegalJurisdiction></Entity>
      <Registration><RegistrationStatus>ISSUED</RegistrationStatus></Registration>
    </lei:LEIRecord>
  </lei:LEIRecords>
</lei:LEIData>`;

const RR_L2_PREFIXED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rr:RelationshipData xmlns:rr="http://www.gleif.org/data/schema/rr/2016">
  <rr:RelationshipRecords>
    <rr:RelationshipRecord><Relationship>
      <StartNode><NodeID>PREFIX0000000000000X</NodeID></StartNode>
      <EndNode><NodeID>529900T8BM49AURSDO55</NodeID></EndNode>
      <RelationshipType>IS_DIRECTLY_CONSOLIDATED_BY</RelationshipType>
    </Relationship></rr:RelationshipRecord>
  </rr:RelationshipRecords>
</rr:RelationshipData>`;

async function* chunkStr(s: string, size: number): AsyncGenerator<string> {
  for (let i = 0; i < s.length; i += size) yield s.slice(i, i + size);
}

async function* chunkBytes(b: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

/** Build a single-entry ZIP with a raw-deflate member in the streaming
 *  (data-descriptor, general-purpose bit 3) style the GLEIF golden copy uses:
 *  the local header reports size 0 and a data descriptor + central directory
 *  trail the deflate stream. */
function buildDeflateZip(data: Buffer): Buffer {
  const name = Buffer.from('lei.xml');
  const deflated = deflateRawSync(data);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
  lfh.writeUInt16LE(0x0008, 6); // general-purpose bit flag: bit 3 (data descriptor)
  lfh.writeUInt16LE(8, 8); // method 8 = deflate
  lfh.writeUInt32LE(0, 18); // compressed size 0 → in the trailing data descriptor
  lfh.writeUInt32LE(0, 22); // uncompressed size 0
  lfh.writeUInt16LE(name.length, 26);
  lfh.writeUInt16LE(0, 28); // extra length
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0); // data descriptor signature
  dd.writeUInt32LE(deflated.length, 8);
  dd.writeUInt32LE(data.length, 12);
  const cd = Buffer.alloc(4);
  cd.writeUInt32LE(0x02014b50, 0); // central directory signature (inflate ignores it)
  return Buffer.concat([lfh, name, deflated, dd, cd]);
}

describe('GLEIF streaming L1 — equivalence with the DOM parser', () => {
  it('emits identical records across awkward text chunk sizes', async () => {
    const oracle = parseLeiLevel1(parseXml(MULTI_L1_XML));
    expect(oracle.length).toBe(3);
    for (const size of [1, 3, 7, 64, 100_000]) {
      const streamed = await collect(streamLeiLevel1FromText(chunkStr(MULTI_L1_XML, size)));
      expect(streamed, `chunk size ${size}`).toEqual(oracle);
    }
  });

  it('emits identical records through gzip, ZIP-deflate, and plain byte streams', async () => {
    const oracle = parseLeiLevel1(parseXml(MULTI_L1_XML));
    const xml = Buffer.from(MULTI_L1_XML, 'utf8');
    expect(await collect(streamLeiLevel1FromBytes(chunkBytes(gzipSync(xml), 16)))).toEqual(oracle);
    expect(await collect(streamLeiLevel1FromBytes(chunkBytes(buildDeflateZip(xml), 16)))).toEqual(
      oracle,
    );
    // Plain XML at 1-byte chunks splits every multi-byte UTF-8 character across the
    // streaming TextDecoder boundary.
    expect(await collect(streamLeiLevel1FromBytes(chunkBytes(xml, 1)))).toEqual(oracle);
  });

  it('extracts a lei:-prefixed record tag', async () => {
    const streamed = await collect(streamLeiLevel1FromText(chunkStr(LEI_L1_PREFIXED_XML, 5)));
    expect(streamed).toHaveLength(1);
    expect(streamed[0]?.lei).toBe('PREFIX0000000000000X');
    expect(streamed[0]?.legalName).toBe('Prefixed Record Co');
  });

  it('emits records identical to the DOM parser on the fully namespace-prefixed corpus', async () => {
    const oracle = parseLeiLevel1(parseXml(LEI_L1_FULLY_PREFIXED_XML));
    expect(oracle).toHaveLength(3);
    for (const size of [1, 5, 64, 100_000]) {
      const streamed = await collect(
        streamLeiLevel1FromText(chunkStr(LEI_L1_FULLY_PREFIXED_XML, size)),
      );
      expect(streamed, `chunk size ${size}`).toEqual(oracle);
    }
    // …and decompressed from a ZIP-deflate byte stream (the golden-copy container).
    const zip = buildDeflateZip(Buffer.from(LEI_L1_FULLY_PREFIXED_XML, 'utf8'));
    expect(await collect(streamLeiLevel1FromBytes(chunkBytes(zip, 16)))).toEqual(oracle);
  });
});

describe('GLEIF streaming L2 — equivalence with the DOM parser', () => {
  it('emits identical records across awkward text chunk sizes', async () => {
    const oracle = parseLeiLevel2(parseXml(MULTI_L2_XML));
    expect(oracle.length).toBe(2);
    for (const size of [1, 3, 7, 64, 100_000]) {
      const streamed = await collect(streamLeiLevel2FromText(chunkStr(MULTI_L2_XML, size)));
      expect(streamed, `chunk size ${size}`).toEqual(oracle);
    }
  });

  it('emits identical records through a ZIP-deflate byte stream', async () => {
    const oracle = parseLeiLevel2(parseXml(MULTI_L2_XML));
    const zip = buildDeflateZip(Buffer.from(MULTI_L2_XML, 'utf8'));
    expect(await collect(streamLeiLevel2FromBytes(chunkBytes(zip, 16)))).toEqual(oracle);
  });

  it('extracts an rr:-prefixed record tag', async () => {
    const streamed = await collect(streamLeiLevel2FromText(chunkStr(RR_L2_PREFIXED_XML, 5)));
    expect(streamed).toHaveLength(1);
    expect(streamed[0]?.childLei).toBe('PREFIX0000000000000X');
    expect(streamed[0]?.relationshipType).toBe('IS_DIRECTLY_CONSOLIDATED_BY');
  });

  it('emits records identical to the DOM parser on the fully namespace-prefixed corpus', async () => {
    const oracle = parseLeiLevel2(parseXml(RR_L2_FULLY_PREFIXED_XML));
    expect(oracle).toHaveLength(2);
    for (const size of [1, 5, 64, 100_000]) {
      const streamed = await collect(
        streamLeiLevel2FromText(chunkStr(RR_L2_FULLY_PREFIXED_XML, size)),
      );
      expect(streamed, `chunk size ${size}`).toEqual(oracle);
    }
    const zip = buildDeflateZip(Buffer.from(RR_L2_FULLY_PREFIXED_XML, 'utf8'));
    expect(await collect(streamLeiLevel2FromBytes(chunkBytes(zip, 16)))).toEqual(oracle);
  });

  it('yields nothing for a document with only the empty container', async () => {
    const streamed = await collect(
      streamLeiLevel2FromText(
        chunkStr('<RelationshipData><RelationshipRecords/></RelationshipData>', 4),
      ),
    );
    expect(streamed).toHaveLength(0);
  });
});

// ─── GLEIF delta files: header dates and deletion markers (#49, #26) ───────────
//
// A delta file states its span in its header (`DeltaStart` → `ContentDate`), and a
// Level 2 or reporting-exception record GLEIF removed carries
// `<Extension><gleif:Deletion>`. Both drive the refresh: the header picks the
// window, the marker decides upsert or delete.

const DELTA_HEADER = { contentDate: '2026-09-25T10:00:00Z', deltaStart: '2026-09-25T02:00:00Z' };
const CHILD_LEI = '2138005ZEOWWBQI5ZU43';
const PARENT_LEI = 'ZOMOLU8CGIZRYZ7PFU34';

describe('GLEIF Level 2 deletion marker', () => {
  const xml = rrFile(DELTA_HEADER, [
    { childLei: CHILD_LEI, parentLei: PARENT_LEI, relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY' },
    {
      childLei: CHILD_LEI,
      parentLei: PARENT_LEI,
      relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
      deleted: true,
    },
  ]);

  it('marks a record carrying gleif:Deletion as deleted, and only that record', () => {
    expect(parseLeiLevel2(parseXml(xml))).toEqual([
      {
        childLei: CHILD_LEI,
        parentLei: PARENT_LEI,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
      {
        childLei: CHILD_LEI,
        parentLei: PARENT_LEI,
        relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
        deleted: true,
      },
    ]);
  });

  it('streams the same records as the DOM parser, marker included', async () => {
    const oracle = parseLeiLevel2(parseXml(xml));
    for (const size of [1, 7, 100_000]) {
      expect(await collect(streamLeiLevel2FromText(chunkStr(xml, size)))).toEqual(oracle);
    }
  });
});

describe('openGleifFileFromBytes — header dates, then records', () => {
  const zip = (xml: string) => buildDeflateZip(Buffer.from(xml, 'utf8'));

  it('reads a Level 1 delta header before its records, through ZIP at 1-byte chunks', async () => {
    const xml = leiFile(DELTA_HEADER, [
      { lei: '213800132UA5BEF2LB10', legalName: 'EUCLID TRANSACTIONAL UK LIMITED' },
    ]);
    const file = await openGleifFileFromBytes('lei2', chunkBytes(zip(xml), 1));
    expect(file.header).toEqual(DELTA_HEADER);
    expect(await collect(file.records)).toEqual([
      {
        lei: '213800132UA5BEF2LB10',
        legalName: 'EUCLID TRANSACTIONAL UK LIMITED',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
        entityStatus: 'ACTIVE',
      },
    ]);
  });

  it('reads a golden copy header, which states no DeltaStart', async () => {
    const file = await openGleifFileFromBytes(
      'rr',
      chunkBytes(zip(rrFile({ contentDate: '2026-09-25T09:17:31Z' }, [])), 16),
    );
    expect(file.header).toEqual({ contentDate: '2026-09-25T09:17:31Z' });
    expect(await collect(file.records)).toEqual([]);
  });

  it('streams Level 2 records in document order with their deletion markers', async () => {
    const xml = rrFile(DELTA_HEADER, [
      {
        childLei: CHILD_LEI,
        parentLei: PARENT_LEI,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
      },
      {
        childLei: CHILD_LEI,
        parentLei: PARENT_LEI,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        deleted: true,
      },
    ]);
    const file = await openGleifFileFromBytes('rr', chunkBytes(Buffer.from(xml), 3));
    expect(file.header).toEqual(DELTA_HEADER);
    expect((await collect(file.records)).map((r) => r.deleted ?? false)).toEqual([false, true]);
  });

  it('normalizes reporting exceptions: repeated reasons, the prefix, and the marker', async () => {
    const xml = repexFile(DELTA_HEADER, [
      {
        lei: '0292001156F2T0UFG565',
        category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
        reasons: ['NATURAL_PERSONS'],
      },
      {
        lei: '0292001156F2T0UFG565',
        category: 'ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT',
        reasons: ['NON_CONSOLIDATING', 'NO_KNOWN_PERSON', 'NON_PUBLIC'],
      },
      {
        lei: '097900BHKT0000085647',
        category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
        reasons: ['NON_PUBLIC'],
        deleted: true,
      },
    ]);
    for (const size of [1, 5, 100_000]) {
      const file = await openGleifFileFromBytes('repex', chunkBytes(zip(xml), size));
      expect(file.header).toEqual(DELTA_HEADER);
      expect(await collect(file.records), `chunk size ${size}`).toEqual([
        {
          lei: '0292001156F2T0UFG565',
          category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
          reasons: ['NATURAL_PERSONS'],
        },
        {
          lei: '0292001156F2T0UFG565',
          category: 'ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT',
          reasons: ['NON_CONSOLIDATING', 'NO_KNOWN_PERSON', 'NON_PUBLIC'],
        },
        {
          lei: '097900BHKT0000085647',
          category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
          reasons: ['NON_PUBLIC'],
          deleted: true,
        },
      ]);
    }
  });

  it('drops a reporting exception with no LEI or no category', async () => {
    const xml = repexFile(DELTA_HEADER, [
      { lei: '', category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT', reasons: ['NO_LEI'] },
      { lei: '0292001156F2T0UFG565', category: '', reasons: ['NO_LEI'] },
    ]);
    const file = await openGleifFileFromBytes('repex', chunkBytes(Buffer.from(xml), 64));
    expect(await collect(file.records)).toEqual([]);
  });

  it('fails a file that opens with a record instead of its header', async () => {
    const headerless = `<lei:LEIData xmlns:lei="x"><lei:LEIRecords><lei:LEIRecord><lei:LEI>213800132UA5BEF2LB10</lei:LEI><lei:Entity><lei:LegalName>No Header Ltd</lei:LegalName></lei:Entity></lei:LEIRecord></lei:LEIRecords></lei:LEIData>`;
    await expect(
      openGleifFileFromBytes('lei2', chunkBytes(Buffer.from(headerless), 64)),
    ).rejects.toThrow(/header/i);
  });

  it('fails a delta cut short rather than ending as a shorter file', async () => {
    const xml = rrFile(DELTA_HEADER, [
      {
        childLei: CHILD_LEI,
        parentLei: PARENT_LEI,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
      },
      {
        childLei: PARENT_LEI,
        parentLei: CHILD_LEI,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
      },
    ]);
    const cut = xml.slice(0, xml.indexOf('</rr:RelationshipRecord>') + 30);
    const file = await openGleifFileFromBytes('rr', chunkBytes(Buffer.from(cut), 64));
    await expect(collect(file.records)).rejects.toThrow(/truncated|ended before/i);
  });
});

// ─── XML entity references (issue #21) ──────────────────────────────────────────
//
// Every source escapes `&` and `"` as the XML spec requires, so a published
// `Greenland Oil & Gas` arrives as `Greenland Oil &amp; Gas`. The parser decodes
// the five predefined entities and numeric references once, in element text and
// attribute values alike; every ingester reads through it, so no reference can
// reach a stored name, alias, remark, or address.

const ENTITY_OFAC_ADVANCED_XML = `<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1400">A.K.A.</AliasType><AliasType ID="1403">Name</AliasType></AliasTypeValues>
  </ReferenceValueSets>
  <DistinctParties>
    <DistinctParty FixedRef="40972">
      <Profile ID="40972">
        <Identity ID="1" Primary="true">
          <Alias AliasTypeID="1403" Primary="true" LowQuality="false">
            <DocumentedName ID="1">
              <DocumentedNamePart><NamePartValue>Greenland Oil &amp; Gas Trading FZE</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
          <Alias AliasTypeID="1400" Primary="false" LowQuality="false">
            <DocumentedName ID="2">
              <DocumentedNamePart><NamePartValue>جرينلاند اويل &amp; غاز تريدينغ م م ح</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
          <Alias AliasTypeID="1400" Primary="false" LowQuality="false">
            <DocumentedName ID="3">
              <DocumentedNamePart><NamePartValue>Greenland Oil &#38; Gas &#x22;GOG&#x22;</NamePartValue></DocumentedNamePart>
            </DocumentedName>
          </Alias>
        </Identity>
      </Profile>
    </DistinctParty>
  </DistinctParties>
  <SanctionsEntries>
    <SanctionsEntry ID="40972" ProfileID="40972" ListID="1550">
      <SanctionsMeasure ID="1" SanctionsTypeID="1"><Comment>SDGT &amp; IRGC</Comment></SanctionsMeasure>
    </SanctionsEntry>
  </SanctionsEntries>
</Sanctions>`;

const ENTITY_EU_XML = `<export>
  <sanctionEntity logicalId="140494" euReferenceNumber="EU.1.1">
    <regulation programme="UKR" publicationDate="2022-03-01"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="ПАО &quot;КАМАЗ&quot;" strong="true"/>
    <nameAlias wholeName="KAMAZ &#x26; Partners" strong="false"/>
    <nameAlias firstName="Anna &amp;" lastName="&quot;Co&quot;" strong="false"/>
  </sanctionEntity>
</export>`;

const ENTITY_UK_XML = `<Designations>
  <Designation>
    <UniqueID>AQD0011</UniqueID>
    <RegimeName>ISIL (Da&apos;esh) and Al-Qaida</RegimeName>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <Names>
      <Name><Name6>AL-HARAMAIN &amp; AL MASJED AL-AQSA CHARITY FOUNDATION</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Al Haramain &#38; Al Masjed</Name6><NameType>Alias</NameType></Name>
    </Names>
    <OtherInformation>Formerly A &amp; B; see &lt;link&gt;</OtherInformation>
  </Designation>
</Designations>`;

const ENTITY_UN_XML = `<CONSOLIDATED_LIST>
  <ENTITIES>
    <ENTITY>
      <DATAID>110</DATAID>
      <FIRST_NAME>AL-RASHID TRUST &amp; SONS</FIRST_NAME>
      <UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE>
      <COMMENTS1>Review &quot;completed&quot; &#8212; 2020</COMMENTS1>
      <ENTITY_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Al Rasheed &amp; Co</ALIAS_NAME></ENTITY_ALIAS>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

const ENTITY_LEI_L1_XML = `<lei:LEIData xmlns:lei="http://www.gleif.org/data/schema/leidata/2016">
  <lei:LEIRecords>
    <lei:LEIRecord>
      <lei:LEI>5493001KJTIIGC8Y1R12</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">Smith &amp; Wesson &#x26; Co</lei:LegalName>
        <lei:OtherEntityNames>
          <lei:OtherEntityName xml:lang="en" type="TRADING_OR_OPERATING_NAME">S&amp;W &quot;Arms&quot;</lei:OtherEntityName>
        </lei:OtherEntityNames>
        <lei:LegalAddress xml:lang="en">
          <lei:FirstAddressLine>1 &quot;Main&quot; St</lei:FirstAddressLine>
          <lei:City>Springfield</lei:City>
          <lei:Country>US</lei:Country>
        </lei:LegalAddress>
        <lei:LegalJurisdiction>US</lei:LegalJurisdiction>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>ISSUED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
  </lei:LEIRecords>
</lei:LEIData>`;

describe('XML entity references are decoded at parse time (issue #21)', () => {
  it('OFAC advanced: element text in every alias and the programme comment', () => {
    const [d] = parseOfac(parseXml(ENTITY_OFAC_ADVANCED_XML), 'ofac_sdn');
    expect(d?.primaryName).toBe('Greenland Oil & Gas Trading FZE');
    expect(d?.payload.aliases.map((a) => a.name)).toEqual([
      'جرينلاند اويل & غاز تريدينغ م م ح',
      'Greenland Oil & Gas "GOG"',
    ]);
    expect(d?.program).toBe('SDGT & IRGC');
  });

  it('EU: attribute values, whole names and first/last-name parts alike', () => {
    const [d] = parseEu(parseXml(ENTITY_EU_XML));
    // The Cyrillic first alias yields to the first untagged Latin-script one (#93).
    expect(d?.primaryName).toBe('KAMAZ & Partners');
    expect(d?.payload.aliases.map((a) => a.name)).toEqual(['ПАО "КАМАЗ"', 'Anna & "Co"']);
  });

  it('UK: names, the regime, and the remarks', () => {
    const [d] = parseUk(parseXml(ENTITY_UK_XML));
    expect(d?.primaryName).toBe('AL-HARAMAIN & AL MASJED AL-AQSA CHARITY FOUNDATION');
    expect(d?.payload.aliases.map((a) => a.name)).toEqual(['Al Haramain & Al Masjed']);
    expect(d?.program).toBe("ISIL (Da'esh) and Al-Qaida");
    expect(d?.payload.remarks).toBe('Formerly A & B; see <link>');
  });

  it('UN: the name, a nested alias, and the comments', () => {
    const [d] = parseUn(parseXml(ENTITY_UN_XML));
    expect(d?.primaryName).toBe('AL-RASHID TRUST & SONS');
    expect(d?.payload.aliases.map((a) => a.name)).toEqual(['Al Rasheed & Co']);
    expect(d?.payload.remarks).toBe('Review "completed" — 2020');
  });

  it('GLEIF Level 1: attribute-bearing legal and other names, and the address', () => {
    const [e] = parseLeiLevel1(parseXml(ENTITY_LEI_L1_XML));
    expect(e?.legalName).toBe('Smith & Wesson & Co');
    expect(e?.otherNames).toEqual(['S&W "Arms"']);
    expect(e?.legalAddress).toBe('1 "Main" St, Springfield, US');
  });

  it('decodes one level only: an escaped reference stays a reference', () => {
    const doc = parseXml<{ r: { '#text': string; '@_a': string } }>(
      '<r a="&amp;lt; &amp;amp;">&amp;lt; &amp;#65;</r>',
    );
    expect(doc.r['#text']).toBe('&lt; &#65;');
    expect(doc.r['@_a']).toBe('&lt; &amp;');
  });

  it('decodes decimal and hexadecimal character references inside the XML Char range', () => {
    const doc = parseXml<{ r: { '#text': string; '@_a': string } }>(
      '<r a="&#65;&#x42;&#x1F600;">x&#9;y&#xA;z&#x10FFFF;</r>',
    );
    expect(doc.r['@_a']).toBe('AB😀');
    expect(doc.r['#text']).toBe('x\ty\nz\u{10FFFF}');
  });

  it.each([
    ['NUL', '&#0;'],
    ['a lone surrogate', '&#xD800;'],
    ['a reference past U+10FFFF', '&#x110000;'],
    ['an overlong reference', `&#${'9'.repeat(40)};`],
    ['a control character outside Char', '&#x1;'],
    ['U+FFFE', '&#xFFFE;'],
    ['an upper-case hex marker', '&#X41;'],
    ['an HTML entity', '&nbsp;'],
    ['an Object.prototype key', '&constructor;'],
    ['__proto__', '&__proto__;'],
    ['an unterminated reference', 'A &amp B'],
    ['a bare ampersand', 'A & B'],
  ])('leaves %s literal', (_label, raw) => {
    const doc = parseXml<{ r: { '#text': string; '@_a': string } }>(`<r a="${raw}">${raw}</r>`);
    expect(doc.r['#text']).toBe(raw);
    expect(doc.r['@_a']).toBe(raw);
  });

  it('never expands a DOCTYPE-declared entity', () => {
    const doc = parseXml<{ x: string }>('<!DOCTYPE x [<!ENTITY y "boom">]><x>&y; &amp;</x>');
    expect(doc.x).toBe('&y; &');
  });

  it('streams the same decoded records the buffered parsers produce', async () => {
    const ofacOracle = parseOfac(parseXml(ENTITY_OFAC_ADVANCED_XML), 'ofac_sdn');
    const cases = [
      ['EU', ENTITY_EU_XML, parseEu, streamEuFromText],
      ['UK', ENTITY_UK_XML, parseUk, streamUkFromText],
      ['UN', ENTITY_UN_XML, parseUn, streamUnFromText],
    ] as const;
    const leiOracle = parseLeiLevel1(parseXml(ENTITY_LEI_L1_XML));
    expect(leiOracle).toHaveLength(1);

    for (const size of CHUNK_SIZES) {
      const ofac = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        ENTITY_OFAC_ADVANCED_XML,
        size,
      );
      expect(withDeferred(ofac.records, ofac.state), `OFAC chunk ${size}`).toEqual(ofacOracle);
      for (const [label, xml, parse, stream] of cases) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `${label} chunk ${size}`).toEqual(parse(parseXml(xml)));
      }
      expect(
        await collect(streamLeiLevel1FromText(chunkStr(ENTITY_LEI_L1_XML, size))),
        `GLEIF chunk ${size}`,
      ).toEqual(leiOracle);
    }
  });
});

describe('entity decoding cost on caller-sized text', () => {
  /*
   * The decoder scans every element text and attribute value of every record.
   * Shapes that start a reference and never finish it are the ones a backtracking
   * pattern would rescan; the whole-document cost must stay linear in them.
   */
  const shapes: [label: string, make: (n: number) => string][] = [
    ['repeated ampersands with no semicolon', (n) => '&'.repeat(n)],
    ['repeated numeric prefixes', (n) => '&#1'.repeat(n / 3)],
    ['repeated named prefixes', (n) => '&amp'.repeat(n / 4)],
    ['one reference that never terminates', (n) => `&#${'1'.repeat(n)}`],
    ['one name that never terminates', (n) => `&${'a'.repeat(n)}`],
    ['dense valid references', (n) => '&amp;'.repeat(n / 5)],
  ];

  it.each(shapes)(
    'grows linearly on %s',
    async (_label, make) => {
      const element = (n: number): string => {
        const text = make(n);
        return `<r a="${text}">${text}</r>`;
      };
      await expectLinearTime(parseXml, element, 80_000, 250);
    },
    0,
  );
});

// ─── Published list reference numbers (issue #42) ───────────────────────────────

describe('published list reference numbers', () => {
  it('reads the UN REFERENCE_NUMBER, trimmed, beside the DATAID entry ID', () => {
    const [entity] = parseUn(
      parseXml(
        '<CONSOLIDATED_LIST><ENTITIES><ENTITY><DATAID>6908499</DATAID><REFERENCE_NUMBER>KPe.023 </REFERENCE_NUMBER><FIRST_NAME>DAEDONG CREDIT BANK (DCB)</FIRST_NAME></ENTITY></ENTITIES></CONSOLIDATED_LIST>',
      ),
    );
    expect(entity).toMatchObject({ sourceEntryId: '6908499', referenceNumber: 'KPe.023' });
  });

  it('reads the EU euReferenceNumber beside the logicalId entry ID', () => {
    const [entity] = parseEu(
      parseXml(
        '<export><sanctionEntity logicalId="13" euReferenceNumber="EU.27.28"><subjectType code="person"/><nameAlias wholeName="Saddam Hussein Al-Tikriti" strong="true"/></sanctionEntity></export>',
      ),
    );
    expect(entity).toMatchObject({ sourceEntryId: '13', referenceNumber: 'EU.27.28' });
  });

  it('reads the UK OFSI Group ID beside the UniqueID, and none where the list issued none', () => {
    const [grouped, ungrouped] = parseUk(
      parseXml(
        '<Designations><Designation><UniqueID>RUS0251</UniqueID><OFSIGroupID>14196</OFSIGroupID><Names><Name><Name6>PUTIN</Name6><NameType>Primary Name</NameType></Name></Names></Designation><Designation><UniqueID>RUS3686</UniqueID><Names><Name><Name6>TM HAI HA 568</Name6><NameType>Primary Name</NameType></Name></Names></Designation></Designations>',
      ),
    );
    expect(grouped).toMatchObject({ sourceEntryId: 'RUS0251', referenceNumber: '14196' });
    expect(ungrouped).toMatchObject({ sourceEntryId: 'RUS3686' });
    expect(ungrouped).not.toHaveProperty('referenceNumber');
  });

  it('publishes no reference number for OFAC, whose entry ID is its published number', () => {
    const [entry] = parseOfac(
      parseXml(
        '<sdnList><sdnEntry><uid>4243</uid><lastName>EBANO</lastName><sdnType>Vessel</sdnType></sdnEntry></sdnList>',
      ),
      'ofac_sdn',
    );
    expect(entry).toMatchObject({ sourceEntryId: '4243' });
    expect(entry).not.toHaveProperty('referenceNumber');
  });
});

// ─── UK measures and designation source; UK and EU UN references (issue #89) ────

/**
 * UK designations as published, but for GUB0009's UN reference, padded here to
 * show the trim. AFG0001 implements UN `TAe.010`; AQD0031's reference differs
 * from the UN's in case; SYR0200 publishes the `N/A` placeholder; GUB0009 is a
 * `UK|UN` designation; RUS0238's measures carry one separator written with
 * spaces and a narrow no-break space inside a measure; LIB0079 is a shipping
 * sanction whose every indicator is false; RUS3686 publishes none of the three
 * elements; TST0001 is synthetic, with an empty part and placeholders.
 */
const UN_LINK_UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation>
    <UniqueID>AFG0001</UniqueID>
    <OFSIGroupID>12703</OFSIGroupID>
    <UNReferenceNumber>TAe.010</UNReferenceNumber>
    <Names><Name><Name6>HAJI KHAIRULLAH HAJI SATTAR MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name></Names>
    <RegimeName>The Afghanistan (Sanctions) (EU Exit) Regulations 2020</RegimeName>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <DesignationSource>UN</DesignationSource>
    <SanctionsImposed>Asset freeze</SanctionsImposed>
    <SanctionsImposedIndicators><AssetFreeze>true</AssetFreeze><ArmsEmbargo>false</ArmsEmbargo><TravelBan>false</TravelBan></SanctionsImposedIndicators>
  </Designation>
  <Designation>
    <UniqueID>AQD0031</UniqueID>
    <OFSIGroupID>13169</OFSIGroupID>
    <UNReferenceNumber>QDE.145</UNReferenceNumber>
    <Names><Name><Name6>Ansar Al Charia Derna</Name6><NameType>Primary name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <DesignationSource>UN</DesignationSource>
    <SanctionsImposed>Asset freeze|Arms embargo</SanctionsImposed>
  </Designation>
  <Designation>
    <UniqueID>SYR0200</UniqueID>
    <OFSIGroupID>13410</OFSIGroupID>
    <UNReferenceNumber>N/A</UNReferenceNumber>
    <Names><Name><Name6>Sa'ad</Name6><NameType>Primary name</NameType></Name></Names>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <DesignationSource>UK</DesignationSource>
    <SanctionsImposed>Asset freeze|Travel Ban|Director Disqualification Sanction</SanctionsImposed>
  </Designation>
  <Designation>
    <UniqueID>GUB0009</UniqueID>
    <UNReferenceNumber> GBi.005 </UNReferenceNumber>
    <Names><Name><Name6>Injai</Name6><NameType>Primary name</NameType></Name></Names>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <DesignationSource>UK|UN</DesignationSource>
    <SanctionsImposed>Asset freeze|Travel Ban|Director Disqualification Sanction</SanctionsImposed>
  </Designation>
  <Designation>
    <UniqueID>RUS0238</UniqueID>
    <Names><Name><Name6>Rostec</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <DesignationSource>UK</DesignationSource>
    <SanctionsImposed>Asset freeze|Internet Services Sanctions: see "Other Information" | Correspondent Banking Sanctions and processing payments</SanctionsImposed>
  </Designation>
  <Designation>
    <UniqueID>LIB0079</UniqueID>
    <UNReferenceNumber>LYe.006</UNReferenceNumber>
    <Names><Name><Name6>IMO 9058713 ("AVAX")</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <DesignationSource>UN</DesignationSource>
    <SanctionsImposed>Shipping sanctions: (see "Other information")</SanctionsImposed>
    <SanctionsImposedIndicators><AssetFreeze>false</AssetFreeze><ArmsEmbargo>false</ArmsEmbargo><ProhibitionOfPortEntry>false</ProhibitionOfPortEntry><TravelBan>false</TravelBan></SanctionsImposedIndicators>
    <ShipDetails><Ship><IMONumbers><IMONumber>IMO9058713</IMONumber></IMONumbers><CurrentOwnerOperators><CurrentOwnerOperator>Nazar Maritime SA</CurrentOwnerOperator></CurrentOwnerOperators><CurrentBelievedFlagOfShips><CurrentBelievedFlagOfShip>Cameroon</CurrentBelievedFlagOfShip></CurrentBelievedFlagOfShips></Ship></ShipDetails>
  </Designation>
  <Designation>
    <UniqueID>RUS3686</UniqueID>
    <Names><Name><Name6>TM HAI HA 568</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Ship</IndividualEntityShip>
  </Designation>
  <Designation>
    <UniqueID>TST0001</UniqueID>
    <UNReferenceNumber> </UNReferenceNumber>
    <Names><Name><Name6>Example Placeholder Holdings</Name6><NameType>Primary Name</NameType></Name></Names>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <DesignationSource></DesignationSource>
    <SanctionsImposed>Asset freeze||N/A| </SanctionsImposed>
  </Designation>
</Designations>`;

/** EU entities as published: 118593's UN reference unpadded, 112309's the one 112314 also carries, 13's empty. */
const UN_LINK_EU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export>
  <sanctionEntity designationDetails="" unitedNationId="LYi.28" euReferenceNumber="EU.4801.12" logicalId="118593"><subjectType code="person"/><nameAlias wholeName="Salah Badi" strong="true"/></sanctionEntity>
  <sanctionEntity designationDate="2017-06-02" designationDetails="" unitedNationId="KPi.045" euReferenceNumber="EU.4075.27" logicalId="112309"><subjectType code="person"/><nameAlias wholeName="Kyong Ok Kim" strong="true"/></sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" euReferenceNumber="EU.27.28" logicalId="13"><subjectType code="person"/><nameAlias wholeName="Saddam Hussein Al-Tikriti" strong="true"/></sanctionEntity>
  <sanctionEntity euReferenceNumber="EU.1.1" logicalId="14"><subjectType code="enterprise"/><nameAlias wholeName="Example Unlinked Trading" strong="true"/></sanctionEntity>
</export>`;

describe('UK measures and designation source; UK and EU UN references (issue #89)', () => {
  const uk = () => parseUk(parseXml(UN_LINK_UK_XML));
  const eu = () => parseEu(parseXml(UN_LINK_EU_XML));

  it('UK AFG0001: its designation source and measure as features, its UN reference beside its Group ID', () => {
    const afg = byEntryId(uk(), 'AFG0001');
    expect(afg.payload.features).toEqual([
      { type: 'DesignationSource', value: 'UN' },
      { type: 'SanctionsImposed', value: 'Asset freeze' },
    ]);
    expect(afg).toMatchObject({ referenceNumber: '12703', unReferenceNumber: 'TAe.010' });
  });

  it('UK: one feature per |-separated part, trimmed, in published order; UK|UN is two', () => {
    const features = (entryId: string) => byEntryId(uk(), entryId).payload.features;
    expect(features('SYR0200')).toEqual([
      { type: 'DesignationSource', value: 'UK' },
      { type: 'SanctionsImposed', value: 'Asset freeze' },
      { type: 'SanctionsImposed', value: 'Travel Ban' },
      { type: 'SanctionsImposed', value: 'Director Disqualification Sanction' },
    ]);
    expect(features('GUB0009')?.slice(0, 2)).toEqual([
      { type: 'DesignationSource', value: 'UK' },
      { type: 'DesignationSource', value: 'UN' },
    ]);
    expect(features('RUS0238')).toEqual([
      { type: 'DesignationSource', value: 'UK' },
      { type: 'SanctionsImposed', value: 'Asset freeze' },
      { type: 'SanctionsImposed', value: 'Internet Services Sanctions: see "Other Information"' },
      // "Sanctions" and "and" are joined by a literal U+202F (narrow no-break space), here and in the XML above, as the list publishes it.
      {
        type: 'SanctionsImposed',
        value: 'Correspondent Banking Sanctions and processing payments',
      },
    ]);
  });

  it('UK LIB0079: reads the measure string, not the indicators, whose every value is false; its ship details follow', () => {
    expect(byEntryId(uk(), 'LIB0079').payload.features).toEqual([
      { type: 'DesignationSource', value: 'UN' },
      { type: 'SanctionsImposed', value: 'Shipping sanctions: (see "Other information")' },
      { type: 'CurrentOwnerOperator', value: 'Nazar Maritime SA' },
      { type: 'CurrentBelievedFlagOfShip', value: 'Cameroon' },
    ]);
  });

  it('UK UN references as published, trimmed; the N/A placeholder is absent', () => {
    const records = uk();
    expect(byEntryId(records, 'AQD0031').unReferenceNumber).toBe('QDE.145');
    expect(byEntryId(records, 'GUB0009').unReferenceNumber).toBe('GBi.005');
    expect(byEntryId(records, 'LIB0079').unReferenceNumber).toBe('LYe.006');
    expect(byEntryId(records, 'SYR0200')).not.toHaveProperty('unReferenceNumber');
  });

  it('UK: nothing from a designation that publishes none of the three, an empty element, an empty part, or a placeholder', () => {
    const records = uk();
    const none = byEntryId(records, 'RUS3686');
    expect(none.payload.features).toEqual([]);
    expect(none).not.toHaveProperty('unReferenceNumber');
    const placeholders = byEntryId(records, 'TST0001');
    expect(placeholders.payload.features).toEqual([
      { type: 'SanctionsImposed', value: 'Asset freeze' },
    ]);
    expect(placeholders).not.toHaveProperty('unReferenceNumber');
  });

  it('EU: unitedNationId as published, absent when empty or unpublished, and never a feature', () => {
    const records = eu();
    expect(byEntryId(records, '118593')).toMatchObject({
      referenceNumber: 'EU.4801.12',
      unReferenceNumber: 'LYi.28',
    });
    expect(byEntryId(records, '112309').unReferenceNumber).toBe('KPi.045');
    expect(byEntryId(records, '13')).not.toHaveProperty('unReferenceNumber');
    expect(byEntryId(records, '14')).not.toHaveProperty('unReferenceNumber');
    expect(records.map((d) => d.payload.features)).toEqual(records.map(() => []));
  });

  it('UN and OFAC carry no UN reference of their own: the UN list publishes its reference as referenceNumber', () => {
    for (const records of [
      parseUn(parseXml(DETAIL_UN_XML)),
      parseOfac(parseXml(PAIR_OFAC_STANDARD_XML), 'ofac_sdn'),
    ]) {
      expect(records.length).toBeGreaterThan(0);
      for (const d of records) expect(d).not.toHaveProperty('unReferenceNumber');
    }
  });

  it('no measure, designation source, or UN reference reaches names or identifiers', () => {
    const records = [...uk(), ...eu()];
    const published = records.flatMap((d) => [
      ...(d.payload.features ?? []).map((f) => f.value),
      ...(d.unReferenceNumber ? [d.unReferenceNumber] : []),
    ]);
    expect(published.length).toBeGreaterThan(20);
    for (const d of records) {
      const indexed = new Set([
        d.primaryName,
        ...d.payload.aliases.map((a) => a.name),
        ...d.payload.identifiers.map((i) => i.value),
      ]);
      for (const value of published) expect(indexed.has(value), `${d.id} ${value}`).toBe(false);
    }
  });

  it('writes the UN reference to its own row column, and NULL where none is published', () => {
    const records = [...uk(), ...eu()];
    expect(toDesignationRow(byEntryId(records, 'AFG0001'))).toMatchObject({
      reference_number: '12703',
      un_reference_number: 'TAe.010',
    });
    expect(toDesignationRow(byEntryId(records, '118593')).un_reference_number).toBe('LYi.28');
    for (const entryId of ['SYR0200', 'RUS3686', 'TST0001', '13', '14']) {
      expect(toDesignationRow(byEntryId(records, entryId)).un_reference_number, entryId).toBeNull();
    }
  });

  it('streams the same UK and EU records at every chunk size', async () => {
    for (const size of CHUNK_SIZES) {
      const { records: ukStreamed } = await streamAll(streamUkFromText, UN_LINK_UK_XML, size);
      expect(ukStreamed, `UK chunk size ${size}`).toEqual(uk());
      const { records: euStreamed } = await streamAll(streamEuFromText, UN_LINK_EU_XML, size);
      expect(euStreamed, `EU chunk size ${size}`).toEqual(eu());
    }
  });
});

describe('the synthetic fixture uses the identifier labels the parsers emit', () => {
  it('labels the UK vessel IMO number and ship details as the UK parser does', async () => {
    const { FIXTURE_DESIGNATIONS } = await import('@/services/screening/fixtures.js');
    const [ship] = parseUk(
      parseXml(
        '<Designations><Designation><UniqueID>FX-4004</UniqueID><IndividualEntityShip>Ship</IndividualEntityShip><Names><Name><Name6>MV Phantom Voyager</Name6><NameType>Primary Name</NameType></Name></Names><ShipDetails><Ship><IMONumbers><IMONumber>1234567</IMONumber></IMONumbers><CurrentBelievedFlagOfShips><CurrentBelievedFlagOfShip>Testland</CurrentBelievedFlagOfShip></CurrentBelievedFlagOfShips><TypeOfShipDetails><TypeOfShip>Bulk Carrier</TypeOfShip></TypeOfShipDetails></Ship></ShipDetails></Designation></Designations>',
      ),
    );
    const fixture = FIXTURE_DESIGNATIONS.find((d) => d.id === 'uk:FX-4004');
    expect(fixture?.payload.identifiers).toEqual(ship?.payload.identifiers);
    expect(fixture?.payload.features).toEqual(ship?.payload.features);
  });
});

// ─── GLEIF Level 1 record shape ────────────────────────────────────────────────

describe('parseLeiLevel1 — record shape', () => {
  it('normalizes a typed-other-name record to the stored shape', () => {
    expect(parseLeiLevel1(parseXml(LEI_L1_FULLY_PREFIXED_XML))[0]).toEqual({
      lei: '5493001KJTIIGC8Y1R12',
      legalName: 'Fictional Trading Company LLC',
      otherNames: ['Fictional Trading Co', 'FTC LLC'],
      alternateNames: [
        { name: 'Fictional Trading Co', type: 'PREVIOUS_LEGAL_NAME' },
        { name: 'FTC LLC', type: 'TRADING_OR_OPERATING_NAME' },
      ],
      jurisdiction: 'US',
      status: 'ISSUED',
      entityStatus: 'ACTIVE',
      legalAddress: '99 Commerce Way, Testopolis, US-NY, 10001, US',
      headquartersAddress: '1 HQ Plaza, Testopolis, US',
      registrationAuthorityId: 'RA000665',
      registrationAuthorityEntityId: 'FTC-REG-1',
      lastUpdate: '2026-01-15T10:00:00Z',
    });
  });

  const TRANSLITERATED_L1_XML = `<lei:LEIData xmlns:lei="http://www.gleif.org/data/schema/leidata/2016">
  <lei:LEIRecords>
    <lei:LEIRecord>
      <lei:LEI>2138002GH184KUKM1248</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="zh">豐瑞國際證券有限公司</lei:LegalName>
        <lei:OtherEntityNames>
          <lei:OtherEntityName xml:lang="en" type="ALTERNATIVE_LANGUAGE_LEGAL_NAME">Fengrui Securities Co Ltd</lei:OtherEntityName>
          <lei:OtherEntityName xml:lang="zh" type="PREVIOUS_LEGAL_NAME">豐瑞證券有限公司</lei:OtherEntityName>
        </lei:OtherEntityNames>
        <lei:TransliteratedOtherEntityNames>
          <lei:TransliteratedOtherEntityName xml:lang="zh-Latn" type="PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME">FENGRUI INTERNATIONAL SECURITIES LIMITED</lei:TransliteratedOtherEntityName>
          <lei:TransliteratedOtherEntityName type="AUTO_ASCII_TRANSLITERATED_LEGAL_NAME">FENG RUI GUO JI ZHENG QUAN YOU XIAN GONG SI</lei:TransliteratedOtherEntityName>
        </lei:TransliteratedOtherEntityNames>
        <lei:LegalJurisdiction>HK</lei:LegalJurisdiction>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>LAPSED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>213800TRANSONLY00042</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="ru">ООО "Ромашка"</lei:LegalName>
        <lei:TransliteratedOtherEntityNames>
          <lei:TransliteratedOtherEntityName xml:lang="ru-Latn" type="AUTO_ASCII_TRANSLITERATED_LEGAL_NAME">OOO "Romashka"</lei:TransliteratedOtherEntityName>
        </lei:TransliteratedOtherEntityNames>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
    </lei:LEIRecord>
  </lei:LEIRecords>
</lei:LEIData>`;

  it('keeps every other and transliterated name with its published type (#24)', () => {
    const [record, translitOnly] = parseLeiLevel1(parseXml(TRANSLITERATED_L1_XML));
    expect(record).toEqual({
      lei: '2138002GH184KUKM1248',
      legalName: '豐瑞國際證券有限公司',
      otherNames: ['Fengrui Securities Co Ltd', '豐瑞證券有限公司'],
      alternateNames: [
        { name: 'Fengrui Securities Co Ltd', type: 'ALTERNATIVE_LANGUAGE_LEGAL_NAME' },
        { name: '豐瑞證券有限公司', type: 'PREVIOUS_LEGAL_NAME' },
        {
          name: 'FENGRUI INTERNATIONAL SECURITIES LIMITED',
          type: 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME',
        },
        {
          name: 'FENG RUI GUO JI ZHENG QUAN YOU XIAN GONG SI',
          type: 'AUTO_ASCII_TRANSLITERATED_LEGAL_NAME',
        },
      ],
      jurisdiction: 'HK',
      status: 'LAPSED',
      entityStatus: 'ACTIVE',
    });
    // A transliteration alone still reaches the record; it is not an "other" name.
    expect(translitOnly).toEqual({
      lei: '213800TRANSONLY00042',
      legalName: 'ООО "Ромашка"',
      otherNames: [],
      alternateNames: [{ name: 'OOO "Romashka"', type: 'AUTO_ASCII_TRANSLITERATED_LEGAL_NAME' }],
      entityStatus: 'ACTIVE',
    });
  });

  it('streams the same typed names as the DOM parse', async () => {
    expect(
      await collect(streamLeiLevel1FromBytes(chunkBytes(Buffer.from(TRANSLITERATED_L1_XML), 5))),
    ).toEqual(parseLeiLevel1(parseXml(TRANSLITERATED_L1_XML)));
  });
});

// ─── GLEIF entity status and successor entities (issue #94) ─────────────────────
//
// `lei:EntityStatus` sits on every published record, beside the registration
// status it is never read in place of. `lei:SuccessorEntity` repeats under
// `lei:Entity` and names the successor by `lei:SuccessorLEI`, by
// `lei:SuccessorEntityName` (which carries `xml:lang`), or both. The first three
// records are real GLEIF records, trimmed to the elements read here.

const SUCCESSION_L1_XML = `<lei:LEIData xmlns:lei="http://www.gleif.org/data/schema/leidata/2016">
  <lei:LEIRecords>
    <lei:LEIRecord>
      <lei:LEI>549300506SI9CRFV9Z86</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">CREDIT SUISSE GROUP AG</lei:LegalName>
        <lei:LegalJurisdiction>CH</lei:LegalJurisdiction>
        <lei:EntityStatus>INACTIVE</lei:EntityStatus>
        <lei:SuccessorEntity>
          <lei:SuccessorLEI>549300SZJ9VS8SGXAN81</lei:SuccessorLEI>
        </lei:SuccessorEntity>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>RETIRED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>353800MJOUNWM4MY4B07</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="ja">ラクスル株式会社</lei:LegalName>
        <lei:LegalJurisdiction>JP</lei:LegalJurisdiction>
        <lei:EntityStatus>INACTIVE</lei:EntityStatus>
        <lei:SuccessorEntity>
          <lei:SuccessorEntityName xml:lang="ja">Ｒ１株式会社</lei:SuccessorEntityName>
        </lei:SuccessorEntity>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>RETIRED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>969500SN2TREMP15IH21</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="fr">OBJECTIF RENDEMENT EURO</lei:LegalName>
        <lei:LegalJurisdiction>FR</lei:LegalJurisdiction>
        <lei:EntityStatus>NULL</lei:EntityStatus>
        <lei:SuccessorEntity>
          <lei:SuccessorLEI>894500D9GU3YMJSRJN83</lei:SuccessorLEI>
        </lei:SuccessorEntity>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>DUPLICATE</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>213800SPLITSUCCESS07</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">Split Holdings Ltd</lei:LegalName>
        <lei:EntityStatus>INACTIVE</lei:EntityStatus>
        <lei:SuccessorEntity>
          <lei:SuccessorLEI>213800NORTHHALF00011</lei:SuccessorLEI>
          <lei:SuccessorEntityName xml:lang="en">North Half Ltd</lei:SuccessorEntityName>
        </lei:SuccessorEntity>
        <lei:SuccessorEntity>
          <lei:SuccessorLEI>213800SOUTHHALF00022</lei:SuccessorLEI>
        </lei:SuccessorEntity>
        <lei:SuccessorEntity/>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>RETIRED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>549300SZJ9VS8SGXAN81</lei:LEI>
      <lei:Entity>
        <lei:LegalName xml:lang="en">UBS Group AG</lei:LegalName>
        <lei:LegalJurisdiction>CH</lei:LegalJurisdiction>
        <lei:EntityStatus>ACTIVE</lei:EntityStatus>
      </lei:Entity>
      <lei:Registration><lei:RegistrationStatus>ISSUED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
    <lei:LEIRecord>
      <lei:LEI>213800NOSTATUS000019</lei:LEI>
      <lei:Entity><lei:LegalName xml:lang="en">No Entity Status Ltd</lei:LegalName></lei:Entity>
      <lei:Registration><lei:RegistrationStatus>ISSUED</lei:RegistrationStatus></lei:Registration>
    </lei:LEIRecord>
  </lei:LEIRecords>
</lei:LEIData>`;

describe('parseLeiLevel1 — entity status and successor entities (#94)', () => {
  const byLei = () =>
    new Map(parseLeiLevel1(parseXml(SUCCESSION_L1_XML)).map((record) => [record.lei, record]));

  it('stores a successor published by LEI, beside the registration status', () => {
    expect(byLei().get('549300506SI9CRFV9Z86')).toMatchObject({
      status: 'RETIRED',
      entityStatus: 'INACTIVE',
      successors: [{ lei: '549300SZJ9VS8SGXAN81' }],
    });
  });

  it('keeps the text of a successor published by name alone, its xml:lang aside', () => {
    const record = byLei().get('353800MJOUNWM4MY4B07');
    expect(record?.entityStatus).toBe('INACTIVE');
    expect(record?.successors).toEqual([{ name: 'Ｒ１株式会社' }]);
  });

  it('stores the NULL entity status as published, never as an absent one', () => {
    expect(byLei().get('969500SN2TREMP15IH21')).toMatchObject({
      status: 'DUPLICATE',
      entityStatus: 'NULL',
      successors: [{ lei: '894500D9GU3YMJSRJN83' }],
    });
  });

  it('keeps every successor in document order, LEI and name together, and drops an empty one', () => {
    expect(byLei().get('213800SPLITSUCCESS07')?.successors).toEqual([
      { lei: '213800NORTHHALF00011', name: 'North Half Ltd' },
      { lei: '213800SOUTHHALF00022' },
    ]);
  });

  it('stores no successors for an entity that publishes none', () => {
    const record = byLei().get('549300SZJ9VS8SGXAN81');
    expect(record?.entityStatus).toBe('ACTIVE');
    expect(record).not.toHaveProperty('successors');
  });

  it('stores neither field for a record without an EntityStatus element', () => {
    const record = byLei().get('213800NOSTATUS000019');
    expect(record).toMatchObject({ legalName: 'No Entity Status Ltd', status: 'ISSUED' });
    expect(record).not.toHaveProperty('entityStatus');
    expect(record).not.toHaveProperty('successors');
  });

  it('streams the same records as the DOM parse, across chunk boundaries', async () => {
    const oracle = parseLeiLevel1(parseXml(SUCCESSION_L1_XML));
    expect(oracle).toHaveLength(6);
    for (const size of [1, 7, 100_000]) {
      expect(await collect(streamLeiLevel1FromText(chunkStr(SUCCESSION_L1_XML, size)))).toEqual(
        oracle,
      );
    }
    expect(
      await collect(
        streamLeiLevel1FromBytes(chunkBytes(buildDeflateZip(Buffer.from(SUCCESSION_L1_XML)), 16)),
      ),
    ).toEqual(oracle);
  });
});

describe('UK entity details, statement of reasons, and last-updated date (issue #107)', () => {
  const ukFixtureXml = readFileSync(
    resolve(import.meta.dirname, '../fixtures/uk-entity-details.xml'),
    'utf8',
  );

  it('extracts lastUpdated, statementOfReasons, subsidiaries, and parentCompanies from captured UKSL XML', () => {
    const records = parseUk(parseXml(ukFixtureXml));
    const rus1097 = byEntryId(records, 'RUS1097');
    expect(rus1097.designationDate).toBe('2022-03-24');
    expect(rus1097.payload.lastUpdated).toBe('2025-04-09');
    expect(rus1097.payload.statementOfReasons).toBe(
      'SOVCOMFLOT is or has been involved in obtaining a benefit from or supporting the Government of Russia by carrying on business in a sector of strategic significance to the Government of Russia – namely, the energy sector.\n The trust services sanctions were imposed on 21/03/2023.',
    );
    expect(rus1097.payload.subsidiaries).toEqual([
      'OOO SCF Arctic; SCF Management Services (Cyprus) Ltd; PAO Novoship; SCF management Services (St. Petersburg) Ltd; Sovcomflot (UK) Ltd; SCF Management Services (St. Petersburg) Ltd  subdivision in Yuzhno-Sakhalinsk;',
      'Sovcomflot (Cyprus) Ltd; SCF Management Services (Novorossiysk) Ltd; SCF GEO',
    ]);
    expect(rus1097.payload).not.toHaveProperty('parentCompanies');

    const caf0020 = byEntryId(records, 'CAF0020');
    expect(caf0020.payload.lastUpdated).toBe('2025-04-09');
    expect(caf0020.payload.subsidiaries).toEqual(['Sewa Security Services']);
    expect(caf0020.payload.parentCompanies).toEqual(['M-Finans']);
    expect(caf0020.payload.statementOfReasons).toContain('Lobaye Invest Sarlu (LOBAYE)');
  });

  it('drops N/A statementOfReasons and blank parentCompanies, and collapses duplicates without splitting on semicolons', () => {
    const records = parseUk(parseXml(ukFixtureXml));
    const irq0097 = byEntryId(records, 'IRQ0097');
    expect(irq0097.payload.lastUpdated).toBe('2021-12-18');
    expect(irq0097.payload).not.toHaveProperty('statementOfReasons');
    expect(irq0097.payload).not.toHaveProperty('subsidiaries');
    expect(irq0097.payload).not.toHaveProperty('parentCompanies');

    const rus1708 = byEntryId(records, 'RUS1708');
    expect(rus1708.payload.lastUpdated).toBe('2025-04-09');
    expect(rus1708.payload).not.toHaveProperty('parentCompanies');
    expect(rus1708.payload.statementOfReasons).toContain('AO NPP TOPAZ');

    const edgeXml = `<?xml version="1.0" encoding="utf-8"?>
      <Designations>
        <Designation>
          <LastUpdated>09/04/2025</LastUpdated>
          <UniqueID>EDGE01</UniqueID>
          <Names><Name><Name6>Edge Entity</Name6><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Entity</IndividualEntityShip>
          <UKStatementofReasons>   </UKStatementofReasons>
          <EntityDetails><Entity>
            <Subsidiaries>
              <Subsidiary>Alpha; Beta</Subsidiary>
              <Subsidiary>N/A</Subsidiary>
              <Subsidiary>Alpha; Beta</Subsidiary>
              <Subsidiary>  </Subsidiary>
              <Subsidiary>Gamma\u00a0</Subsidiary>
            </Subsidiaries>
            <ParentCompanies>
              <ParentCompany>&lt;&lt;STROYGAZMONTAZH&gt;&gt;</ParentCompany>
              <ParentCompany>UNKNOWN</ParentCompany>
              <ParentCompany>&lt;&lt;STROYGAZMONTAZH&gt;&gt;</ParentCompany>
            </ParentCompanies>
          </Entity></EntityDetails>
        </Designation>
        <Designation>
          <UniqueID>SPARSE02</UniqueID>
          <Names><Name><Name6>Sparse Entity</Name6><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Entity</IndividualEntityShip>
        </Designation>
      </Designations>`;
    const edgeRecords = parseUk(parseXml(edgeXml));
    const edge = byEntryId(edgeRecords, 'EDGE01');
    expect(edge.payload).not.toHaveProperty('statementOfReasons');
    expect(edge.payload.subsidiaries).toEqual(['Alpha; Beta', 'Gamma']);
    expect(edge.payload.parentCompanies).toEqual(['<<STROYGAZMONTAZH>>']);

    const sparse = byEntryId(edgeRecords, 'SPARSE02');
    expect(sparse.payload).not.toHaveProperty('lastUpdated');
    expect(sparse.payload).not.toHaveProperty('statementOfReasons');
    expect(sparse.payload).not.toHaveProperty('subsidiaries');
    expect(sparse.payload).not.toHaveProperty('parentCompanies');
  });

  it('streams the same UK entity detail fields across chunk boundaries', async () => {
    const oracle = parseUk(parseXml(ukFixtureXml));
    for (const size of CHUNK_SIZES) {
      const { records } = await streamAll(streamUkFromText, ukFixtureXml, size);
      expect(records, `UK chunk size ${size}`).toEqual(oracle);
    }
  });

  it('never populates UK-only detail fields on other lists, nor lastUpdated on a record that publishes none', () => {
    const nonUk = [
      ...parseOfac(parseXml(MULTI_OFAC_ADVANCED_XML), 'ofac_sdn'),
      ...parseEu(parseXml(MULTI_EU_XML)),
      ...parseUn(parseXml(MULTI_UN_XML)),
    ];
    expect(nonUk.length).toBeGreaterThan(0);
    for (const record of nonUk) {
      expect(record.payload).not.toHaveProperty('lastUpdated');
      expect(record.payload).not.toHaveProperty('statementOfReasons');
      expect(record.payload).not.toHaveProperty('subsidiaries');
      expect(record.payload).not.toHaveProperty('parentCompanies');
    }
  });
});

describe('OFAC ProfileRelationship extraction (issue #106)', () => {
  const ofacFixtureXml = readFileSync(
    resolve(import.meta.dirname, '../fixtures/ofac-relationships.xml'),
    'utf8',
  );

  it('parses ProfileRelationship edges from captured OFAC XML, resolving RelationTypeValues', () => {
    const rels = parseOfacRelationships(parseXml(ofacFixtureXml), 'ofac_sdn');
    expect(rels).toEqual([
      {
        source: 'ofac_sdn',
        relationshipId: '18450',
        fromEntryId: '46972',
        toEntryId: '34741',
        relationType: 'Property in the interest of',
        former: false,
      },
      {
        source: 'ofac_sdn',
        relationshipId: '8777',
        fromEntryId: '27431',
        toEntryId: '27426',
        relationType: 'Owned or Controlled By',
        former: false,
      },
      {
        source: 'ofac_sdn',
        relationshipId: '3298',
        fromEntryId: '19652',
        toEntryId: '17250',
        relationType: 'Owned or Controlled By',
        former: false,
      },
    ]);
  });

  it('preserves Former="true", drops incomplete or unresolved edges, and returns empty for standard schema', () => {
    const syntheticXml = `<?xml version="1.0" encoding="utf-8"?>
      <Sanctions>
        <ReferenceValueSets>
          <RelationTypeValues>
            <RelationType ID="15003" Symmetrical="false">Owned or Controlled By</RelationType>
            <RelationType ID="92122" Symmetrical="false">Property in the interest of</RelationType>
          </RelationTypeValues>
        </ReferenceValueSets>
        <ProfileRelationships>
          <ProfileRelationship ID="501" From-ProfileID="100" To-ProfileID="200" RelationTypeID="15003" Former="true" />
          <ProfileRelationship ID="502" From-ProfileID="100" To-ProfileID="201" RelationTypeID="92122" Former="false" />
          <ProfileRelationship ID="503" From-ProfileID="100" To-ProfileID="202" RelationTypeID="999999" Former="false" />
          <ProfileRelationship From-ProfileID="100" To-ProfileID="203" RelationTypeID="15003" Former="false" />
          <ProfileRelationship ID="505" To-ProfileID="204" RelationTypeID="15003" Former="false" />
          <ProfileRelationship ID="506" From-ProfileID="100" RelationTypeID="15003" Former="false" />
        </ProfileRelationships>
      </Sanctions>`;
    expect(parseOfacRelationships(parseXml(syntheticXml), 'ofac_consolidated')).toEqual([
      {
        source: 'ofac_consolidated',
        relationshipId: '501',
        fromEntryId: '100',
        toEntryId: '200',
        relationType: 'Owned or Controlled By',
        former: true,
      },
      {
        source: 'ofac_consolidated',
        relationshipId: '502',
        fromEntryId: '100',
        toEntryId: '201',
        relationType: 'Property in the interest of',
        former: false,
      },
    ]);
    expect(parseOfacRelationships(parseXml(MULTI_OFAC_STANDARD_XML), 'ofac_sdn')).toEqual([]);
  });

  it('streams the same OFAC relationships as parseOfacRelationships across chunk boundaries', async () => {
    const oracle = parseOfacRelationships(parseXml(ofacFixtureXml), 'ofac_sdn');
    expect(oracle).toHaveLength(3);
    for (const size of CHUNK_SIZES) {
      const { state } = await streamAll(
        (chunks, s) => streamOfacFromText(chunks, 'ofac_sdn', s),
        ofacFixtureXml,
        size,
      );
      expect(state.relationships, `OFAC chunk size ${size}`).toEqual(oracle);
    }
  });
});

// ─── Document validity: the marks OFAC and the EU put on an identifier ──────────

const VALIDITY_OFAC_XML = `<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="11143" ISO2="MX">Mexico</Country></CountryValues>
    <IDRegDocTypeValues>
      <IDRegDocType ID="1571">Passport</IDRegDocType>
      <IDRegDocType ID="1626">Vessel Registration Identification</IDRegDocType>
    </IDRegDocTypeValues>
    <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
    <ValidityValues><Validity ID="2">Valid</Validity><Validity ID="1">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="1" IDRegDocTypeID="1571" IdentityID="6746" IssuedBy-CountryID="11143" ValidityID="1"><IDRegistrationNo>040070827</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="2" IDRegDocTypeID="1571" IdentityID="6746" IssuedBy-CountryID="11143" ValidityID="2"><IDRegistrationNo>040070827</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="3" IDRegDocTypeID="1571" IdentityID="6746" IssuedBy-CountryID="11143" ValidityID="1"><IDRegistrationNo>040070827</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="4" IDRegDocTypeID="1626" IdentityID="6746" ValidityID="1"><IDRegistrationNo>IMO 9187629</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="5" IDRegDocTypeID="1571" IdentityID="6746"><IDRegistrationNo>NO-MARK</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="6" IDRegDocTypeID="1571" IdentityID="6746" ValidityID="3"><IDRegistrationNo>UNDEFINED-MARK</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>${ofacParty('15002', '6746', 'EXAMPLE PARTY', [])}</DistinctParties>
</Sanctions>`;

/** One EU `<identification>` with the flags the list writes on every one, `on` set. */
const euDocument = (number: string, ...on: string[]) => {
  const flags = ['knownExpired', 'knownFalse', 'reportedLost', 'revokedByIssuer']
    .map((flag) => `${flag}="${on.includes(flag)}"`)
    .join(' ');
  return `<identification diplomatic="false" ${flags} issuedBy="" validTo="2006-12-29" nameOnDocument="" number="${number}" identificationTypeDescription="National passport" countryDescription="KUWAIT"/>`;
};

const VALIDITY_EU_XML = `<export>
  ${euEntity('537', 'person', [
    euAlias('Example Person'),
    euDocument('347834', 'knownExpired'),
    euDocument('347834'),
    euDocument('A-333602', 'revokedByIssuer'),
    euDocument('20645897', 'knownFalse'),
    euDocument('LOST-1', 'reportedLost'),
    euDocument('BOTH-1', 'revokedByIssuer', 'knownExpired'),
    '<identification number="FLAGLESS" identificationTypeDescription="National passport" countryDescription="UNKNOWN"/>',
  ])}
</export>`;

describe('document validity', () => {
  const passport = (value: string, validity?: string) => ({
    type: 'Passport',
    value,
    country: 'Mexico',
    ...(validity ? { validity } : {}),
  });

  it('OFAC: maps ValidityID by the label its own file gives it, on documents and vessel numbers alike', () => {
    const [party] = parseOfac(parseXml(VALIDITY_OFAC_XML), 'ofac_sdn');
    expect(party?.payload.identifiers).toEqual([
      passport('040070827', 'Fraudulent'),
      // The same number published once marked and once valid stays two identifiers.
      passport('040070827'),
      {
        type: 'Vessel Registration Identification',
        value: 'IMO 9187629',
        validity: 'Fraudulent',
      },
      { type: 'Passport', value: 'NO-MARK' },
      // An ID the file never defines is not known to mean valid.
      { type: 'Passport', value: 'UNDEFINED-MARK', validity: 'unknown (ValidityID 3)' },
    ]);
  });

  it('EU: names each flag that is set, several joined, and never reads an expiry date as a mark', () => {
    const kuwait = (value: string, validity?: string) => ({
      type: 'National passport',
      value,
      country: 'KUWAIT',
      expirationDate: '2006-12-29',
      ...(validity ? { validity } : {}),
    });
    const [entity] = parseEu(parseXml(VALIDITY_EU_XML));
    expect(entity?.payload.identifiers).toEqual([
      kuwait('347834', 'knownExpired'),
      kuwait('347834'),
      kuwait('A-333602', 'revokedByIssuer'),
      kuwait('20645897', 'knownFalse'),
      kuwait('LOST-1', 'reportedLost'),
      kuwait('BOTH-1', 'knownExpired; revokedByIssuer'),
      { type: 'National passport', value: 'FLAGLESS' },
    ]);
  });

  it('streams the same marks at every chunk size', async () => {
    const ofac = parseOfac(parseXml(VALIDITY_OFAC_XML), 'ofac_sdn');
    const eu = parseEu(parseXml(VALIDITY_EU_XML));
    for (const size of CHUNK_SIZES) {
      const label = `chunk size ${size}`;
      const read = (chunks: AsyncIterable<string>, state: HarvestState) =>
        streamOfacFromText(chunks, 'ofac_sdn', state);
      expect((await streamAll(read, VALIDITY_OFAC_XML, size)).records, label).toEqual(ofac);
      expect((await streamAll(streamEuFromText, VALIDITY_EU_XML, size)).records, label).toEqual(eu);
    }
  });
});

// ─── Notes on identifiers; UK positions, titles, and entity types; OFAC comments ─

/** One UK `<Passport>` or `<NationalIdentifier>` with whichever of its two elements is given. */
const ukDocument = (
  element: 'NationalIdentifier' | 'Passport',
  { note, number }: { note?: string; number?: string },
) =>
  `<${element}>${number === undefined ? '' : `<${element}Number>${number}</${element}Number>`}${
    note === undefined
      ? ''
      : `<${element}AdditionalInformation>${note}</${element}AdditionalInformation>`
  }</${element}>`;

const UK_NOTES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Designations>
  <DateGenerated>30/12/2026</DateGenerated>
  <Designation>
    <UniqueID>NOTES-1</UniqueID>
    <Names><Name><Name6>NOTED</Name6><Name1>Person</Name1><NameType>Primary Name</NameType></Name></Names>
    <Titles><Title>Haji</Title><Title>Major</Title><Title>Haji</Title><Title>N/A</Title><Title> </Title></Titles>
    <RegimeName>Example Regulations</RegimeName><IndividualEntityShip>Individual</IndividualEntityShip>
    <DesignationSource>UK</DesignationSource><SanctionsImposed>Asset freeze</SanctionsImposed>
    <IndividualDetails><Individual>
      <PassportDetails>
        ${ukDocument('Passport', { number: 'BP4199631', note: 'Pakistan. Expired 25 June 2014. Officially cancelled as of 2013. ' })}
        ${ukDocument('Passport', { number: 'D0009871' })}
        ${ukDocument('Passport', { number: 'D0009871', note: 'Expires on 27 January 2024.' })}
        ${ukDocument('Passport', { number: 'D0009871', note: 'Expires on 27 January 2024.' })}
        ${ukDocument('Passport', { number: 'D0009871', note: 'Issued in Kabul.' })}
        ${ukDocument('Passport', { number: 'BLANK-1', note: ' ' })}
        ${ukDocument('Passport', { number: 'BLANK-2', note: 'N/A' })}
        ${ukDocument('Passport', { note: 'Libyan passport number 347834, expired 21 Feb 2014' })}
        ${ukDocument('Passport', { number: '-', note: 'Reported stolen.' })}
        ${ukDocument('Passport', { note: '' })}
      </PassportDetails>
      <NationalIdentifierDetails>
        ${ukDocument('NationalIdentifier', { number: '7712345678', note: 'INN' })}
        ${ukDocument('NationalIdentifier', { note: 'SNILS 123-456' })}
      </NationalIdentifierDetails>
      <Positions>
        <Position>Investigator of the Investigative Department</Position>
        <Position>Chief of Staff|Deputy Commander</Position>
        <Position>Investigator of the Investigative Department</Position>
        <Position/>
      </Positions>
    </Individual></IndividualDetails>
  </Designation>
  <Designation>
    <UniqueID>NOTES-2</UniqueID>
    <Names><Name><Name6>NOTED WORKS LLC</Name6><NameType>Primary Name</NameType></Name></Names>
    <RegimeName>Example Regulations</RegimeName><IndividualEntityShip>Entity</IndividualEntityShip>
    <EntityDetails><Entity>
      <TypeOfEntities><TypeOfEntity>State-owned bank</TypeOfEntity><TypeOfEntity>State-owned bank</TypeOfEntity><TypeOfEntity>n/a</TypeOfEntity></TypeOfEntities>
      <BusinessRegistrationNumbers><BusinessRegistrationNumber>1027700043502</BusinessRegistrationNumber></BusinessRegistrationNumbers>
    </Entity></EntityDetails>
  </Designation>
</Designations>`;

const UN_NOTES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST><INDIVIDUALS>
  <INDIVIDUAL>
    <DATAID>7100001</DATAID><FIRST_NAME>NOTED</FIRST_NAME><SECOND_NAME>PERSON</SECOND_NAME>
    <TITLE><VALUE>Maulavi</VALUE><VALUE>Mullah</VALUE><VALUE>Maulavi</VALUE><VALUE/><VALUE>na</VALUE></TITLE>
    <DESIGNATION><VALUE>Deputy Minister</VALUE></DESIGNATION>
    <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>954242</NUMBER><ISSUING_COUNTRY>Yemen</ISSUING_COUNTRY><NOTE>expired</NOTE></INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>A717288</NUMBER><DATE_OF_ISSUE>2001</DATE_OF_ISSUE></INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>National Identification Number</TYPE_OF_DOCUMENT><NOTE>SSN 156-92-9858 (United States of America)</NOTE></INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT><NUMBER>55130</NUMBER><NOTE>N/A</NOTE></INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT><NOTE>issued in 1993</NOTE></INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT/>
  </INDIVIDUAL>
</INDIVIDUALS></CONSOLIDATED_LIST>`;

const OFAC_NOTES_XML = `<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <FeatureTypeValues>
      <FeatureType ID="26">Title</FeatureType>
      <FeatureType ID="344">Digital Currency Address - XBT</FeatureType>
      <FeatureType ID="14">Website</FeatureType>
    </FeatureTypeValues>
    <IDRegDocTypeValues><IDRegDocType ID="1571">Passport</IDRegDocType></IDRegDocTypeValues>
    <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
    <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="1" IDRegDocTypeID="1571" IdentityID="70" ValidityID="1"><Comment>Expired</Comment><IDRegistrationNo>FU0152121</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="2" IDRegDocTypeID="1571" IdentityID="70" ValidityID="2"><Comment>Tazkera</Comment><IDRegistrationNo>932995</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="3" IDRegDocTypeID="1571" IdentityID="70" ValidityID="1"><Comment /><IDRegistrationNo>NO-NOTE</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>
    <DistinctParty FixedRef="11355"><Comment>Member ETA;</Comment><Profile ID="11355" PartySubTypeID="4"><Identity ID="70" Primary="true">
      <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>NOTED PARTY</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
    </Identity>
      <Feature FeatureTypeID="344"><FeatureVersion><Comment>No associated forks.</Comment><VersionDetail>17a5bpKvEp1j1Trs4qTbcNZrby53JbaS9C</VersionDetail></FeatureVersion></Feature>
      <Feature FeatureTypeID="14"><FeatureVersion><Comment /><VersionDetail>www.example.com</VersionDetail></FeatureVersion></Feature>
      <Feature FeatureTypeID="26"><FeatureVersion><Comment>Alternate</Comment><VersionDetail>Colonel</VersionDetail></FeatureVersion></Feature>
    </Profile></DistinctParty>
    <DistinctParty FixedRef="11356"><Comment /><Profile ID="11356" PartySubTypeID="4"><Identity ID="71" Primary="true">
      <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>QUIET PARTY</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
    </Identity></Profile></DistinctParty>
  </DistinctParties>
</Sanctions>`;

describe('notes on identifiers, UK positions, titles, and entity types, and OFAC comments', () => {
  const uk = (id: string) => byEntryId(parseUk(parseXml(UK_NOTES_XML)), id).payload;
  const un = () => byEntryId(parseUn(parseXml(UN_NOTES_XML)), '7100001').payload;
  const ofac = (id: string) =>
    byEntryId(parseOfac(parseXml(OFAC_NOTES_XML), 'ofac_sdn'), id).payload;

  it('UK: a note stays on the document it is printed with, and a blank one is left out', () => {
    expect(uk('NOTES-1').identifiers).toEqual([
      {
        type: 'Passport',
        value: 'BP4199631',
        note: 'Pakistan. Expired 25 June 2014. Officially cancelled as of 2013.',
      },
      { type: 'Passport', value: 'D0009871' },
      // One pair printed twice is one identifier; the number with another note is another.
      { type: 'Passport', value: 'D0009871', note: 'Expires on 27 January 2024.' },
      { type: 'Passport', value: 'D0009871', note: 'Issued in Kabul.' },
      { type: 'Passport', value: 'BLANK-1' },
      { type: 'Passport', value: 'BLANK-2' },
      { type: 'National Identifier', value: '7712345678', note: 'INN' },
    ]);
  });

  it('UK: titles, positions, and notes without a number are features, in published order', () => {
    expect(uk('NOTES-1').features).toEqual([
      { type: 'Title', value: 'Haji' },
      { type: 'Title', value: 'Major' },
      { type: 'DesignationSource', value: 'UK' },
      { type: 'SanctionsImposed', value: 'Asset freeze' },
      { type: 'Passport', value: 'Libyan passport number 347834, expired 21 Feb 2014' },
      { type: 'Passport', value: 'Reported stolen.' },
      { type: 'National Identifier', value: 'SNILS 123-456' },
      { type: 'Position', value: 'Investigator of the Investigative Department' },
      // `|` is part of the text here, never a separator.
      { type: 'Position', value: 'Chief of Staff|Deputy Commander' },
    ]);
  });

  it('UK: an entity type is a feature, each distinct one once', () => {
    expect(uk('NOTES-2').features).toEqual([{ type: 'TypeOfEntity', value: 'State-owned bank' }]);
    expect(uk('NOTES-2').identifiers).toEqual([
      { type: 'Business Registration Number', value: '1027700043502' },
    ]);
  });

  it('UN: a title is a feature, and a note goes on its document, or in a feature without a number', () => {
    expect(un().identifiers).toEqual([
      { type: 'Passport', value: '954242', country: 'Yemen', note: 'expired' },
      { type: 'Passport', value: 'A717288', issueDate: '2001' },
      { type: 'Document', value: '55130' },
    ]);
    expect(un().features).toEqual([
      { type: 'TITLE', value: 'Maulavi' },
      { type: 'TITLE', value: 'Mullah' },
      { type: 'DESIGNATION', value: 'Deputy Minister' },
      {
        type: 'National Identification Number',
        value: 'SSN 156-92-9858 (United States of America)',
      },
      { type: 'Document', value: 'issued in 1993' },
    ]);
  });

  it('OFAC: a comment on a party is its remarks, and one on an identifier is its note', () => {
    expect(ofac('11355').remarks).toBe('Member ETA;');
    expect(ofac('11355').identifiers).toEqual([
      // A comment that says expired is no validity mark.
      { type: 'Passport', value: 'FU0152121', note: 'Expired' },
      { type: 'Passport', value: '932995', validity: 'Fraudulent', note: 'Tazkera' },
      { type: 'Passport', value: 'NO-NOTE' },
      {
        type: 'Digital Currency Address - XBT',
        value: '17a5bpKvEp1j1Trs4qTbcNZrby53JbaS9C',
        note: 'No associated forks.',
      },
      { type: 'Website', value: 'www.example.com' },
    ]);
    // A comment on a descriptive feature is not read.
    expect(ofac('11355').features).toEqual([{ type: 'Title', value: 'Colonel' }]);
    expect(ofac('11356')).not.toHaveProperty('remarks');
  });

  it.each([
    ['UK', UK_NOTES_XML, parseUk, streamUkFromText],
    ['UN', UN_NOTES_XML, parseUn, streamUnFromText],
    [
      'OFAC',
      OFAC_NOTES_XML,
      (doc: Record<string, unknown>) => parseOfac(doc, 'ofac_sdn'),
      (chunks: AsyncIterable<string>, state: HarvestState) =>
        streamOfacFromText(chunks, 'ofac_sdn', state),
    ],
  ] as const)(
    '%s: streams the same records at every chunk size',
    async (_l, xml, parse, stream) => {
      const oracle = parse(parseXml(xml));
      for (const size of CHUNK_SIZES) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `chunk size ${size}`).toEqual(oracle);
      }
    },
  );
});

// ─── EU contacts, remarks, and functions; UN roles and last-updated dates ───────

const EU_ATTRS = 'zipCode="" region="" place="" asAtListingTime="false" regulationLanguage="en"';

const EU_EXTRA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export">
  <sanctionEntity designationDate="2001-10-06" designationDetails="" unitedNationId="" euReferenceNumber="EU.522.39" logicalId="330">
    <subjectType code="enterprise" classificationCode="E"/>
    ${euAlias('Al-Rashid Trust', { language: 'EN' })}
    <nameAlias firstName="" lastName="" wholeName="Al Rashid Trust" function="" nameLanguage="EN" strong="true"><remark>Banned in Pakistan since October 2001.
Associated with Jaish-i-Mohammed.</remark></nameAlias>
    <address city="Karachi" street="Kitab Ghar, Nazimbad No 4" poBox="" ${EU_ATTRS} countryIso2Code="PK" countryDescription="PAKISTAN">
      <contactInfo key="PHONE" value="668 33 01; 0300- 820 91 99"/>
      <contactInfo key="FAX" value="662 38 14"/>
    </address>
    <address city="Lahore" street="Jamia Masjid" poBox="" ${EU_ATTRS} countryIso2Code="PK" countryDescription="PAKISTAN">
      <contactInfo key="FAX" value=" 662 38 14 "/>
    </address>
    <identification identificationTypeDescription="Registration Number" number="R-1" countryDescription="PAKISTAN"/>
  </sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" logicalId="6141">
    <remark>Reason for listing.</remark>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias firstName="" lastName="" wholeName="Libyan Jamahiriya Broadcasting" function="" nameLanguage="" strong="true"><remark>formerly known as</remark></nameAlias>
    <nameAlias firstName="" lastName="" wholeName="LJBC" function="" nameLanguage="" strong="true"><remark>low quality alias</remark><remark>Reason for listing.</remark></nameAlias>
    <nameAlias firstName="" lastName="" wholeName="Ljbc News" function="" nameLanguage="" strong="true"><remark>formerly known as</remark></nameAlias>
    <nameAlias firstName="" lastName="" wholeName="" function="" nameLanguage="" strong="true"><remark>Printed on a nameless alias.</remark></nameAlias>
    <address city="" street="" poBox="" ${EU_ATTRS} countryIso2Code="00" countryDescription="UNKNOWN">
      <remark>Address note.</remark>
      <contactInfo key="WEB" value="http://www.ljbc.net"/>
      <contactInfo key="EMAIL" value="info@ljbc.net"/>
      <contactInfo key="PAGER" value="555-0100"/>
      <contactInfo key="PHONE" value="N/A"/>
      <contactInfo key="" value="555-0101"/>
    </address>
    <birthdate circa="false" year="" countryDescription="UNKNOWN"><remark>Birth note.</remark></birthdate>
  </sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" logicalId="33">
    <subjectType code="person" classificationCode="P"/>
    ${euAlias('Izzat Ibrahim', { fn: 'Vice Chairman, Revolutionary Command Council', language: 'EN' })}
    ${euAlias('Izzat Ibrahim al-Duri', { fn: 'Vice-président du Conseil', language: 'FR' })}
    ${euAlias('Izzat Ibrahim ad-Douri', { fn: 'Vice Chairman, Revolutionary Command Council', language: 'EN' })}
  </sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" logicalId="34">
    <remark/>
    <subjectType code="person" classificationCode="P"/>
    ${euAlias('Quiet Entry')}
    <address city="Yangon" street="" poBox="" ${EU_ATTRS} countryIso2Code="MM" countryDescription="MYANMAR"/>
  </sanctionEntity>
</export>`;

const UN_EXTRA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST>
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6907995</DATAID><FIRST_NAME>GASTON</FIRST_NAME><SECOND_NAME>IYAMUREMYE</SECOND_NAME>
      <REFERENCE_NUMBER>CDi.003</REFERENCE_NUMBER><LISTED_ON>2010-12-01</LISTED_ON>
      <DESIGNATION><VALUE>FDLR Interim President</VALUE><VALUE>FDLR-FOCA 1st Vice-President</VALUE><VALUE>FDLR Interim President</VALUE></DESIGNATION>
      <LAST_DAY_UPDATED><VALUE>2016-10-13</VALUE></LAST_DAY_UPDATED>
    </INDIVIDUAL>
    <INDIVIDUAL>
      <DATAID>6908001</DATAID><FIRST_NAME>MANY</FIRST_NAME><SECOND_NAME>UPDATES</SECOND_NAME>
      <DESIGNATION><VALUE/></DESIGNATION>
      <LAST_DAY_UPDATED><VALUE>2011-07-21</VALUE><VALUE>2021-04-06-04:00</VALUE><VALUE>2019-02-01</VALUE></LAST_DAY_UPDATED>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY><DATAID>6908003</DATAID><FIRST_NAME>NEVER UPDATED</FIRST_NAME><LAST_DAY_UPDATED/></ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

describe('EU contacts, remarks, and functions; UN roles and last-updated dates', () => {
  const eu = (id: string) => byEntryId(parseEu(parseXml(EU_EXTRA_XML)), id).payload;
  const un = (id: string) => byEntryId(parseUn(parseXml(UN_EXTRA_XML)), id).payload;

  it('EU: a contact is an identifier after the documents, whole, without the country of its address', () => {
    expect(eu('330').identifiers).toEqual([
      { type: 'Registration Number', value: 'R-1', country: 'PAKISTAN' },
      { type: 'Phone Number', value: '668 33 01; 0300- 820 91 99' },
      { type: 'Fax Number', value: '662 38 14' },
    ]);
    expect(eu('330').addresses).toHaveLength(2);
  });

  it('EU: reads the contacts of an address that publishes no component, and still no address', () => {
    const payload = eu('6141');
    expect(payload.identifiers).toEqual([
      { type: 'Website', value: 'http://www.ljbc.net' },
      { type: 'Email Address', value: 'info@ljbc.net' },
      // A kind the list adds later keeps the list's own key.
      { type: 'PAGER', value: '555-0100' },
    ]);
    expect(payload.addresses).toEqual([]);
  });

  it('EU: remarks join the entity text, then the name notes, each distinct text once', () => {
    expect(eu('6141').remarks).toBe(
      'Reason for listing.\nformerly known as\nlow quality alias\nPrinted on a nameless alias.',
    );
    expect(eu('330').remarks).toBe(
      'Banned in Pakistan since October 2001.\nAssociated with Jaish-i-Mohammed.',
    );
  });

  it('EU: each distinct function is one feature, in every language published', () => {
    expect(eu('33').features).toEqual([
      { type: 'function', value: 'Vice Chairman, Revolutionary Command Council' },
      { type: 'function', value: 'Vice-président du Conseil' },
    ]);
    expect(eu('33')).not.toHaveProperty('remarks');
  });

  it('EU: an entity that publishes none of them gains none of them', () => {
    expect(eu('34')).toEqual({
      aliases: [],
      identifiers: [],
      addresses: [{ full: 'Yangon, MYANMAR', country: 'MYANMAR' }],
      datesOfBirth: [],
      nationalities: [],
      features: [],
    });
  });

  it('UN: each distinct DESIGNATION is a feature, and lastUpdated is the latest LAST_DAY_UPDATED', () => {
    expect(un('6907995')).toMatchObject({
      features: [
        { type: 'DESIGNATION', value: 'FDLR Interim President' },
        { type: 'DESIGNATION', value: 'FDLR-FOCA 1st Vice-President' },
      ],
      lastUpdated: '2016-10-13',
    });
    expect(un('6908001')).toMatchObject({ features: [], lastUpdated: '2021-04-06' });
    expect(un('6908003').features).toEqual([]);
    expect(un('6908003')).not.toHaveProperty('lastUpdated');
  });

  it.each([
    ['EU', EU_EXTRA_XML, parseEu, streamEuFromText],
    ['UN', UN_EXTRA_XML, parseUn, streamUnFromText],
  ] as const)(
    '%s: streams the same records at every chunk size',
    async (_l, xml, parse, stream) => {
      const oracle = parse(parseXml(xml));
      for (const size of CHUNK_SIZES) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `chunk size ${size}`).toEqual(oracle);
      }
    },
  );
});

// ─── Document issue and expiration dates (#194) ────────────────────────────────

const ofacBound = (
  tag: 'Start' | 'End',
  from: [number, number, number],
  to: [number, number, number] = from,
  approximate = false,
) =>
  `<${tag} Approximate="${approximate}" YearFixed="false" MonthFixed="false" DayFixed="false"><From><Year>${from[0]}</Year><Month>${from[1]}</Month><Day>${from[2]}</Day></From><To><Year>${to[0]}</Year><Month>${to[1]}</Month><Day>${to[2]}</Day></To></${tag}>`;

const ofacDocDate = (typeId: string, start: string, end: string) =>
  `<DocumentDate IDRegDocDateTypeID="${typeId}"><DatePeriod CalendarTypeID="1" YearFixed="false" MonthFixed="false" DayFixed="false">${start}${end}</DatePeriod></DocumentDate>`;

const DATES_OFAC_ADVANCED_XML = `<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="11109" ISO2="IR">Iran</Country></CountryValues>
    <IDRegDocDateTypeValues>
      <IDRegDocDateType ID="1480">Issue Date</IDRegDocDateType>
      <IDRegDocDateType ID="1481">Expiration Date</IDRegDocDateType>
      <IDRegDocDateType ID="1482">Other Date</IDRegDocDateType>
    </IDRegDocDateTypeValues>
    <IDRegDocTypeValues>
      <IDRegDocType ID="1571">Passport</IDRegDocType>
      <IDRegDocType ID="1613">Cedula No.</IDRegDocType>
    </IDRegDocTypeValues>
    <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
    <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="1995" IDRegDocTypeID="1571" IdentityID="2628" ValidityID="1">
      <IDRegistrationNo>NO33301/862</IDRegistrationNo>
      ${ofacDocDate('1480', ofacBound('Start', [1997, 10, 17]), ofacBound('End', [1997, 10, 17]))}
      ${ofacDocDate('1481', ofacBound('Start', [2005, 10, 1]), ofacBound('End', [2005, 10, 1]))}
    </IDRegDocument>
    <IDRegDocument ID="1996" IDRegDocTypeID="1571" IdentityID="2628" ValidityID="1">
      <IDRegistrationNo>M0003264580</IDRegistrationNo>
    </IDRegDocument>
    <IDRegDocument ID="1997" IDRegDocTypeID="1571" IdentityID="2628" ValidityID="1">
      <IDRegistrationNo>H0100009</IDRegistrationNo>
      ${ofacDocDate('1480', ofacBound('Start', [2002, 5, 1]), ofacBound('End', [2002, 5, 1]))}
    </IDRegDocument>
    <IDRegDocument ID="1994" IDRegDocTypeID="1571" IdentityID="2628" ValidityID="1">
      <IDRegistrationNo>MONTH-ONLY</IDRegistrationNo>
      ${ofacDocDate('1480', ofacBound('Start', [1997, 7, 1]), ofacBound('End', [1997, 7, 31]))}
    </IDRegDocument>
    <IDRegDocument ID="5080" IDRegDocTypeID="1613" IdentityID="2628" IssuedBy-CountryID="11109" ValidityID="1">
      <IDRegistrationNo>YEAR-ONLY</IDRegistrationNo>
      ${ofacDocDate('1480', ofacBound('Start', [1999, 1, 1]), ofacBound('End', [1999, 12, 31]))}
    </IDRegDocument>
    <IDRegDocument ID="28296" IDRegDocTypeID="1571" IdentityID="2628" IssuedBy-CountryID="11109" ValidityID="1">
      <IDRegistrationNo>D10003923</IDRegistrationNo>
      ${ofacDocDate('1481', ofacBound('Start', [2023, 8, 15]), ofacBound('End', [2024, 8, 15]))}
    </IDRegDocument>
    <IDRegDocument ID="28297" IDRegDocTypeID="1571" IdentityID="2628" ValidityID="2">
      <Comment>Approx dates</Comment>
      <IDRegistrationNo>CIRCA-1</IDRegistrationNo>
      ${ofacDocDate('1480', ofacBound('Start', [1999, 1, 1], [1999, 1, 1], true), ofacBound('End', [1999, 12, 31]))}
      ${ofacDocDate('1481', ofacBound('Start', [2009, 5, 1]), ofacBound('End', [2009, 5, 31], [2009, 5, 31], true))}
      ${ofacDocDate('1482', ofacBound('Start', [2001, 1, 1]), ofacBound('End', [2001, 1, 1]))}
      ${ofacDocDate('9999', ofacBound('Start', [2003, 1, 1]), ofacBound('End', [2003, 1, 1]))}
    </IDRegDocument>
  </IDRegDocuments>
  <DistinctParties>${ofacParty('7874', '2628', 'DATED PARTY', [])}</DistinctParties>
</Sanctions>`;

const DATES_OFAC_STANDARD_XML = `<?xml version="1.0" encoding="UTF-8"?>
<sdnList>
  <sdnEntry>
    <uid>7874</uid>
    <lastName>STANDARD DATED</lastName>
    <sdnType>Individual</sdnType>
    <idList>
      <id><idType>Passport</idType><idNumber>P-EXACT</idNumber><idCountry>Iran</idCountry><issueDate>18 Jan 1984</issueDate><expirationDate>17 Jul 2011</expirationDate></id>
      <id><idType>Passport</idType><idNumber>P-PREC</idNumber><issueDate>circa Jul 1997</issueDate><expirationDate>15 Aug 2023 to 15 Aug 2024</expirationDate></id>
      <id><idType>Passport</idType><idNumber>P-YEAR</idNumber><issueDate>1999</issueDate><expirationDate>circa 2005</expirationDate></id>
      <id><idType>Passport</idType><idNumber>P-RAW</idNumber><issueDate>Spring 2001</issueDate><expirationDate>N/A</expirationDate></id>
      <id><idType>Passport</idType><idNumber>P-PLAIN</idNumber><issueDate> </issueDate><expirationDate/></id>
    </idList>
  </sdnEntry>
</sdnList>`;

const DATES_EU_XML = `<export>
  ${euEntity('537', 'person', [
    euAlias('Eu Dated One'),
    '<identification knownExpired="true" knownFalse="false" reportedLost="false" revokedByIssuer="false" validTo="2014-02-21" number="347834" identificationTypeDescription="National passport" countryDescription="KUWAIT"/>',
    '<identification knownExpired="false" knownFalse="false" reportedLost="false" revokedByIssuer="false" validTo="1995-09-13" number="456682" identificationTypeDescription="National passport" countryDescription="LIBYA"/>',
    '<identification knownExpired="false" knownFalse="false" reportedLost="false" revokedByIssuer="false" number="203037" identificationTypeDescription="National passport" countryDescription="LIBYA"/>',
  ])}
  ${euEntity('7486', 'person', [
    euAlias('Eu Distinct Dates'),
    '<identification issueDate="2012-07-31" validFrom="2022-07-30" number="12CP63882.3FRA" identificationTypeDescription="National passport" countryDescription="FRANCE"/>',
    '<identification issueDate="2015-01-02" validFrom="2015-01-03" validTo="2025-01-02" number="ALL-THREE" identificationTypeDescription="National passport" countryDescription="FRANCE"/>',
    '<identification issueDate="2019-06-01" number="" identificationTypeDescription="National passport" countryDescription="FRANCE"/>',
  ])}
  ${euEntity('174984', 'enterprise', [
    euAlias('Eu Duplicate Number Dated'),
    '<identification issueDate="2002-09-20" number="1027802718437" identificationTypeDescription="Registration Number" countryDescription="RUSSIAN FEDERATION"/>',
    '<identification issueDate="2001-11-01" number="1027802718437" identificationTypeDescription="Registration Number" countryDescription="RUSSIAN FEDERATION"/>',
    '<identification issueDate="2001-11-01" number="1027802718437" identificationTypeDescription="Registration Number" countryDescription="RUSSIAN FEDERATION"/>',
  ])}
</export>`;

const DATES_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST><INDIVIDUALS>
  <INDIVIDUAL>
    <DATAID>690727</DATAID><FIRST_NAME>UN</FIRST_NAME><SECOND_NAME>ISSUEONLY</SECOND_NAME>
    <INDIVIDUAL_DOCUMENT>
      <TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>D00002264</NUMBER>
      <ISSUING_COUNTRY>Afghanistan</ISSUING_COUNTRY>
      <DATE_OF_ISSUE>2013-06-11</DATE_OF_ISSUE>
      <NOTE>Expires 2018-06-11</NOTE>
    </INDIVIDUAL_DOCUMENT>
  </INDIVIDUAL>
  <INDIVIDUAL>
    <DATAID>110578</DATAID><FIRST_NAME>UN</FIRST_NAME><SECOND_NAME>BOTHDATES</SECOND_NAME>
    <INDIVIDUAL_DOCUMENT>
      <TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>D0009925</NUMBER>
      <DATE_OF_ISSUE>2022-05-22</DATE_OF_ISSUE>
      <DATE_OF_EXPIRY>2027-05-22</DATE_OF_EXPIRY>
    </INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT>
      <TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>AB850901</NUMBER>
      <DATE_OF_EXPIRY>2026-12-11-04:00</DATE_OF_EXPIRY>
    </INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT>
      <TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>UN-PLAIN</NUMBER>
      <DATE_OF_ISSUE>N/A</DATE_OF_ISSUE>
      <DATE_OF_EXPIRY> </DATE_OF_EXPIRY>
    </INDIVIDUAL_DOCUMENT>
    <INDIVIDUAL_DOCUMENT>
      <TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT>
      <DATE_OF_ISSUE>2020-01-01</DATE_OF_ISSUE>
      <DATE_OF_EXPIRY>2025-01-01</DATE_OF_EXPIRY>
    </INDIVIDUAL_DOCUMENT>
  </INDIVIDUAL>
</INDIVIDUALS></CONSOLIDATED_LIST>`;

describe('document issue and expiration dates (#194)', () => {
  it('OFAC advanced: reads Issue Date and Expiration Date at published precision, with circa, ignoring unknown types', () => {
    const [party] = parseOfac(parseXml(DATES_OFAC_ADVANCED_XML), 'ofac_sdn');
    expect(party?.payload.identifiers).toEqual([
      {
        type: 'Passport',
        value: 'NO33301/862',
        issueDate: '1997-10-17',
        expirationDate: '2005-10-01',
      },
      { type: 'Passport', value: 'M0003264580' },
      { type: 'Passport', value: 'H0100009', issueDate: '2002-05-01' },
      { type: 'Passport', value: 'MONTH-ONLY', issueDate: '1997-07' },
      { type: 'Cedula No.', value: 'YEAR-ONLY', country: 'Iran', issueDate: '1999' },
      {
        type: 'Passport',
        value: 'D10003923',
        country: 'Iran',
        expirationDate: '2023-08-15/2024-08-15',
      },
      {
        type: 'Passport',
        value: 'CIRCA-1',
        issueDate: '1999',
        issueDateCirca: true,
        expirationDate: '2009-05',
        expirationDateCirca: true,
        validity: 'Fraudulent',
        note: 'Approx dates',
      },
    ]);
    expect(Object.keys(party?.payload.identifiers[1] ?? {})).toEqual(['type', 'value']);
  });

  it('OFAC standard: parses issueDate and expirationDate display text, omitting blank placeholders', () => {
    const [party] = parseOfac(parseXml(DATES_OFAC_STANDARD_XML), 'ofac_sdn');
    expect(party?.payload.identifiers).toEqual([
      {
        type: 'Passport',
        value: 'P-EXACT',
        country: 'Iran',
        issueDate: '1984-01-18',
        expirationDate: '2011-07-17',
      },
      {
        type: 'Passport',
        value: 'P-PREC',
        issueDate: '1997-07',
        issueDateCirca: true,
        expirationDate: '2023-08-15/2024-08-15',
      },
      {
        type: 'Passport',
        value: 'P-YEAR',
        issueDate: '1999',
        expirationDate: '2005',
        expirationDateCirca: true,
      },
      { type: 'Passport', value: 'P-RAW', issueDate: 'Spring 2001' },
      { type: 'Passport', value: 'P-PLAIN' },
    ]);
  });

  it('EU: keeps issueDate, validFrom, and validTo distinct, never infers validity, and separates same-number docs by date', () => {
    const records = parseEu(parseXml(DATES_EU_XML));
    expect(byEntryId(records, '537').payload.identifiers).toEqual([
      {
        type: 'National passport',
        value: '347834',
        country: 'KUWAIT',
        expirationDate: '2014-02-21',
        validity: 'knownExpired',
      },
      {
        type: 'National passport',
        value: '456682',
        country: 'LIBYA',
        expirationDate: '1995-09-13',
      },
      { type: 'National passport', value: '203037', country: 'LIBYA' },
    ]);
    expect(byEntryId(records, '7486').payload.identifiers).toEqual([
      {
        type: 'National passport',
        value: '12CP63882.3FRA',
        country: 'FRANCE',
        issueDate: '2012-07-31',
        validFrom: '2022-07-30',
      },
      {
        type: 'National passport',
        value: 'ALL-THREE',
        country: 'FRANCE',
        issueDate: '2015-01-02',
        validFrom: '2015-01-03',
        expirationDate: '2025-01-02',
      },
    ]);
    expect(byEntryId(records, '174984').payload.identifiers).toEqual([
      {
        type: 'Registration Number',
        value: '1027802718437',
        country: 'RUSSIAN FEDERATION',
        issueDate: '2002-09-20',
      },
      {
        type: 'Registration Number',
        value: '1027802718437',
        country: 'RUSSIAN FEDERATION',
        issueDate: '2001-11-01',
      },
    ]);
  });

  it('UN: reads both DATE_OF_ISSUE and DATE_OF_EXPIRY via unDate, never extracting dates from NOTE', () => {
    const records = parseUn(parseXml(DATES_UN_XML));
    expect(byEntryId(records, '690727').payload.identifiers).toEqual([
      {
        type: 'Passport',
        value: 'D00002264',
        country: 'Afghanistan',
        issueDate: '2013-06-11',
        note: 'Expires 2018-06-11',
      },
    ]);
    expect(byEntryId(records, '110578').payload.identifiers).toEqual([
      {
        type: 'Passport',
        value: 'D0009925',
        issueDate: '2022-05-22',
        expirationDate: '2027-05-22',
      },
      { type: 'Passport', value: 'AB850901', expirationDate: '2026-12-11' },
      { type: 'Passport', value: 'UN-PLAIN' },
    ]);
  });

  it.each([
    [
      'OFAC advanced',
      DATES_OFAC_ADVANCED_XML,
      (doc: Record<string, unknown>) => parseOfac(doc, 'ofac_sdn'),
      (chunks: AsyncIterable<string>, state: HarvestState) =>
        streamOfacFromText(chunks, 'ofac_sdn', state),
    ],
    [
      'OFAC standard',
      DATES_OFAC_STANDARD_XML,
      (doc: Record<string, unknown>) => parseOfac(doc, 'ofac_sdn'),
      (chunks: AsyncIterable<string>, state: HarvestState) =>
        streamOfacFromText(chunks, 'ofac_sdn', state),
    ],
    ['EU', DATES_EU_XML, parseEu, streamEuFromText],
    ['UN', DATES_UN_XML, parseUn, streamUnFromText],
  ] as const)(
    '%s: streams the same dated identifiers at every chunk size',
    async (_label, xml, parse, stream) => {
      const oracle = parse(parseXml(xml));
      for (const size of CHUNK_SIZES) {
        const { records } = await streamAll(stream, xml, size);
        expect(records, `chunk size ${size}`).toEqual(oracle);
      }
    },
  );
});
