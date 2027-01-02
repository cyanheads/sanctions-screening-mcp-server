/**
 * @fileoverview Pure text-matching primitives for sanctions screening:
 * name folding, tokenization, romanization, Double-Metaphone phonetic keys, and
 * Jaro-Winkler similarity. These produce the *real signal* the matching engine
 * surfaces — Jaro-Winkler returns a genuine 0–1 measurement, never a fabricated
 * composite "confidence". The index and the query are both folded before the FTS5
 * tokenizer (`unicode61 remove_diacritics 2`) sees them, and the tokenizer splits a
 * folded name into exactly its {@link tokenize} tokens, so the two agree.
 * @module services/screening/text-matching
 */

/** Runs of combining marks (`\p{M}`), stripped by {@link fold}. */
const COMBINING_MARKS = /\p{M}+/gu;

/** A run of combining marks past the thirty that Unicode's Stream-Safe Text Format allows. */
const LONG_MARK_RUN = /(\p{M}{30})\p{M}+/gu;

/**
 * `text` in NFKC, for a reader that keeps the marks {@link fold} strips. No published
 * value stacks more than thirty marks on one letter, so a longer run is cut there first.
 */
export function compatibilityText(text: string): string {
  return text.replace(LONG_MARK_RUN, '$1').normalize('NFKC');
}

/**
 * Runs {@link fold} collapses to one space: anything outside `[\p{L}\p{N}]`, plus
 * the Spacing Modifier Letters block (U+02B0–U+02FF). What survives NFKD in that
 * block (`ʼ`, `ʻ`, `ʹ`, `ˮ`, …) is a letter to Unicode but an apostrophe, prime,
 * or quote to the reader, who types an ASCII `'` in its place.
 */
const SEPARATOR_RUNS = /(?:[^\p{L}\p{N}]|[ʰ-˿])+/gu;

/** A token written entirely in Latin script (digits allowed) — the only kind Double Metaphone keys. */
const LATIN_TOKEN = /^[\p{Script=Latin}\p{N}]+$/u;

/** A letter of a script other than Latin and Common (see {@link hasOtherScriptLetter}). */
const OTHER_SCRIPT_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}]/u;

/**
 * True when `text` holds a letter of a script other than Latin. Script-neutral
 * letters (Common: `µ`, the modifier apostrophe `ʼ`) belong to no script and do
 * not count, and neither do digits, marks, or punctuation, so a name mixing
 * scripts (`АО Almaz`) holds one and a Latin name with digits does not. One
 * character class, so a read is linear in `text`.
 */
export function hasOtherScriptLetter(text: string): boolean {
  return OTHER_SCRIPT_LETTER.test(text);
}

/**
 * Fold a raw name to its normalized form: NFKD-decompose, strip every combining
 * mark (`\p{M}`), lowercase, map final sigma `ς` to `σ`, drop Arabic tatweel
 * (U+0640, which only stretches a word), collapse each run of characters outside
 * `[\p{L}\p{N}]` — or inside the Spacing Modifier Letters block — to one space,
 * and trim. Letters and digits of every script survive, so a native-script name
 * is indexed and queryable as published; a name whose fold is ASCII folds
 * exactly as it always has.
 *
 * The fold normalizes more than the tokenizer does (unicode61 keeps non-Latin
 * diacritics such as Cyrillic `й`), which is harmless because both sides are
 * folded first. Final sigma is the one place unicode61 would otherwise disagree:
 * it folds `ς` to `σ` itself, so without that step the tokenizer would split a
 * folded Greek name into different tokens than {@link tokenize}.
 *
 * Marks are also stripped BEFORE `normalize()`: NFKD reorders a run of combining
 * marks with an insertion sort, which is quadratic in the run's length, and a
 * caller can send one. No `\p{M}` character decomposes to a non-mark, so the
 * early strip leaves the result unchanged; the only non-marks that decompose to
 * marks (half-width katakana voicing, U+FF9E/U+FF9F) share one combining class,
 * so the normalizer never reorders a long run.
 */
export function fold(raw: string): string {
  return raw
    .replace(COMBINING_MARKS, '')
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .replaceAll('ـ', '')
    .replace(SEPARATOR_RUNS, ' ')
    .trim();
}

/** Split a folded string into non-empty tokens. */
export function tokenize(folded: string): string[] {
  return folded.split(/\s+/).filter(Boolean);
}

/** Russian-alphabet comparison mapping; unknown characters survive unchanged. */
const RUSSIAN_LATIN: Readonly<Record<string, string>> = Object.freeze({
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
});

/** A letter of the Russian alphabet, which has a romanization to compare. */
const RUSSIAN_LETTER = /[А-Яа-яЁё]/u;

/** `raw` with each Russian letter romanized and every other character kept. */
function romanize(raw: string): string {
  return [...raw.toLowerCase()].map((letter) => RUSSIAN_LATIN[letter] ?? letter).join('');
}

/** Native fold first, then a distinct Russian romanization folded only after mapping. */
export function comparisonForms(raw: string): string[] {
  const native = fold(raw);
  if (!RUSSIAN_LETTER.test(raw)) return [native];
  const romanized = fold(romanize(raw));
  return !romanized || native === romanized ? [native] : [native, romanized];
}

/** One word of a name: its fold, and how it was written. */
export interface FoldedToken {
  /** An ampersand stands before it. */
  readonly afterAmpersand: boolean;
  /** A space stands before it, or nothing. */
  readonly afterSpace: boolean;
  /** No other word is written in one piece with it: the `s` of `a. s.`, not of `S.A.`. */
  readonly alone: boolean;
  /** A hyphen, dash, period, or apostrophe joins it to the previous token with no whitespace. */
  readonly joinedBefore: boolean;
  /** Its romanization when it is Russian, else `text`. Empty when it is `ъ` or `ь` alone. */
  readonly latin: string;
  readonly text: string;
}

/** Capturing form of {@link SEPARATOR_RUNS}, so splitting keeps every gap between folded tokens. */
const SEPARATOR_CAPTURE = /((?:[^\p{L}\p{N}]|[ʰ-˿])+)/u;

/** Whitespace or an NFKD-folded ampersand — ends a contiguous piece of writing. */
const PIECE_BREAK = /[\s&]/u;

/**
 * A gap made solely of join punctuation (hyphen/dash, period, or apostrophe)
 * with no whitespace or clause delimiter, tested after NFKD normalization.
 */
const JOIN_SEPARATOR_RUN = /^[\p{Pd}.'’‘`ʼʻʽʾˈʹ′]+$/u;

/** Pre-NFKD gate matching any character that can normalize into {@link JOIN_SEPARATOR_RUN}. */
const HAS_JOIN_SEPARATOR = /[\p{Pd}.'’‘`ʼʻʽʾˈʹ′．﹒＇ʹ`․‥…″‴⁗︙︰｀]/u;

/** True when `s` holds any character above ASCII, which may need NFKD or tatweel stripping. */
function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

type TokenBoundaries = Pick<
  FoldedToken,
  'afterAmpersand' | 'afterSpace' | 'alone' | 'joinedBefore'
>;

const DEFAULT_BOUNDARIES: TokenBoundaries = {
  afterAmpersand: false,
  afterSpace: true,
  alone: false,
  joinedBefore: false,
};

/**
 * The {@link tokenize} tokens of a name with what the fold drops: how each was
 * spaced, whether join punctuation attaches it to the previous token without
 * whitespace, and its romanization. `normalized` is `fold(raw)`, for a caller
 * that has it.
 */
export function foldedTokens(raw: string, normalized = fold(raw)): FoldedToken[] {
  const tokens = tokenize(normalized);
  const latin = romanizedTokens(raw, tokens);
  const needsBoundaries =
    tokens.length > 1 &&
    (tokens.some((t, i) => t.length === 1 && tokens[i + 1]?.length === 1) ||
      HAS_JOIN_SEPARATOR.test(raw));
  const spacing = needsBoundaries ? boundariesOf(raw) : [];
  // Where a piece folds apart from its name, there is no boundary alignment to read.
  const spaced = spacing.length === tokens.length;
  return tokens.map((text, i) => ({
    text,
    latin: latin[i] ?? text,
    ...((spaced && spacing[i]) || DEFAULT_BOUNDARIES),
  }));
}

/**
 * Spacing and separator-join flags for each folded token of `raw`, in one linear
 * pass aligned with {@link fold}.
 */
function boundariesOf(raw: string): TokenBoundaries[] {
  const prepared = hasNonAscii(raw)
    ? raw
        .replace(COMBINING_MARKS, '')
        .normalize('NFKD')
        .replace(COMBINING_MARKS, '')
        .replaceAll('ـ', '')
    : raw;
  const parts = prepared.split(SEPARATOR_CAPTURE);
  const result: { -readonly [K in keyof TokenBoundaries]: TokenBoundaries[K] }[] = [];
  let pendingSep = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? '';
    if (i % 2 === 1) {
      pendingSep += part;
      continue;
    }
    if (part.length === 0) continue;
    const isFirst = result.length === 0;
    const afterAmpersand = pendingSep.includes('&');
    const afterSpace = isFirst || PIECE_BREAK.test(pendingSep);
    const joinedBefore = !isFirst && JOIN_SEPARATOR_RUN.test(pendingSep);
    const prev = result.at(-1);
    if (!afterSpace && prev) prev.alone = false;
    result.push({ afterAmpersand, afterSpace, alone: afterSpace, joinedBefore });
    pendingSep = '';
  }
  return result;
}

/**
 * The romanization of each of `tokens`, the fold tokens of `raw`. It maps each
 * letter to letters or to nothing, so the romanized name has the same tokens
 * less those of `ъ` and `ь` alone. A modifier sign (`ꚜ`) folds to `ъ` but
 * romanizes as itself, which leaves the two unaligned: no token then has one.
 */
function romanizedTokens(raw: string, tokens: readonly string[]): readonly string[] {
  if (!RUSSIAN_LETTER.test(raw)) return tokens;
  const romanized = tokenize(fold(romanize(raw)));
  let next = 0;
  const aligned = tokens.map((token) =>
    [...token].every((letter) => RUSSIAN_LATIN[letter] === '') ? '' : (romanized[next++] ?? ''),
  );
  return next === romanized.length ? aligned : tokens;
}

/** Distinct first-four-code-point prefixes and their one-deletion signatures, at least two points long. */
export function deletionSignatures(tokens: readonly string[]): string[] {
  const signatures = new Set<string>();
  for (const token of tokens) {
    const prefix = [...token].slice(0, 4);
    if (prefix.length < 2) continue;
    signatures.add(prefix.join(''));
    if (prefix.length > 2) {
      for (let i = 0; i < prefix.length; i++) {
        signatures.add([...prefix.slice(0, i), ...prefix.slice(i + 1)].join(''));
      }
    }
  }
  return [...signatures];
}

/**
 * Build an FTS5 `MATCH` expression requiring every query token to be present
 * (AND of tokens). Each token is double-quoted so FTS5 treats it as a literal
 * (defusing FTS operators a hostile name string might contain). Returns null
 * when the query folds to nothing.
 */
export function buildFtsMatch(rawQuery: string): string | null {
  const tokens = tokenize(fold(rawQuery));
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(' AND ');
}

// ─── Jaro-Winkler ─────────────────────────────────────────────────────────────
//
// Every length and position below counts code points, not UTF-16 code units. A
// supplementary-plane letter (CJK Extension B, e.g. `𠀀`) is two code units, and
// every letter in one 1,024-character block shares its high surrogate, so a
// code-unit measure counts those shared halves as matching characters and
// inflates the score (`𠀀𠀁𠀃` / `𠀀𠀁𠀂` scored 0.9333 against 0.8222 for its
// code-point twin `abd` / `abc`). Text with no surrogate is already a code-point
// sequence and is indexed as a string, so a BMP name scores exactly as before.

/** Characters a similarity measure indexes: a BMP string, or a code-point array. */
export type CodePoints = string | readonly string[];

/** True when `s` holds a UTF-16 surrogate, i.e. a supplementary-plane character. */
function hasSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const unit = s.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdfff) return true;
  }
  return false;
}

/**
 * `s` as an indexable code-point sequence. A string without surrogates already
 * is one and is returned unchanged; only text holding a supplementary-plane
 * character pays for the split.
 */
export function codePoints(s: string): CodePoints {
  return hasSurrogate(s) ? Array.from(s) : s;
}

/**
 * Jaro similarity of two strings (0–1). The symmetric matching-window
 * comparison underlying Jaro-Winkler, over code points.
 */
export function jaro(a: string, b: string): number {
  return a === b ? 1 : jaroOf(codePoints(a), codePoints(b));
}

/** {@link jaro} over two code-point sequences already known to differ. */
function jaroOf(a: CodePoints, b: CodePoints): number {
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;

  const matchDistance = Math.max(0, Math.floor(Math.max(lenA, lenB) / 2) - 1);
  const aMatches = new Array<boolean>(lenA).fill(false);
  const bMatches = new Array<boolean>(lenB).fill(false);

  let matches = 0;
  for (let i = 0; i < lenA; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, lenB);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  // Count transpositions.
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < lenA; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  transpositions /= 2;

  return (matches / lenA + matches / lenB + (matches - transpositions) / matches) / 3;
}

/**
 * Jaro-Winkler similarity (0–1) — Jaro boosted for a shared prefix (up to 4
 * code points), which suits the short, prefix-weighted name strings sanctions
 * screening deals in. `prefixScale` defaults to the standard 0.1.
 */
export function jaroWinkler(a: string, b: string, prefixScale = 0.1): number {
  return a === b ? 1 : jaroWinklerOf(codePoints(a), codePoints(b), prefixScale);
}

/** {@link jaroWinkler} over two code-point sequences already known to differ. */
export function jaroWinklerOf(x: CodePoints, y: CodePoints, prefixScale = 0.1): number {
  const j = jaroOf(x, y);
  if (j === 0) return 0;
  let prefix = 0;
  const maxPrefix = Math.min(4, x.length, y.length);
  for (let i = 0; i < maxPrefix; i++) {
    if (x[i] === y[i]) prefix++;
    else break;
  }
  return j + prefix * prefixScale * (1 - j);
}

/**
 * Whether two code-point sequences are within one Levenshtein edit (identical,
 * or one substitution, insertion, or deletion — never a transposition). Runs in
 * O(min(a.length, b.length)) time with zero allocations.
 */
export function isWithinOneEdit(a: CodePoints, b: CodePoints): boolean {
  const lenA = a.length;
  const lenB = b.length;
  const diff = lenA - lenB;
  if (diff < -1 || diff > 1) return false;
  let i = 0;
  let j = 0;
  let edited = false;
  while (i < lenA && j < lenB) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (edited) return false;
    edited = true;
    if (diff === 0) {
      i++;
      j++;
    } else if (diff > 0) {
      i++;
    } else {
      j++;
    }
  }
  return true;
}

/**
 * Length ratio of two strings in code points — the shorter length over the longer, in [0, 1].
 * 1.0 means equal-length strings; a small value means one is far shorter than the
 * other. Two empty strings score 1 (identical); empty-vs-nonempty scores 0.
 *
 * This guards whole-string Jaro-Winkler admission. Jaro-Winkler's shared-prefix
 * boost inflates similarity when a short string is a bare (near-)prefix of a much
 * longer one — `jaroWinkler('nicolas maduroo moros', 'nicolas')` is 0.8667, above
 * a 0.85 floor, on one shared word out of three. A whole-string score is therefore
 * trustworthy on its own only when the two strings are of comparable length; the
 * ratio measures exactly that.
 */
export function lengthRatio(a: string, b: string): number {
  const lenA = codePoints(a).length;
  const lenB = codePoints(b).length;
  const longer = Math.max(lenA, lenB);
  if (longer === 0) return 1;
  return Math.min(lenA, lenB) / longer;
}

// ─── Double Metaphone (single primary key) ─────────────────────────────────────

/**
 * Compute a Double-Metaphone phonetic key for a folded name. We index the
 * primary key only (a single column), which is sufficient for the
 * transliteration-class fuzzy hits this is meant to catch. Per-word keys are
 * concatenated with a space so a multi-word name's words each contribute.
 *
 * Only all-Latin tokens are keyed. Double Metaphone encodes English-oriented
 * Latin spelling; a non-Latin token has no key, and a mixed token (a Cyrillic
 * name carrying one Latin homoglyph) would key its Latin residue alone — `A` for
 * a stray `i`, which would block it against every name that starts with a vowel.
 *
 * This is a compact, well-tested implementation of the primary Double-Metaphone
 * code (Lawrence Philips' algorithm), adapted to emit only the primary encoding.
 */
export function doubleMetaphone(folded: string): string {
  const words = tokenize(folded).filter((w) => LATIN_TOKEN.test(w));
  return words
    .map((w) => encodeWord(w))
    .filter(Boolean)
    .join(' ');
}

const VOWELS = new Set(['A', 'E', 'I', 'O', 'U', 'Y']);

function isVowel(s: string, i: number): boolean {
  const c = s.charAt(i);
  return c !== '' && VOWELS.has(c);
}

function slavoGermanic(s: string): boolean {
  return /W|K|CZ|WITZ/.test(s);
}

function stringAt(s: string, start: number, len: number, list: string[]): boolean {
  if (start < 0 || start >= s.length) return false;
  const sub = s.substring(start, start + len);
  return list.includes(sub);
}

/**
 * Encode a single word to its primary Double-Metaphone key. Upper-cased,
 * alphabetic-only input is assumed (caller passes folded tokens). Returns '' for
 * empty/punctuation-only input.
 */
function encodeWord(word: string): string {
  const s = word.toUpperCase().replace(/[^A-Z]/g, '');
  if (s.length === 0) return '';
  // Tested once: a test per G would rescan the word, quadratic in a long run of `GN`.
  const slavic = slavoGermanic(s);

  let primary = '';
  const length = s.length;
  const last = length - 1;
  let current = 0;

  const add = (p: string) => {
    primary += p;
  };

  // Skip silent leading letters.
  if (stringAt(s, 0, 2, ['GN', 'KN', 'PN', 'WR', 'PS'])) current += 1;

  // Initial 'X' is pronounced 'S'.
  if (s.charAt(0) === 'X') {
    add('S');
    current += 1;
  }

  while (current < length) {
    const c = s.charAt(current);
    switch (c) {
      case 'A':
      case 'E':
      case 'I':
      case 'O':
      case 'U':
      case 'Y':
        if (current === 0) add('A');
        current += 1;
        break;
      case 'B':
        add('P');
        current += s.charAt(current + 1) === 'B' ? 2 : 1;
        break;
      case 'Ç':
        add('S');
        current += 1;
        break;
      case 'C':
        current = encodeC(s, current, add);
        break;
      case 'D':
        if (stringAt(s, current, 2, ['DG'])) {
          add('J');
          current += stringAt(s, current + 2, 1, ['I', 'E', 'Y']) ? 3 : 2;
        } else if (stringAt(s, current, 2, ['DT', 'DD'])) {
          add('T');
          current += 2;
        } else {
          add('T');
          current += 1;
        }
        break;
      case 'F':
        add('F');
        current += s.charAt(current + 1) === 'F' ? 2 : 1;
        break;
      case 'G':
        current = encodeG(s, current, add, slavic);
        break;
      case 'H':
        if ((current === 0 || isVowel(s, current - 1)) && isVowel(s, current + 1)) {
          add('H');
          current += 2;
        } else {
          current += 1;
        }
        break;
      case 'J':
        add('J');
        current += s.charAt(current + 1) === 'J' ? 2 : 1;
        break;
      case 'K':
        add('K');
        current += s.charAt(current + 1) === 'K' ? 2 : 1;
        break;
      case 'L':
        add('L');
        current += s.charAt(current + 1) === 'L' ? 2 : 1;
        break;
      case 'M':
        add('M');
        current += s.charAt(current + 1) === 'M' ? 2 : 1;
        break;
      case 'N':
        add('N');
        current += s.charAt(current + 1) === 'N' ? 2 : 1;
        break;
      case 'Ñ':
        add('N');
        current += 1;
        break;
      case 'P':
        if (s.charAt(current + 1) === 'H') {
          add('F');
          current += 2;
        } else {
          add('P');
          current += s.charAt(current + 1) === 'P' ? 2 : 1;
        }
        break;
      case 'Q':
        add('K');
        current += s.charAt(current + 1) === 'Q' ? 2 : 1;
        break;
      case 'R':
        add('R');
        current += s.charAt(current + 1) === 'R' ? 2 : 1;
        break;
      case 'S':
        current = encodeS(s, current, add);
        break;
      case 'T':
        if (stringAt(s, current, 2, ['TH']) || stringAt(s, current, 3, ['TTH'])) {
          add('0');
          current += 2;
        } else if (stringAt(s, current, 2, ['TC'])) {
          current += 1;
        } else {
          add('T');
          current += s.charAt(current + 1) === 'T' ? 2 : 1;
        }
        break;
      case 'V':
        add('F');
        current += s.charAt(current + 1) === 'V' ? 2 : 1;
        break;
      case 'W':
        if (stringAt(s, current, 2, ['WH'])) {
          add('A');
          current += 2;
        } else if (isVowel(s, current + 1)) {
          add('A');
          current += 1;
        } else {
          current += 1;
        }
        break;
      case 'X':
        add('KS');
        current += stringAt(s, current + 1, 1, ['C', 'X']) ? 2 : 1;
        break;
      case 'Z':
        add('S');
        current += s.charAt(current + 1) === 'Z' ? 2 : 1;
        break;
      default:
        current += 1;
        break;
    }
    if (current <= last && current === length) break;
  }

  return primary;
}

function encodeC(s: string, current: number, add: (p: string) => void): number {
  // 'CIA'
  if (current > 1 && !isVowel(s, current - 2) && stringAt(s, current - 1, 3, ['ACH'])) {
    add('K');
    return current + 2;
  }
  if (current === 0 && stringAt(s, current, 6, ['CAESAR'])) {
    add('S');
    return current + 2;
  }
  if (stringAt(s, current, 4, ['CHIA'])) {
    add('K');
    return current + 2;
  }
  if (stringAt(s, current, 2, ['CH'])) {
    if (current > 0 && stringAt(s, current, 4, ['CHAE'])) {
      add('K');
      return current + 2;
    }
    if (
      current === 0 &&
      (stringAt(s, current + 1, 5, ['HARAC', 'HARIS']) ||
        stringAt(s, current + 1, 3, ['HOR', 'HYM', 'HIA', 'HEM'])) &&
      !stringAt(s, 0, 5, ['CHORE'])
    ) {
      add('K');
      return current + 2;
    }
    if (
      stringAt(s, 0, 4, ['VAN ', 'VON ']) ||
      stringAt(s, 0, 3, ['SCH']) ||
      stringAt(s, current - 2, 6, ['ORCHES', 'ARCHIT', 'ORCHID']) ||
      stringAt(s, current + 2, 1, ['T', 'S']) ||
      ((stringAt(s, current - 1, 1, ['A', 'O', 'U', 'E']) || current === 0) &&
        stringAt(s, current + 2, 1, ['L', 'R', 'N', 'M', 'B', 'H', 'F', 'V', 'W', ' ']))
    ) {
      add('K');
      return current + 2;
    }
    add(current > 0 && stringAt(s, 0, 2, ['MC']) ? 'K' : 'X');
    return current + 2;
  }
  if (stringAt(s, current, 2, ['CZ']) && !stringAt(s, current - 2, 4, ['WICZ'])) {
    add('S');
    return current + 2;
  }
  if (stringAt(s, current + 1, 3, ['CIA'])) {
    add('X');
    return current + 3;
  }
  if (stringAt(s, current, 2, ['CC']) && !(current === 1 && s.charAt(0) === 'M')) {
    if (stringAt(s, current + 2, 1, ['I', 'E', 'H']) && !stringAt(s, current + 2, 2, ['HU'])) {
      add('KS');
      return current + 3;
    }
    add('K');
    return current + 2;
  }
  if (stringAt(s, current, 2, ['CK', 'CG', 'CQ'])) {
    add('K');
    return current + 2;
  }
  if (stringAt(s, current, 2, ['CI', 'CE', 'CY'])) {
    add('S');
    return current + 2;
  }
  add('K');
  if (stringAt(s, current + 1, 2, [' C', ' Q', ' G'])) return current + 3;
  if (stringAt(s, current + 1, 1, ['C', 'K', 'Q']) && !stringAt(s, current + 1, 2, ['CE', 'CI'])) {
    return current + 2;
  }
  return current + 1;
}

/** `slavic` is {@link slavoGermanic} of the whole word, tested once by the caller. */
function encodeG(s: string, current: number, add: (p: string) => void, slavic: boolean): number {
  if (s.charAt(current + 1) === 'H') {
    if (current > 0 && !isVowel(s, current - 1)) {
      add('K');
      return current + 2;
    }
    if (current === 0) {
      add(s.charAt(current + 2) === 'I' ? 'J' : 'K');
      return current + 2;
    }
    if (
      (current > 1 && stringAt(s, current - 2, 1, ['B', 'H', 'D'])) ||
      (current > 2 && stringAt(s, current - 3, 1, ['B', 'H', 'D'])) ||
      (current > 3 && stringAt(s, current - 4, 1, ['B', 'H']))
    ) {
      return current + 2;
    }
    if (
      current > 2 &&
      s.charAt(current - 1) === 'U' &&
      stringAt(s, current - 3, 1, ['C', 'G', 'L', 'R', 'T'])
    ) {
      add('F');
      return current + 2;
    }
    if (current > 0 && s.charAt(current - 1) !== 'I') add('K');
    return current + 2;
  }
  if (s.charAt(current + 1) === 'N') {
    if (current === 1 && isVowel(s, 0) && !slavic) {
      add('KN');
      return current + 2;
    }
    if (!stringAt(s, current + 2, 2, ['EY']) && s.charAt(current + 1) !== 'Y' && !slavic) {
      add('N');
      return current + 2;
    }
    add('KN');
    return current + 2;
  }
  if (stringAt(s, current + 1, 2, ['LI']) && !slavic) {
    add('KL');
    return current + 2;
  }
  if (
    current === 0 &&
    (s.charAt(current + 1) === 'Y' ||
      stringAt(s, current + 1, 2, [
        'ES',
        'EP',
        'EB',
        'EL',
        'EY',
        'IB',
        'IL',
        'IN',
        'IE',
        'EI',
        'ER',
      ]))
  ) {
    add('K');
    return current + 2;
  }
  if (
    (stringAt(s, current + 1, 2, ['ER']) || s.charAt(current + 1) === 'Y') &&
    !stringAt(s, 0, 6, ['DANGER', 'RANGER', 'MANGER']) &&
    !stringAt(s, current - 1, 1, ['E', 'I']) &&
    !stringAt(s, current - 1, 3, ['RGY', 'OGY'])
  ) {
    add('K');
    return current + 2;
  }
  if (
    stringAt(s, current + 1, 1, ['E', 'I', 'Y']) ||
    stringAt(s, current - 1, 4, ['AGGI', 'OGGI'])
  ) {
    if (
      stringAt(s, 0, 4, ['VAN ', 'VON ']) ||
      stringAt(s, 0, 3, ['SCH']) ||
      stringAt(s, current + 1, 2, ['ET'])
    ) {
      add('K');
      return current + 2;
    }
    add('J');
    return current + 2;
  }
  add('K');
  return current + (s.charAt(current + 1) === 'G' ? 2 : 1);
}

function encodeS(s: string, current: number, add: (p: string) => void): number {
  if (stringAt(s, current - 1, 3, ['ISL', 'YSL'])) return current + 1;
  if (current === 0 && stringAt(s, current, 5, ['SUGAR'])) {
    add('X');
    return current + 1;
  }
  if (stringAt(s, current, 2, ['SH'])) {
    if (stringAt(s, current + 1, 4, ['HEIM', 'HOEK', 'HOLM', 'HOLZ'])) {
      add('S');
      return current + 2;
    }
    add('X');
    return current + 2;
  }
  if (stringAt(s, current, 3, ['SIO', 'SIA']) || stringAt(s, current, 4, ['SIAN'])) {
    add('S');
    return current + 3;
  }
  if (
    (current === 0 && stringAt(s, current + 1, 1, ['M', 'N', 'L', 'W'])) ||
    stringAt(s, current + 1, 1, ['Z'])
  ) {
    add('S');
    return current + (stringAt(s, current + 1, 1, ['Z']) ? 2 : 1);
  }
  if (stringAt(s, current, 2, ['SC'])) {
    if (s.charAt(current + 2) === 'H') {
      if (stringAt(s, current + 3, 2, ['OO', 'ER', 'EN', 'UY', 'ED', 'EM'])) {
        add('SK');
        return current + 3;
      }
      add('X');
      return current + 3;
    }
    add(stringAt(s, current + 2, 1, ['I', 'E', 'Y']) ? 'S' : 'SK');
    return current + 3;
  }
  add('S');
  return current + (stringAt(s, current + 1, 1, ['S', 'Z']) ? 2 : 1);
}
