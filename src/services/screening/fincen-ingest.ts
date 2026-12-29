/**
 * @fileoverview Reader for the institutions in FinCEN's special measures table: those
 * it has found, or proposes to find, to be a primary money laundering concern. The
 * table is one web page with no date of its own.
 *
 * A row has a cell for each stage of its rulemaking, with the date and link of every
 * notice at that stage. The latest stage with a date is what the row has reached. The
 * table doesn't say whether a rule is in effect yet; only the linked notice does.
 *
 * Rows for countries and for classes of transactions are left out, since neither is a
 * party to screen, and so are rescinded ones. The table doesn't mark which rows are
 * countries or classes, so a class this file doesn't know is stored: an entry too many
 * does less harm than a bank left out.
 * @module services/screening/fincen-ingest
 */

import type { ServerConfig } from '@/config/server-config.js';
import { countryCodeOf } from '@/services/screening/country-codes.js';
import {
  buildDocumentIngester,
  contentSuffix,
  entryKey,
  fetchDocumentContent,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import {
  attributeOf,
  childNodes,
  elementsIn,
  isElement,
  lineText,
  type PageElement,
  type PageNode,
  parsePage,
} from '@/services/screening/html-page.js';
import {
  calendarDate,
  createRejections,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import { oneLine, readNameCell } from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import { fold } from '@/services/screening/text-matching.js';
import type {
  FeatureRecord,
  NameRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';

const SOURCE = 'fincen_sm';
const TABLE_ID = 'special-measures-table';
/** What the page's relative links are relative to. */
const SITE = 'https://www.fincen.gov';

/** The stages of a rulemaking, in order, each the title of a column. */
const STAGES = ['Finding', 'Notice of Proposed Rulemaking', 'Final Rule'] as const;
/** The table's column titles. The column of names has none. */
const COLUMNS = ['', ...STAGES, 'Rescinded'];

/** Rows that are not a party, by folded name: a country under a name the country table lacks, and classes of transactions. */
const NOT_PARTIES: ReadonlySet<string> = new Set(
  [
    'Islamic Republic of Iran',
    'A7 Network Sub-Agents',
    'Convertible Virtual Currency Mixing',
    'Mexican Gambling Establishments',
  ].map(fold),
);

/**
 * A name cell that leaves out the name itself, by its exact text, with what the order
 * that its row links to calls the institution (Federal Register 2025-11990).
 */
const CORRECTED_NAMES: ReadonlyMap<string, string> = new Map([
  [
    'Institución de Banca Multiple (Intercam)',
    'Intercam Banco S.A., Institución de Banca Multiple (Intercam)',
  ],
]);

/** The ingester for FinCEN's special measures. */
export function buildFincenIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.fincenSmUrl;
  return buildDocumentIngester({
    source: SOURCE,
    url,
    read: async (signal) => {
      const headers = { Accept: 'text/html' };
      const { text, localCopy } = await fetchDocumentContent(url(), {
        source: SOURCE,
        headers,
        signal,
      });
      return { ...readPage(text), ...(localCopy ? { localCopy } : {}) };
    },
  });
}

/** One party that a row names, with what the row says of it. */
interface Party {
  aliases: readonly NameRecord[];
  designationDate: string;
  features: readonly FeatureRecord[];
  name: string;
  program: string;
  /** The name cell, where it says more than the name and a short name. */
  remarks?: string;
}

/** Read the whole page. Throws when it was cut, is another page, or has a changed layout. */
function readPage(html: string): ListDocument {
  const [header, ...rows] = tableRows(parsePage(SOURCE, html));
  const titles = header?.map((cell) => lineText(cell).replaceAll('*', '')) ?? [];
  if (titles.map(fold).join('|') !== COLUMNS.map(fold).join('|')) {
    throw layoutChanged(SOURCE, `the table's columns are ${titles.join(' | ') || 'missing'}.`);
  }
  const [footnotes, ...extra] = rows.pop() ?? [];
  if (!footnotes || extra.length > 0) {
    throw layoutChanged(SOURCE, 'the table does not end with its row of footnotes.');
  }
  const notes = notesIn(footnotes);
  const parties = rows.flatMap((cells) => partiesOf(cells, notes));
  const usable = parties.filter(({ name }) => isUsableName(name));
  const rejected = { ...createRejections(), unusableName: parties.length - usable.length };
  const designations = [...Map.groupBy(usable, ({ name }) => entryKey(name))].flatMap(
    ([key, held]) => {
      const distinct = new Map(held.map((party) => [JSON.stringify(party), party]));
      return [...distinct].map(([content, party]) =>
        designationOf(party, distinct.size > 1 ? `${key}-${contentSuffix(content)}` : key),
      );
    },
  );
  return { designations, rejected };
}

/** The cells of each row of the special measures table. */
function tableRows(page: PageNode): PageElement[][] {
  const table = elementsIn(page, 'table').find((each) => attributeOf(each, 'id') === TABLE_ID);
  if (!table) throw layoutChanged(SOURCE, `the page has no table named ${TABLE_ID}.`);
  return elementsIn(table, 'tr').map((row) => elementsIn(row, 'td', 'th'));
}

/** The parties one row names; none for a rescinded measure, a country, or a class of transactions. */
function partiesOf(cells: readonly PageElement[], notes: readonly Note[]): Party[] {
  const [nameCell, ...stageCells] = cells;
  if (!nameCell || cells.length !== COLUMNS.length) {
    const text = cells.map(lineText).join(' | ').slice(0, 120);
    throw layoutChanged(SOURCE, `a row has ${cells.length} cells: ${text}`);
  }
  const marked = lineText(nameCell);
  const published = oneLine(marked.replaceAll('*', ''));
  const [finding = [], proposed = [], final = [], rescinded = []] = stageCells.map((cell, at) =>
    noticesIn(cell, `${published}, ${COLUMNS[at + 1]}`),
  );
  const stages = [finding, proposed, final];
  const reached = stages.findLastIndex((notices) => notices.length > 0);
  const program = STAGES[reached];
  const designationDate = stages[reached]?.[0]?.date;
  if (!program || !designationDate) {
    throw layoutChanged(SOURCE, `the row ${published || 'without a name'} has no date.`);
  }
  if (rescinded.length > 0 || countryCodeOf(published) || NOT_PARTIES.has(fold(published))) {
    return [];
  }

  const correction = CORRECTED_NAMES.get(published);
  const reading = readNameCell(correction ?? published);
  const companies = [reading, ...reading.subsidiaries, ...reading.includes];
  const { aliases, statedAliases = aliases.length, unparsed } = reading;
  const hasExtra =
    Boolean(correction) ||
    companies.length > 1 ||
    statedAliases !== aliases.length ||
    unparsed.length > 0;
  const marks = [marked, ...stages.flat().map(({ mark }) => mark)].flatMap(
    (text) => text.match(/\*+/gu) ?? [],
  );
  const row = {
    program,
    designationDate,
    features: [
      ...stages.flatMap((notices, at) => notices.flatMap(featuresOf(STAGES[at] as string))),
      ...[...new Set(marks)].flatMap((mark) => noteFeatures(mark, notes)),
    ],
    ...(hasExtra && { remarks: published }),
  };
  // `Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)`: two banks under one measure.
  return companies.map(({ name, aliases }) => ({ ...row, name, aliases }));
}

/** A node's text, with where each of its links ends in it. */
interface LinkedText {
  links: readonly { end: number; url: string }[];
  text: string;
}

function linkedText(node: PageNode): LinkedText {
  const links: { end: number; url: string }[] = [];
  let text = '';
  const read = (child: PageNode) => {
    if ('value' in child) text += child.value;
    childNodes(child).forEach(read);
    if (!isElement(child)) return;
    const href = child.tagName === 'a' ? attributeOf(child, 'href') : undefined;
    if (href) links.push({ end: text.length, url: URL.parse(href, SITE)?.href ?? href });
    // A line break stands between words, as the end of a paragraph does.
    if (child.tagName === 'br' || child.tagName === 'p') text += '\n';
  };
  read(node);
  return { links, text };
}

/** One notice of a stage: its date, and what the cell prints with it. */
interface Notice {
  /** `YYYY-MM-DD`. */
  date: string;
  /** The asterisks after it, which lead to a footnote. Empty when it has none. */
  mark: string;
  /** What the cell calls it: `Supplement`, `Amended Order`. Empty when it says nothing. */
  note: string;
  urls: readonly string[];
}

/** `11/06/2026`, or `9/30/04`, as one footnote prints a year. Two dates can stand with nothing between them. */
const DATE = /(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2}(?!\d))/gu;

/**
 * The notices in one cell, in order. None for a cell that is blank or holds only
 * dashes. Throws for one with words and no date, which says something this reader
 * can't place.
 */
function noticesIn(cell: PageElement, where: string): Notice[] {
  const { links, text } = linkedText(cell);
  const dates = [...text.matchAll(DATE)];
  if (dates.length === 0 && /[\p{L}\p{N}]/u.test(text)) {
    throw layoutChanged(SOURCE, `${where}: “${oneLine(text).slice(0, 80)}” has no date.`);
  }
  const urls = urlsByStart(
    dates.map(({ index }) => index),
    links,
  );
  return dates.map((match, at) => {
    const [written, month = '', day = '', year = ''] = match;
    const date = calendarDate(year.padStart(4, '20'), month, day);
    if (!date) throw layoutChanged(SOURCE, `${where}: ${written} is not a date.`);
    const before = at === 0 ? text.slice(0, match.index) : '';
    const after = text.slice(match.index + written.length, dates[at + 1]?.index);
    const note = oneLine(`${before} ${after}`.replaceAll('*', '')).replace(/^\(([^()]*)\)$/u, '$1');
    return {
      date,
      mark: /\*+/u.exec(after)?.[0] ?? '',
      note: /[\p{L}\p{N}]/u.test(note) ? note : '',
      urls: urls[at] ?? [],
    };
  });
}

/**
 * The links of a text, by which of `starts` each belongs to: the last one that stands
 * before the link's end, so a date's own link is the one around it. A link before
 * them all belongs to the first.
 */
function urlsByStart(starts: readonly number[], links: LinkedText['links']): string[][] {
  const urls = starts.map((): string[] => []);
  let at = 0;
  for (const { end, url } of links) {
    while ((starts[at + 1] ?? Number.POSITIVE_INFINITY) < end) at++;
    urls[at]?.push(url);
  }
  return urls;
}

/** A notice as features named for its column, with its note: `Final Rule (Supplement)`. */
function featuresOf(stage: string): (notice: Notice) => FeatureRecord[] {
  return ({ date, note, urls }) => {
    const type = note && note !== stage ? `${stage} (${note})` : stage;
    return [{ type, value: date }, ...urls.map((value) => ({ type: `${type} link`, value }))];
  };
}

/** One footnote, by the asterisks that open it. */
interface Note {
  mark: string;
  text: string;
  urls: readonly string[];
}

function notesIn(footnotes: PageElement): Note[] {
  const { links, text } = linkedText(footnotes);
  const found = [...text.matchAll(/(\*+)([^*]*)/gu)];
  const urls = urlsByStart(
    found.map(({ index }) => index),
    links,
  );
  return found.map(([, mark = '', note = ''], at) => ({
    mark,
    text: oneLine(note),
    urls: urls[at] ?? [],
  }));
}

/** The footnotes a mark leads to. A mark that leads to none is kept as printed, since it still qualifies the row. */
function noteFeatures(mark: string, notes: readonly Note[]): FeatureRecord[] {
  const found = notes.filter((note) => note.mark === mark);
  if (found.length === 0) return [{ type: 'Note', value: mark }];
  return found.flatMap(({ text, urls }) => [
    { type: 'Note', value: text },
    ...urls.map((value) => ({ type: 'Note link', value })),
  ]);
}

function designationOf(party: Party, sourceEntryId: string): NormalizedDesignation {
  const { name, aliases, program, designationDate, features, remarks } = party;
  return {
    id: `${SOURCE}:${sourceEntryId}`,
    source: SOURCE,
    sourceEntryId,
    primaryName: name,
    // The table mixes institutions with countries and transactions, and says of no row which it is.
    entityType: 'unknown',
    program,
    designationDate,
    payload: {
      aliases: [...aliases],
      addresses: [],
      identifiers: [],
      datesOfBirth: [],
      nationalities: [],
      features: [...features],
      ...(remarks && { remarks }),
    },
  };
}
