/**
 * @fileoverview Exact identifier matching for `sanctions_screen_identifier`: the
 * published-label → category table and the per-category normalizers that turn a
 * stored identifier, and a caller's value, into the same comparison key. Kept
 * beside `text-matching` (the name path) because the two index the same
 * designations for different lookups; nothing here scores — two keys are equal
 * or they are not.
 * @module services/screening/identifier-matching
 */

import { type LabelledNumber, labelledNumber } from '@/services/screening/labelled-number.js';
import { compatibilityText } from '@/services/screening/text-matching.js';
import type { IdentifierRecord } from '@/services/screening/types.js';

/** The identifier categories a caller can restrict a lookup to. */
export const IDENTIFIER_TYPES = [
  'imo',
  'swift_bic',
  'digital_currency_address',
  'passport',
  'national_id',
] as const;

/** A named identifier category. */
export type IdentifierType = (typeof IDENTIFIER_TYPES)[number];

/** A stored identifier's category — `other` when neither its label nor its value names one. */
export type IdentifierCategory = IdentifierType | 'other';

/**
 * Published labels per category, lowercased with whitespace collapsed. Labels
 * vary by list (the UN publishes passports under Spanish and French labels too,
 * and one national-ID label with an embedded line break), so a label is looked
 * up in the same folded form.
 *
 * `national_id` holds every label that names a government-issued personal
 * identity number, under whatever local name. Tax, electoral, residence, and
 * refugee numbers are not identity numbers, and a label lists also use for
 * companies (`Identification Number`, `UAE Identification`) names no category,
 * so those stay `other`: only an `any` lookup reaches them.
 */
const LABEL_CATEGORIES: ReadonlyMap<string, IdentifierType> = new Map([
  // OFAC, UK, EU
  ['vessel registration identification', 'imo'],
  ['imo number', 'imo'],
  ['imo (vessel identification)', 'imo'],
  // EU, OFAC
  ['swift bic', 'swift_bic'],
  ['swift/bic', 'swift_bic'],
  // Every list; OFAC and UN variants
  ['passport', 'passport'],
  ['diplomatic passport', 'passport'],
  ['national passport', 'passport'],
  ['british national overseas passport', 'passport'],
  ['stateless person passport', 'passport'],
  ['número de pasaporte', 'passport'],
  ['numéro de passeport', 'passport'],
  // OFAC, EU, UK, UN
  ['national id no.', 'national_id'],
  ['national identification card', 'national_id'],
  ['national identifier', 'national_id'],
  ['national identification number', 'national_id'],
  ['tazkira national id card', 'national_id'],
  // OFAC, under each country's own name for the number
  ['c.u.r.p.', 'national_id'],
  ['cedula no.', 'national_id'],
  ['d.n.i.', 'national_id'],
  ['national foreign id number', 'national_id'],
  ['personal id card', 'national_id'],
  ['c.u.i.', 'national_id'],
  ['turkish identification number', 'national_id'],
  ["citizen's card number", 'national_id'],
  ['ssn', 'national_id'],
  ['numero de identidad', 'national_id'],
  ['kenyan id no.', 'national_id'],
  ['moroccan personal id no.', 'national_id'],
  ['bosnian personal id no.', 'national_id'],
  ['cnp (personal numerical code)', 'national_id'],
  ['n.i.e.', 'national_id'],
  ['tarjeta de identidad', 'national_id'],
  ['federal id card', 'national_id'],
  // EU
  ['social security number', 'national_id'],
]);

/** OFAC labels each currency's address `Digital Currency Address - <code>`. */
const DIGITAL_CURRENCY_LABEL_PREFIX = 'digital currency address - ';

/**
 * Labels of contact details, whose values are never split: a phone field can hold
 * several numbers, and what stands beside one (`Fax +7 …`) is not an identifier's label.
 */
const CONTACT_LABELS: ReadonlySet<string> = new Set([
  'website',
  'email address',
  'phone number',
  'fax number',
]);

/**
 * Classify a published identifier. Its value decides only under a label that
 * names no category, when the value itself names one: `IMO` with exactly seven
 * digits, or a SWIFT/BIC label with a code of that shape.
 */
function identifierCategory(
  foldedLabel: string,
  value: string,
  labelled: LabelledNumber | undefined,
): IdentifierCategory {
  if (foldedLabel.startsWith(DIGITAL_CURRENCY_LABEL_PREFIX)) return 'digital_currency_address';
  const category = LABEL_CATEGORIES.get(foldedLabel);
  if (category) return category;
  if (labelled?.category === 'swift_bic') return 'swift_bic';
  const imo = labelled?.category === 'imo' ? `IMO${labelled.number}` : value;
  return /^IMO[0-9]{7}$/u.test(foldIdentifier(imo)) ? 'imo' : 'other';
}

/**
 * Characters every key drops: whitespace, the punctuation and dashes numbers are
 * printed with, and characters that print as nothing.
 */
const SEPARATORS = /[\s./,:#()+\p{Pd}\u{2212}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** NFKC, uppercase, and {@link SEPARATORS} dropped — the key for every category but wallets. */
function foldIdentifier(value: string): string {
  return compatibilityText(value).toUpperCase().replace(SEPARATORS, '');
}

/** A single-case string — bech32 and cashaddr are invalid in mixed case. */
function singleCase(value: string): boolean {
  return value === value.toLowerCase() || value === value.toUpperCase();
}

/**
 * A wallet address's key. Hex (`0x…`), bech32 (`bc1…`, `ltc1…`, `bnb1…`), and
 * cashaddr encodings are case-insensitive, so they fold to lowercase — an EIP-55
 * checksummed ETH address matches its lowercase form. Every other shape (base58:
 * legacy BTC, TRX, SOL, XMR, …) is case-significant and compares exactly.
 */
function walletKey(value: string): string {
  const compact = compatibilityText(value).replace(SEPARATORS, '');
  if (/^0x[0-9a-f]+$/iu.test(compact)) return compact.toLowerCase();
  if (/^(?:bc|ltc|bnb)1[02-9ac-hj-np-z]+$/iu.test(compact) && singleCase(compact)) {
    return compact.toLowerCase();
  }
  const cashaddr = /^(?:bitcoincash)?([qp][02-9ac-hj-np-z]{41})$/iu.exec(compact);
  if (cashaddr?.[1] && singleCase(compact)) return cashaddr[1].toLowerCase();
  return compact;
}

/**
 * The comparison key of `value` under `category`'s rule: IMO numbers drop a
 * leading `IMO` and a word for "number" after it, SWIFT/BIC codes compare on
 * their first eight characters (a branch BIC11 matches its institution's BIC8),
 * wallet addresses fold case by shape, and every other category uses the common
 * fold. Empty when nothing is left to compare.
 */
export function identifierKey(category: IdentifierCategory, value: string): string {
  switch (category) {
    case 'imo':
      return foldIdentifier(value).replace(/^IMO(?:N[OR]|NUMBER)?/u, '');
    case 'swift_bic':
      return foldIdentifier(value).slice(0, 8);
    case 'digital_currency_address':
      return walletKey(value);
    default:
      return foldIdentifier(value);
  }
}

/**
 * The key of a value as a whole, label included. A SWIFT/BIC code's label is taken
 * off even here: a key of eight characters would hold the label and not the code.
 */
function wholeKey(
  category: IdentifierCategory,
  value: string,
  labelled: LabelledNumber | undefined,
): string {
  const code = category === 'swift_bic' && labelled?.category === 'swift_bic';
  return identifierKey(category, code ? labelled.number : value);
}

/** What a published identifier is indexed under. */
export interface PublishedKeys {
  category: IdentifierCategory;
  key: string;
  /** The key of the number alone, where the list prints a label in the value. */
  numberKey?: string;
}

/** The category and keys of an identifier as a list publishes it: its label (`type`) and its value. */
export function publishedKeys(label: string, value: string): PublishedKeys {
  const folded = label.replace(/\s+/gu, ' ').trim().toLowerCase();
  const labelled = CONTACT_LABELS.has(folded) ? undefined : labelledNumber(value);
  const category = identifierCategory(folded, value, labelled);
  const key = wholeKey(category, value, labelled);
  if (!labelled || category === 'digital_currency_address') return { category, key };
  const numberKey = identifierKey(category, labelled.number);
  return numberKey === '' || numberKey === key ? { category, key } : { category, key, numberKey };
}

/** One `(category, key)` pair a stored identifier must equal to match. */
export interface IdentifierProbe {
  category: IdentifierCategory;
  key: string;
}

const ALL_CATEGORIES: readonly IdentifierCategory[] = [...IDENTIFIER_TYPES, 'other'];

/**
 * The probes a caller's value runs as: one per category it may match, each
 * keyed under that category's rule, and where the value is a label and a number,
 * the same again for the number alone. `any` probes every category, including the
 * values classified as `other` — but a number whose label names a category in
 * that one only, so `IMO: 9299719` never reaches a registration number of the
 * same digits. `other` probes that category alone — the non-document identifiers
 * (registration, tax, and legal-entity numbers, …), never a passport, national
 * ID, IMO number, SWIFT/BIC code, or wallet. A named type is probed whatever the
 * label names. Empty when the value normalizes to nothing under every rule it
 * runs as.
 */
export function identifierProbes(
  value: string,
  type: IdentifierCategory | 'any',
): IdentifierProbe[] {
  const categories = type === 'any' ? ALL_CATEGORIES : [type];
  const labelled = labelledNumber(value);
  const probes = categories.map((category) => ({
    category,
    key: wholeKey(category, value, labelled),
  }));
  if (labelled) {
    const named = type === 'any' && labelled.category ? [labelled.category] : categories;
    for (const category of named) {
      const key = identifierKey(category, labelled.number);
      if (!probes.some((probe) => probe.category === category && probe.key === key)) {
        probes.push({ category, key });
      }
    }
  }
  return probes.filter((probe) => probe.key.length > 0);
}

/**
 * The same published identifier: a number marked `Fraudulent` and the same number
 * unmarked are two, and so is one number printed with two notes or different dates.
 */
const sameIdentifier = (a: IdentifierRecord, b: IdentifierRecord): boolean =>
  a.type === b.type &&
  a.value === b.value &&
  a.country === b.country &&
  a.issueDate === b.issueDate &&
  a.issueDateCirca === b.issueDateCirca &&
  a.validFrom === b.validFrom &&
  a.expirationDate === b.expirationDate &&
  a.expirationDateCirca === b.expirationDateCirca &&
  a.validity === b.validity &&
  a.note === b.note;

/** `held` with each identifier of `more` it does not already list appended, in order. */
export function mergeIdentifiers(
  held: readonly IdentifierRecord[],
  more: readonly IdentifierRecord[],
): IdentifierRecord[] {
  const merged = [...held];
  for (const identifier of more) {
    if (!merged.some((kept) => sameIdentifier(kept, identifier))) merged.push(identifier);
  }
  return merged;
}
