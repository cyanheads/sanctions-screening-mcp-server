/**
 * @fileoverview Reader for the parties that the annexes of Regulation (EU) No 833/2014
 * name: military end-users, vessels, banks, ports, and others under trade, port,
 * transaction, capital-market, and broadcasting restrictions. None of these is an
 * asset freeze; the EU publishes those in its financial sanctions file, the `eu` list.
 *
 * The source is the consolidated text of the regulation, which the Publications
 * Office issues anew after an amendment, as one XHTML page. Each version has a date
 * and an address of its own, so a harvest first asks which is the newest.
 *
 * An annex says under its title what it lists. One that lists legal persons, vessels,
 * or ports is read whether or not this file knows it, so an annex that an amendment
 * adds or fills needs no new release. Entries stand in tables or in plain lists.
 * @module services/screening/eu833-ingest
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
  contentSuffix,
  entryKey,
  fetchDocument,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import {
  attributeOf,
  childNodes,
  elementsIn,
  isElement,
  type PageElement,
  type PageNode,
  parsePage,
  publishedText,
} from '@/services/screening/html-page.js';
import {
  calendarDate,
  componentText,
  createRejections,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import { oneLine } from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import type {
  AddressRecord,
  EntityType,
  FeatureRecord,
  IdentifierRecord,
  NameRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';

const SOURCE = 'eu_833';

/** Every consolidated version of the regulation, each with the address of its English XHTML text. */
const VERSIONS_QUERY =
  'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> SELECT DISTINCT ?celex ?text WHERE { ?act cdm:resource_legal_id_celex "32014R0833"^^xsd:string . ?version cdm:act_consolidated_consolidates_resource_legal ?act ; cdm:resource_legal_id_celex ?celex . ?expression cdm:expression_belongs_to_work ?version ; cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> . ?manifestation cdm:manifestation_manifests_expression ?expression ; cdm:manifestation_type "xhtml"^^xsd:string . ?text cdm:item_belongs_to_manifestation ?manifestation }';

const VersionsSchema = z.object({
  results: z.object({
    bindings: z.array(
      z.object({ celex: z.object({ value: z.string() }), text: z.object({ value: z.url() }) }),
    ),
  }),
});

/**
 * What the article behind each annex restricts. The bans have exceptions, and most
 * also reach companies that a listed party owns; only the articles say which. An
 * annex that is not here is named by its number alone.
 */
const MEASURES: ReadonlyMap<string, string> = new Map([
  ['III', 'capital-market and lending restrictions'],
  ['IV', 'export ban on dual-use and Annex VII goods and technology'],
  ['V', 'capital-market and lending restrictions'],
  ['VI', 'capital-market and lending restrictions'],
  ['XII', 'capital-market and lending restrictions'],
  ['XIII', 'capital-market and lending restrictions'],
  ['XIV', 'transaction ban'],
  ['XV', 'broadcasting ban'],
  ['XIX', 'transaction ban'],
  ['XLII', 'port access and services ban'],
  ['XLIII', 'transaction ban'],
  ['XLIV', 'transaction ban'],
  ['XLV', 'transaction ban'],
  ['XLVI', 'landing and overflight ban'],
  ['XLVII', 'transaction ban'],
  ['XLIX', 'transaction ban'],
  ['L', 'transaction ban'],
  ['LIV', 'transaction ban'],
  ['LV', 'transaction ban'],
  ['LVI', 'transaction ban'],
]);

/** Column titles, in lower case. A column with any other title is kept as a feature under it. */
const DETAILS = 'identifying information';
const IMO_NUMBER = 'imo number';
const LISTED = 'date of listing';
/** The column of item numbers has no title in most tables. */
const ITEM_NUMBERS: ReadonlySet<string> = new Set(['', 'number']);
const NAME_TITLE = /\bname\b/iu;
/** Said beside {@link NAME_TITLE} by a column that names parties. Goods and zones have names too. */
const PARTY_TITLE = /\b(?:legal persons?|vessels?)\b/iu;

/**
 * The annexes that hold most entries, all in tables, with the columns their
 * identifiers and dates are read from. The limit on how much of a list one refresh may
 * delete would not catch the loss of one: Annex XLII is about a third of the list.
 */
const REQUIRED_TABLES: ReadonlyMap<string, readonly string[]> = new Map([
  ['IV', [DETAILS, LISTED]],
  ['XIV', []],
  ['XLII', [IMO_NUMBER]],
  ['XLIV', []],
  ['XLV', []],
]);

/** The largest share of vessels that may lack a seven-digit IMO number. More means that a column moved. */
const MAX_UNREAD_IMO_SHARE = 0.01;

/** The ingester for the parties named in Regulation 833/2014. */
export function buildEu833Ingester(config: ServerConfig): SanctionsIngester {
  const base = config.euPublicationsBaseUrl.replace(/\/$/u, '');
  return buildDocumentIngester({
    source: SOURCE,
    url: () => config.euPublicationsBaseUrl,
    read: async (signal, previous) => {
      const lookup = `${base}/webapi/rdf/sparql?query=${encodeURIComponent(VERSIONS_QUERY)}`;
      const versions = await fetchText(lookup, 'application/sparql-results+json', signal);
      const newest = newestVersion(versions);
      requireNotOlder(newest, previous?.publishedAt);
      const address = `${base}${newest.path}`;
      return readRegulation(await fetchText(address, 'application/xhtml+xml', signal));
    },
  });
}

/**
 * Fetch one text. A redirect fails the request instead of being followed: the
 * Publications Office redirects some of its HTTPS addresses to `http://` ones, which
 * would send the request unencrypted.
 */
function fetchText(url: string, accept: string, signal: AbortSignal): Promise<string> {
  const headers = { Accept: accept };
  return fetchDocument(url, { source: SOURCE, headers, redirect: 'manual', signal });
}

/** One version of the text. */
interface Version {
  /** `YYYY-MM-DD`, the date that the text itself carries as well. */
  date: string;
  /** The path of its address, which the lookup gives as an `http://` one. */
  path: string;
}

/** The newest version that is not dated in the future. */
function newestVersion(answer: string): Version {
  const today = new Date().toISOString().slice(0, 10);
  const [newest] = versionsIn(answer)
    .filter(({ date }) => date <= today)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!newest) throw layoutChanged(SOURCE, 'the version lookup found no text of the regulation.');
  return newest;
}

/**
 * Throws when a newer text is stored already. The Publications Office can leave
 * records out of an answer and still send status 200, and reading the text before the
 * last amendment would bring back parties it removed and drop those it added.
 */
function requireNotOlder(newest: Version, storedDate: string | undefined): void {
  if (storedDate === undefined || newest.date >= storedDate) return;
  throw serviceUnavailable(
    `${SOURCE}: the newest text the version lookup names is dated ${newest.date}, older than the stored one, dated ${storedDate}, which is kept.`,
    { source: SOURCE, reason: 'older_document' },
  );
}

function versionsIn(answer: string): Version[] {
  let json: unknown;
  try {
    json = JSON.parse(answer);
  } catch (cause) {
    throw layoutChanged(SOURCE, 'the version lookup did not answer in JSON.', cause);
  }
  const { data } = VersionsSchema.safeParse(json);
  if (!data) throw layoutChanged(SOURCE, 'the version lookup answered in another form.');
  return data.results.bindings.flatMap(({ celex, text }) => {
    const [, year, month, day] = /^02014R0833-(\d{4})(\d{2})(\d{2})$/u.exec(celex.value) ?? [];
    return year ? [{ date: `${year}-${month}-${day}`, path: new URL(text.value).pathname }] : [];
  });
}

/** A piece of the text in document order: a line, or a whole table. */
type Block = PageElement | string;

function isLine(block: Block): block is string {
  return typeof block === 'string';
}

/** Elements that start and end a line. */
const LINE_ELEMENTS: ReadonlySet<string> = new Set(['br', 'div', 'hr', 'li', 'p', 'title']);

/** What opens an amended passage, always a link of its own: `►C15`, `▼M43`. */
const AMENDMENT_MARK = /^\s*[►▼]\s*[A-Z]\w*\s*$/u;
/** What closes an amended passage, and the dashes that stand where an entry was deleted. */
const AMENDMENT_END = /◄|—{3,}/gu;

/** Every footnote of the regulation stands after its last annex, where it would read as that annex's. */
const FOOTNOTE_CLASS = 'footnote';

/** The lines and tables below `node`, without amendment marks, footnotes, and empty lines. */
function blocksIn(node: PageNode): Block[] {
  const blocks: Block[] = [];
  let line = '';
  const endLine = () => {
    const text = oneLine(line.replace(AMENDMENT_END, ' '));
    if (text) blocks.push(text);
    line = '';
  };
  const read = (child: PageNode) => {
    if ('value' in child) line += child.value;
    if (!isElement(child)) return;
    if (child.tagName === 'a' && AMENDMENT_MARK.test(publishedText(child))) return;
    if (attributeOf(child, 'class') === FOOTNOTE_CLASS) return;
    const isTable = child.tagName === 'table';
    const breaks = isTable || LINE_ELEMENTS.has(child.tagName);
    if (breaks) endLine();
    if (isTable) blocks.push(child);
    else childNodes(child).forEach(read);
    if (breaks) endLine();
  };
  childNodes(node).forEach(read);
  endLine();
  return blocks;
}

/** One annex that names parties. */
interface Annex {
  /** Its lines and tables, in order. */
  blocks: readonly Block[];
  /** The lines that say what it lists, joined. */
  heading: string;
  /** Its Roman numeral. */
  number: string;
}

/** One published entry: a table row's cells by column title, or a line of a list. */
interface Entry {
  annex: Annex;
  /** Each cell's lines. A list has one column, `Name`. */
  cells: ReadonlyMap<string, readonly string[]>;
  /** Its item number, where the annex numbers its entries. */
  itemNumber?: string;
  names: { aliases: NameRecord[]; name: string };
  /** The line that opens the part it stands in: `Part B – List of airports`. */
  part?: string;
}

/** Valid uppercase Roman numeral (1–399) with an optional single suffix letter excluding `I`/`V`/`X`/`L` (matches `XXIIIH`, `XXXVIIIA`, `XXXVIIIB`, `XXXVIIIC` and rejects `IIII`, `VV`, `VX`). */
const ROMAN_ANNEX =
  '(?:C{1,3}(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})|(?:XC|XL|LX{0,3}|X{1,3})(?:IX|IV|V?I{0,3})|IX|IV|V?I{1,3}|V)[A-HJ-KM-UWYZ]?';
const ANNEX_TITLE = new RegExp(`^ANNEX (${ROMAN_ANNEX})$`, 'u');
/** The text names its act, language, and date: `02014R0833 — EN — 27.11.2026 — 036.001`. */
const REFERENCE = /^02014R0833 — EN — (\d{1,2})\.(\d{1,2})\.(\d{4}) — /u;
/** Says that an annex lists parties. The annexes on goods, countries, and prices have no such line. */
const PARTY_HEADING = /\b(?:legal persons|list of (?:vessels|ports))\b/iu;
const PART = /^Part ([A-Z])\b/u;

/** Read the whole text. Throws when it was cut, is another text, or has a changed layout. */
function readRegulation(html: string): ListDocument {
  const blocks = blocksIn(parsePage(SOURCE, html));
  const reference = blocks.filter(isLine).find((line) => REFERENCE.test(line)) ?? '';
  const [, day = '', month = '', year = ''] = REFERENCE.exec(reference) ?? [];
  const publishedAt = calendarDate(year, month, day);
  if (!publishedAt) {
    throw layoutChanged(SOURCE, 'the document is not the English text of Regulation 833/2014.');
  }
  const entries = partyAnnexes(blocks).flatMap((annex) => [...entriesOf(annex)]);
  requireTables(entries);
  requireReferencedAnnexes(blocks);
  requireImoNumbers(entries);

  const usable = entries.filter(({ names }) => isUsableName(names.name));
  const rejected = { ...createRejections(), unusableName: entries.length - usable.length };
  return { designations: designationsOf(usable), publishedAt, rejected };
}

/**
 * Divide the text at the annexes' titles, and keep each annex whose first line says it
 * lists parties. A text can print a table in the annex before its own. In an annex of
 * parties, one titled with another annex's heading is that annex's, and is left out.
 * A table of parties in any other annex fails the text, since its entries would be lost.
 */
function partyAnnexes(blocks: readonly Block[]): Annex[] {
  const annexes: { blocks: Block[]; number: string }[] = [];
  for (const block of blocks) {
    const number = isLine(block) ? ANNEX_TITLE.exec(block)?.[1] : undefined;
    if (number) annexes.push({ number, blocks: [] });
    else annexes.at(-1)?.blocks.push(block);
  }
  /** What the annexes that list no party open with, in lower case. */
  const otherHeadings = new Set(
    annexes.flatMap(({ blocks: [first] }) =>
      first !== undefined && isLine(first) && !PARTY_HEADING.test(first) ? first.toLowerCase() : [],
    ),
  );
  return annexes.flatMap(({ number, blocks: held }) => {
    const [first] = held;
    if (first !== undefined && isLine(first) && PARTY_HEADING.test(first)) {
      const own = held.filter((block) => isLine(block) || !isTableUnder(otherHeadings, block));
      return [{ number, blocks: own, heading: own.filter(isHeading).join(' ') }];
    }
    if (MEASURES.has(number)) {
      throw layoutChanged(SOURCE, `Annex ${number} no longer says that it lists parties.`);
    }
    for (const block of held) {
      const titles = isLine(block) ? [] : titlesOf(block);
      if (titles.some((title) => NAME_TITLE.test(title) && PARTY_TITLE.test(title))) {
        throw layoutChanged(
          SOURCE,
          `Annex ${number} does not say that it lists parties, but has a table of them: ${titles.join(' | ').slice(0, 120)}`,
        );
      }
    }
    return [];
  });
}

/** True for a table with no name column that is titled, word for word, with one of `headings`. */
function isTableUnder(headings: ReadonlySet<string>, table: PageElement): boolean {
  const titles = titlesOf(table);
  return (
    !titles.some((title) => NAME_TITLE.test(title)) &&
    titles.some((title) => headings.has(title.toLowerCase()))
  );
}

/** A table's column titles: the cells of its first row that holds any text. */
function titlesOf(table: PageElement): string[] {
  for (const row of elementsIn(table, 'tr')) {
    const titles = cellsOf(row).map((cell) => blocksIn(cell).filter(isLine).join(' '));
    if (titles.some(Boolean)) return titles;
  }
  return [];
}

function cellsOf(row: PageElement): PageElement[] {
  return childNodes(row).filter(
    (cell): cell is PageElement =>
      isElement(cell) && (cell.tagName === 'td' || cell.tagName === 'th'),
  );
}

function isHeading(block: Block): block is string {
  return isLine(block) && PARTY_HEADING.test(block) && !PART.test(block);
}

/** The entries of an annex: the rows of its tables, or its lines where it has no table. */
function* entriesOf(annex: Annex): Generator<Entry> {
  const isTabular = !annex.blocks.every(isLine);
  let part: string | undefined;
  /** An item number that stands on a line of its own, before the name. */
  let numberAbove: string | undefined;
  for (const block of annex.blocks) {
    if (!isLine(block)) {
      for (const cells of rowsOf(annex, block)) yield entryOf(annex, cells, part);
    } else if (PART.test(block)) {
      part = block;
    } else if (block !== '[…]' && !PARTY_HEADING.test(block)) {
      // `[…]` stands in an annex or part that has no entry yet.
      if (isTabular) {
        throw layoutChanged(
          SOURCE,
          `Annex ${annex.number} has a line beside its table: ${block.slice(0, 120)}`,
        );
      }
      const [, number = numberAbove, name = ''] = /^(?:(\d+)\.(?:\s|$))?(.*)$/u.exec(block) ?? [];
      numberAbove = name ? undefined : number;
      const listed = checked(name).replace(/;(?:\s*and)?$/u, '');
      if (listed) {
        const cells = new Map([
          ['', number ? [number] : []],
          ['Name', [listed]],
        ]);
        yield entryOf(annex, cells, part);
      }
    }
  }
}

function entryOf(annex: Annex, cells: Entry['cells'], part: string | undefined): Entry {
  const titles = [...cells.keys()];
  const cellOf = (title: string | undefined) =>
    title === undefined ? [] : (cells.get(title) ?? []);
  const [itemNumber] = cellOf(titles.find((title) => ITEM_NUMBERS.has(title.toLowerCase())));
  return {
    annex,
    cells,
    names: readNames(cellOf(titles.find((title) => NAME_TITLE.test(title)))),
    ...(itemNumber && { itemNumber }),
    ...(part && { part }),
  };
}

/**
 * The rows of one table, by its column titles. A row whose every cell is empty held an
 * amendment mark or a deleted entry.
 */
function* rowsOf(annex: Annex, table: PageElement): Generator<Entry['cells']> {
  const fail = (detail: string) => layoutChanged(SOURCE, `Annex ${annex.number} has ${detail}`);
  let titles: string[] | undefined;
  for (const row of elementsIn(table, 'tr')) {
    const cells = cellsOf(row).map((cell) =>
      blocksIn(cell).map((block) => {
        if (isLine(block)) return checked(block);
        throw fail('a table inside a table.');
      }),
    );
    if (cells.every((lines) => lines.length === 0)) continue;
    const text = cells.map((lines) => lines.join(' ')).join(' | ');
    if (!titles) {
      titles = cells.map((lines) => lines.join(' '));
      if (!titles.some((title) => NAME_TITLE.test(title))) {
        throw fail(`a table with no name column: ${text.slice(0, 120)}`);
      }
      if (new Set(titles).size < titles.length) {
        throw fail(`a table with two columns of one title: ${text.slice(0, 120)}`);
      }
    } else if (cells.length === titles.length) {
      yield new Map(titles.map((title, at) => [title, cells[at] as string[]]));
    } else {
      throw fail(
        `a row of ${cells.length} cells under ${titles.length} columns: ${text.slice(0, 120)}`,
      );
    }
  }
}

/** A line of an entry. Throws for an amendment mark in a form that {@link blocksIn} does not take out. */
function checked(line: string): string {
  if (/[►▼]/u.test(line)) {
    throw layoutChanged(SOURCE, `an entry holds an amendment mark: ${line.slice(0, 120)}`);
  }
  return line;
}

/** The cell under a column title given in lower case. */
function cellUnder({ cells }: Entry, title: string): readonly string[] | undefined {
  for (const [published, lines] of cells) if (published.toLowerCase() === title) return lines;
  return;
}

/** Throws when an annex of {@link REQUIRED_TABLES} is missing, has no entry in a table, or lacks a column. */
function requireTables(entries: readonly Entry[]): void {
  const byAnnex = Map.groupBy(entries, ({ annex }) => annex.number);
  for (const [number, titles] of REQUIRED_TABLES) {
    const held = byAnnex.get(number);
    if (!held || held.some(({ annex }) => annex.blocks.every(isLine))) {
      throw layoutChanged(SOURCE, `Annex ${number} is missing or has no table of entries.`);
    }
    const missing = titles.find((title) => held.some((entry) => !cellUnder(entry, title)));
    if (missing) throw layoutChanged(SOURCE, `Annex ${number} has no column "${missing}".`);
  }
}

const ANNEX_KEYWORD = /\bAnnex(es)?\b/gu;
const ANNEX_SPACE = /\s+/uy;
const ANNEX_NUMERAL = new RegExp(ROMAN_ANNEX, 'uy');
const ANNEX_WORD_CHAR = /[\p{L}\p{N}_]/uy;
const ANNEX_COMMA = /,\s+/uy;
const ANNEX_CONJUNCTION = /,?\s+(?:and|or)\s+/uy;
/**
 * What follows `Annex <N>` (or `Annexes …`) when the citation belongs to another legal act
 * (`to Regulation (EU) 2021/821`, `to Decision 2014/512/CFSP`, `of Council Directive …`,
 * `to this Decision`, `to UN Security Council Resolution …`),
 * never `to this Regulation` or `by Regulation (EU) 2025/2033`.
 */
const EXTERNAL_ACT_FOLLOW =
  /(?:,\s+(?:Part|Section)\s+[A-Z0-9]{1,8},?)?\s+(?:to|of)\s+(?:(?:(?:Council|Commission|Implementing|Delegated|Framework|that)\s+){0,3}(?:Regulation|Decision|Directive)|this\s+(?:Decision|Directive)|the\s+(?:(?:Council|Commission)\s+(?:(?:Implementing|Delegated|Framework)\s+){0,2}(?:Regulation|Decision|Directive)|Agreement|Convention|Protocol|Treaty)|(?:Council\s+)?(?:Common\s+Position|Joint\s+Action)|(?:the\s+)?(?:UN|United\s+Nations)\s+Security\s+Council\s+Resolutions?)\b/iuy;

/** Match a sticky pattern at `at`, returning the end index on a hit. */
function matchAt(pattern: RegExp, line: string, at: number): number | undefined {
  pattern.lastIndex = at;
  const match = pattern.exec(line);
  return match ? at + match[0].length : undefined;
}

/** Read one uppercase Roman-numeral annex identifier at `at`, bounded away from following word characters. */
function readAnnexNumeral(line: string, at: number): [string, number] | undefined {
  ANNEX_NUMERAL.lastIndex = at;
  const match = ANNEX_NUMERAL.exec(line);
  if (!match) return undefined;
  const end = at + match[0].length;
  if (matchAt(ANNEX_WORD_CHAR, line, end) !== undefined) return undefined;
  return [match[0], end];
}

/**
 * Collect own-regulation annex numbers cited in one enacting-article line: singular
 * (`Annex XIX`) and plural (`Annexes II, VII and XXIII`), skipping citations to
 * another act (`Annex I to Regulation (EU) 2021/821`).
 */
function collectAnnexReferences(line: string, out: Set<string>): void {
  ANNEX_KEYWORD.lastIndex = 0;
  for (;;) {
    const keyword = ANNEX_KEYWORD.exec(line);
    if (!keyword) return;
    const afterSpace = matchAt(ANNEX_SPACE, line, keyword.index + keyword[0].length);
    if (afterSpace === undefined) continue;
    const first = readAnnexNumeral(line, afterSpace);
    if (!first) continue;

    const numbers = [first[0]];
    let pos = first[1];
    if (keyword[1]) {
      for (;;) {
        const afterComma = matchAt(ANNEX_COMMA, line, pos);
        if (afterComma === undefined) break;
        const next = readAnnexNumeral(line, afterComma);
        if (!next) break;
        numbers.push(next[0]);
        pos = next[1];
      }
      const afterConjunction = matchAt(ANNEX_CONJUNCTION, line, pos);
      if (afterConjunction !== undefined) {
        const last = readAnnexNumeral(line, afterConjunction);
        if (last) {
          numbers.push(last[0]);
          pos = last[1];
        }
      }
    }

    ANNEX_KEYWORD.lastIndex = pos;
    if (matchAt(EXTERNAL_ACT_FOLLOW, line, pos) !== undefined) continue;
    for (const number of numbers) out.add(number);
  }
}

/**
 * Throws when any own-regulation annex cited in the enacting articles before the
 * first `ANNEX <N>` title has no `ANNEX <N>` title line. A dropped title merges that
 * annex into the one before it, silently losing or misattributing entries.
 */
function requireReferencedAnnexes(blocks: readonly Block[]): void {
  const referenced = new Set<string>();
  const titled = new Set<string>();
  for (const block of blocks) {
    if (!isLine(block)) continue;
    const title = ANNEX_TITLE.exec(block)?.[1];
    if (title) titled.add(title);
    else if (titled.size === 0) collectAnnexReferences(block, referenced);
  }
  const missing = [...referenced.difference(titled)];
  const [only] = missing;
  if (only === undefined) return;
  const detail =
    missing.length === 1
      ? `Annex ${only} is referenced in the articles but has no title.`
      : `Annexes ${missing.join(', ')} are referenced in the articles but have no title.`;
  throw layoutChanged(SOURCE, detail);
}

function requireImoNumbers(entries: readonly Entry[]): void {
  const vessels = entries.filter((entry) => entityType(entry) === 'vessel');
  const unread = vessels.filter(
    (entry) => !/^\d{7}$/u.test(cellUnder(entry, IMO_NUMBER)?.join(' ') ?? ''),
  );
  if (unread.length > MAX_UNREAD_IMO_SHARE * vessels.length) {
    throw layoutChanged(
      SOURCE,
      `${unread.length} of ${vessels.length} vessels have no seven-digit IMO number.`,
    );
  }
}

/**
 * Each entry under its ID: the annex, the part, and the item number, or the name where
 * the annex numbers nothing. Entries that would share one are told apart by their
 * content, and an entry printed twice in full is stored once.
 */
function designationsOf(entries: readonly Entry[]): NormalizedDesignation[] {
  const byKey = Map.groupBy(entries, ({ annex, itemNumber, names, part = '' }) =>
    entryKey('annex', annex.number, PART.exec(part)?.[1] ?? '', itemNumber ?? names.name),
  );
  return [...byKey].flatMap(([key, held]) => {
    const distinct = new Map(held.map((entry) => [JSON.stringify([...entry.cells]), entry]));
    return [...distinct].map(([content, entry]) =>
      designationOf(entry, distinct.size > 1 ? `${key}-${contentSuffix(content)}` : key),
    );
  });
}

/** `Articles 2(7), 2a(7) and 2b(1)`, `Article 5ag, point (c)`: what a heading cites. */
const ARTICLES =
  /\barticles?\s\d+[a-z]*(?:\(\w+\))*(?:(?:,| and)\s\d+[a-z]*(?:\(\w+\))*)*(?:, point \(\w\))?/iu;

/**
 * An annex or part for legal persons alone lists organizations. One that also covers
 * natural persons, or lists ports, does not say what a row is.
 */
function entityType({ annex, part = '' }: Entry): EntityType {
  const heading = `${annex.heading} ${part}`;
  if (/\blist of vessels\b/iu.test(heading)) return 'vessel';
  const isUnstated = /\bnatural\b|(?<!\blegal\s)\bpersons\b|\blist of ports\b/iu.test(heading);
  return isUnstated ? 'unknown' : 'organization';
}

function designationOf(entry: Entry, sourceEntryId: string): NormalizedDesignation {
  const { annex, cells, names, part } = entry;
  const measure = MEASURES.get(annex.number);
  const article = ARTICLES.exec(annex.heading)?.[0].replace(/^a/u, 'A');
  const details = readDetails(cellUnder(entry, DETAILS) ?? []);
  const identifiers: IdentifierRecord[] = [];
  const features: FeatureRecord[] = part ? [{ type: 'Part', value: part }] : [];
  let designationDate: string | undefined;
  for (const [title, lines] of cells) {
    const known = title.toLowerCase();
    if (known === DETAILS || ITEM_NUMBERS.has(known) || NAME_TITLE.test(title)) continue;
    for (const text of statementsIn(lines).filter(componentText)) {
      const date = publishedDate(text);
      if (known === IMO_NUMBER) identifiers.push({ type: 'IMO Number', value: text });
      // `Date of application` and `Entry into force` are the day a ban starts, which can
      // be months after the listing, so they are never read as its date.
      else if (known === LISTED && date) designationDate = date;
      else features.push({ type: title, value: date ?? text });
    }
  }
  return {
    id: `${SOURCE}:${sourceEntryId}`,
    source: SOURCE,
    sourceEntryId,
    primaryName: names.name,
    entityType: entityType(entry),
    program: `Annex ${annex.number}${measure ? `: ${measure}` : ''}`,
    legalBasis: `Regulation (EU) No 833/2014${article ? `, ${article}` : ''}`,
    ...(designationDate && { designationDate }),
    payload: {
      aliases: names.aliases,
      addresses: details.addresses,
      identifiers: [...identifiers, ...details.identifiers],
      datesOfBirth: [],
      nationalities: [],
      features: [...features, ...details.features],
    },
  };
}

/** A cell's text. One that gives several grounds opens each with its article, and each is a statement of its own. */
function statementsIn(lines: readonly string[]): string[] {
  const statements: string[] = [];
  for (const line of lines) {
    if (statements.length === 0 || /^Article\s\d/u.test(line)) statements.push(line);
    else statements.push(`${statements.pop()} ${line}`);
  }
  return statements;
}

/** `12.9.2014` or `12 March 2022` as `YYYY-MM-DD`; undefined for any other text. */
function publishedDate(text: string): string | undefined {
  const [, day, month, year] = /^(\d{1,2})[. ](\d{1,2}|[a-z]+)[. ](\d{4})$/iu.exec(text) ?? [];
  return day && month && year ? calendarDate(year, month, day) : undefined;
}

/** What divides the values of a cell outside brackets, matched together with the brackets. */
const DIVIDERS = {
  /** A comma also stands inside names (`Manufacture, and Export of …`) and addresses. */
  text: /[(（]|[)）]|;/gu,
  /** `1026604933475 (OGRN), 6660017837 (TIN)`: a comma after a bracket divides too. */
  numbers: /[(（]|[)）]|;|(?<=\)),/gu,
  /** `info@example.com, sales@example.com`: neither an email nor a web address holds a space. */
  webAddresses: /[(（]|[)）]|;|,\s|\sand\s/gu,
};

/** Divide the values of a cell, without the `and` before the last and marks left at an end. */
function divide(text: string, dividers: RegExp = DIVIDERS.text): string[] {
  const values: string[] = [];
  let depth = 0;
  let from = 0;
  for (const { 0: mark, index } of text.matchAll(dividers)) {
    if (/[(（]/u.test(mark)) depth++;
    else if (/[)）]/u.test(mark)) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      values.push(text.slice(from, index));
      from = index + mark.length;
    }
  }
  values.push(text.slice(from));
  return values
    .map((value) =>
      value
        .trim()
        .replace(/^and\s/u, '')
        .replace(/[,;]$/u, '')
        .trim(),
    )
    .filter((value) => /[\p{L}\p{N}]/u.test(value));
}

/** One labelled value of a cell: `Local name: …`, `Telephone: …`. */
interface LabelledValue {
  /** Empty where the cell opens with a line that has no label. */
  label: string;
  value: string;
}

const LABEL = /^(\p{L}[\p{L}\p{N} .()/-]{0,40}?)\s?:\s?(.*)$/u;
/** `Website http://…`, printed without its colon. */
const WEBSITE_LABEL = /^(websites?)\s(https?:.*)$/iu;

/** A cell's lines as labelled values. A line without a label continues the value before it. */
function labelledValues(lines: readonly string[]): LabelledValue[] {
  const values: LabelledValue[] = [];
  for (const line of lines) {
    const [, label, value = ''] = WEBSITE_LABEL.exec(line) ?? LABEL.exec(line) ?? [];
    const last = values.at(-1);
    // A web address on a line of its own is a value, not a label `https`.
    if (label && !/^https?$/iu.test(label)) values.push({ label, value });
    else if (last) last.value = `${last.value} ${line}`.trim();
    else values.push({ label: '', value: line });
  }
  return values;
}

/** A label run on inside another line: `Yilufa Electronics Ltd. Local name: …`. */
const INNER_NAME_LABEL = /\s(?=(?:local names?|a\.?k\.?a\.?|alias(?:es)?)\s?:)/iu;
/** `Kavya (formerly Hana)`, `STORMBRINGER (ex KRITI VIGOR)`; the last bracket can be missing. */
const FORMER_NAMES = /^(.+?)\s?\((?:formerly|ex)\s([^()]+)\)?$/u;

/**
 * Read a name cell: the name, up to the first label, then lines of labelled names.
 * The labels vary (`Local name`, `A.k.a`, `Chinese company name`), and each of them
 * introduces a name.
 */
function readNames(cell: readonly string[]): Entry['names'] {
  const lines = cell.flatMap((line) => line.split(INNER_NAME_LABEL));
  const firstLabel = lines.findIndex((line, at) => at > 0 && LABEL.test(line));
  const nameEnd = firstLabel === -1 ? lines.length : firstLabel;
  const published = lines.slice(0, nameEnd).join(' ');
  const [, name = published, former = ''] = FORMER_NAMES.exec(published) ?? [];
  const aliases = [
    ...divide(former).map((alias): NameRecord => ({ name: alias, nameType: 'fka' })),
    ...labelledValues(lines.slice(nameEnd))
      .flatMap(({ value }) => divide(value))
      .map((alias): NameRecord => {
        const formerName = /^(.+?)\s?\(former name\)$/iu.exec(alias)?.[1];
        return { name: formerName ?? alias, nameType: formerName ? 'fka' : 'aka' };
      }),
  ].filter((alias) => isUsableName(alias.name));
  return { name, aliases: [...new Map(aliases.map((alias) => [alias.name, alias])).values()] };
}

/** Contact labels, with the ones the EU's financial sanctions list is stored under. */
const CONTACTS: readonly { label: RegExp; type: string }[] = [
  { label: /^(?:tele)?phones?(?:\(s\))?$/iu, type: 'Phone Number' },
  { label: /^websites?$/iu, type: 'Website' },
  { label: /^e-?mails?$/iu, type: 'Email Address' },
];

/** `Registration number`, or `Registration No. (INN)`, whose bracket says which number it is and is kept. */
const REGISTRATION_LABEL = /^registration (?:number|no\.?)(?: ?\([^()]+\))?$/iu;

/** Read the `Identifying Information` column: addresses, contact details, and numbers. */
function readDetails(cell: readonly string[]) {
  const addresses: AddressRecord[] = [];
  const identifiers: IdentifierRecord[] = [];
  const features: FeatureRecord[] = [];
  const identify = (type: string, values: readonly string[]) =>
    identifiers.push(...values.filter(componentText).map((value) => ({ type, value })));
  for (const { label, value } of labelledValues(cell)) {
    const contact = CONTACTS.find((known) => known.label.test(label))?.type;
    if (contact) {
      identify(
        contact,
        divide(value, DIVIDERS[contact === 'Phone Number' ? 'text' : 'webAddresses']),
      );
    } else if (REGISTRATION_LABEL.test(label)) {
      const type = label.endsWith(')') ? label : 'Registration number';
      identify(type, divide(value, DIVIDERS.numbers));
    } else if (/^address(?:es|\(es\))?$/iu.test(label)) {
      addresses.push(...divide(value).map((full) => ({ full })));
    } else if (componentText(value)) {
      const type = label || 'Identifying Information';
      features.push({ type, value: publishedDate(value) ?? value });
    }
  }
  return { addresses, features, identifiers };
}
