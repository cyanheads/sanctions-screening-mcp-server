/**
 * @fileoverview Reading OFAC's change files: which markup is a removal and which is
 * an edit to an entry that stays listed, what a removed entry keeps, and which files
 * are refused whole.
 * @module tests/services/ofac-change-files.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { changeFileUrl, readChangeFile } from '@/services/screening/ofac-change-files.js';
import {
  changeFileXml,
  inChunks,
  PROGRAM_DROPPED,
  removedEntity,
  TORNADO_CASH,
} from './_change-files.js';

const read = (xml: string, publicationId = 632, chunk?: number) =>
  readChangeFile(inChunks(xml, chunk), publicationId);

/** The one removal a file of `entity` alone gives. */
async function removalOf(entity: string) {
  const { removals } = await read(changeFileXml('2025-06-30', entity));
  expect(removals).toHaveLength(1);
  return removals[0];
}

/** Publication 700, 30 June 2025, cut to what the entry identifies itself by. */
const AIRCRAFT = `<entity id="15613" action="remove">
  <generalInfo><identityId>7357</identityId><entityType refId="91120">Aircraft</entityType></generalInfo>
  <sanctionsLists><sanctionsList id="12612" refId="1550" datePublished="2013-05-16">SDN List</sanctionsList></sanctionsLists>
  <sanctionsPrograms><sanctionsProgram id="16481" refId="91167">IFSR</sanctionsProgram><sanctionsProgram id="16482" refId="91166">IRGC</sanctionsProgram></sanctionsPrograms>
  <names><name id="23209"><isPrimary>true</isPrimary><isLowQuality>false</isLowQuality><translations><translation id="16496"><isPrimary>true</isPrimary><script refId="20122">Latin</script><formattedLastName>YK-ANH</formattedLastName><formattedFullName>YK-ANH</formattedFullName></translation></translations></name></names>
  <features>
    <feature id="12824"><type featureTypeId="44">Aircraft Construction Number (also called L/N or S/N or F/N)</type><versionId>9678</versionId><value>11406</value></feature>
    <feature id="12823"><type featureTypeId="45">Aircraft Manufacture Date</type><versionId>9677</versionId><value>1981</value></feature>
    <feature id="12822"><type featureTypeId="50">Aircraft Manufacturer’s Serial Number (MSN)</type><versionId>9676</versionId><value>17311406</value></feature>
    <feature id="12821"><type featureTypeId="47">Aircraft Model</type><versionId>9675</versionId><value>An-26B</value></feature>
  </features>
  <relationships><relationship id="494"><type refId="15003">Owned or Controlled By</type><relatedEntity entityId="13440">SYRIAN ARAB AIRLINES</relatedEntity></relationship></relationships>
</entity>`;

/** Publication 700: the file edits the entry's program and removes the entry at once. */
const FOURTH_DIVISION = `<entity id="29066" action="remove">
  <generalInfo><identityId>20750</identityId><entityType refId="601">Entity</entityType></generalInfo>
  <sanctionsLists><sanctionsList id="29683" refId="1550" datePublished="2020-06-17">SDN List</sanctionsList></sanctionsLists>
  <sanctionsPrograms><sanctionsProgram id="31481" refId="91895" action="update" oldValue="SYRIA-EO13894">PAARSSR-EO13894</sanctionsProgram></sanctionsPrograms>
  <names><name id="45691"><isPrimary>true</isPrimary><isLowQuality>false</isLowQuality><translations>
    <translation id="39678"><isPrimary>true</isPrimary><script refId="20122">Latin</script><formattedFullName>FOURTH DIVISION OF THE SYRIAN ARAB ARMY</formattedFullName></translation>
    <translation id="39757"><isPrimary>false</isPrimary><script refId="20100">Arabic</script><formattedFullName>الفرقة الرابعة في الجيش العربي السوري</formattedFullName></translation>
  </translations></name></names>
</entity>`;

/** Publication 917, 17 July 2026: the entry moves from the SDN List to two non-SDN lists. */
const MOVED_BETWEEN_LISTS = `<entity id="29242">
  <sanctionsLists>
    <sanctionsList id="60822" refId="91512" datePublished="2026-07-17" action="add">Consolidated List</sanctionsList>
    <sanctionsList id="60823" refId="91868" datePublished="2026-07-17" action="add">Non-SDN Menu-Based Sanctions List</sanctionsList>
    <sanctionsList id="29880" refId="1550" datePublished="2020-08-07" action="remove">SDN List</sanctionsList>
  </sanctionsLists>
  <sanctionsPrograms><sanctionsProgram id="63674" refId="92889" action="add">HKAA</sanctionsProgram><sanctionsProgram id="31675" refId="91988" action="remove">HK-EO13936</sanctionsProgram></sanctionsPrograms>
</entity>`;

describe('readChangeFile: what counts as a removal', () => {
  it.each([[undefined], [7]])('reads an entry removed whole (chunks of %s)', async (chunk) => {
    const file = await read(changeFileXml('2025-03-21', TORNADO_CASH, PROGRAM_DROPPED), 632, chunk);
    expect(file).toEqual({
      publicationId: 632,
      publishedDate: '2025-03-21',
      rejected: 0,
      removedFromOneList: 0,
      removals: [
        {
          id: 'ofac_sdn:39796',
          source: 'ofac_sdn',
          sourceEntryId: '39796',
          entityType: 'organization',
          primaryName: 'TORNADO CASH',
          aliases: [],
          program: 'CYBER2, DPRK3',
          designationDate: '2022-11-08',
          removalDate: '2025-03-21',
          identifiers: [
            {
              type: 'Digital Currency Address - ETH',
              value: '0x12D66f87A04A9E220743712cE6d9bB1B5616B8Fc',
            },
            {
              type: 'Digital Currency Address - ETH',
              value: '0x47CE0C6eD5B0Ce3d3A51fdb1C52DC66a7c3c2936',
            },
            { type: 'Website', value: 'tornado.cash' },
          ],
        },
      ],
    });
  });

  it('counts an entry that moves between OFAC lists once, and stores nothing of it', async () => {
    const file = await read(changeFileXml('2026-07-17', MOVED_BETWEEN_LISTS), 917);
    expect(file).toMatchObject({ removals: [], removedFromOneList: 1, rejected: 0 });
  });

  it.each([
    ['a program', PROGRAM_DROPPED],
    [
      'a name',
      '<entity id="7"><names><name id="1" action="remove"><isPrimary>false</isPrimary><translations><translation id="1"><formattedFullName>OLD ALIAS</formattedFullName></translation></translations></name></names></entity>',
    ],
    [
      'an address',
      '<entity id="7"><addresses><address id="1" action="remove" /></addresses></entity>',
    ],
    [
      'a feature',
      '<entity id="7"><features><feature id="1" action="remove"><type featureTypeId="14">Website</type><value>example.test</value></feature></features></entity>',
    ],
    ['nothing: it is new', TORNADO_CASH.replace('action="remove"', 'action="add"')],
  ])('reads no removal from an entry that loses %s', async (_what, entity) => {
    const file = await read(changeFileXml('2025-03-21', entity));
    expect(file).toMatchObject({ removals: [], removedFromOneList: 0, rejected: 0 });
  });
});

describe('readChangeFile: what a removed entry keeps', () => {
  it('puts an entry on non-SDN lists under ofac_consolidated, dated from the earliest', async () => {
    const removal = await removalOf(
      removedEntity({
        id: '9639',
        name: 'QUILLMARSH COUNCIL',
        lists: [
          { label: 'Consolidated List', date: '2014-10-10' },
          { label: 'Non-SDN Palestinian Legislative Council List', date: '2006-04-12' },
        ],
      }),
    );
    expect(removal).toMatchObject({
      id: 'ofac_consolidated:9639',
      source: 'ofac_consolidated',
      designationDate: '2006-04-12',
    });
  });

  it('gives an entry on the SDN List and another list a record for each, dated from its own lists', async () => {
    const { removals } = await read(
      changeFileXml(
        '2025-06-30',
        removedEntity({
          id: '18715',
          name: 'QUILLMARSH BANK',
          lists: [
            { label: 'Consolidated List', date: '2014-10-10' },
            { label: 'SDN List', date: '2022-04-06' },
            { label: 'Sectoral Sanctions Identifications List', date: '2014-09-12' },
          ],
        }),
      ),
    );
    expect(removals.map(({ id, designationDate }) => [id, designationDate])).toEqual([
      ['ofac_sdn:18715', '2022-04-06'],
      ['ofac_consolidated:18715', '2014-09-12'],
    ]);
  });

  it('reads the program the entry had, not the one the same file gave it', async () => {
    expect(await removalOf(FOURTH_DIVISION)).toMatchObject({
      program: 'SYRIA-EO13894',
      primaryName: 'FOURTH DIVISION OF THE SYRIAN ARAB ARMY',
      aliases: [{ name: 'الفرقة الرابعة في الجيش العربي السوري', nameType: 'primary' }],
    });
  });

  it('leaves out what the same file added, and reads an edited value and list date as they were', async () => {
    const removal = await removalOf(`<entity id="7" action="remove">
      <generalInfo><entityType refId="1" action="update" oldValue="Vessel">Entity</entityType></generalInfo>
      <sanctionsLists>
        <sanctionsList id="1" datePublished="2021-05-05" oldDatePublished="2019-02-02" action="update" oldValue="SDN List">SDN List</sanctionsList>
        <sanctionsList id="2" datePublished="2001-01-01" action="add">Consolidated List</sanctionsList>
      </sanctionsLists>
      <sanctionsPrograms><sanctionsProgram id="1" action="add">NEW</sanctionsProgram><sanctionsProgram id="2" action="remove">OLD</sanctionsProgram></sanctionsPrograms>
      <names>
        <name id="1" action="add"><isPrimary>false</isPrimary><translations><translation id="1"><isPrimary>true</isPrimary><formattedFullName>ADDED ALIAS</formattedFullName></translation></translations></name>
        <name id="2"><isPrimary>true</isPrimary><translations>
          <translation id="2" action="add"><isPrimary>false</isPrimary><formattedFullName>ADDED SPELLING</formattedFullName></translation>
          <translation id="3"><isPrimary>true</isPrimary><formattedFullName action="update" oldValue="QUILL &amp; MARSH">QUILLMARSH</formattedFullName></translation>
        </translations></name>
      </names>
      <features>
        <feature id="1" action="add"><type>Website</type><value>added.test</value></feature>
        <feature id="2"><type>Website</type><value action="update" oldValue="was.test">now.test</value></feature>
      </features>
    </entity>`);
    expect(removal).toEqual({
      id: 'ofac_sdn:7',
      source: 'ofac_sdn',
      sourceEntryId: '7',
      entityType: 'vessel',
      primaryName: 'QUILL & MARSH',
      aliases: [],
      program: 'OLD',
      designationDate: '2019-02-02',
      removalDate: '2025-06-30',
      identifiers: [{ type: 'Website', value: 'was.test' }],
    });
  });

  it('keeps an aircraft serial number, whose label the change files print with a curly apostrophe', async () => {
    const removal = await removalOf(AIRCRAFT);
    expect(removal?.entityType).toBe('aircraft');
    expect(removal?.identifiers).toEqual([
      { type: 'Aircraft Construction Number (also called L/N or S/N or F/N)', value: '11406' },
      { type: 'Aircraft Manufacturer’s Serial Number (MSN)', value: '17311406' },
    ]);
  });

  it('types each name, and takes the primary one wherever it stands', async () => {
    const entity = removedEntity({
      id: '7',
      name: 'MARSH, Quill',
      type: 'Individual',
      aliases: [
        { name: 'MARSH, Q.', low: true },
        { name: 'QUILL MARSH OLD', label: 'F.K.A.' },
        { name: 'MARSHE, Quill' },
      ],
    });
    const [primary = ''] = /<name id="1"><isPrimary>true.*?<\/name>/.exec(entity) ?? [];
    const last = entity.replace(primary, '').replace('</names>', `${primary}</names>`);
    for (const markup of [entity, last]) {
      expect(await removalOf(markup)).toMatchObject({
        entityType: 'person',
        primaryName: 'MARSH, Quill',
        aliases: [
          { name: 'MARSH, Q.', nameType: 'low-quality-aka' },
          { name: 'QUILL MARSH OLD', nameType: 'fka' },
          { name: 'MARSHE, Quill', nameType: 'aka' },
        ],
      });
    }
  });

  it('marks a document OFAC calls not valid, drops placeholders, and lists a repeated number once', async () => {
    const removal = await removalOf(
      removedEntity({
        id: '7',
        name: 'MARSH, Quill',
        documents: [
          { type: 'Passport', number: 'QM000001', country: 'Testland', valid: false },
          { type: 'Passport', number: 'QM000001', country: 'Testland', valid: false },
          { type: 'Cedula No.', number: 'Unknown' },
          { type: 'National ID No.', number: 'QM-2', country: 'N/A' },
        ],
      }),
    );
    expect(removal?.identifiers).toEqual([
      { type: 'Passport', value: 'QM000001', country: 'Testland', validity: 'Not valid' },
      { type: 'National ID No.', value: 'QM-2' },
    ]);
  });

  it('keeps no address, birth date, nationality, or other descriptive feature', async () => {
    const removal = await removalOf(
      removedEntity({
        id: '7',
        name: 'MARSH, Quill',
        type: 'Individual',
        addressCity: 'Marshtown',
        features: [
          { type: 'Birthdate', value: '30 Mar 1977' },
          { type: 'Place of Birth', value: 'Fenwick' },
          { type: 'Nationality Country', value: 'Nowhereland' },
          { type: 'Gender', value: 'Female' },
        ],
      }),
    );
    expect(removal?.identifiers).toEqual([]);
    expect(JSON.stringify(removal)).not.toMatch(/Marshtown|1977|Fenwick|Nowhereland|Female/);
  });

  it('leaves the program, date, and type out when the file gives none', async () => {
    const removal = await removalOf(
      removedEntity({
        id: '7',
        name: 'QUILLMARSH',
        programs: [],
        lists: [{ label: 'SDN List' }],
        type: 'Submarine',
      }),
    );
    expect(removal).not.toHaveProperty('program');
    expect(removal).not.toHaveProperty('designationDate');
    expect(removal?.entityType).toBe('unknown');
  });
});

describe('readChangeFile: records and files it refuses', () => {
  it.each([
    ['no ID', removedEntity({ id: '', name: 'QUILLMARSH' })],
    ['no name', removedEntity({ id: '7' })],
    ['a name that did not decode', removedEntity({ id: '7', name: 'QUILL\uFFFDMARSH' })],
    ['no list', removedEntity({ id: '7', name: 'QUILLMARSH', lists: [] })],
  ])('counts a removed entry with %s as rejected and reads the rest', async (_what, entity) => {
    const file = await read(changeFileXml('2025-03-21', entity, TORNADO_CASH));
    expect(file.rejected).toBe(1);
    expect(file.removals.map(({ id }) => id)).toEqual(['ofac_sdn:39796']);
  });

  const complete = changeFileXml('2025-03-21', TORNADO_CASH, PROGRAM_DROPPED);
  it.each([
    ['is cut inside a record', complete.slice(0, complete.indexOf('<features>')), 'truncated'],
    [
      'is cut between records',
      complete.slice(0, complete.indexOf('<entity id="44718"')),
      'truncated',
    ],
    ['is empty', '', 'ended before its XML root element opened'],
    [
      'carries no date',
      complete.replace(/<datePublished>.*<\/datePublished>/, ''),
      'OFAC change file 632 carries no publication date.',
    ],
    [
      'carries a date that does not exist',
      complete.replace('2025-03-21T', '2025-02-30T'),
      'OFAC change file 632 carries no publication date.',
    ],
    [
      'is another document',
      '<Error><Code>AccessDenied</Code></Error>',
      'OFAC change file 632 carries no publication date.',
    ],
    ['holds no entity', changeFileXml('2025-03-21'), 'OFAC change file 632 holds no entity.'],
  ])('fails a file that %s', async (_what, xml, message) => {
    await expect(read(xml)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining(message),
    });
  });
});

describe('changeFileUrl', () => {
  it.each(['https://archive.test/changes', 'https://archive.test/changes/'])(
    'adds the publication ID to %s',
    (archive) => {
      expect(changeFileUrl(archive, 632)).toBe('https://archive.test/changes/632');
    },
  );
});
