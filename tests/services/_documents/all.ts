/**
 * @fileoverview The seven lists read as one small document each, for a test that
 * harvests every list: what their addresses answer, and what each then stores. A
 * test that runs the server in a process of its own serves them from a stand-in.
 * @module tests/services/_documents/all
 */

import type { ServerResponse } from 'node:http';
import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';
import type { SourceCode } from '@/services/screening/types.js';
import { responses as ca } from './ca.js';
import { responses as caTerror } from './ca_terror.js';
import { responses as uflpa } from './dhs_uflpa.js';
import { responses as dod1260h } from './dod_1260h.js';
import { responses as eu833 } from './eu_833.js';
import { responses as fincen } from './fincen_sm.js';
import { responses as mdb } from './mdb_debarred.js';

/** Every address the seven lists request under the default settings, and what it answers. */
export const DOCUMENT_BODIES: ReadonlyMap<string, string> = new Map([
  ...eu833,
  ...ca,
  ...caTerror,
  ...uflpa,
  ...dod1260h,
  ...fincen,
  ...mdb,
]);

/** The IDs {@link DOCUMENT_BODIES} stores for each list, in the order they are harvested. */
export const DOCUMENT_IDS: readonly (readonly [source: SourceCode, ids: readonly string[]])[] = [
  [
    'eu_833',
    [
      'eu_833:annex-iv-1',
      'eu_833:annex-xiv-bank-otkritie',
      'eu_833:annex-xlii-1',
      'eu_833:annex-xliv-1',
      'eu_833:annex-xlv-a-payeer',
    ],
  ],
  ['ca', ['ca:russia-1-part-1-1592', 'ca:russia-1.1-384']],
  ['ca_terror', ['ca_terror:694403', 'ca_terror:1304746']],
  [
    'dhs_uflpa',
    [
      'dhs_uflpa:hetian-taida-apparel-co-ltd',
      'dhs_uflpa:cofco-sugar-holdings-co-ltd',
      'dhs_uflpa:esquel-group',
    ],
  ],
  ['dod_1260h', ['dod_1260h:contemporary-amperex-technology-co-ltd']],
  ['fincen_sm', ['fincen_sm:mexc-global']],
  [
    'mdb_debarred',
    ['mdb_debarred:wbg-2026-10-30-idmon-engineering-and-construction-company-limited'],
  ],
];

/** The seven lists, in the order they are harvested. */
export const DOCUMENT_LISTS: readonly SourceCode[] = DOCUMENT_IDS.map(([source]) => source);

/** Each list's address under the default settings, by the variable that replaces it. */
const ADDRESSES = {
  EU_PUBLICATIONS_BASE_URL: DEFAULT_SOURCE_URLS.euPublicationsBase,
  CA_SANCTIONS_URL: DEFAULT_SOURCE_URLS.caSanctions,
  CA_TERROR_URL: DEFAULT_SOURCE_URLS.caTerror,
  DHS_UFLPA_URL: DEFAULT_SOURCE_URLS.dhsUflpa,
  DOD_1260H_URL: DEFAULT_SOURCE_URLS.dod1260h,
  FINCEN_SM_URL: DEFAULT_SOURCE_URLS.fincenSm,
  MDB_DEBARRED_URL: DEFAULT_SOURCE_URLS.mdbDebarred,
};

/** The environment that points the seven lists at a stand-in at `base` serving {@link DOCUMENT_FEEDS}. */
export function documentEnv(base: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ADDRESSES).map(([name, address]) => {
      const { pathname, search } = new URL(address);
      return [name, `${base}${pathname}${search}`];
    }),
  );
}

/**
 * What a stand-in answers for each path of {@link DOCUMENT_BODIES}. The search for
 * section 1260H notices names each notice's full address, which is moved to the
 * stand-in as well.
 */
export const DOCUMENT_FEEDS: ReadonlyMap<string, (res: ServerResponse) => void> = new Map(
  [...DOCUMENT_BODIES].map(([address, body]) => [
    new URL(address).pathname,
    (res: ServerResponse) => {
      const base = `http://${res.req.headers.host}`;
      res.writeHead(200).end(body.replaceAll('https://www.federalregister.gov', base));
    },
  ]),
);
