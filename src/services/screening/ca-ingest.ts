/**
 * @fileoverview Reader for the Consolidated Canadian Autonomous Sanctions List: one
 * flat XML file of every person, entity, and ship listed under Canada's regulations.
 * The file gives no entry an ID and carries no date.
 *
 * Its columns are named in English and French (`Country-Pays`), and the publisher has
 * renamed them, so a column is known by the text before the hyphen. Its `Aliases`
 * column holds any number of names with no one way of dividing them. The published
 * field is kept beside the names read from it.
 * @module services/screening/ca-ingest
 */

import { Readable } from 'node:stream';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
  entryKey,
  fetchDocumentContent,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import {
  componentText,
  createRejections,
  type IngestRejections,
  isoDocumentDate,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import { type NameOwner, readName } from '@/services/screening/name-reading.js';
import { oneLine } from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import type {
  DobRecord,
  FeatureRecord,
  NameRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { requireCompleteDocument, scanRecordFragments } from '@/services/screening/xml-stream.js';

/** The columns, by the English half of their names. */
const COLUMNS = [
  'Country',
  'EntityOrShip',
  'TitleOrShipType',
  'LastName',
  'GivenName',
  'Aliases',
  'ShipIMONumber',
  'DateOfBirthOrShipBuildDate',
  'Schedule',
  'Item',
  'DateOfListing',
] as const;
type Column = (typeof COLUMNS)[number];

/** One record's filled cells by column, each on one line. */
type Row = ReadonlyMap<string, string>;

/** The ingester for Canada's list. */
export function buildCaIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.caSanctionsUrl;
  return buildDocumentIngester({
    source: 'ca',
    url,
    read: async (signal) => {
      const headers = { Accept: 'application/xml, text/xml, */*' };
      const { text, localCopy } = await fetchDocumentContent(url(), {
        source: 'ca',
        headers,
        signal,
      });
      return { ...(await readList(text)), ...(localCopy ? { localCopy } : {}) };
    },
  });
}

/** Read the whole file. Throws when it was cut, is another document, or lacks a column. */
async function readList(text: string): Promise<ListDocument> {
  const document = requireCompleteDocument(Readable.from([text]), 'ca', (startTag) => {
    if (!/^<data-set[\s/>]/u.test(startTag)) {
      throw layoutChanged(
        'ca',
        `the document opens with ${startTag.slice(0, 80)}, not <data-set>.`,
      );
    }
  });
  const designations: NormalizedDesignation[] = [];
  const rejected = createRejections();
  const filled = new Set<string>();
  for await (const { xml } of scanRecordFragments(document, ['record'])) {
    const row = readRow(xml);
    for (const column of row.keys()) filled.add(column);
    const designation = readEntry(row, rejected);
    if (designation) designations.push(designation);
  }
  const missing = COLUMNS.filter((column) => !filled.has(column));
  if (missing.length > 0) {
    throw layoutChanged('ca', `no record has a value under ${missing.join(', ')}.`);
  }
  return { designations, rejected };
}

/** One record's cells. Throws where a column holds anything but one text. */
function readRow(xml: string): Row {
  const row = new Map<string, string>();
  // A record with no cell parses to an empty string, which has no entries.
  const { record } = parseXml<{ record: Record<string, string | object> }>(xml);
  for (const [element, cell] of Object.entries(record)) {
    // A cell with an attribute (`xsi:nil`) parses to an object, and a repeated one to an array.
    const { '#text': content = '', ...rest }: Record<string, unknown> =
      typeof cell === 'string' ? { '#text': cell } : { ...cell };
    const column = element.split('-', 1)[0] as string;
    const text = oneLine(String(content));
    if (Object.keys(rest).some((key) => !key.startsWith('@_')) || (text && row.has(column))) {
      throw layoutChanged('ca', `a record holds more than one text under ${element}.`);
    }
    if (text) row.set(column, text);
  }
  return row;
}

/** One record as a designation. Undefined, and counted, without a country, an item, or a name. */
function readEntry(row: Row, rejected: IngestRejections): NormalizedDesignation | undefined {
  const detail = (column: Column) => componentText(row.get(column));
  // `Russia / Russie`: the country or regulation in English, then in French.
  const country = detail('Country')?.split('/', 1)[0]?.trim();
  const schedule = detail('Schedule');
  const item = detail('Item');
  if (!country || !item) {
    rejected.missingIdentifier++;
    return;
  }

  const party = row.get('EntityOrShip');
  const person = [row.get('GivenName'), row.get('LastName')].filter(Boolean).join(' ');
  const [name, ...otherNames] = party ? party.split(OTHER_NAME) : [person];
  if (!isUsableName(name)) {
    rejected.unusableName++;
    return;
  }

  const imo = detail('ShipIMONumber');
  const isImo = imo !== undefined && /^\d{7}$/u.test(imo);
  const titleOrShipType = detail('TitleOrShipType');
  const birthOrBuild = detail('DateOfBirthOrShipBuildDate');
  // The file fills the three ship columns for every ship, and none for another entity.
  const isShip = party !== undefined && (isImo || Boolean(titleOrShipType ?? birthOrBuild));

  const field = row.get('Aliases');
  const aliases = field ? readAliases(field, party ? 'entity' : 'person') : [];
  const undivided = aliases.length === 1 && aliases[0]?.name === field;

  const feature = (type: string, value: string | false | undefined): FeatureRecord[] =>
    value ? [{ type, value }] : [];
  const sourceEntryId = entryKey(country, schedule ?? '', item);
  const designationDate = detail('DateOfListing');
  return {
    id: `ca:${sourceEntryId}`,
    source: 'ca',
    sourceEntryId,
    primaryName: name,
    entityType: party ? (isShip ? 'vessel' : 'organization') : 'person',
    program: country,
    ...(designationDate ? { designationDate } : {}),
    payload: {
      aliases: [...otherNames.flatMap((names) => readAliases(names, 'entity')), ...aliases],
      addresses: [],
      datesOfBirth: !party && birthOrBuild ? readBirths(birthOrBuild) : [],
      identifiers: isImo ? [{ type: 'IMO Number', value: imo }] : [],
      nationalities: [],
      features: [
        ...feature('Schedule', schedule),
        ...feature('Item', item),
        ...feature('TitleOrShipType', titleOrShipType),
        ...feature('ShipBuildDate', party && birthOrBuild),
        ...feature('ShipIMONumber', !isImo && imo),
        ...feature('EntityOrShip', otherNames.length > 0 && party),
        ...feature('Aliases', !undivided && field),
      ],
    },
  };
}

/** Dates of birth: `A or B` is two dates, a range an interval, and other text stays as published. */
function readBirths(published: string): DobRecord[] {
  const either = published.split(/ or /iu);
  if (either.every((date) => isoDocumentDate(date))) return either.map((date) => ({ date }));
  return [{ date: published.replace(/^(\d{4}) ?[-/] ?(\d{4})$/u, '$1/$2') }];
}

/** What opens another name inside an entity's own: `X (also known as Y)(or Z)`. */
const OTHER_NAME = / ?\((?:also known as|or) /iu;

/** What says which language the name after it is in: `… Cyrillic: …`. */
const LANGUAGE_LABEL = /\b(?:Russian|Cyrillic|Arabic|Belaruss?ian) ?:/gu;

/** What says that a name is a former one. */
const FORMER_LABEL = /^former(?: name ?:)? /iu;

/** Legal forms this file sets after a comma that `legal-forms` does not hold. */
const MORE_FORMS: ReadonlySet<string> = new Set([
  'мк',
  'некоммерческое партнерство',
  'сао',
  'stock company',
]);

/**
 * The names in one alias field. A semicolon and a language label always divide it. A
 * comma or a conjunction often stands inside a name instead, so each divides only
 * where {@link divideAtConjunctions} and {@link divideAtCommas} can tell. What is left
 * undivided is stored whole, and a strict search still finds each name in it.
 */
function readAliases(field: string, owner: NameOwner): NameRecord[] {
  const names = field
    .replace(LANGUAGE_LABEL, ';')
    .split(';')
    .flatMap((segment) => divideAtConjunctions(segment, owner))
    .flatMap((segment) => divideAtCommas(segment, owner))
    .map(tidy)
    .filter((name) => /[\p{L}\p{N}]/u.test(name) && isUsableName(name))
    .map((name): [string, NameRecord] => {
      const former = name.replace(FORMER_LABEL, '');
      return [name, { name: former, nameType: former === name ? 'aka' : 'fka' }];
    });
  return [...new Map(names).values()];
}

/**
 * Divide at `and`, `or`, and `/` where every name beside one is in a script other
 * than Latin: an English word there is the list's own, not part of a name. Among
 * people `or` is another spelling of one word (`Викторовна or Викторівна Кравченко`).
 */
function divideAtConjunctions(segment: string, owner: NameOwner): string[] {
  const person = owner === 'person';
  const names = cut(segment, person ? / and | ?\/ ?/gu : / (?:and|or) | ?\/ ?/gu);
  const divides = names.every(
    (name) =>
      /[^\P{L}\p{Script=Latin}]/u.test(name) && !isForm(name) && !(person && isOneWord(name)),
  );
  return divides ? names : [segment];
}

/**
 * Divide at commas, except one before a lower-case word (`науки и молодежи`), one that
 * sets off a legal form, and those that invert or respell a person's name (`ANISIMOV,
 * Nikita Yuryevich`, `Царёв, Царев`).
 */
function divideAtCommas(segment: string, owner: NameOwner): string[] {
  const pieces = cut(segment, /, ?(?=and |[^ \p{Ll}])/gu);
  let startsName: (at: number) => boolean;
  if (owner === 'person') {
    const oneWord = pieces.map(isOneWord);
    if (oneWord.filter((is) => !is).length < 2) return [segment];
    startsName = (at) => !(oneWord[at] && oneWord[at - 1]);
  } else {
    // A form belongs to the name before it, and one that opens the list to the name after it.
    const form = pieces.map(isForm);
    const firstName = form.indexOf(false);
    startsName = (at) => !form[at] && at !== firstName;
  }
  const names: string[][] = [];
  for (const [at, piece] of pieces.entries()) {
    if (at === 0 || startsName(at)) names.push([piece]);
    else names.at(-1)?.push(piece);
  }
  return names.map((parts) => parts.join(', '));
}

/** True for text that is a legal form and no more: `LLC`, `Акционерное общество`. */
function isForm(text: string): boolean {
  const { forms, hasWord } = readName(text, 'entity');
  return (forms.size > 0 && !hasWord) || MORE_FORMS.has(text.trim().toLowerCase());
}

function isOneWord(text: string): boolean {
  return text.split(' ').filter((word) => /[\p{L}\p{N}]/u.test(word)).length < 2;
}

/** `text` cut at each `separator` outside brackets and quotes, its empty pieces left out. */
function cut(text: string, separator: RegExp): string[] {
  // The file leaves many quotes open. Where they don't pair up, brackets alone are read.
  const depth = depths(text, true) ?? depths(text, false);
  const pieces: string[] = [];
  let from = 0;
  for (const { 0: match, index } of text.matchAll(separator)) {
    if (depth?.[index]) continue;
    pieces.push(text.slice(from, index));
    from = index + match.length;
  }
  pieces.push(text.slice(from));
  return pieces.filter((piece) => piece.trim());
}

/**
 * How many brackets, and quotes when `quotes`, stand open at each character of
 * `text`. Undefined when one has no partner.
 */
function depths(text: string, quotes: boolean): number[] | undefined {
  const opening = quotes ? '([（«“„' : '([（';
  const closing = quotes ? ')]）»”' : ')]）';
  const found: number[] = [];
  let depth = 0;
  let straight = 0;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    if (quotes && char === '"') {
      // A straight quote inside another opens after a space or an opening mark.
      const step = straight === 0 || /[ ("«“]/u.test(text[at - 1] as string) ? 1 : -1;
      straight += step;
      depth += step;
    } else if (opening.includes(char)) depth++;
    else if (closing.includes(char)) depth--;
    if (depth < 0) return;
    found.push(depth);
  }
  return depth === 0 ? found : undefined;
}

/** A name without what the division left at its ends: a separator, a joining word, a bracket with no partner. */
function tidy(piece: string): string {
  const name = piece
    .trim()
    .replace(/^(?:[,;/)] ?|(?:and|also) )/u, '')
    .replace(/ ?[,;/(]$/u, '');
  const open = name.split('(').length - name.split(')').length;
  if (open > 0) return name.replace(/^\( ?/u, '');
  return open < 0 ? name.replace(/ ?\)$/u, '') : name;
}
