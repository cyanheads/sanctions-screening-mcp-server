/**
 * @fileoverview OFAC change files for tests, and a local stand-in for the archive
 * that publishes them. The excerpts are cut from published files, values as
 * published. {@link removedEntity} writes an invented record in the same markup: a
 * person OFAC has removed is not reproduced here with their documents.
 * @module tests/services/_change-files
 */

import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readChangeFile } from '@/services/screening/ofac-change-files.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';

/** A change file dated `date` (`YYYY-MM-DD`), holding `entities` in order. */
export function changeFileXml(date: string, ...entities: string[]): string {
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<sanctionsData xmlns="https://www.treasury.gov/ofac/DeltaFile/1.0">
  <publicationInfo>
    <datePublished>${date}T00:00:00-04:00</datePublished>
    <publicationType>Standard Action</publicationType>
  </publicationInfo>
  <referenceValues />
  <featureTypes />
  <entities>${entities.join('\n')}</entities>
</sanctionsData>`;
}

/** Publication 632, 21 March 2025: the removal of Tornado Cash, cut to two of its wallets and its website. */
export const TORNADO_CASH = `<entity id="39796" action="remove">
  <generalInfo><identityId>31420</identityId><entityType refId="601">Entity</entityType></generalInfo>
  <sanctionsLists><sanctionsList id="42253" refId="1550" datePublished="2022-11-08">SDN List</sanctionsList></sanctionsLists>
  <sanctionsPrograms>
    <sanctionsProgram id="42940" refId="91741">CYBER2</sanctionsProgram>
    <sanctionsProgram id="42941" refId="91735">DPRK3</sanctionsProgram>
  </sanctionsPrograms>
  <legalAuthorities><legalAuthority id="29495" refId="91711">Executive Order 13694 (Cyber)</legalAuthority></legalAuthorities>
  <names><name id="62006">
    <isPrimary>true</isPrimary><isLowQuality>false</isLowQuality>
    <translations><translation id="58695">
      <isPrimary>true</isPrimary><script refId="20122">Latin</script>
      <formattedLastName>TORNADO CASH</formattedLastName><formattedFullName>TORNADO CASH</formattedFullName>
    </translation></translations>
  </name></names>
  <addresses><address id="59323" /></addresses>
  <features>
    <feature id="56268"><type featureTypeId="345">Digital Currency Address - ETH</type><versionId>53947</versionId><value>0x12D66f87A04A9E220743712cE6d9bB1B5616B8Fc</value><isPrimary>true</isPrimary></feature>
    <feature id="56269"><type featureTypeId="345">Digital Currency Address - ETH</type><versionId>53948</versionId><value>0x47CE0C6eD5B0Ce3d3A51fdb1C52DC66a7c3c2936</value><isPrimary>false</isPrimary></feature>
    <feature id="56394"><type featureTypeId="646">Organization Established Date</type><versionId>54073</versionId><value>2019</value><isPrimary>true</isPrimary></feature>
    <feature id="56267"><type featureTypeId="14">Website</type><versionId>53946</versionId><value>tornado.cash</value><isPrimary>true</isPrimary></feature>
  </features>
</entity>`;

/** The same publication: an entry that lost one program and one legal authority, and is still listed. */
export const PROGRAM_DROPPED = `<entity id="44718">
  <sanctionsPrograms><sanctionsProgram id="47962" refId="91741" action="remove">CYBER2</sanctionsProgram></sanctionsPrograms>
  <legalAuthorities><legalAuthority id="34518" refId="91742" action="remove">Executive Order 13757 (Cyber)</legalAuthority></legalAuthorities>
</entity>`;

/** What {@link removedEntity} writes. */
export interface InventedEntity {
  addressCity?: string;
  aliases?: { label?: string; low?: boolean; name: string }[];
  documents?: { country?: string; number: string; type: string; valid?: boolean }[];
  features?: { type: string; value: string }[];
  id: string;
  /** Each list the entry was on, with the date OFAC put it there. */
  lists?: { date?: string; label: string }[];
  name?: string;
  programs?: string[];
  type?: string;
}

/** An invented entry removed whole, in the markup of a change file. */
export function removedEntity(entity: InventedEntity): string {
  const {
    addressCity,
    aliases = [],
    documents = [],
    features = [],
    id,
    lists = [{ label: 'SDN List', date: '2020-01-15' }],
    name,
    programs = ['TEST-PROGRAM'],
    type = 'Entity',
  } = entity;
  const nameXml = (full: string, primary: boolean, label?: string, low = false) =>
    `<name id="1"><isPrimary>${primary}</isPrimary>${label ? `<aliasType refId="1400">${label}</aliasType>` : ''}<isLowQuality>${low}</isLowQuality><translations><translation id="1"><isPrimary>true</isPrimary><script refId="20122">Latin</script><formattedFullName>${full}</formattedFullName></translation></translations></name>`;
  return `<entity id="${id}" action="remove">
  <generalInfo><entityType refId="600">${type}</entityType></generalInfo>
  <sanctionsLists>${lists.map(({ date, label }) => `<sanctionsList id="1" refId="1550"${date ? ` datePublished="${date}"` : ''}>${label}</sanctionsList>`).join('')}</sanctionsLists>
  <sanctionsPrograms>${programs.map((program) => `<sanctionsProgram id="1" refId="1">${program}</sanctionsProgram>`).join('')}</sanctionsPrograms>
  <names>${name ? nameXml(name, true) : ''}${aliases.map((alias) => nameXml(alias.name, false, alias.label ?? 'A.K.A.', alias.low)).join('')}</names>
  <addresses>${addressCity ? `<address id="1"><country refId="1">Testland</country><translations><translation id="1"><isPrimary>true</isPrimary><addressParts><addressPart id="1"><type refId="1454">CITY</type><value>${addressCity}</value></addressPart></addressParts></translation></translations></address>` : ''}</addresses>
  <features>${features.map((feature) => `<feature id="1"><type featureTypeId="1">${feature.type}</type><versionId>1</versionId><value>${feature.value}</value></feature>`).join('')}</features>
  <identityDocuments>${documents.map((document) => `<identityDocument id="1"><type refId="1571">${document.type}</type><documentNumber>${document.number}</documentNumber><isValid>${document.valid ?? true}</isValid>${document.country ? `<issuingCountry refId="1">${document.country}</issuingCountry>` : ''}</identityDocument>`).join('')}</identityDocuments>
</entity>`;
}

/** `text` as a stream of `size`-character chunks. */
export async function* inChunks(text: string, size = 4096): AsyncGenerator<string> {
  for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size);
}

/**
 * Store a change file dated `date` in `service`'s mirror, read as the load reads it,
 * the archive's listing last read at `listedAt`.
 */
export async function storeRemovals(
  service: ScreeningService,
  publicationId: number,
  date: string,
  entities: readonly string[],
  listedAt = new Date().toISOString(),
): Promise<void> {
  const file = await readChangeFile(inChunks(changeFileXml(date, ...entities)), publicationId);
  await service.recordChangePublications(
    [{ publicationId, uploadedAt: `${date}T10:00:00` }],
    listedAt,
  );
  await service.ingestChangeFile(file);
}

/** One publication the stand-in lists: its upload time, and its file or how it answers instead. */
export interface ArchivedFile {
  body: string | ((res: ServerResponse) => void);
  uploadedAt: string;
}

/** A running stand-in for OFAC's change archive. */
export interface ChangeArchive {
  close(): Promise<void>;
  /** The publications it lists, by ID; change it between runs. */
  files: Map<number, ArchivedFile>;
  /** When set, answers every history request in place of the listing. */
  history: ((res: ServerResponse) => void) | undefined;
  /** The paths requested below the archive's address, in order. */
  requested: string[];
  url: string;
}

/**
 * Start a stand-in for the archive: `/history/{year}` lists the publications
 * uploaded in that year, newest first, and `/{id}` redirects to the file, as OFAC's
 * does. A request for anything else answers 404.
 */
export async function startChangeArchive(
  files: Record<number, ArchivedFile> = {},
): Promise<ChangeArchive> {
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const stored = /^\/stored\/(\d+)$/.exec(path);
    if (stored) {
      const body = archive.files.get(Number(stored[1]))?.body;
      if (typeof body === 'function') body(res);
      else res.writeHead(200, { 'content-type': 'text/xml' }).end(body);
      return;
    }
    const below = path.replace(/^\/changes\//, '');
    archive.requested.push(below);
    const year = /^history\/(\d{4})$/.exec(below)?.[1];
    if (year) {
      if (archive.history) {
        archive.history(res);
        return;
      }
      const listed = [...archive.files]
        .filter(([, file]) => file.uploadedAt.startsWith(year))
        .sort(([a], [b]) => b - a)
        .map(([publicationID, file]) => ({ publicationID, datePublished: file.uploadedAt }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listed));
      return;
    }
    if (archive.files.has(Number(below))) {
      res.writeHead(302, { location: `/stored/${below}` }).end();
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const archive: ChangeArchive = {
    files: new Map(Object.entries(files).map(([id, file]) => [Number(id), file])),
    history: undefined,
    requested: [],
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/changes`,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  return archive;
}

/**
 * The archive as fixed documents by path below a stand-in's base, for a server that
 * serves whole bodies: one publication, uploaded in 2023, and an empty listing for
 * every later year.
 */
export function archiveBodies(publicationId: number, xml: string): Record<string, string> {
  const listed = [{ publicationID: publicationId, datePublished: '2023-10-04T11:16:46.90935' }];
  const years = Array.from({ length: new Date().getUTCFullYear() - 2022 }, (_, at) => 2023 + at);
  return {
    [`/changes/${publicationId}`]: xml,
    ...Object.fromEntries(
      years.map((year) => [
        `/changes/history/${year}`,
        JSON.stringify(year === 2023 ? listed : []),
      ]),
    ),
  };
}
