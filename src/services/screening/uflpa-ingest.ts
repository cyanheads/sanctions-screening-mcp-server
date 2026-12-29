/**
 * @fileoverview Reader for the UFLPA Entity List, which Homeland Security keeps as
 * tables on a web page: one for each clause of section 2(d)(2)(B) of the Uyghur
 * Forced Labor Prevention Act that has entities, under a heading that cites the
 * clause and says what it covers. A row is a company and its effective date.
 *
 * A company can be in several tables, spelled and dated differently in each. It is
 * one entry here, with every section and each section's own date.
 * @module services/screening/uflpa-ingest
 */

import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
  entryKey,
  fetchDocumentContent,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import {
  attributeOf,
  elementsIn,
  lineText,
  type PageElement,
  parsePage,
} from '@/services/screening/html-page.js';
import {
  calendarDate,
  createRejections,
  type IngestRejections,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import {
  type CellReading,
  divideCompanies,
  divideOutside,
  readNameCell,
} from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import { fold } from '@/services/screening/text-matching.js';
import type { FeatureRecord, NormalizedDesignation } from '@/services/screening/types.js';

const SOURCE = 'dhs_uflpa';

/** The sections that have entities. Clause (iv), on exporters, has its heading and no table. */
const SECTIONS = ['i', 'ii', 'v'].map((clause) => `Section 2(d)(2)(B)(${clause})`);

/** The heading over a table. */
interface Heading {
  /** What the section covers, in the page's words. */
  description: string;
  section: string;
}

/** One company in one row. */
interface Listing extends Heading {
  /** The row's name cell, when it says more than the names read from it. */
  cell?: string;
  company: CellReading;
  /** The effective date, `YYYY-MM-DD`; undefined when the page's text is no calendar date. */
  date?: string;
  key: string;
  /** The effective date as published. */
  publishedDate: string;
}

/** The ingester for the UFLPA Entity List. */
export function buildUflpaIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.dhsUflpaUrl;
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

/** Read the whole page. Throws when it was cut, is another page, or a table is not as expected. */
function readPage(html: string): ListDocument {
  const listings: Listing[] = [];
  const rejected = createRejections();
  const read = new Set<string>();
  let heading: Heading | undefined;
  let publishedAt: string | undefined;
  for (const element of elementsIn(parsePage(SOURCE, html))) {
    if (element.tagName === 'table') {
      if (!heading) throw layoutChanged(SOURCE, 'a table stands under no section heading.');
      if (read.has(heading.section)) {
        throw layoutChanged(SOURCE, `two tables stand under ${heading.section}.`);
      }
      read.add(heading.section);
      listings.push(...readTable(element, heading, rejected));
    } else if (/^(?:p|h[1-6])$/u.test(element.tagName)) {
      heading = readHeading(lineText(element)) ?? heading;
    } else if (attributeOf(element, 'class')?.split(/\s+/u).includes('last-updated')) {
      publishedAt ??= readDate(lineText(element).replace(/^Last Updated:\s*/iu, ''));
    }
  }
  const missing = SECTIONS.filter((section) => !read.has(section));
  if (missing.length > 0) throw layoutChanged(SOURCE, `no table for ${missing.join(', ')}.`);
  return {
    designations: [...Map.groupBy(listings, ({ key }) => key).values()].map(toEntry),
    rejected,
    ...(publishedAt ? { publishedAt } : {}),
  };
}

/** The heading a paragraph is: a description that ends with, or opens with, the citation. */
function readHeading(text: string): Heading | undefined {
  const section = /Section 2\(d\)\(2\)\(B\)\([ivx]+\)/u.exec(text)?.[0];
  if (!section || !(text.startsWith(section) || text.endsWith(section))) return;
  const description = text
    .replace(section, '')
    .replace(/^[\s\p{Pd}:]+/u, '')
    .trim();
  return description ? { description, section } : undefined;
}

/** The companies of one table. Throws where its columns, or the cells of a row, are not the two expected. */
function readTable(table: PageElement, heading: Heading, rejected: IngestRejections): Listing[] {
  const { section } = heading;
  const [columns = [], ...rows] = elementsIn(table, 'tr').map((row) =>
    elementsIn(row, 'th', 'td').map(lineText),
  );
  const [name = '', date = '', ...more] = columns;
  if (
    !/^(?:Name of Entity|Entity Name)$/iu.test(name) ||
    !/^Effective Date$/iu.test(date) ||
    more.length > 0
  ) {
    throw layoutChanged(SOURCE, `the ${section} table has the columns ${JSON.stringify(columns)}.`);
  }
  const listings = rows.flatMap((cells) => {
    // An empty row is left behind by an edit.
    if (cells.every((text) => text === '')) return [];
    const [cell, publishedDate, ...extra] = cells;
    if (cell === undefined || publishedDate === undefined || extra.length > 0) {
      throw layoutChanged(
        SOURCE,
        `a row of the ${section} table has ${cells.length} cells, not 2.`,
      );
    }
    return readRow(cell, publishedDate, heading, rejected);
  });
  if (!listings.some((listing) => listing.date)) {
    throw layoutChanged(SOURCE, `no row of the ${section} table has a name and a readable date.`);
  }
  return listings;
}

/** The companies of one row: one, unless the row names its subsidiaries too. */
function readRow(
  cell: string,
  publishedDate: string,
  heading: Heading,
  rejected: IngestRejections,
): Listing[] {
  if (!isUsableName(cell)) {
    rejected.unusableName++;
    return [];
  }
  const { companies, whole } = readCell(cell);
  const date = readDate(publishedDate);
  return companies.flatMap((company) => {
    const key = entryKey(company.name);
    if (!key) {
      rejected.missingIdentifier++;
      return [];
    }
    return {
      ...heading,
      company,
      key,
      publishedDate,
      ...(date ? { date } : {}),
      ...(whole ? {} : { cell }),
    };
  });
}

/** `X and its …`: whatever follows is about X, and no company's name goes on so. */
const AND_ITS = /,?\s+and\s+its\s+/giu;
/** Subsidiaries by name: `subsidiary Y`, `subsidiaries: Y`, `eight Zhuhai-based subsidiaries, which include Y, and Z`. */
const NAMED_SUBSIDIARIES =
  /^(?:[^,:()]*\s)?subsidiar(?:y|ies)[,:]?\s+(?:(?:which\s+include|including):?\s+)?([\p{Lu}\p{N}].*)$/u;
/** Parties that the listing covers and does not name: `X and Subsidiaries`. */
const AND_UNNAMED =
  /,?\s+and\s+(?:(?:affiliated|all|and|any|other|subordinate)\s+){0,4}(?:affiliates|entities|subsidiaries)\.?$/iu;

/** A company with every subsidiary and included party its parentheses name. */
function flattenCompany(company: CellReading): CellReading[] {
  return [company, ...company.subsidiaries, ...company.includes];
}

/**
 * Read a name cell. A company that a row names as another's subsidiary or included
 * party is listed as much as its parent, so it is read as a company of its own.
 * `whole` is false when the cell says more than the single company's names do:
 * subsidiaries, included parties, unparsed bracket text, or a stated alias count
 * other than the names found.
 */
function readCell(cell: string): { companies: CellReading[]; whole: boolean } {
  const [owner = '', ...others] = divideOutside(cell, AND_ITS);
  if (others.length > 0) {
    const named = others.flatMap((text) =>
      divideCompanies(NAMED_SUBSIDIARIES.exec(text)?.[1] ?? ''),
    );
    return {
      companies: [owner, ...named].flatMap((name) => flattenCompany(readNameCell(name))),
      whole: false,
    };
  }
  const alone = cell.replace(AND_UNNAMED, '');
  const company = readNameCell(alone);
  const companies = flattenCompany(company);
  const { aliases, statedAliases = aliases.length, unparsed } = company;
  const complete =
    alone === cell &&
    companies.length === 1 &&
    statedAliases === aliases.length &&
    unparsed.length === 0;
  return { companies, whole: complete };
}

/** A date as the page writes one: `August 3, 2026`, or `10/28/2026`. */
function readDate(text: string): string | undefined {
  const written = /^(\p{L}+)\.? (\d{1,2}),? (\d{4})$/u.exec(text);
  const [, month, day, year] = written ?? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(text) ?? [];
  return month && day && year ? calendarDate(year, month, day) : undefined;
}

/** One company's entry, from every row that lists it. */
function toEntry(listings: readonly Listing[]): NormalizedDesignation {
  const [{ key, company }] = listings as [Listing, ...Listing[]];
  const known = new Set([fold(company.name)]);
  const features = new Map<string, FeatureRecord>();
  for (const { date, description, publishedDate, section } of listings) {
    for (const feature of [
      { type: section, value: description },
      { type: `Effective Date, ${section}`, value: date ?? publishedDate },
    ]) {
      if (feature.value) features.set(JSON.stringify(feature), feature);
    }
  }
  const [firstDate] = listings.flatMap(({ date }) => date ?? []).sort();
  const cells = new Set(listings.flatMap(({ cell }) => cell ?? []));
  return {
    id: `${SOURCE}:${key}`,
    source: SOURCE,
    sourceEntryId: key,
    primaryName: company.name,
    entityType: 'organization',
    program: [...new Set(listings.map(({ section }) => section))].join('; '),
    ...(firstDate ? { designationDate: firstDate } : {}),
    payload: {
      aliases: listings
        .flatMap((listing) => listing.company.aliases)
        .filter(({ name }) => {
          const folded = fold(name);
          return !known.has(folded) && known.add(folded);
        }),
      addresses: [],
      identifiers: [],
      datesOfBirth: [],
      nationalities: [],
      features: [...features.values()],
      ...(cells.size > 0 ? { remarks: [...cells].join('\n') } : {}),
    },
  };
}
