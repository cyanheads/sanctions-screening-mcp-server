/**
 * @fileoverview Reader for the terrorist entities listed under Canada's Criminal Code:
 * the Regulations Establishing a List of Entities, SOR/2002-284, in the XML that the
 * Justice Department consolidates them in and keeps in its own public repository.
 *
 * Each entity is an item of one text: its name, then brackets that hold its other
 * names. The item's `fid` lasts while its text is edited, so it is the entry's ID. The
 * text marks no one as a person, so an entry has no type, and it gives no date of
 * listing: the date on an item is the day its present wording took effect.
 * @module services/screening/ca-terror-ingest
 */

import { Readable } from 'node:stream';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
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
import { divideOutside, oneLine, parentheses } from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { type OrderedElement, parseXml, parseXmlInOrder } from '@/services/screening/xml.js';
import {
  requireCompleteDocument,
  scanRecordFragments,
  startTagAttribute,
} from '@/services/screening/xml-stream.js';

const SOURCE = 'ca_terror';

/** The regulation's own number. Its French text has another, `DORS/2002-284`. */
const INSTRUMENT = 'SOR/2002-284';

/** The ingester for the entities listed under the Criminal Code. */
export function buildCaTerrorIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.caTerrorUrl;
  return buildDocumentIngester({
    source: SOURCE,
    url,
    read: async (signal) => {
      const headers = { Accept: 'application/xml, text/xml, */*' };
      const { text, localCopy } = await fetchDocumentContent(url(), {
        source: SOURCE,
        headers,
        signal,
      });
      return { ...(await readRegulations(text)), ...(localCopy ? { localCopy } : {}) };
    },
  });
}

/** Read the whole regulation. Throws when it was cut or is another document. */
async function readRegulations(text: string): Promise<ListDocument> {
  let publishedAt: string | undefined;
  const document = requireCompleteDocument(Readable.from([text]), SOURCE, (startTag) => {
    if (!/^<Regulation[\s/>]/u.test(startTag)) {
      throw layoutChanged(
        SOURCE,
        `the document opens with ${startTag.slice(0, 80)}, not <Regulation>.`,
      );
    }
    publishedAt = isoDocumentDate(startTagAttribute(startTag, 'lims:current-date'));
  });
  const designations: NormalizedDesignation[] = [];
  const rejected = createRejections();
  let instrument: string | undefined;
  for await (const { name, xml } of scanRecordFragments(document, ['InstrumentNumber', 'Item'])) {
    if (name === 'InstrumentNumber') {
      instrument ??= componentText(parseXml(xml)[name]);
      continue;
    }
    // The number stands before the list.
    if (instrument !== INSTRUMENT) break;
    const designation = readItem(xml, rejected);
    if (designation) designations.push(designation);
  }
  if (instrument !== INSTRUMENT) {
    throw layoutChanged(
      SOURCE,
      `the regulation is ${instrument ?? 'unnumbered'}, not ${INSTRUMENT}.`,
    );
  }
  return { designations, rejected, ...(publishedAt ? { publishedAt } : {}) };
}

/** One item as a designation. Undefined, and counted, without an ID or a name. */
function readItem(xml: string, rejected: IngestRejections): NormalizedDesignation | undefined {
  const startTag = xml.slice(0, xml.indexOf('>') + 1);
  const sourceEntryId = startTagAttribute(startTag, 'lims:fid');
  if (!sourceEntryId) {
    rejected.missingIdentifier++;
    return;
  }
  const published = itemText(xml);
  const { aliases, name } = readNames(published);
  if (!isUsableName(name)) {
    rejected.unusableName++;
    return;
  }
  const inForce = isoDocumentDate(startTagAttribute(startTag, 'lims:inforce-start-date'));
  return {
    id: `${SOURCE}:${sourceEntryId}`,
    source: SOURCE,
    sourceEntryId,
    primaryName: name,
    entityType: 'unknown',
    program: 'Criminal Code',
    legalBasis: INSTRUMENT,
    payload: {
      aliases: aliases.map((alias) => ({ name: alias, nameType: 'aka' })),
      addresses: [],
      datesOfBirth: [],
      identifiers: [],
      nationalities: [],
      features: inForce ? [{ type: 'inforce-start-date', value: inForce }] : [],
      remarks: published,
    },
  };
}

/** An item's one text, on one line. Throws where it holds anything else, such as a list of its own. */
function itemText(xml: string): string {
  const [item] = parseXmlInOrder(xml).children as OrderedElement[];
  const [text, ...more] = (item?.children ?? []).filter(
    (child) => typeof child !== 'string' || child.trim(),
  );
  if (text === undefined || typeof text === 'string' || text.name !== 'Text' || more.length > 0) {
    throw layoutChanged(
      SOURCE,
      `an item holds something other than one text: ${xml.slice(0, 200)}`,
    );
  }
  return oneLine(plainText(text));
}

/** An element's text, passages marked as French included. Throws for an element of any other kind. */
function plainText({ children }: OrderedElement): string {
  return children
    .map((child) => {
      if (typeof child === 'string') return child;
      if (child.name === 'Language') return plainText(child);
      throw layoutChanged(SOURCE, `an item's text holds <${child.name}>.`);
    })
    .join('');
}

/** What opens the bracket that lists an entity's other names. */
const ALSO_KNOWN = /^also known (?:among other names )?as:? /iu;

/** Words that introduce a name, in a form this reader does not divide. No name in the list opens or reads so. */
const UNREAD_CLAUSE = /^(?:also|formerly|previously|or|a\.?k\.?a\.?) |\bknown (?:as|by|under)\b/iu;

/** Read an item: its name, then each bracket. Throws for text that belongs to neither. */
function readNames(item: string): { aliases: string[]; name: string } {
  const fail = (detail: string) => layoutChanged(SOURCE, `${detail}: ${item.slice(0, 200)}`);
  if (!bracketsPair(item)) throw fail('an item has a bracket with no partner');
  const brackets = parentheses(item);
  const outside = brackets.map(({ end }, at) => item.slice(end, brackets[at + 1]?.start));
  if (outside.some((text) => text.trim())) throw fail('an item has text after a bracket');

  const name = oneLine(item.slice(0, brackets[0]?.start));
  const aliases = brackets
    .map(({ text }) => oneLine(text))
    .flatMap((held) =>
      ALSO_KNOWN.test(held) ? divideNames(held.replace(ALSO_KNOWN, '')) : [held],
    );
  // `HQN or HN` is two names. One in a name's own bracket, `(ISCAP or ISCA)`, stays with it.
  const holdsTwo = (alias: string) => divideOutside(alias, / or /gu).length > 1;
  if ([name, ...aliases].some((text) => UNREAD_CLAUSE.test(text)) || aliases.some(holdsTwo)) {
    throw fail('an item gives other names in a form not known');
  }
  const distinct = new Set(aliases.map(withoutQuotes).filter(isUsableName));
  distinct.delete(name);
  return { aliases: [...distinct], name };
}

function bracketsPair(text: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth++;
    else if (char === ')') depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** `“Islamic Resistance Movement”` without the quotes around it. */
function withoutQuotes(name: string): string {
  return /^[“"](.+)[”"]$/u.exec(name)?.[1] ?? name;
}

/** A comma, but for the two in `Marxism, Leninism, Maoism`, which one published name holds. */
const COMMA = /,(?!(?<=\b(?:Marxism|Leninism),) (?:Leninism|Maoism)\b)/gu;

/**
 * Divide a list of names at the commas outside inner brackets. Its last part is one
 * name where it opens with `and`, and otherwise two around their last `and`: a name
 * can hold the word as well, in any part. One item says `et` instead.
 */
function divideNames(list: string): string[] {
  const names = divideOutside(list, COMMA);
  const last = names.pop() as string;
  const joined = /^(?:and|et) (.+)$/u.exec(last)?.[1];
  return [...names, ...(joined ? [joined] : divideAtLast(last))];
}

/** `text` divided at its last `and` outside inner brackets, or its last `et` where it has none. */
function divideAtLast(text: string): string[] {
  for (const word of [' and ', ' et ']) {
    const names = divideOutside(text, new RegExp(word, 'gu'));
    const last = names.pop() as string;
    if (names.length > 0) return [names.join(word), last];
  }
  return [text];
}
