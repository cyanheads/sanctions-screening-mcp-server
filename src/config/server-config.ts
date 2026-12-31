/**
 * @fileoverview Server-specific environment configuration for
 * sanctions-screening-mcp-server. Holds the local mirror path, fuzzy-match
 * tuning, the refresh cron, and per-source URL overrides. All sources are
 * keyless — the EU "token" is a static public path component, not a credential
 * — so no secret values live here.
 * @module config/server-config
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const InputNormalizationSchema = z.object({ normalizeInputs: z.stringbool().default(true) });

/** Read the startup flag that determines the advertised input schemas. */
export function readInputNormalization(): boolean {
  return parseEnvConfig(InputNormalizationSchema, {
    normalizeInputs: 'SANCTIONS_NORMALIZE_INPUTS',
  }).normalizeInputs;
}

/** Default upstream source endpoints, all verified official paths (see docs/design.md). */
export const DEFAULT_SOURCE_URLS = {
  ofacSdn:
    'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN_ADVANCED.XML',
  ofacConsolidated:
    'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ADVANCED.XML',
  euFsf:
    'https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw',
  ukSanctions: 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml',
  unSc: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml',
  csl: 'https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json',
  euPublicationsBase: 'https://publications.europa.eu',
  caSanctions:
    'https://www.international.gc.ca/world-monde/assets/office_docs/international_relations-relations_internationales/sanctions/sema-lmes.xml',
  caTerror:
    'https://raw.githubusercontent.com/justicecanada/laws-lois-xml/main/eng/regulations/SOR-2002-284.xml',
  dhsUflpa: 'https://www.dhs.gov/uflpa-entity-list',
  dod1260h:
    'https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=%22Chinese%20military%20companies%22&conditions%5Btype%5D%5B%5D=NOTICE&order=newest&per_page=100&fields%5B%5D=document_number&fields%5B%5D=title&fields%5B%5D=action&fields%5B%5D=publication_date&fields%5B%5D=full_text_xml_url',
  fincenSm: 'https://www.fincen.gov/resources/statutes-and-regulations/special-measures/',
  mdbDebarred:
    'https://data.iadb.org/api/3/action/datastore_search?resource_id=cd0bd9ac-18c6-44bc-8592-9be468c2efd9&limit=32000',
  ofacChanges: 'https://sanctionslistservice.ofac.treas.gov/changes',
  gleifGoldenCopyBase: 'https://goldencopy.gleif.org',
} as const;

/**
 * Per-user mirror location, `$XDG_DATA_HOME/sanctions-screening-mcp-server/sanctions.db`.
 * Absolute, so every launch directory (a desktop bundle, a plugin's `npx`, a terminal
 * running `mirror init`) reads the same file. Per the XDG Base Directory spec an unset or
 * empty `XDG_DATA_HOME` means `~/.local/share`, and a relative one is ignored.
 */
function defaultMirrorPath(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const dataHome =
    xdgDataHome !== undefined && isAbsolute(xdgDataHome)
      ? xdgDataHome
      : join(homedir(), '.local', 'share');
  return join(dataHome, 'sanctions-screening-mcp-server', 'sanctions.db');
}

const ServerConfigSchema = z.object({
  /**
   * A function default runs at parse time, after `parseEnvConfig` has read a blank or
   * unsubstituted `SANCTIONS_MIRROR_PATH` as unset and `.env` has loaded.
   */
  mirrorPath: z
    .string()
    .default(defaultMirrorPath)
    .describe(
      'Filesystem path for the SQLite mirror, created by the first load; GLEIF data goes in a second file beside it. Defaults to $XDG_DATA_HOME/sanctions-screening-mcp-server/sanctions.db (~/.local/share when XDG_DATA_HOME is unset, empty, or relative). Use a persistent volume in a container.',
    ),
  refreshCron: z
    .string()
    .default('0 4 * * *')
    .describe(
      'Cron for the scheduled mirror refresh (HTTP transport only). A supervised child re-harvests every list and rebuilds their indexes, loads the entries OFAC has removed from its own since the last run, then applies GLEIF deltas under one fresh 4-hour bound. A gap that needs mirror init is logged; the schedule never loads golden copies.',
    ),
  fuzzyMinScore: z.coerce
    .number()
    .min(0)
    .max(1)
    .default(0.85)
    .describe('Default Jaro-Winkler similarity floor for fuzzy matches when minScore is omitted.'),
  ofacSdnUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.ofacSdn)
    .describe('OFAC SDN advanced-XML URL.'),
  ofacConsolidatedUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.ofacConsolidated)
    .describe('OFAC Consolidated advanced-XML URL.'),
  euFsfUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.euFsf)
    .describe('EU consolidated XML URL (includes the static public token path component).'),
  ukSanctionsUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.ukSanctions)
    .describe('UK Sanctions List (UKSL) XML URL.'),
  unScUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.unSc)
    .describe('UN Security Council consolidated XML URL.'),
  gleifGoldenCopyBaseUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.gleifGoldenCopyBase)
    .describe('Base URL for the GLEIF golden-copy / delta download API.'),
  cslUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.csl)
    .describe('Trade.gov CSL bulk JSON URL for BIS and State export-control lists.'),
  euPublicationsBaseUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.euPublicationsBase)
    .describe(
      'Base URL of the EU Publications Office, which serves the consolidated text of Regulation 833/2014 and names the EU sanctions regulations newer than the eu list.',
    ),
  caSanctionsUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.caSanctions)
    .describe('Consolidated Canadian Autonomous Sanctions List XML URL.'),
  caTerrorUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.caTerror)
    .describe(
      'XML URL of the Canadian regulations that list terrorist entities under the Criminal Code (SOR/2002-284).',
    ),
  dhsUflpaUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.dhsUflpa)
    .describe('Homeland Security UFLPA Entity List page URL.'),
  dod1260hUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.dod1260h)
    .describe(
      'Federal Register API search URL for the section 1260H Chinese military company notices.',
    ),
  fincenSmUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.fincenSm)
    .describe('FinCEN special measures page URL.'),
  mdbDebarredUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.mdbDebarred)
    .describe('IDB open-data JSON URL for the development banks’ debarments.'),
  ofacChangesUrl: z
    .string()
    .default(DEFAULT_SOURCE_URLS.ofacChanges)
    .describe('Base URL of the OFAC change-file archive, which records removed entries.'),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/** Lazily parse and memoize the server config. */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    mirrorPath: 'SANCTIONS_MIRROR_PATH',
    refreshCron: 'SANCTIONS_REFRESH_CRON',
    fuzzyMinScore: 'SANCTIONS_FUZZY_MIN_SCORE',
    ofacSdnUrl: 'OFAC_SDN_URL',
    ofacConsolidatedUrl: 'OFAC_CONSOLIDATED_URL',
    euFsfUrl: 'EU_FSF_URL',
    ukSanctionsUrl: 'UK_SANCTIONS_URL',
    unScUrl: 'UN_SC_URL',
    cslUrl: 'CSL_URL',
    euPublicationsBaseUrl: 'EU_PUBLICATIONS_BASE_URL',
    caSanctionsUrl: 'CA_SANCTIONS_URL',
    caTerrorUrl: 'CA_TERROR_URL',
    dhsUflpaUrl: 'DHS_UFLPA_URL',
    dod1260hUrl: 'DOD_1260H_URL',
    fincenSmUrl: 'FINCEN_SM_URL',
    mdbDebarredUrl: 'MDB_DEBARRED_URL',
    ofacChangesUrl: 'OFAC_CHANGES_URL',
    gleifGoldenCopyBaseUrl: 'GLEIF_GOLDEN_COPY_BASE_URL',
  });
  return _config;
}

/** Reset memoized config — test isolation only. */
export function resetServerConfig(): void {
  _config = undefined;
}
