/**
 * @fileoverview Canada's list of terrorist entities as the Justice Department lays its
 * regulation out, in the smallest file its reader accepts. The items are the
 * publisher's own.
 * @module tests/services/_documents/ca_terror
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

/** One item: its text as the file writes it, its ID, and the day its wording took effect. */
export interface TerrorItem {
  fid: string;
  since: string;
  text: string;
}

/** An item that holds `body` where a published one holds its text. */
export const rawItem = (fid: string, body: string, since = '2018-05-23') =>
  `<Item lims:inforce-start-date="${since}" lims:fid="${fid}" lims:id="9${fid}">${body}</Item>`;

export const itemXml = ({ fid, since, text }: TerrorItem) =>
  rawItem(fid, `<Text>${text}</Text>`, since);

/** The whole regulation, `items` in its list, with the byte-order mark the file opens with. */
export function terrorDocument(items: readonly string[], instrument = 'SOR/2002-284'): string {
  return `\u{feff}<?xml version="1.0" encoding="utf-8"?><Regulation lims:pit-date="2026-11-20" hasPreviousVersion="true" lims:lastAmendedDate="2026-11-20" lims:current-date="2026-11-29" lims:inforce-start-date="2006-03-22" lims:fid="694370" lims:id="694370" regulation-type="SOR" xml:lang="en" xmlns:lims="http://justice.gc.ca/lims"><Identification lims:fid="694371" lims:id="694371"><InstrumentNumber>${instrument}</InstrumentNumber><LongTitle lims:fid="694374" lims:id="694374">Regulations Establishing a List of Entities</LongTitle></Identification><Body lims:fid="694378" lims:id="694378"><Section lims:inforce-start-date="2018-05-23" lims:fid="694380" lims:id="694380"><Label>1</Label><Text>The following list is established for the purposes of Part II.1 of the <XRefExternal reference-type="act" link="C-46">Criminal Code</XRefExternal>.</Text><List lims:fid="694381" lims:id="694381" language-align="no">${items.join('')}</List><HistoricalNote><HistoricalNoteSubItem lims:enacted-date="2026-11-23" lims:fid="1606803">SOR/2026-249, s. 1</HistoricalNoteSubItem></HistoricalNote></Section></Body></Regulation>`;
}

/** An entity with an abbreviation, listed in 2018. */
export const TERROR_GROUP: TerrorItem = {
  fid: '694403',
  since: '2018-05-23',
  text: 'Babbar Khalsa International (BKI) (also known among other names as Babbar Khalsa (BK))',
};

/** A person, whom the file does not mark as one. */
export const TERROR_PERSON: TerrorItem = {
  fid: '1304746',
  since: '2021-06-25',
  text: 'James Mason (also known among other names as James Nolan Mason)',
};

/** Every address the reader requests under the default settings, and what it answers. */
export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.caTerror, terrorDocument([TERROR_GROUP, TERROR_PERSON].map(itemXml))],
]);

/** An entry {@link responses} yields. */
export const entryId = TERROR_PERSON.fid;
