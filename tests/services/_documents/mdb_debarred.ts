/**
 * @fileoverview The development banks' debarments as the IDB's data service answers,
 * in the smallest answer its reader accepts.
 * @module tests/services/_documents/mdb_debarred
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

/** A World Bank debarment that the IDB enforces, every column as published. */
export const MDB_ROW = {
  _id: 100356,
  Title: 'Idmon Engineering and Construction Company Limited',
  Entity: 'Firm',
  Nationality: 'Nigeria',
  Country: ' Nigeria',
  From: '2026-10-30 00:00:00.000000000',
  To: '2030-10-19 00:00:00',
  'Prohibited Practice': ' Fraud',
  Source: 'WBG cross debarment',
  'Tipo de sancion del BID': 'Debarment w/ conditional release',
  'IDB Sanction Source': '',
  'Other Name': '',
};

/** One row of the dataset. */
export type MdbRow = typeof MDB_ROW;

/** The whole answer for `records`. `limit` is the most rows it could have held. */
export function mdbDocument(records: readonly object[], limit = 32_000): string {
  return JSON.stringify({
    help: 'https://data.iadb.org/api/3/action/help_show?name=datastore_search',
    success: true,
    result: { include_total: true, limit, records, total: records.length },
  });
}

/** Every address the reader requests under the default settings, and what it answers. */
export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.mdbDebarred, mdbDocument([MDB_ROW])],
]);

/** An entry {@link responses} yields. */
export const entryId = 'wbg-2026-10-30-idmon-engineering-and-construction-company-limited';
