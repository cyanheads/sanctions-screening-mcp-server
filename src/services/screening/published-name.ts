/**
 * @fileoverview Reading a published cell that holds a company's name and, in the
 * parentheses that end it, what else the publisher says about it: other and former
 * names, subsidiaries, and other parties the entry includes. The US agencies'
 * tables and notices print whole entries this way.
 *
 * Only what ends the cell is read. A parenthesis inside a name (`Aerosun (Limited)
 * Group`), or one that holds nothing but a legal form or `Group`, is part of the name.
 * @module services/screening/published-name
 */

import { readName } from '@/services/screening/name-reading.js';
import { fold } from '@/services/screening/text-matching.js';
import type { NameRecord } from '@/services/screening/types.js';

/** One company as a cell names it. */
export interface CellReading {
  aliases: NameRecord[];
  /** Other parties the cell says the entry includes, each read as a cell of its own. */
  includes: CellReading[];
  name: string;
  /** How many aliases the cell says it holds, when it says so: `including three aliases: …`. */
  statedAliases?: number;
  /** Companies the cell names as subsidiaries, each read as a cell of its own. */
  subsidiaries: CellReading[];
  /** Closing-parenthesis clauses or pieces that hold label text rather than a company name. */
  unparsed: string[];
}

/** One outermost parenthesis of a text: where it stands, and what it holds. */
export interface Parenthesis {
  end: number;
  start: number;
  text: string;
}

/** Published text on one line, its layout white space (wraps, no-break spaces) read as one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** The outermost parentheses of a text, in order. One that never closes is not counted. */
export function parentheses(text: string): Parenthesis[] {
  const found: Parenthesis[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '(') {
      if (depth === 0) start = at;
      depth++;
    } else if (text[at] === ')' && depth > 0) {
      depth--;
      if (depth === 0) found.push({ start, end: at + 1, text: text.slice(start + 1, at) });
    }
  }
  return found;
}

/** `text` divided at each match of `separator`, a global pattern, that stands outside parentheses. */
export function divideOutside(text: string, separator: RegExp): string[] {
  const inside = parentheses(text);
  const pieces: string[] = [];
  let from = 0;
  let next = 0;
  for (const { 0: matched, index } of text.matchAll(separator)) {
    while ((inside[next]?.end ?? Number.POSITIVE_INFINITY) <= index) next++;
    if ((inside[next]?.start ?? Number.POSITIVE_INFINITY) < index) continue;
    pieces.push(text.slice(from, index));
    from = index + matched.length;
  }
  return [...pieces, text.slice(from)].map(oneLine);
}

/** True for text whose every word is a legal form: `Ltd.`, `Limited`, `Co., Ltd.`. */
export function isLegalForm(text: string): boolean {
  const { parts } = readName(text, 'entity');
  return parts.length > 0 && parts.every(({ kind }) => kind === 'form');
}

/**
 * A name's words with every legal form in one spelling, so that `Novogene Company
 * Limited` and `Novogene Co., Ltd.` are the same company.
 */
export function companyKey(name: string): string {
  return readName(name, 'entity')
    .parts.map(({ text }) => text)
    .join(' ');
}

/**
 * An `and` between two names: one that follows an abbreviation no name goes on
 * after (`X Co., Ltd. and Y`). Any other can be a word of the name: `Iron and Steel`.
 */
const AND_AFTER_FORM = String.raw`(?<=\b(?:Co|Corp|Inc|Ltd)\.?|\b(?:Limited|LLC)),?\s+and\s+`;

/** What divides companies. A period with a space on each side is a mistyped comma: `Co., Ltd. . Kiekert USA Inc.`. */
const COMPANY_SEPARATOR = new RegExp(String.raw`,|(?<= )\.(?= )|${AND_AFTER_FORM}`, 'giu');

/**
 * Divide a list of companies at the commas outside parentheses. A legal form goes
 * back to the name before it (`X Co., Ltd.`), and so does text after one of the
 * parent's own short names (`SMIC, Americas`).
 */
export function divideCompanies(text: string, parentNames: readonly string[] = []): string[] {
  const parents = new Set(parentNames.map(fold));
  const names: string[] = [];
  for (const piece of divideOutside(text, COMPANY_SEPARATOR)) {
    const name = piece.replace(/^and\s+/u, '');
    if (!name) continue;
    const last = names.at(-1);
    const ownWords = name.slice(0, parentheses(name)[0]?.start);
    if (last !== undefined && (isLegalForm(ownWords) || parents.has(fold(last)))) {
      names[names.length - 1] = `${last}, ${name}`;
    } else names.push(name);
  }
  return names;
}

/** `including three aliases:`, `and one alias:`. */
const STATED_ALIASES = /^(?:and|including)\s+(\w+)\s+alias(?:es)?:\s*/iu;
const NUMBER_WORDS = 'zero one two three four five six seven eight nine ten'.split(' ');

/** A count written out or in digits; undefined for any other word. */
function readCount(word: string): number | undefined {
  const count = /^\d+$/u.test(word) ? Number(word) : NUMBER_WORDS.indexOf(word.toLowerCase());
  return count < 0 ? undefined : count;
}

/** Text that no company's name holds: a label, or a sentence, that was not read as one. */
export const NOT_A_NAME =
  /[:;•]|^(?:also known as|and|formerly|includ(?:es|ing))\b|\b(?:affiliates?|subsidiar(?:y|ies))\b/iu;

/**
 * A bare closing parenthesis whose text opens with a non-name lead or carries a colon
 * or bullet, so it stays whole in `unparsed` before semicolon or `and` division.
 */
const UNPARSED_CLAUSE = /[:•]|^(?:also known as|and|formerly|includ(?:es|ing))\b/iu;

/** Says which kind of name follows, for every name up to the next label. */
const NAME_LABEL = /^(?:and\s+)?(?:(formerly)(?:\s+known\s+as)?|also\s+known\s+as)\s+/iu;

const SEMICOLON = /;/gu;
const INNER_ALIAS_SEPARATOR = new RegExp(
  String.raw`\s+and\s+(?=(?:also|formerly)\s+known\s+as\s)|${AND_AFTER_FORM}`,
  'giu',
);

/** The names one parenthesis gives. */
interface AliasClause {
  aliases: NameRecord[];
  /** True for one that only gives a name: `(CATL)`. */
  bare: boolean;
  stated?: number;
  unparsed: string[];
}

/**
 * Read a parenthesis of names: `CATL`, `formerly X Limited (ZEMIC)`, `also known as
 * X; Y; and formerly known as Z`, `including two aliases: X; and Y`. Non-name clauses
 * and pieces go to `unparsed` rather than `aliases`.
 */
function readAliases(text: string): AliasClause {
  const lead = STATED_ALIASES.exec(text);
  const stated = readCount(lead?.[1] ?? '');
  const body = text.slice(lead?.[0].length);
  if (
    !lead &&
    !NAME_LABEL.test(body) &&
    (UNPARSED_CLAUSE.test(body) ||
      (divideOutside(body, SEMICOLON).length === 1 && NOT_A_NAME.test(body)))
  ) {
    return { aliases: [], bare: false, unparsed: [text] };
  }
  let bare = !lead;
  let nameType: NameRecord['nameType'] = 'aka';
  const aliases: NameRecord[] = [];
  const { pieces, unparsed } = divideAliases(body, stated);
  for (const piece of pieces) {
    const label = NAME_LABEL.exec(piece);
    if (label) {
      bare = false;
      nameType = label[1] ? 'fka' : 'aka';
    }
    const value = piece.slice(label?.[0].length);
    // A name can have a short name of its own: `formerly X Limited (ZEMIC)`.
    const { closing, name } = splitCell(value);
    if (NOT_A_NAME.test(name)) {
      unparsed.push(value);
      continue;
    }
    aliases.push({ name, nameType });
    for (const held of closing) {
      const candidate = held.replace(NAME_LABEL, '');
      if (NOT_A_NAME.test(candidate)) unparsed.push(held);
      else aliases.push({ name: candidate, nameType });
    }
  }
  return { aliases, bare, unparsed, ...(stated === undefined ? {} : { stated }) };
}

/**
 * Divide a list of aliases at its semicolons and the `and`s sure to stand between
 * names, keeping unlabelled non-name clauses whole in `unparsed`. Where that leaves
 * fewer than the list says it holds (`including two aliases: Akesu Huafu and Aksu
 * Huafu Dyed Melange Yarn`), every `and` divides, if that gives the number stated.
 */
function divideAliases(
  list: string,
  stated: number | undefined,
): { pieces: string[]; unparsed: string[] } {
  // An `and` that opens the list joins nothing, so it stays for the caller to see.
  const stripAnd = (pieces: string[], offset: number) =>
    pieces
      .map((piece, at) => (at + offset === 0 ? piece : piece.replace(/^and\s+/iu, '')))
      .filter(Boolean);
  const pieces: string[] = [];
  const unparsed: string[] = [];
  for (const clause of stripAnd(divideOutside(list, SEMICOLON), 0)) {
    if (!NAME_LABEL.test(clause) && NOT_A_NAME.test(clause)) {
      unparsed.push(clause);
    } else {
      pieces.push(...stripAnd(divideOutside(clause, INNER_ALIAS_SEPARATOR), pieces.length));
    }
  }
  if (stated === undefined || unparsed.length > 0 || pieces.length >= stated) {
    return { pieces, unparsed };
  }
  const atEveryAnd = stripAnd(
    pieces.flatMap((name) => divideOutside(name, /\s+and\s+/giu)),
    0,
  );
  return { pieces: atEveryAnd.length === stated ? atEveryAnd : pieces, unparsed };
}

const SUBSIDIARIES = /^(?:and\s+)?(?:[^:()]*\s)?subsidiar(?:y|ies):\s*(.+)$/iu;
const INCLUDES = /^includes\s+(.+)$/iu;

/** True for what a closing parenthesis holds when it is the end of the name itself: `(Limited)`, `(Group)`. */
function endsName(text: string): boolean {
  return /^\s*(?:group|holdings?)\s*$/iu.test(text) || isLegalForm(text);
}

/**
 * A cell's name, and what each parenthesis that ends the cell holds, in order. A
 * period or comma after the last one belongs to neither.
 */
function splitCell(cell: string): { closing: string[]; name: string } {
  const text = oneLine(cell).replace(/\)[.,;]+$/u, ')');
  const closing: string[] = [];
  let end = text.length;
  for (const last of parentheses(text).reverse()) {
    if (last.end !== end || last.start === 0 || endsName(last.text)) break;
    closing.push(oneLine(last.text));
    end = text[last.start - 1] === ' ' ? last.start - 1 : last.start;
  }
  // `X Co.—(including …)`: the dash is not the name's.
  const name = closing.length > 0 ? text.slice(0, end).replace(/\s?\p{Pd}$/u, '') : text;
  return { closing: closing.reverse(), name };
}

/**
 * Read `Name (…)(…)`. Each parenthesis that ends the cell is a list of
 * subsidiaries, a list of names, the parties the entry includes, or, with no
 * label, a short name.
 */
export function readNameCell(cell: string): CellReading {
  return readCompany(cell, true);
}

/** {@link readNameCell}. No publisher lists the subsidiaries or included parties of another, so `isParent` ends the descent. */
function readCompany(cell: string, isParent: boolean): CellReading {
  const { closing, name } = splitCell(cell);
  const aliases: NameRecord[] = [];
  const includeLists: string[] = [];
  const shortNames: string[] = [];
  const subsidiaryLists: string[] = [];
  const unparsed: string[] = [];
  let statedAliases: number | undefined;
  for (const held of closing) {
    const subsidiaries = isParent ? SUBSIDIARIES.exec(held)?.[1] : undefined;
    const included = isParent ? INCLUDES.exec(held)?.[1] : undefined;
    if (subsidiaries) subsidiaryLists.push(subsidiaries);
    else if (included) includeLists.push(included);
    else {
      const clause = readAliases(held);
      aliases.push(...clause.aliases);
      unparsed.push(...clause.unparsed);
      if (clause.bare) shortNames.push(...clause.aliases.map(({ name }) => name));
      statedAliases ??= clause.stated;
    }
  }
  return {
    name,
    aliases,
    includes: includeLists
      .flatMap((list) => divideCompanies(list, shortNames))
      .map((other) => readCompany(other, false)),
    subsidiaries: subsidiaryLists
      .flatMap((list) => divideCompanies(list, shortNames))
      .map((subsidiary) => readCompany(subsidiary, false)),
    unparsed,
    ...(statedAliases === undefined ? {} : { statedAliases }),
  };
}
