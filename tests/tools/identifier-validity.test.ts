/**
 * @fileoverview The mark OFAC and the EU put on an identifier (`validity`) and the
 * note OFAC, the UK, and the UN print on one (`note`), from the published XML
 * through the stored index to every surface that returns an identifier:
 * `sanctions_get_designation` and its resource, `sanctions_screen_identifier`, and
 * the cross-reference in `sanctions_get_entity` and `sanctions_trace_ownership`.
 * The OFAC party publishes one registration number twice, once as valid and once
 * as fraudulent, which no list does today: the two must never fold into one.
 * @module tests/tools/identifier-validity.test
 */

import type { ErrorContract } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { identifierValueText } from '@/mcp-server/tools/definitions/_shared.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import type { IdentifierType } from '@/services/screening/identifier-matching.js';
import { parseEu, parseOfac, parseUk, parseUn } from '@/services/screening/sanctions-ingest.js';
import type { IdentifierRecord } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';
import { readText } from './_markdown-readback.js';

const LEI = '253400VALIDITY000000';
const NUMBER = '1027700077777';

const OFAC_XML = `<Sanctions>
  <ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <CountryValues><Country ID="11196" ISO2="RU">Russia</Country></CountryValues>
    <IDRegDocTypeValues><IDRegDocType ID="1573">Registration Number</IDRegDocType></IDRegDocTypeValues>
    <PartySubTypeValues><PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType></PartySubTypeValues>
    <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
  </ReferenceValueSets>
  <IDRegDocuments>
    <IDRegDocument ID="1" IDRegDocTypeID="1573" IdentityID="70" IssuedBy-CountryID="11196" ValidityID="1"><IDRegistrationNo>${NUMBER}</IDRegistrationNo></IDRegDocument>
    <IDRegDocument ID="2" IDRegDocTypeID="1573" IdentityID="70" IssuedBy-CountryID="11196" ValidityID="2"><IDRegistrationNo>${NUMBER}</IDRegistrationNo></IDRegDocument>
  </IDRegDocuments>
  <DistinctParties><DistinctParty FixedRef="90001"><Profile ID="90001" PartySubTypeID="3"><Identity ID="70" Primary="true">
    <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>QUARRY POINT HOLDINGS</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
  </Identity></Profile></DistinctParty></DistinctParties>
</Sanctions>`;

const EU_XML = `<export><sanctionEntity designationDetails="" unitedNationId="" logicalId="90002">
  <subjectType code="person" classificationCode="P"/>
  <nameAlias firstName="" lastName="" wholeName="Example Holder" function="" nameLanguage="" strong="true"/>
  <identification knownExpired="true" knownFalse="false" reportedLost="false" revokedByIssuer="true" number="347834" identificationTypeDescription="National passport" countryDescription="KUWAIT"/>
</sanctionEntity></export>`;

const clean: IdentifierRecord = { type: 'Registration Number', value: NUMBER, country: 'Russia' };
const marked: IdentifierRecord = { ...clean, validity: 'Fraudulent' };
const euPassport: IdentifierRecord = {
  type: 'National passport',
  value: '347834',
  country: 'KUWAIT',
  validity: 'knownExpired; revokedByIssuer',
};

const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

type Contract = Awaited<ReturnType<typeof runToolContract>>;

/** A call's structured output beside its `content[]` as a reader sees it. */
const read = <T>(result: Contract): { structured: T; text: string } => {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
  const markdown = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  return { structured: result.structuredContent as T, text: readText(markdown) };
};

describe('identifierValueText', () => {
  const NOTE = 'Expired 25 June 2014.';
  it.each<[string, Omit<IdentifierRecord, 'type'>]>([
    ['BP4199631', { value: 'BP4199631' }],
    ['BP4199631 (Pakistan)', { value: 'BP4199631', country: 'Pakistan' }],
    [`BP4199631 (note: ${NOTE})`, { value: 'BP4199631', note: NOTE }],
    [
      `BP4199631 (Pakistan; note: ${NOTE})`,
      { value: 'BP4199631', country: 'Pakistan', note: NOTE },
    ],
    [
      `BP4199631 (Pakistan; validity: Fraudulent; note: ${NOTE})`,
      { value: 'BP4199631', country: 'Pakistan', validity: 'Fraudulent', note: NOTE },
    ],
    [
      'NO33301/862 (issued 1997-10-17; expires 2005-10-01)',
      { value: 'NO33301/862', issueDate: '1997-10-17', expirationDate: '2005-10-01' },
    ],
    [
      '12CP63882.3FRA (FRANCE; issued 2012-07-31; valid from 2022-07-30)',
      {
        value: '12CP63882.3FRA',
        country: 'FRANCE',
        issueDate: '2012-07-31',
        validFrom: '2022-07-30',
      },
    ],
    [
      `CIRCA-1 (France; issued circa 1999; valid from 2000-01-01; expires circa 2009-05; validity: Fraudulent; note: ${NOTE})`,
      {
        value: 'CIRCA-1',
        country: 'France',
        issueDate: '1999',
        issueDateCirca: true,
        validFrom: '2000-01-01',
        expirationDate: '2009-05',
        expirationDateCirca: true,
        validity: 'Fraudulent',
        note: NOTE,
      },
    ],
  ])('reads %j', (expected, identifier) => {
    expect(identifierValueText(identifier)).toBe(expected);
  });
});

describe('an identifier note, from the published file to every surface', () => {
  const NOTED_LEI = '253400NOTEDPARTY0000';
  const CANCELLED = 'Pakistan. Expired 25 June 2014. Officially cancelled as of 2013.';
  const UNNUMBERED = 'Libyan passport number 347834, expired 21 Feb 2014';
  const LINE_BROKEN = 'issued by the Federal Migration Service\nfor the Republic of Dagestan';

  const UK_XML = `<Designations>
    <Designation>
      <UniqueID>AFG0129</UniqueID>
      <Names><Name><Name6>GILANI</Name6><Name1>Noted</Name1><NameType>Primary Name</NameType></Name></Names>
      <IndividualEntityShip>Individual</IndividualEntityShip>
      <IndividualDetails><Individual>
        <PassportDetails>
          <Passport><PassportNumber>BP4199631</PassportNumber><PassportAdditionalInformation>${CANCELLED}</PassportAdditionalInformation></Passport>
          <Passport><PassportNumber>D0009871</PassportNumber></Passport>
          <Passport><PassportAdditionalInformation>${UNNUMBERED}</PassportAdditionalInformation></Passport>
        </PassportDetails>
        <Positions><Position>Chief of Staff|Deputy Commander</Position></Positions>
      </Individual></IndividualDetails>
    </Designation>
  </Designations>`;

  const UN_XML = `<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
    <DATAID>7200001</DATAID><FIRST_NAME>NOTED</FIRST_NAME><SECOND_NAME>DAGESTANI</SECOND_NAME>
    <TITLE><VALUE>Maulavi</VALUE></TITLE>
    <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>8208555627</NUMBER><NOTE>${LINE_BROKEN}</NOTE></INDIVIDUAL_DOCUMENT>
  </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`;

  const cancelled: IdentifierRecord = { type: 'Passport', value: 'BP4199631', note: CANCELLED };
  const NOTED_XML = OFAC_XML.replaceAll('90001', '90003')
    .replaceAll('"70"', '"71"')
    .replaceAll(NUMBER, '1027700088888')
    .replace('QUARRY POINT HOLDINGS', 'NOTED HARBOUR TRADING')
    .replace('<IDRegistrationNo>', '<Comment>Alternate</Comment><IDRegistrationNo>')
    .replace(
      '<DistinctParty FixedRef="90003">',
      '<DistinctParty FixedRef="90003"><Comment>Member ETA;</Comment>',
    );
  const noted: IdentifierRecord = {
    type: 'Registration Number',
    value: '1027700088888',
    country: 'Russia',
    note: 'Alternate',
  };

  let seeded: SeededService;
  beforeAll(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([
      ...parseUk(parseXml(UK_XML)),
      ...parseUn(parseXml(UN_XML)),
      ...parseOfac(parseXml(NOTED_XML), 'ofac_sdn'),
    ]);
    await seeded.service.ingestLeiEntities([
      {
        lei: NOTED_LEI,
        legalName: 'Unlisted Harbour Trading',
        otherNames: [],
        jurisdiction: 'RU',
        registrationAuthorityEntityId: '1027700088888',
      },
    ]);
  });
  afterAll(async () => {
    await seeded.cleanup();
  });

  type Record_ = {
    features: { type: string; value: string }[];
    identifiers: IdentifierRecord[];
    remarks?: string;
  };
  const designation = async (source: 'ofac_sdn' | 'uk' | 'un', entryId: string) => {
    const tool = read<Record_>(await runToolContract(getDesignationTool, { source, entryId }));
    const resource = (await designationResource.handler(
      designationResource.params?.parse({ source, entryId }) as never,
      ctxFor(designationResource.errors),
    )) as Record_;
    for (const key of ['identifiers', 'features', 'remarks'] as const) {
      expect(resource[key], key).toEqual(tool.structured[key]);
    }
    return tool;
  };
  const screen = async (value: string) =>
    read<{ hits: { matchedIdentifiers: IdentifierRecord[]; sourceEntryId: string }[] }>(
      await runToolContract(screenIdentifierTool, { value }),
    );

  it('is on its own passport in the full record, and a note without a number is a feature', async () => {
    const { structured, text } = await designation('uk', 'AFG0129');
    expect(structured.identifiers).toEqual([cancelled, { type: 'Passport', value: 'D0009871' }]);
    expect(structured.features).toEqual([
      { type: 'Passport', value: UNNUMBERED },
      { type: 'Position', value: 'Chief of Staff|Deputy Commander' },
    ]);
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        `Passport: BP4199631 (note: ${CANCELLED})`,
        'Passport: D0009871',
        `Passport: ${UNNUMBERED}`,
        'Position: Chief of Staff|Deputy Commander',
      ]),
    );
  });

  it('comes back whole from a lookup, line breaks included', async () => {
    const hit = await screen('BP4199631');
    expect(hit.structured.hits.map((each) => each.matchedIdentifiers)).toEqual([[cancelled]]);
    expect(hit.text.split('\n')).toContain(`Passport: BP4199631 (note: ${CANCELLED})`);

    const broken = await screen('8208555627');
    expect(broken.structured.hits[0]?.matchedIdentifiers).toEqual([
      { type: 'Passport', value: '8208555627', note: LINE_BROKEN },
    ]);
    expect(broken.text).toContain(`Passport: 8208555627 (note: ${LINE_BROKEN})`);
    expect((await designation('un', '7200001')).text).toContain(`(note: ${LINE_BROKEN})`);
  });

  it('never makes a number printed only in a note a match', async () => {
    expect((await screen('347834')).structured.hits).toEqual([]);
  });

  it('is on a cross-reference hit too, and an OFAC comment on the party is its remarks', async () => {
    type Hits = { sanctionsHits: { matchedIdentifiers?: IdentifierRecord[] }[] };
    const { note: _note, ...unnoted } = noted;
    const matched = [noted, { ...unnoted, validity: 'Fraudulent' }];
    const line = 'identifier Registration Number: 1027700088888 (Russia; note: Alternate)';

    const entity = read<Hits>(await runToolContract(getEntityTool, { lei: NOTED_LEI }));
    expect(entity.structured.sanctionsHits.map((hit) => hit.matchedIdentifiers)).toEqual([matched]);
    expect(entity.text).toContain(line);
    const trace = read<{ nodes: Hits[] }>(
      await runToolContract(traceOwnershipTool, { lei: NOTED_LEI, screenNodes: true }),
    );
    expect(
      trace.structured.nodes.flatMap((node) =>
        node.sanctionsHits.map((hit) => hit.matchedIdentifiers),
      ),
    ).toEqual([matched]);
    expect(trace.text).toContain(line);

    const record = await designation('ofac_sdn', '90003');
    expect(record.structured.remarks).toBe('Member ETA;');
    expect(record.text).toContain('Remarks: Member ETA;');
  });
});

describe('identifier validity, from the published file to every surface', () => {
  let seeded: SeededService;

  beforeAll(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([
      ...parseOfac(parseXml(OFAC_XML), 'ofac_sdn'),
      ...parseEu(parseXml(EU_XML)),
    ]);
    await seeded.service.ingestLeiEntities([
      {
        lei: LEI,
        legalName: 'Unlisted Quarry Trading',
        otherNames: [],
        jurisdiction: 'RU',
        registrationAuthorityEntityId: NUMBER,
      },
    ]);
  });

  afterAll(async () => {
    await seeded.cleanup();
  });

  it('sanctions_get_designation: a number published both ways is two identifiers, one marked', async () => {
    const { structured, text } = read<{ identifiers: IdentifierRecord[] }>(
      await runToolContract(getDesignationTool, { source: 'ofac_sdn', entryId: '90001' }),
    );
    expect(structured.identifiers).toEqual([clean, marked]);
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        `Registration Number: ${NUMBER} (Russia)`,
        `Registration Number: ${NUMBER} (Russia; validity: Fraudulent)`,
      ]),
    );
  });

  it('sanctions://designation: carries the same identifiers', async () => {
    const payload = (await designationResource.handler(
      designationResource.params?.parse({ source: 'eu', entryId: '90002' }) as never,
      ctxFor(designationResource.errors),
    )) as { identifiers: IdentifierRecord[] };
    expect(payload.identifiers).toEqual([euPassport]);
  });

  it('sanctions_screen_identifier: a marked number still matches, and shows its mark', async () => {
    const screen = async (value: string, type?: IdentifierType) =>
      read<{ hits: { matchedIdentifiers: IdentifierRecord[] }[] }>(
        await runToolContract(screenIdentifierTool, { value, ...(type ? { type } : {}) }),
      );

    const both = await screen(NUMBER);
    expect(both.structured.hits.map((hit) => hit.matchedIdentifiers)).toEqual([[clean, marked]]);
    expect(both.text.split('\n')).toContain(
      `Registration Number: ${NUMBER} (Russia; validity: Fraudulent)`,
    );

    const expired = await screen('347834', 'passport');
    expect(expired.structured.hits.map((hit) => hit.matchedIdentifiers)).toEqual([[euPassport]]);
    expect(expired.text.split('\n')).toContain(
      'National passport: 347834 (KUWAIT; validity: knownExpired; revokedByIssuer)',
    );
  });

  it('the cross-reference keeps both, on sanctions_get_entity and a screened ownership node', async () => {
    type Hits = { sanctionsHits: { matchedIdentifiers?: IdentifierRecord[] }[] };
    const line = `identifier Registration Number: ${NUMBER} (Russia); identifier Registration Number: ${NUMBER} (Russia; validity: Fraudulent)`;

    const entity = read<Hits>(await runToolContract(getEntityTool, { lei: LEI }));
    expect(entity.structured.sanctionsHits.map((hit) => hit.matchedIdentifiers)).toEqual([
      [clean, marked],
    ]);
    expect(entity.text).toContain(line);

    const trace = read<{ nodes: Hits[] }>(
      await runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true }),
    );
    expect(
      trace.structured.nodes.flatMap((node) =>
        node.sanctionsHits.map((hit) => hit.matchedIdentifiers),
      ),
    ).toEqual([[clean, marked]]);
    expect(trace.text).toContain(line);
  });
});

describe('document dates, from the published file to every surface (#194)', () => {
  const DATED_LEI = '253400DATEDSURFACE00';
  const DATED_OFAC_XML = `<Sanctions>
    <ReferenceValueSets>
      <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
      <CountryValues><Country ID="11196" ISO2="RU">Russia</Country></CountryValues>
      <IDRegDocDateTypeValues>
        <IDRegDocDateType ID="1480">Issue Date</IDRegDocDateType>
        <IDRegDocDateType ID="1481">Expiration Date</IDRegDocDateType>
      </IDRegDocDateTypeValues>
      <IDRegDocTypeValues>
        <IDRegDocType ID="1571">Passport</IDRegDocType>
        <IDRegDocType ID="1573">Registration Number</IDRegDocType>
      </IDRegDocTypeValues>
      <PartySubTypeValues><PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType></PartySubTypeValues>
      <ValidityValues><Validity ID="1">Valid</Validity></ValidityValues>
    </ReferenceValueSets>
    <IDRegDocuments>
      <IDRegDocument ID="1" IDRegDocTypeID="1571" IdentityID="80" ValidityID="1">
        <IDRegistrationNo>NO33301/862</IDRegistrationNo>
        <DocumentDate IDRegDocDateTypeID="1480"><DatePeriod CalendarTypeID="1"><Start Approximate="false"><From><Year>1997</Year><Month>10</Month><Day>17</Day></From><To><Year>1997</Year><Month>10</Month><Day>17</Day></To></Start><End Approximate="false"><From><Year>2005</Year><Month>10</Month><Day>1</Day></From><To><Year>2005</Year><Month>10</Month><Day>1</Day></To></End></DatePeriod></DocumentDate>
        <DocumentDate IDRegDocDateTypeID="1481"><DatePeriod CalendarTypeID="1"><Start Approximate="true"><From><Year>2005</Year><Month>10</Month><Day>1</Day></From><To><Year>2005</Year><Month>10</Month><Day>1</Day></To></Start><End Approximate="true"><From><Year>2005</Year><Month>10</Month><Day>1</Day></From><To><Year>2005</Year><Month>10</Month><Day>1</Day></To></End></DatePeriod></DocumentDate>
      </IDRegDocument>
      <IDRegDocument ID="2" IDRegDocTypeID="1571" IdentityID="80" ValidityID="1">
        <IDRegistrationNo>M0003264580</IDRegistrationNo>
      </IDRegDocument>
      <IDRegDocument ID="3" IDRegDocTypeID="1573" IdentityID="80" IssuedBy-CountryID="11196" ValidityID="1">
        <IDRegistrationNo>1027700099999</IDRegistrationNo>
        <DocumentDate IDRegDocDateTypeID="1480"><DatePeriod CalendarTypeID="1"><Start Approximate="false"><From><Year>2002</Year><Month>9</Month><Day>20</Day></From><To><Year>2002</Year><Month>9</Month><Day>20</Day></To></Start><End Approximate="false"><From><Year>2002</Year><Month>9</Month><Day>20</Day></From><To><Year>2002</Year><Month>9</Month><Day>20</Day></To></End></DatePeriod></DocumentDate>
      </IDRegDocument>
    </IDRegDocuments>
    <DistinctParties><DistinctParty FixedRef="78740"><Profile ID="78740" PartySubTypeID="3"><Identity ID="80" Primary="true">
      <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>DATED SURFACE TRADING</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
    </Identity></Profile></DistinctParty></DistinctParties>
  </Sanctions>`;

  const DATED_EU_XML = `<export><sanctionEntity designationDetails="" unitedNationId="" logicalId="74860">
    <subjectType code="person" classificationCode="P"/>
    <nameAlias firstName="" lastName="" wholeName="Dated Eu Person" function="" nameLanguage="" strong="true"/>
    <identification knownExpired="false" knownFalse="false" reportedLost="false" revokedByIssuer="false" issueDate="2012-07-31" validFrom="2022-07-30" validTo="2020-01-01" number="12CP63882.3FRA" identificationTypeDescription="National passport" countryDescription="FRANCE"/>
  </sanctionEntity></export>`;

  const DATED_UN_XML = `<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
    <DATAID>1105780</DATAID><FIRST_NAME>DATED</FIRST_NAME><SECOND_NAME>UN</SECOND_NAME>
    <INDIVIDUAL_DOCUMENT><TYPE_OF_DOCUMENT>Passport</TYPE_OF_DOCUMENT><NUMBER>D0009925</NUMBER><DATE_OF_ISSUE>2022-05-22</DATE_OF_ISSUE><DATE_OF_EXPIRY>2027-05-22</DATE_OF_EXPIRY></INDIVIDUAL_DOCUMENT>
  </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`;

  const datedPassport: IdentifierRecord = {
    type: 'Passport',
    value: 'NO33301/862',
    issueDate: '1997-10-17/2005-10-01',
    expirationDate: '2005-10-01',
    expirationDateCirca: true,
  };
  const plainPassport: IdentifierRecord = { type: 'Passport', value: 'M0003264580' };
  const datedReg: IdentifierRecord = {
    type: 'Registration Number',
    value: '1027700099999',
    country: 'Russia',
    issueDate: '2002-09-20',
  };
  const euDoc: IdentifierRecord = {
    type: 'National passport',
    value: '12CP63882.3FRA',
    country: 'FRANCE',
    issueDate: '2012-07-31',
    validFrom: '2022-07-30',
    expirationDate: '2020-01-01',
  };
  const unDoc: IdentifierRecord = {
    type: 'Passport',
    value: 'D0009925',
    issueDate: '2022-05-22',
    expirationDate: '2027-05-22',
  };

  let seeded: SeededService;
  beforeAll(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([
      ...parseOfac(parseXml(DATED_OFAC_XML), 'ofac_sdn'),
      ...parseEu(parseXml(DATED_EU_XML)),
      ...parseUn(parseXml(DATED_UN_XML)),
    ]);
    await seeded.service.ingestLeiEntities([
      {
        lei: DATED_LEI,
        legalName: 'Unlisted Dated Entity',
        otherNames: [],
        jurisdiction: 'RU',
        registrationAuthorityEntityId: '1027700099999',
      },
    ]);
  });
  afterAll(async () => {
    await seeded.cleanup();
  });

  it('reaches get_designation, designation resource, screen_identifier, list_designations, get_entity, and trace_ownership on both surfaces', async () => {
    const desig = read<{ identifiers: IdentifierRecord[] }>(
      await runToolContract(getDesignationTool, { source: 'ofac_sdn', entryId: '78740' }),
    );
    expect(desig.structured.identifiers).toEqual([datedPassport, plainPassport, datedReg]);
    expect(desig.text.split('\n')).toEqual(
      expect.arrayContaining([
        'Passport: NO33301/862 (issued 1997-10-17/2005-10-01; expires circa 2005-10-01)',
        'Passport: M0003264580',
        'Registration Number: 1027700099999 (Russia; issued 2002-09-20)',
      ]),
    );

    const resource = (await designationResource.handler(
      designationResource.params?.parse({ source: 'eu', entryId: '74860' }) as never,
      ctxFor(designationResource.errors),
    )) as { identifiers: IdentifierRecord[] };
    expect(resource.identifiers).toEqual([euDoc]);

    const screenUn = read<{ hits: { matchedIdentifiers: IdentifierRecord[] }[] }>(
      await runToolContract(screenIdentifierTool, { value: 'D0009925', type: 'passport' }),
    );
    expect(screenUn.structured.hits.map((h) => h.matchedIdentifiers)).toEqual([[unDoc]]);
    expect(screenUn.text).toContain('Passport: D0009925 (issued 2022-05-22; expires 2027-05-22)');

    const screenEu = read<{ hits: { matchedIdentifiers: IdentifierRecord[] }[] }>(
      await runToolContract(screenIdentifierTool, { value: '12CP63882.3FRA', type: 'passport' }),
    );
    expect(screenEu.structured.hits.map((h) => h.matchedIdentifiers)).toEqual([[euDoc]]);
    expect(screenEu.text).toContain(
      'National passport: 12CP63882.3FRA (FRANCE; issued 2012-07-31; valid from 2022-07-30; expires 2020-01-01)',
    );

    const listed = read<{
      designations: { matchingIdentifiers?: IdentifierRecord[]; sourceEntryId: string }[];
    }>(
      await runToolContract(listDesignationsTool, {
        sources: ['un'],
        identifierType: 'passport',
        includeIdentifiers: true,
      }),
    );
    const unRow = listed.structured.designations.find((d) => d.sourceEntryId === '1105780');
    expect(unRow?.matchingIdentifiers).toEqual([unDoc]);
    expect(listed.text).toContain('Passport: D0009925 (issued 2022-05-22; expires 2027-05-22)');

    type Hits = { sanctionsHits: { matchedIdentifiers?: IdentifierRecord[] }[] };
    const line = 'identifier Registration Number: 1027700099999 (Russia; issued 2002-09-20)';
    const entity = read<Hits>(await runToolContract(getEntityTool, { lei: DATED_LEI }));
    expect(entity.structured.sanctionsHits.map((h) => h.matchedIdentifiers)).toEqual([[datedReg]]);
    expect(entity.text).toContain(line);

    const trace = read<{ nodes: Hits[] }>(
      await runToolContract(traceOwnershipTool, { lei: DATED_LEI, screenNodes: true }),
    );
    expect(
      trace.structured.nodes.flatMap((n) => n.sanctionsHits.map((h) => h.matchedIdentifiers)),
    ).toEqual([[datedReg]]);
    expect(trace.text).toContain(line);
  });
});
