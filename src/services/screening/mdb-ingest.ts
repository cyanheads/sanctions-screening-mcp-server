/**
 * @fileoverview Reader for the development banks' debarments: the Inter-American
 * Development Bank's open dataset of its own sanctions and of those it enforces for
 * the World Bank, ADB, EBRD, and AfDB, served as one JSON answer.
 *
 * A row says when a measure starts and ends, and a past end date does not remove it, so
 * an entry is a published measure and not a statement that one is in force. `_id` is a
 * row number that each upload assigns again, so an entry is keyed by its bank, start
 * date, and title.
 * @module services/screening/mdb-ingest
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
  contentSuffix,
  entryKey,
  fetchDocumentContent,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import {
  calendarDate,
  componentText,
  createRejections,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import { oneLine, parentheses } from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import type {
  EntityType,
  FeatureRecord,
  IdentifierRecord,
  NameRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';

/** The day of a published midnight (`2026-10-30 00:00:00.000000000`). Undefined for any other text. */
function dayOf(text: string): string | undefined {
  const day = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]00:00:00(?:\.0+)?)?$/u.exec(text);
  return day ? calendarDate(day[1] as string, day[2] as string, day[3] as string) : undefined;
}

/** A column that has to be there, and may be blank. */
const Cell = z
  .string()
  .nullable()
  .transform((value) => oneLine(value ?? ''));

const RowSchema = z.object({
  _id: z.number(),
  Title: Cell,
  Entity: Cell,
  Nationality: Cell,
  Country: Cell,
  // Part of the entry ID, so a date in another form fails the list and renames no entry.
  From: Cell.transform(dayOf).pipe(z.string('not a date')),
  To: Cell.transform((value) => dayOf(value) ?? value),
  'Prohibited Practice': Cell,
  Source: Cell,
  'Tipo de sancion del BID': Cell,
  'IDB Sanction Source': Cell,
  'Other Name': Cell,
});
type Row = z.infer<typeof RowSchema>;

const AnswerSchema = z.object({
  success: z.literal(true),
  // `limit` is the most rows this answer could hold, the service's own ceiling where that is lower than the request's.
  result: z.object({ limit: z.number(), records: z.array(RowSchema) }),
});

/** The ingester for the development banks' debarments. */
export function buildMdbIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.mdbDebarredUrl;
  return buildDocumentIngester({
    source: 'mdb_debarred',
    url,
    read: async (signal) => {
      const headers = { Accept: 'application/json' };
      const { text, localCopy } = await fetchDocumentContent(url(), {
        source: 'mdb_debarred',
        headers,
        signal,
      });
      return { ...readList(text), ...(localCopy ? { localCopy } : {}) };
    },
  });
}

/** Read the whole answer. Throws when it was cut, is another document, or lacks a column. */
function readList(body: string): ListDocument {
  const rejected = createRejections();
  // A row repeated in every column but its number is one measure published twice.
  const rows = new Map<string, Row>();
  for (const row of readRows(body)) {
    if (!row.Source) rejected.missingIdentifier++;
    else if (!isUsableName(row.Title)) rejected.unusableName++;
    else rows.set(contentOf(row), row);
  }
  // The bank opens `Source`: `WBG cross debarment`.
  const keyed = Map.groupBy(rows, ([, { From, Source, Title }]) =>
    entryKey(Source.split(' ', 1)[0] as string, From, Title),
  );
  // A bank can take two measures against one party on one day.
  const designations = [...keyed].flatMap(([key, sharing]) =>
    sharing.map(([content, row]) =>
      readEntry(row, sharing.length > 1 ? `${key}-${contentSuffix(content)}` : key),
    ),
  );
  return { designations, rejected };
}

function readRows(body: string): Row[] {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch (cause) {
    throw layoutChanged('mdb_debarred', 'the answer is not JSON, or was cut.', cause);
  }
  const { data, error } = AnswerSchema.safeParse(answer);
  if (error) {
    const [issue] = error.issues;
    throw layoutChanged(
      'mdb_debarred',
      `the answer is not the one expected at ${issue?.path.join('.')}: ${issue?.message}.`,
    );
  }
  const { limit, records } = data.result;
  if (records.length >= limit) {
    throw layoutChanged(
      'mdb_debarred',
      `the answer holds ${records.length} rows, as many as it can, so there may be more.`,
    );
  }
  return records;
}

/** A row's published columns, without the number each upload gives it. */
function contentOf({ _id, ...published }: Row): string {
  return JSON.stringify(published);
}

function readEntry(row: Row, sourceEntryId: string): NormalizedDesignation {
  const { aliases, identifiers, name } = readTitle(row.Title);
  const nationality = componentText(row.Nationality);
  const feature = (type: string, value: string): FeatureRecord[] => {
    const published = componentText(value);
    return published ? [{ type, value: published }] : [];
  };
  return {
    id: `mdb_debarred:${sourceEntryId}`,
    source: 'mdb_debarred',
    sourceEntryId,
    primaryName: name,
    entityType: entityType(row.Entity),
    program: row.Source,
    designationDate: row.From,
    payload: {
      aliases,
      addresses: [],
      datesOfBirth: [],
      identifiers,
      nationalities: nationality ? [nationality] : [],
      features: [
        ...feature('To', row.To),
        ...feature('Tipo de sancion del BID', row['Tipo de sancion del BID']),
        ...feature('Prohibited Practice', row['Prohibited Practice']),
        ...feature('Country', row.Country),
        // `Other Name` writes out the deciding body that `IDB Sanction Source` abbreviates.
        ...feature('IDB Sanction Source', row['IDB Sanction Source']),
        ...feature('IDB Sanction Source', row['Other Name']),
        // As published, wherever the names above are this reader's division of it.
        ...(name === row.Title ? [] : feature('Title', row.Title)),
      ],
    },
  };
}

function entityType(published: string): EntityType {
  switch (published.toLowerCase()) {
    case 'firm':
      return 'organization';
    case 'individual':
      return 'person';
    default:
      return 'unknown';
  }
}

/** A former name's label: `Formerly known as`, `f/k/a`, `formerly operating as:`. */
const FORMER =
  /^(?:(?:formerly|previously)(?: (?:known|operating|doing business) as)?|f[./]?k[./]?a\.?):? /iu;

/** Another name's label: `also known as`, `a.k.a.`, `Currently doing business as`. */
const OTHER =
  /^(?:also known? as|a[./]?k[./]?a\.?|(?:(?:also|currently) )?(?:doing business (?:as|under)|d[./]?b[./]?a\.?)):? /iu;

/** A tax or registration number and its label: `TIN No. 304332224`. */
const NUMBER = /^((?:TIN|Reg\.|Registration|Tax) No\.|TIN|CNPJ):? (\d[\d./ -]*)$/iu;

const LATIN = /\p{Script=Latin}/u;

/** What one title says. */
interface TitleReading {
  aliases: NameRecord[];
  identifiers: IdentifierRecord[];
  name: string;
}

/**
 * Read a title. Only what the title itself labels leaves the name: a former or other
 * name, a number, and the name again in its own script. A bracket with no label
 * (`(CITECO)`, `(Qatar)`) can hold a short form or a place, so it stays in the name,
 * where a strict search still finds it.
 */
function readTitle(title: string): TitleReading {
  const aliases: NameRecord[] = [];
  const identifiers: IdentifierRecord[] = [];
  /** Store what `labelled` labels, or say that it labels nothing. */
  const take = (labelled: string): boolean => {
    const [, type, value] = NUMBER.exec(labelled) ?? [];
    if (type && value) identifiers.push({ type, value: value.trim() });
    else if (FORMER.test(labelled)) {
      aliases.push({ name: labelled.replace(FORMER, ''), nameType: 'fka' });
    } else if (OTHER.test(labelled)) {
      aliases.push({ name: labelled.replace(OTHER, ''), nameType: 'aka' });
    } else return false;
    return true;
  };

  let name = '';
  let from = 0;
  for (const { end, start, text } of parentheses(title)) {
    if (!take(oneLine(text))) continue;
    name += title.slice(from, start);
    from = end;
  }
  name = oneLine(name + title.slice(from));

  // `Elmcrest Group Limited, Formerly known as Landmarc Limited`
  const comma = name.search(/, (?:formerly|previously|also known|[af][./]k[./]a)/iu);
  if (comma > 0 && !/[()]/u.test(name.slice(comma)) && take(name.slice(comma + 2))) {
    name = name.slice(0, comma).trim();
  }

  // `EFE BETON LLC ТОВ "ЕФЕ БЕТОН"`, `Zhejiang Ruineng Investment Co., Ltd. (浙江瑞能投资有限公司)`
  const native = name.search(/(?!\p{Script=Latin})\p{L}/u);
  if (native > 0 && LATIN.test(name.slice(0, native)) && !LATIN.test(name.slice(native))) {
    aliases.push({ name: name.slice(native).replace(/ ?[)）]$/u, ''), nameType: 'aka' });
    name = name.slice(0, native).replace(/ ?[(（]?$/u, '');
  }
  return name ? { aliases, identifiers, name } : { aliases: [], identifiers: [], name: title };
}
