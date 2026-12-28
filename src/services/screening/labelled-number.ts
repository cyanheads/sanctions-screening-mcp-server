/**
 * @fileoverview Splits a value holding one label and one number (`INN: 7831000122`,
 * `7706061801 (INN)`) into the two. Lists print labels inside identifier values and
 * callers type them, so the identifier index and the lookup both read a value
 * through this one function: a number then matches whichever side labelled it.
 *
 * The split is anchored on the first and last digits, never on a list of labels:
 * what stands before the first digit's word and after the last digit's word is a
 * label, a letter series of the number (`SE 012820`, `HRB 81573`), or a sign that
 * the field holds something else, and only the first of those is taken off. Every
 * step is one pass over the value, so the cost is linear in its length.
 * @module services/screening/labelled-number
 */

import { compatibilityText } from '@/services/screening/text-matching.js';

/** A value's number, without its label. */
export interface LabelledNumber {
  /** The identifier category the label itself names, when it names one. */
  category?: 'imo' | 'swift_bic';
  number: string;
}

/**
 * Abbreviations the lists use as labels, inside values or as an identifier's
 * type, that are too short to be told from a series prefix (`HRB`, `PS`) by
 * length. Without the dots some are printed with (`C.U.R.P.`).
 */
const ABBREVIATIONS: ReadonlySet<string> = new Set([
  'BIC',
  'BIK',
  'BIN',
  'BRN',
  'CBLS',
  'CIN',
  'CNIC',
  'CNP',
  'CRN',
  'CUD',
  'CUI',
  'CUIT',
  'CURP',
  'DNI',
  'DUNS',
  'FEIN',
  'ICP',
  'ID',
  'IFE',
  'IMO',
  'INN',
  'ISIN',
  'KPP',
  'LEI',
  'MMSI',
  'MSN',
  'NIC',
  'NIE',
  'NIP',
  'NIT',
  'NUIT',
  'OGRN',
  'OKPO',
  'PAN',
  'RFC',
  'RIF',
  'RNE',
  'RTN',
  'RUC',
  'SRN',
  'SSN',
  'TIN',
  'UEN',
  'UNP',
  'USCC',
  'VAT',
  'ИНН',
  'КПП',
  'ОГРН',
  'УНН',
  'УНП',
]);

/** Words that mean "number" at the end of a label, without a closing `.` or `°`. */
const NUMBER_WORDS: ReadonlySet<string> = new Set([
  'N°',
  'NO',
  'NR',
  'NRO',
  'NUM',
  'NUMBER',
  'NUMERO',
  'NÚMERO',
  'NUMÉRO',
  'NUMMER',
]);

/** A word this long in a label is a word, not the letter series of a number. */
const WORD_LENGTH = 5;
/** A letter series is at most this many letters per word, and this many words (`B CH 4930920`). */
const SERIES_WORD_LENGTH = 3;
const SERIES_WORDS = 2;
/** The shortest wallet address. No series prefix precedes a run this long, so any text before it is a label. */
const WALLET_LENGTH = 26;

const DIGIT = /\p{N}/u;
const LETTER = /\p{L}/u;
const DASH = /[\p{Pd}\u{2212}]/u;
/** Ends the word a number is in, going back from its first digit. */
const BEFORE_NUMBER = /[\s:#]/u;
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const BIC = /^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u;
const BIC_LABEL_WORDS: ReadonlySet<string> = new Set([
  'SWIFT',
  'BIC',
  'CODE',
  'NO',
  'NR',
  'NUMBER',
]);
/** A closing remark that carries a date (`dated 27/07/1992`, `(expires on 16 Dec. 2029)`). */
const DATE_REMARK = /\s\(?(?:dated|issued|expir(?:es|ed|y)|valid)\s/iu;

const words = (text: string): string[] => text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const letterCount = (text: string): number => text.match(/\p{L}/gu)?.length ?? 0;
/** The last whitespace-separated word of a trimmed text, uppercase, without closing dots or dashes. */
function lastWord(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || DASH.test(text[end - 1] ?? ''))) end--;
  let start = end;
  while (start > 0 && !/[\s(]/u.test(text[start - 1] ?? '')) start--;
  return text.slice(start, end).toUpperCase();
}

const isAbbreviation = (word: string): boolean => ABBREVIATIONS.has(word.replaceAll('.', ''));

/** Text beside a number that reads as words: a word of some length, or a label's abbreviation. */
const readsAsWords = (text: string): boolean =>
  text
    .toUpperCase()
    .split(/[^\p{L}\p{M}.]+/u)
    .some((word) => letterCount(word) >= WORD_LENGTH || isAbbreviation(word));

/** True when a trimmed text ends the way a label does: `:`, `#`, a dash after a space, or a word for "number". */
function endsAsLabel(text: string): boolean {
  const last = text.at(-1) ?? '';
  if (last === ':' || last === '#') return true;
  if (DASH.test(last) && /\s/u.test(text.at(-2) ?? '')) return true;
  return NUMBER_WORDS.has(lastWord(text));
}

/** True when a text names a SWIFT/BIC code and holds one: another identifier, never a label. */
function holdsBic(text: string): boolean {
  const held = words(text.toUpperCase());
  return held.some((word) => word === 'SWIFT' || word === 'BIC') && held.some((w) => BIC.test(w));
}

/** A BIC-shaped code with nothing around it but `SWIFT`, `BIC`, and `code`; a BIC need hold no digit. */
function labelledBic(text: string): LabelledNumber | undefined {
  const held = words(text.toUpperCase());
  let start = 0;
  let end = held.length;
  while (start < end && BIC_LABEL_WORDS.has(held[start] ?? '')) start++;
  while (end > start && BIC_LABEL_WORDS.has(held[end - 1] ?? '')) end--;
  const label = [...held.slice(0, start), ...held.slice(end)];
  if (!label.some((word) => word === 'SWIFT' || word === 'BIC')) return;
  const number = held.slice(start, end).join('');
  return BIC.test(number) ? { category: 'swift_bic', number } : undefined;
}

/** What precedes the number: the label taken off, and the number's own letter series. */
interface Lead {
  label: string;
  series: string;
}

/**
 * Read the text before a number's first word as a label, a letter series, or a
 * label and then a series. Undefined when it is something else, so the value
 * stays whole.
 */
function readLead(text: string): Lead | undefined {
  const lead = text.trim();
  if (!LETTER.test(lead)) return { label: '', series: '' };
  // A list separator before the number means something else came first.
  if (/[/;|&]$/u.test(lead) || holdsBic(lead)) return;
  if (endsAsLabel(lead)) return { label: lead, series: '' };
  const parts = lead.split(/\s+/u);
  let count = parts.length;
  while (count > 0 && isSeriesWord(parts[count - 1] ?? '')) count--;
  if (parts.length - count <= SERIES_WORDS) {
    const label = parts.slice(0, count).join(' ');
    const series = parts.slice(count).join(' ');
    if (label === '') return { label, series };
    if (endsAsLabel(label) || readsAsWords(label)) return { label, series };
  }
  return readsAsWords(lead) ? { label: lead, series: '' } : undefined;
}

const isSeriesWord = (word: string): boolean =>
  word.length <= SERIES_WORD_LENGTH &&
  /^\p{L}+$/u.test(word) &&
  !isAbbreviation(word.toUpperCase()) &&
  !NUMBER_WORDS.has(word.toUpperCase());

/** True when a text after a number is a remark on it: bracketed, after a comma or a dash, or words. */
function isRemark(text: string): boolean {
  if (text.includes(':') || holdsBic(text)) return false;
  const first = text[0] ?? '';
  const marked = first === ',' || DASH.test(first) || (first === '(' && text.endsWith(')'));
  return marked ? letterCount(text) >= 2 : readsAsWords(text);
}

/**
 * The number between the first and last digits' words, when that is one number:
 * one word, or words that each hold a digit. A series and a number printed with
 * "No" between them (`4507 No 336855`) are one number too.
 */
function oneNumber(text: string): string | undefined {
  if (/[:;,|\r\n]/u.test(text)) return;
  const parts = text.split(/\s+/u);
  const [series, no, rest] = parts;
  if (parts.length === 3 && no !== undefined && NUMBER_WORDS.has(lastWord(no))) {
    return /^\p{N}+$/u.test(series ?? '') && /^\p{N}+$/u.test(rest ?? '')
      ? `${series} ${rest}`
      : undefined;
  }
  return parts.every((part) => DIGIT.test(part)) ? text : undefined;
}

/** Cut a closing remark that carries a date, whose digits are not an identifier's. */
function withoutDateRemark(text: string): string {
  const at = text.search(DATE_REMARK);
  if (at < 0 || !DIGIT.test(text.slice(0, at))) return text;
  const remark = text.slice(at);
  return remark.includes(':') || /\p{N}{5}/u.test(remark) ? text : text.slice(0, at).trimEnd();
}

/** The index a trailing `(remark)` starts at when it touches the number, else the text's length. */
function gluedRemarkStart(text: string): number {
  const open = text.indexOf('(');
  return open >= 0 && letterCount(text.slice(open)) >= 2 ? open : text.length;
}

/** The end of a label the number touches (`No.96/184442`, `N°235`, `INN-7831000122`), or 0. */
function gluedLabelEnd(word: string): number {
  const match = /^(\p{L}+°?)[\p{Pd}./]*/u.exec(word);
  const [whole = '', label = ''] = match ?? [];
  const separated = whole.length > label.length || label.endsWith('°');
  if (!separated || !DIGIT.test(word.slice(whole.length))) return 0;
  const name = label.toUpperCase();
  return NUMBER_WORDS.has(name) || ABBREVIATIONS.has(name) ? whole.length : 0;
}

/**
 * A wallet address after any text without a digit. Nothing else published runs
 * this long, so whatever stands before it is its label; and a base58 address can
 * hold no digit, which {@link aroundDigits} needs to find a number at all.
 */
function labelledAddress(text: string): LabelledNumber | undefined {
  let start = text.length;
  while (start > 0 && !BEFORE_NUMBER.test(text[start - 1] ?? '')) start--;
  const lead = text.slice(0, start);
  const address = text.slice(start);
  return address.length >= WALLET_LENGTH &&
    /^[a-z0-9]+$/iu.test(address) &&
    LETTER.test(lead) &&
    !DIGIT.test(lead)
    ? { number: address }
    : undefined;
}

/**
 * The number between a value's first and last digits, with the label before it
 * and the remark after it taken off. `split` says one already was.
 */
function aroundDigits(text: string, split: boolean): LabelledNumber | undefined {
  const firstDigit = text.search(DIGIT);
  if (firstDigit < 0) return;
  let start = firstDigit;
  while (start > 0 && !BEFORE_NUMBER.test(text[start - 1] ?? '')) start--;
  let afterDigits = text.length;
  while (!DIGIT.test(text[afterDigits - 1] ?? '')) afterDigits--;
  let end = afterDigits;
  while (end < text.length && !/[\s,]/u.test(text[end] ?? '')) end++;

  // A dash that touches the number after a space (`INN -7725413350`) ends the label.
  let from = start;
  while (DASH.test(text[from] ?? '')) from++;
  const lead = readLead(from > start ? `${text.slice(0, start)} -` : text.slice(0, start));
  if (!lead) return;
  from += gluedLabelEnd(text.slice(from, end));

  const to = afterDigits + gluedRemarkStart(text.slice(afterDigits, end));
  const tail = text.slice(to).trim();
  const remark = LETTER.test(tail) ? tail : '';
  if (remark !== '' && !isRemark(remark)) return;

  const digits = text.slice(from, to).trim();
  const number = oneNumber(digits);
  const taken = `${lead.label} ${text.slice(start, from)} ${remark}`;
  if (number === undefined || !(split || LETTER.test(taken) || number !== digits)) return;
  const namesImo = words(taken.toUpperCase()).includes('IMO');
  return {
    ...(namesImo ? { category: 'imo' as const } : {}),
    number: lead.series ? `${lead.series} ${number}` : number,
  };
}

/**
 * Split a value that holds one label and one number, or a number and a remark on
 * it. Undefined when the value is a bare number, holds none, or holds more than
 * one — a field bundling several identifiers never reads as one of them.
 */
export function labelledNumber(value: string): LabelledNumber | undefined {
  // `№` and `º` are spelled out first: NFKC would make `Nº155` read `No155`, letters and all.
  const text = compatibilityText(value.replace(/№/gu, 'N°').replace(/º/gu, '°'))
    .replace(INVISIBLE, '')
    .trim();
  const undated = withoutDateRemark(text);
  return (
    labelledBic(text) ??
    labelledAddress(undated) ??
    aroundDigits(undated, undated.length < text.length)
  );
}
