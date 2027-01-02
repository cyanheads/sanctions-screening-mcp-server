/**
 * @fileoverview Reads a name into its parts, the query and every listed name
 * alike: its own words, its initials, and the legal forms and articles beside
 * them. Each part counts once however it is spelled, so `Acme PJSC`,
 * `Acme P.J.S.C.`, and `Acme Public Joint Stock Company` are one name to every
 * pass that reads parts.
 *
 * Separate letters are read by whose name it is. In a person's they are
 * initials: `S.A. Hassan`. In any other they are one word written with dots,
 * which may be a legal form: `S.A.` is `sa`, `M.S.D.` is `msd`.
 * @module services/screening/name-reading
 */

import {
  COMPOUND_FORMS,
  FORM_SPELLINGS,
  NOT_LEGAL_FORMS,
  PLAIN_FORMS,
  SHORT_FORMS,
} from '@/services/screening/legal-forms.js';
import { type FoldedToken, fold, foldedTokens } from '@/services/screening/text-matching.js';

/** Whose name it is: a person's, or that of a company, a vessel, or an aircraft. */
export type NameOwner = 'entity' | 'person';

/** One part of a name. */
export interface NamePart {
  /**
   * `word` and `letter` are the name's own and say which party it is. A `letter`
   * is an initial or two, or a syllable as short: it says too little to find a
   * name by. `form` is a legal form, a ship's prefix, or a country code.
   * `particle` is an article or a preposition.
   */
  readonly kind: 'form' | 'letter' | 'particle' | 'word';
  /** Its romanization when it is written in the Russian alphabet, else `text`. */
  readonly latin: string;
  /** Whether it is a form read from separate letters, which can also be someone's initials: `S.A.`. */
  readonly spelledInLetters: boolean;
  /** Folded and joined: `msd` for `M.S.D.`. For a form, its canonical spelling. */
  readonly text: string;
  /** How many words of the name, as typed, it is. */
  readonly tokenCount: number;
}

/** A name read into parts. */
export interface NameReading {
  /** Every form the name has, by canonical spelling. `Public Company Limited` has three. */
  readonly forms: ReadonlySet<string>;
  /** Whether it has a word of its own beside letters, forms, and articles. */
  readonly hasWord: boolean;
  /**
   * A short form or ship's prefix that opens the name and may be its own word:
   * `SC Johnson`, `M/S Acme`. It is set apart like any form, and a match that
   * lacks it has to hold nothing else (see `name-scoring`).
   */
  readonly openingForm: string | undefined;
  /** The words and initials: what says which party it is. Every word when the name has nothing else. */
  readonly own: readonly NamePart[];
  readonly owner: NameOwner;
  readonly parts: readonly NamePart[];
}

/** Articles, conjunctions, and prepositions the lists write inside names. */
const PARTICLES: ReadonlySet<string> = new Set(
  'al el la le les de des du del der die the of and for ve wa und et en'.split(' '),
);

/** A letter that stands alone as one of a person's initials, or as one letter of a form. A Han or kana character is a word. */
const LONE_LETTER =
  /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}]$/u;

/** The scripts whose lone letters are initials beside a person's name. */
const INITIAL = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]$/u;

/** One word as typed, or a run of separate letters written as one: `P.J.S.C.`, `P J S C`. */
interface Unit {
  readonly text: string;
  readonly tokens: readonly FoldedToken[];
}

/**
 * A name's words, each run of separate letters joined. A run is written without
 * a space (`S.A.`), or is single letters a space apart (`P J S C`), so `I B.V.`
 * is `i` and `bv`. An ampersand ends it: no form is written `S & A`.
 */
function unitsOf(raw: string, normalized?: string): Unit[] {
  const units: { alone: boolean; letters: boolean; text: string; tokens: FoldedToken[] }[] = [];
  for (const token of foldedTokens(raw, normalized)) {
    const letter = LONE_LETTER.test(token.text);
    const last = units.at(-1);
    const joins =
      letter && !token.afterAmpersand && (!token.afterSpace || (last?.alone && token.alone));
    if (last?.letters && joins) {
      last.text += token.text;
      last.tokens.push(token);
    } else {
      units.push({ text: token.text, tokens: [token], alone: token.alone, letters: letter });
    }
  }
  return units;
}

/** One spelling of a form: its words, and the canonical spelling of each form it holds, the one it asks for first. */
interface FormSpelling {
  /** The spelling as the name index holds it, separate letters apart. */
  readonly folded: string;
  readonly forms: readonly [string, ...string[]];
  readonly words: readonly string[];
}

/** Every spelling by its first word, the longest first. */
const SPELLINGS_BY_FIRST_WORD: ReadonlyMap<string, readonly FormSpelling[]> = (() => {
  const byFirst = new Map<string, FormSpelling[]>();
  const add = (spelling: string, forms: FormSpelling['forms']) => {
    const words = unitsOf(spelling).map(({ text }) => text);
    const first = words[0] ?? '';
    byFirst.set(first, [...(byFirst.get(first) ?? []), { words, forms, folded: fold(spelling) }]);
  };
  for (const [form, spellings] of Object.entries(FORM_SPELLINGS)) {
    for (const spelling of [form, ...spellings]) add(spelling, [form]);
  }
  for (const [spelling, forms] of Object.entries(COMPOUND_FORMS)) add(spelling, forms);
  for (const form of [...PLAIN_FORMS, ...SHORT_FORMS]) {
    if (!Object.hasOwn(FORM_SPELLINGS, form)) add(form, [form]);
  }
  for (const spellings of byFirst.values())
    spellings.sort((a, b) => b.words.length - a.words.length);
  return byFirst;
})();

const SHORT: ReadonlySet<string> = new Set(SHORT_FORMS);

/** Whether a unit is one initial or two. A Han character or an Arabic letter alone is a word. */
const isLetters = ({ tokens }: Unit): boolean =>
  tokens.length <= 2 && tokens.every(({ text }) => INITIAL.test(text));

/** The longest spelling of a form that opens at `units[at]`. */
function formAt(units: readonly Unit[], at: number): FormSpelling | undefined {
  return SPELLINGS_BY_FIRST_WORD.get(units[at]?.text ?? '')?.find(({ words }) =>
    words.every((word, k) => units[at + k]?.text === word),
  );
}

/**
 * Read `raw` as the name of a person or of anything else. `normalized` is
 * `fold(raw)`, for a caller that has it.
 *
 * A person has no legal form of two letters: `S.A.` are initials, and a short
 * form without dots (`Ri`) is a word. A longer or certain form is one in any
 * name, since a company query is held to people's names too.
 *
 * One left-to-right scan, linear in the name: each word tries only the few
 * spellings that open with it.
 */
export function readName(raw: string, owner: NameOwner, normalized?: string): NameReading {
  const units = unitsOf(raw, normalized);
  const parts: NamePart[] = [];
  const forms = new Set<string>();
  let openingForm: string | undefined;
  let hasWord = false;
  for (let at = 0; at < units.length; ) {
    const unit = units[at] as Unit;
    let form = formAt(units, at);
    let short = form?.words.length === 1 && SHORT.has(unit.text);
    // A short form attached without whitespace by a hyphen, period, or apostrophe
    // is part of a compound name (`RT-GUARD`, `BI.ZONE`, `Ostek-EK`, `SHA'BI`),
    // not a standalone legal form. Trailing joins stay restricted to single-token
    // units so dotted forms like `SAN.TİC.A.Ş.` remain forms; clearing both `form`
    // and `short` keeps single-token words as `word` while `M.V.Frunze` stays `letter`.
    if (
      short &&
      (units[at + 1]?.tokens[0]?.joinedBefore ||
        (unit.tokens.length === 1 && unit.tokens[0]?.joinedBefore))
    ) {
      form = undefined;
      short = false;
    }
    const twoLetters = form?.words.length === 1 && unit.tokens.length === 2;
    if (form && !(owner === 'person' && (twoLetters || (short && unit.tokens.length === 1)))) {
      const taken = units.slice(at, at + form.words.length);
      if (short && !hasWord) openingForm ??= form.forms[0];
      for (const held of form.forms) forms.add(held);
      parts.push({
        kind: 'form',
        text: form.forms[0],
        latin: form.forms[0],
        // `L.L.C.` is nobody's initials.
        spelledInLetters: form.words.length === 1 && unit.tokens.length > 1 && unit.text !== 'llc',
        tokenCount: taken.reduce((n, { tokens }) => n + tokens.length, 0),
      });
      at += form.words.length;
      continue;
    }
    at++;
    const latin = unit.tokens.map((token) => token.latin).join('');
    if (unit.tokens.length === 1 && (PARTICLES.has(unit.text) || PARTICLES.has(latin))) {
      parts.push({
        kind: 'particle',
        text: unit.text,
        latin,
        spelledInLetters: false,
        tokenCount: 1,
      });
    } else if (owner === 'person' && unit.tokens.every(({ text }) => INITIAL.test(text))) {
      for (const { text, latin } of unit.tokens) {
        parts.push({ kind: 'letter', text, latin, spelledInLetters: false, tokenCount: 1 });
      }
    } else {
      // `v`, `v v`, or the `ri` of a person: too little to find a name by, unless there is no more.
      const kind = isLetters(unit) || short ? 'letter' : 'word';
      hasWord ||= kind === 'word';
      parts.push({
        kind,
        text: unit.text,
        latin,
        spelledInLetters: false,
        tokenCount: unit.tokens.length,
      });
    }
  }
  // A name with no word of its own is what is left of it: `V. V.`, `The Limited Company`.
  return hasWord
    ? { owner, parts, forms, openingForm, hasWord, own: parts.filter(isOwn) }
    : { owner, parts, forms, openingForm: undefined, hasWord, own: parts.map(asWord) };
}

const isOwn = ({ kind }: NamePart): boolean => kind === 'word' || kind === 'letter';
const asWord = (part: NamePart): NamePart => ({ ...part, kind: 'word' });

/** What strict matching looks for in a name: the text of every part, and every form it has. */
export function partTexts({ forms, parts }: NameReading): ReadonlySet<string> {
  return new Set([...parts.map(({ text }) => text), ...forms]);
}

/**
 * Whether a name holds every part of the query, romanized and by exact spelling: a
 * word of its own for each distinct word, and each form in any spelling.
 */
export function holdsEveryPart(query: NameReading, name: NameReading): boolean {
  const left = new Map<string, number>();
  for (const { kind, latin } of name.parts) {
    if (kind !== 'form') left.set(latin, (left.get(latin) ?? 0) + 1);
  }
  const asked = new Map(query.parts.map((part) => [part.text, part]));
  return [...asked.values()].every(({ kind, latin, text }) => {
    if (kind === 'form') return name.forms.has(text);
    const count = left.get(latin) ?? 0;
    left.set(latin, count - 1);
    return latin === '' || count > 0;
  });
}

/** The most letters of a word that a name may also write apart (`M.O.G.E.`). */
const MAX_LETTERS_APART = 6;

/** Each word short enough to be written with dots, as the index holds it so: `m s d` for `msd`. */
export function letterPhrases(words: readonly string[]): string[] {
  return words
    .filter((word) => word.length > 1 && word.length <= MAX_LETTERS_APART)
    .map((word) => [...word])
    .filter((letters) => letters.every((letter) => LONE_LETTER.test(letter)))
    .map((letters) => letters.join(' '));
}

/** Whether a part is a legal form, as the country code of `DOM.RF` and a ship's prefix are not. */
const isLegalForm = ({ kind, text }: NamePart): boolean =>
  kind === 'form' && !NOT_LEGAL_FORMS.has(text);

/**
 * What is left of a name without its legal forms, in the spellings the name index may
 * hold it: as typed, its separate letters joined, and each short word with its letters
 * apart, so `V.M.R. Plant LLC` and `VMR Plant LLC` both reach `V.M.R. Plant`. Empty for
 * a name with no legal form, or with nothing else.
 */
export function spellingsWithoutLegalForm(name: NameReading): string[] {
  const rest = name.parts.filter((part) => !isLegalForm(part));
  if (rest.length === 0 || rest.length === name.parts.length) return [];
  const typed = rest.map(({ text, tokenCount }) => (tokenCount > 1 ? [...text].join(' ') : text));
  const joined = rest.map(({ text }) => text);
  const apart = joined.flatMap((word, at) =>
    letterPhrases([word]).map((phrase) => joined.with(at, phrase)),
  );
  return [...new Set([typed, joined, ...apart].map((words) => words.join(' ')))];
}

/** Every spelling of each form as an FTS5 phrase, separate letters joined and apart. */
const FORM_PHRASES: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const byForm = new Map<string, Set<string>>();
  for (const { folded, forms, words } of [...SPELLINGS_BY_FIRST_WORD.values()].flat()) {
    const phrases = [folded, words.join(' '), ...(words.length === 1 ? letterPhrases(words) : [])];
    for (const form of forms) {
      const held = byForm.get(form) ?? new Set();
      for (const phrase of phrases) held.add(phrase);
      byForm.set(form, held);
    }
  }
  return byForm;
})();

/** One `MATCH` clause for a part: any spelling of a form, or a word, its letters joined or apart. */
function partClause({ kind, text, tokenCount }: NamePart, word = text): string {
  const phrases =
    kind === 'form'
      ? [...(FORM_PHRASES.get(text) ?? [])]
      : [word, ...(kind === 'word' || tokenCount > 1 ? letterPhrases([word]) : [])];
  return `(${phrases.map((phrase) => `"${phrase}"`).join(' OR ')})`;
}

/**
 * The FTS5 `MATCH` expression for the names that may hold every part of a query
 * spelled another way. Undefined when no part has another spelling, so the
 * query's own words already find every such name.
 */
export function buildPartsFtsMatch({ parts }: NameReading): string | undefined {
  const clauses = new Set(parts.map((part) => partClause(part)));
  const expression = [...clauses].join(' AND ');
  return expression.includes(' OR ') ? expression : undefined;
}

/** The FTS5 `MATCH` expression for the names that may hold every part of a query's romanization. */
export function romanizedFtsMatch({ parts }: NameReading): string {
  return [
    ...new Set(
      parts.filter(({ latin }) => latin !== '').map((part) => partClause(part, part.latin)),
    ),
  ].join(' AND ');
}

/**
 * True when `raw` holds a standalone run of two or more single-letter person
 * initials (`V. V. Kozlov`, `A.S. Rustom`, `S.A. Lebedev`, `J.F.K. Smith`), as
 * opposed to apostrophe-split syllables inside a word (`Kim Mun-ch'o'l`,
 * `RI U'n-so'ng`) or Han characters (`陈 志`). Linear in `raw`.
 */
export function hasSeparateInitials(raw: string, normalized: string): boolean {
  const tokens = foldedTokens(raw, normalized);
  for (let i = 0; i < tokens.length; ) {
    const start = tokens[i];
    if (!start?.afterSpace || !INITIAL.test(start.text)) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < tokens.length) {
      const cur = tokens[j];
      const prev = tokens[j - 1];
      if (!cur || !prev || !INITIAL.test(cur.text) || cur.afterAmpersand) break;
      if (cur.afterSpace && !(prev.alone && cur.alone)) break;
      j++;
    }
    const after = tokens[j];
    if (j - i >= 2 && (!after || after.afterSpace)) return true;
    i = j;
  }
  return false;
}
