/**
 * @fileoverview The mark OFAC and the EU put on an identifier (`validity`), from
 * the published XML through the stored index to every surface that returns an
 * identifier: `sanctions_get_designation` and its resource,
 * `sanctions_screen_identifier`, and the cross-reference in
 * `sanctions_get_entity` and `sanctions_trace_ownership`. The OFAC party
 * publishes one registration number twice, once as valid and once as fraudulent,
 * which no list does today: the two must never fold into one.
 * @module tests/tools/identifier-validity.test
 */

import type { ErrorContract } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import type { IdentifierType } from '@/services/screening/identifier-matching.js';
import { parseEu, parseOfac } from '@/services/screening/sanctions-ingest.js';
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
