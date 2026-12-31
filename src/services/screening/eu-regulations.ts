/**
 * @fileoverview Which EU sanctions regulations were published after the day the
 * stored `eu` file was made. The list is read from the Commission's consolidated file,
 * which trails the Official Journal, so a refresh asks the Publications Office for the
 * regulations it cannot hold yet, and every result over the list says how many there are.
 *
 * What the answer proves is limited, and the texts built on it keep to that. A
 * regulation published after the file was made is not in the file. Whether it adds,
 * changes, or removes anyone is not looked at, nor is a regulation of the file's own
 * day or of the days before it. The endpoint sometimes leaves out acts it returned
 * minutes earlier, with status 200 and no sign of it, so a count is a lower bound, and
 * a regulation found once is kept while it is later than the stored file.
 * @module services/screening/eu-regulations
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  logger,
  requestContextService,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { SOURCE_USER_AGENT } from '@/services/screening/source-fetch.js';

/** One EU sanctions regulation. */
export interface EuRegulation {
  /** Its CELEX number, `32026R2829`. */
  celex: string;
  /** The day the Official Journal published it, `YYYY-MM-DD`, which can be later than its own date. */
  publishedOn: string;
}

/** The last look-up that finished, and the regulations later than the stored file. */
export interface RegulationCheck {
  /** When it finished (UTC ISO 8601). */
  checkedAt: string;
  /** By publication day, then CELEX number. Never complete for certain. */
  regulations: EuRegulation[];
}

/** How long one look-up may take, its one retry and the wait before it included. */
const LOOKUP_LIMIT_MS = 30_000;

/**
 * The most days one look-up names, the latest ones. The endpoint answered 98 days in
 * three seconds and refused a request naming 822. A file older than this is said to be
 * behind by what the last 98 days hold and by what earlier look-ups found.
 */
const MAX_DAYS = 98;

/**
 * The most days in a row an answer may hold no act of any kind for. The Official Journal
 * went at most five without one in the last 98 days of 2026.
 */
const MAX_SILENT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

const AnswerSchema = z.object({
  results: z.object({
    bindings: z.array(
      z.object({
        celex: z.object({ value: z.string() }),
        published: z.object({ value: z.iso.date() }),
        title: z.object({ value: z.string() }),
      }),
    ),
  }),
});

/** The calendar day a document date prints, whatever its offset; undefined when it names no day. */
const printedDay = (date: string): string | undefined => /^\d{4}-\d{2}-\d{2}/u.exec(date)?.[0];

/** The days after `fileDay` through today, UTC, the latest {@link MAX_DAYS} of them. */
function daysSince(fileDay: string): string[] {
  const today = Math.floor(Date.now() / DAY_MS);
  const first = Math.max(Date.parse(fileDay) / DAY_MS + 1, today - MAX_DAYS + 1);
  return Array.from({ length: Math.max(0, today - first + 1) }, (_, i) =>
    new Date((first + i) * DAY_MS).toISOString().slice(0, 10),
  );
}

/**
 * The acts published on `days`, whatever they are about. Each day is named: a
 * `FILTER` on the date took from fifty seconds to no answer at all.
 */
const actsQuery = (days: readonly string[]): string =>
  `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> SELECT DISTINCT ?celex ?published ?title WHERE { VALUES ?published { ${days.map((day) => `"${day}"^^xsd:date`).join(' ')} } ?act cdm:official-journal-act_date_publication ?published ; cdm:resource_legal_id_celex ?celex . ?text cdm:expression_belongs_to_work ?act ; cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> ; cdm:expression_title ?title . }`;

/** What the title of a sanctions regulation says. The Iraq regime alone uses the second form. */
const SANCTIONS_TITLE =
  /\brestrictive measures\b|\brestrictions on economic and financial relations\b/iu;

/** The regulation behind `eu_833`, whose amendments concern that list and not this one. */
const REGULATION_833 = '833/2014';

/** `2026/2829`, as the regulation is cited, from its CELEX number `32026R2829`. */
export function regulationNumber(celex: string): string {
  return `${celex.slice(1, 5)}/${Number(celex.slice(6))}`;
}

/** The regulation's page on EUR-Lex. */
export function regulationUrl(celex: string): string {
  return `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${celex}`;
}

/**
 * Whether an act is an EU sanctions regulation the `eu` file would reflect: a
 * regulation by its CELEX number (a decision repeats one, and a corrigendum's number
 * goes on past the four digits), by the words of its title, and not one whose title
 * names {@link REGULATION_833} and no other regulation.
 */
export function countsAsNewer(celex: string, title: string): boolean {
  if (!/^3\d{4}R\d{4}$/u.test(celex)) return false;
  const text = title.replace(/\s+/gu, ' ');
  if (!SANCTIONS_TITLE.test(text)) return false;
  const others = (text.match(/\b\d{1,4}\/\d{1,4}\b/gu) ?? []).filter(
    (number) => number !== regulationNumber(celex),
  );
  return others.length === 0 || others.some((number) => number !== REGULATION_833);
}

/**
 * The regulations in the endpoint's answer about `dayCount` days. Throws when it is not
 * the JSON asked for, and when it names no act at all for more than
 * {@link MAX_SILENT_DAYS}: it left them out, which does not show that there are none.
 */
function regulationsIn(answer: string, dayCount: number): EuRegulation[] {
  let json: unknown;
  try {
    json = JSON.parse(answer);
  } catch (cause) {
    throw serviceUnavailable('The Publications Office did not answer in JSON.', undefined, {
      cause,
    });
  }
  const { data } = AnswerSchema.safeParse(json);
  if (!data) throw serviceUnavailable('The Publications Office answered in another form.');
  const { bindings } = data.results;
  if (bindings.length === 0 && dayCount > MAX_SILENT_DAYS) {
    throw serviceUnavailable(`The Publications Office named no act for ${dayCount} days.`);
  }
  return bindings.flatMap(({ celex, published, title }) =>
    countsAsNewer(celex.value, title.value)
      ? [{ celex: celex.value, publishedOn: published.value }]
      : [],
  );
}

/** Ask for the regulations published after `fileDay`. No request is made when no day has passed. */
async function lookUp(fileDay: string, signal: AbortSignal): Promise<EuRegulation[]> {
  const days = daysSince(fileDay);
  if (days.length === 0) return [];
  const url = `${getServerConfig().euPublicationsBaseUrl.replace(/\/$/u, '')}/webapi/rdf/sparql`;
  const operation = 'eu.regulations';
  const context = requestContextService.createRequestContext({ operation });
  const answer = await withRetry(
    async (attempt) => {
      const response = await fetchWithTimeout(url, LOOKUP_LIMIT_MS, context, {
        method: 'POST',
        headers: {
          Accept: 'application/sparql-results+json',
          'User-Agent': SOURCE_USER_AGENT,
        },
        body: new URLSearchParams({ query: actsQuery(days) }),
        // The office redirects some HTTPS addresses to `http://` ones.
        redirect: 'manual',
        signal: attempt.signal,
      });
      return await response.text();
    },
    {
      baseDelayMs: 2000,
      context,
      deadlineMs: LOOKUP_LIMIT_MS,
      maxRetries: 1,
      operation,
      signal,
    },
  );
  return regulationsIn(answer, days.length);
}

/** Every regulation of `lists` published after `fileDay`, each once, in order. */
function laterThan(fileDay: string, ...lists: readonly EuRegulation[][]): EuRegulation[] {
  const byCelex = new Map(
    lists
      .flat()
      .filter(({ publishedOn }) => publishedOn > fileDay)
      .map((regulation) => [regulation.celex, regulation]),
  );
  return [...byCelex.values()].sort(
    (a, b) => a.publishedOn.localeCompare(b.publishedOn) || a.celex.localeCompare(b.celex),
  );
}

/**
 * What the last finished check still says once the file dated `fileDate` is the stored
 * one: its regulations later than that file. Undefined when no check was recorded, when
 * the file names no day to compare them with, and when the check finished on the file's
 * own day or before it: it looked at no later day, so finding none would say nothing.
 */
export function heldCheck(
  held: RegulationCheck | undefined,
  fileDate: string | undefined,
): RegulationCheck | undefined {
  const fileDay = fileDate && printedDay(fileDate);
  if (!held || !fileDay || held.checkedAt.slice(0, 10) <= fileDay) return;
  return { checkedAt: held.checkedAt, regulations: laterThan(fileDay, held.regulations) };
}

/**
 * Look for the EU sanctions regulations published after the day the file dated
 * `fileDate` prints, and add them to those `held`, from {@link heldCheck}. A look-up
 * that fails is logged and resolves to `held`, unchanged, since the list it follows is
 * stored without it.
 *
 * @throws When `signal` aborts.
 */
export async function checkRegulations(
  fileDate: string | undefined,
  held: RegulationCheck | undefined,
  signal: AbortSignal,
): Promise<RegulationCheck | undefined> {
  const fileDay = fileDate && printedDay(fileDate);
  if (!fileDay) return;
  try {
    const found = await lookUp(fileDay, signal);
    return {
      checkedAt: new Date().toISOString(),
      regulations: laterThan(fileDay, held?.regulations ?? [], found),
    };
  } catch (error) {
    if (signal.aborted) throw error;
    logger.warning(
      'EU regulations — the look-up for those newer than the eu file failed; the list is stored, with what earlier look-ups found.',
      withExtra(requestContextService.createRequestContext({ operation: 'eu.regulations' }), {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return held;
  }
}
