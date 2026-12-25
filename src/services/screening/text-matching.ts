/**
 * @fileoverview Pure text-matching primitives for sanctions screening:
 * name folding/normalization, tokenization, the legal-form spelling fold strict
 * matching reads, Double-Metaphone phonetic keys, and Jaro-Winkler similarity.
 * These produce the *real signal* the matching engine
 * surfaces — Jaro-Winkler returns a genuine 0–1 measurement, never a fabricated
 * composite "confidence". The index and the query are both folded before the FTS5
 * tokenizer (`unicode61 remove_diacritics 2`) sees them, and the tokenizer splits a
 * folded name into exactly its {@link tokenize} tokens, so the two agree.
 * @module services/screening/text-matching
 */

/** Runs of combining marks (`\p{M}`), stripped by {@link fold}. */
const COMBINING_MARKS = /\p{M}+/gu;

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
    .replace(/ς/g, 'σ')
    .replace(/ـ/g, '')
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

/** Native fold first, then a distinct Russian romanization folded only after mapping. */
export function comparisonForms(raw: string): string[] {
  const native = fold(raw);
  if (!/[А-Яа-яЁё]/u.test(raw)) return [native];
  const romanized = fold(
    [...raw.toLowerCase()].map((letter) => RUSSIAN_LATIN[letter] ?? letter).join(''),
  );
  return !romanized || native === romanized ? [native] : [native, romanized];
}

/**
 * The native word each token of a {@link comparisonForms} form spells, in the
 * form's order: the native fold's tokens are their own words, and a romanized
 * token's word is the native token it romanizes, so `mer mer` from `Мэр Мер`
 * spells two words and `semyon semen` from `Семён Семен` one. The romanization
 * maps each letter to letters or to nothing, so its tokens are the native
 * fold's less the words of `ъ` and `ь` alone. A modifier sign (`ꚜ`) folds to
 * `ъ` but romanizes as itself, leaving the two unaligned; the form's own
 * tokens are then its words.
 */
export function nativeWords(
  nativeTokens: readonly string[],
  formTokens: readonly string[],
): readonly string[] {
  const kept = nativeTokens.filter((token) =>
    [...token].some((letter) => RUSSIAN_LATIN[letter] !== ''),
  );
  return kept.length === formTokens.length ? kept : formTokens;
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
type CodePoints = string | readonly string[];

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
function codePoints(s: string): CodePoints {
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
function jaroWinklerOf(x: CodePoints, y: CodePoints, prefixScale = 0.1): number {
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
 * Best Jaro-Winkler similarity between any query token and any candidate token.
 * Scoring per-token (rather than whole-string) keeps word-order swaps and
 * partial names scorable, per the design.
 */
export function bestTokenScore(queryTokens: string[], candidateTokens: string[]): number {
  let best = 0;
  for (const q of queryTokens) {
    for (const c of candidateTokens) {
      const s = jaroWinkler(q, c);
      if (s > best) best = s;
      if (best === 1) return 1;
    }
  }
  return best;
}

/**
 * How many query tokens are individually "covered" by the candidate — i.e. score
 * at least `threshold` (Jaro-Winkler) against some candidate token. Where
 * {@link bestTokenScore} is the single best pair, this counts how MANY query
 * tokens clear the bar, letting the matching engine require a candidate to explain
 * enough of a multi-token query rather than admitting it on one strong fragment.
 */
export function tokenCoverage(
  queryTokens: string[],
  candidateTokens: string[],
  threshold: number,
): number {
  let covered = 0;
  for (const q of queryTokens) {
    for (const c of candidateTokens) {
      if (jaroWinkler(q, c) >= threshold) {
        covered++;
        break;
      }
    }
  }
  return covered;
}

/** A query token prepared once for scoring against every candidate of a fuzzy pass. */
export interface ScoringToken {
  /** Whether an ampersand was typed right before it ({@link nativeQuery}). */
  readonly afterAmpersand: boolean;
  /** The token as {@link jaroWinkler} indexes it, split once. */
  readonly codePoints: CodePoints;
  /** Whether it is one of {@link splitOnStoplist}'s distinctive tokens. */
  readonly distinctive: boolean;
  /** Whether it stands inside a legal form {@link LEGAL_FORM_SPELLINGS} holds: `public` in `Public Joint Stock Company`, `cv` in `SA de CV`. */
  readonly formWord: boolean;
  /** Whether it is read as an initial, which admits nothing alone ({@link scoreTokenPairs}). */
  readonly initial: boolean;
  /** Whether it is an initial that covers a name word starting with it ({@link opensWithInitial}). */
  readonly opensWords: boolean;
  readonly text: string;
  /** The query word it spells ({@link nativeWords}); {@link queryWords} and {@link holdsEveryWord} count each once. */
  readonly word: string;
}

/** One letter of a script that writes a person's initials: not a digit, nor a one-character word of Han or Arabic. */
const INITIAL = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]$/u;

/**
 * A fuzzy query's tokens prepared for {@link scoreTokenPairs}, in query order,
 * each spelling the word at its position in `words` — itself unless given.
 *
 * A lone letter beside a distinctive word that is not one is an initial. It is
 * read on the word, so the `yu` that romanizes `Ю` is one and a typed `Yu` is
 * not. A query with no such word (`V.V. LLC`) has nothing else to match on, so
 * its letters are words like any other.
 *
 * Neither those letters nor the words of a query made only of stoplisted ones
 * are ever words of a legal form. Setting the form apart would leave a letter or
 * an article to match on alone: `m` in `M.S.A. Ltd`, `the` in `The Limited Company`.
 */
export function scoringQuery(
  queryTokens: readonly string[],
  words: readonly string[] = queryTokens,
): ScoringToken[] {
  // splitOnStoplist's rule: a query made only of stoplisted tokens counts every one as distinctive.
  const allDistinctive = queryTokens.every(isStoplistToken);
  const inForm = new Set(
    scanLegalForms(words).flatMap(({ at, spelling }) =>
      (spelling?.tokens ?? []).map((_, k) => at + k),
    ),
  );
  const tokens = queryTokens.map((text, i) => {
    const word = words[i] ?? text;
    const distinctive = allDistinctive || !isStoplistToken(text);
    return { text, codePoints: codePoints(text), distinctive, word, letter: INITIAL.test(word) };
  });
  const besideWord = tokens.some((token) => token.distinctive && !token.letter);
  return tokens.map(({ letter, ...token }, i) => {
    const initial = besideWord && token.distinctive && letter;
    return {
      ...token,
      afterAmpersand: false,
      formWord: inForm.has(i) && !allDistinctive && (initial || !letter),
      initial,
      opensWords: initial,
    };
  });
}

/** An ampersand of any width; the fold drops each like other punctuation. */
const AMPERSAND = /[&＆﹠]/u;

/**
 * The query's own tokens, prepared as {@link scoringQuery} prepares them, each
 * one an ampersand stands before marked: no legal form is written with one, so
 * the letters of `S & A Trading` are the name's, not the form `S.A.`.
 */
export function nativeQuery(raw: string): ScoringToken[] {
  const afterAmpersand = new Set<number>();
  let at = 0;
  for (const part of raw.split(AMPERSAND)) {
    if (at > 0) afterAmpersand.add(at);
    at += tokenize(fold(part)).length;
  }
  return scoringQuery(tokenize(fold(raw))).map((token, i) => ({
    ...token,
    afterAmpersand: afterAmpersand.has(i),
  }));
}

/** Whether a query token is a word of the name itself: off {@link FUZZY_STOPLIST}, no initial, and no word of a legal form. */
const isOwnWord = (token: ScoringToken): boolean =>
  token.distinctive && !token.initial && !token.formWord;

/**
 * A query as it is held to the name of a company, a vessel, or an aircraft: an
 * initial stands for a person's name, so here it is compared like any other token
 * and opens no word. Otherwise the `S` and `A` of `Kazan Helicopter Plant S.A.`
 * would take two words of any `Southern Helicopter Services Aviation`, and tie it
 * with the plant.
 */
export function withoutOpenings(query: readonly ScoringToken[]): ScoringToken[] {
  return query.map((token) => ({ ...token, opensWords: false }));
}

/** Whether a query token is an initial `nameWord`, off {@link FUZZY_STOPLIST}, may open with, and does: `v` takes `vladimir`. */
function opensWithInitial(
  query: ScoringToken,
  nameWord: { stoplisted: boolean; text: string },
): boolean {
  return query.opensWords && !nameWord.stoplisted && nameWord.text.startsWith(query.text);
}

/**
 * The query's distinct distinctive words, each a strict screen's completion
 * needs a name word for ({@link oneToOneCoverage}), as the first token that
 * spells it. Identical words are one word, as strict matching reads them, and
 * two native words a romanization spells alike stay two.
 */
export function queryWords(query: readonly ScoringToken[]): ScoringToken[] {
  return firstTokenPerWord(query.filter((q) => q.distinctive));
}

/** The first token of each distinct {@link ScoringToken.word}, in query order. */
function firstTokenPerWord(query: readonly ScoringToken[]): ScoringToken[] {
  const seen = new Set<string>();
  return query.filter((q) => !seen.has(q.word) && Boolean(seen.add(q.word)));
}

/** Whether a query token is a letter standing apart: an initial, or a letter of a form in a script that writes no initials (`ش.م.م`). */
const isLoneLetter = (token: ScoringToken): boolean =>
  token.initial || (token.formWord && token.codePoints.length === 1);

/** A run of adjacent lone letters: the positions it holds, from `at` up to `end`, and its letters, `a` and `o` for `A.O.`. */
interface LetterRun {
  /** Whether an ampersand stands inside it: `S & A`. */
  ampersand: boolean;
  at: number;
  end: number;
  letters: string[];
}

function letterRuns(query: readonly ScoringToken[]): LetterRun[] {
  const runs: LetterRun[] = [];
  for (const [at, token] of query.entries()) {
    if (!isLoneLetter(token)) continue;
    const last = runs.at(-1);
    if (last?.end === at) {
      last.letters.push(token.word);
      last.end++;
      last.ampersand ||= token.afterAmpersand;
    } else {
      runs.push({ ampersand: false, at, end: at + 1, letters: [token.word] });
    }
  }
  return runs;
}

/**
 * Whether a name gives every word of the query a word of its own spelled
 * exactly as the token that first spells it: each distinct word, legal forms
 * and function words included, so `el el bank` from `Эль Ель Банк` needs two
 * `el`, `mer mer` from `Мэр Мер` never reads `mer trading`, and `semyon semen`
 * from `Семён Семен` needs one `semyon`. No similarity and no sound. A word
 * pairs only with a name word of its spelling, so a maximum matching seats them
 * all exactly when the name holds each spelling as often as words take it.
 */
export function holdsEveryWord(
  query: readonly ScoringToken[],
  nameTokens: readonly string[],
): boolean {
  const needed = new Map<string, number>();
  for (const q of firstTokenPerWord(query)) needed.set(q.text, (needed.get(q.text) ?? 0) + 1);
  for (const token of nameTokens) {
    const left = needed.get(token);
    if (left === undefined) continue;
    if (left === 1) needed.delete(token);
    else needed.set(token, left - 1);
  }
  return needed.size === 0;
}

/**
 * A folded token's key for matching by sound in {@link scoreTokenPairs} and
 * {@link oneToOneCoverage}, or undefined when the token never matches by sound.
 * Two tokens sound alike when both have a key and the keys are equal.
 */
export type SoundKey = (token: string) => string | undefined;

/**
 * The shortest primary Double-Metaphone key a token matches by sound on. A
 * shorter key joins unrelated words: `wei` and `yu` are both `A`.
 */
const MIN_SOUND_KEY_LENGTH = 3;

/**
 * A memoized {@link SoundKey} for one fuzzy pass: a token's primary
 * Double-Metaphone key ({@link doubleMetaphone}), or undefined when the token is
 * on {@link FUZZY_STOPLIST} (`al` and `el` are both `AL`), has no key (a
 * non-Latin token), or its key is shorter than three characters. The memo lives
 * as long as the returned function, so a pass over thousands of candidate names
 * keys each distinct token once.
 */
export function soundKeys(): SoundKey {
  const memo = new Map<string, string | undefined>();
  return (token) => {
    if (memo.has(token)) return memo.get(token);
    const key = isStoplistToken(token) ? '' : doubleMetaphone(token);
    const soundKey = key.length >= MIN_SOUND_KEY_LENGTH ? key : undefined;
    memo.set(token, soundKey);
    return soundKey;
  };
}

/** One candidate's token-pair measurements against a query — see {@link scoreTokenPairs}. */
export interface TokenPairScores {
  /** {@link bestTokenScore} of the query and candidate tokens, an initial's pairs left out but in the two cases {@link scoreTokenPairs} names. */
  best: number;
  /** Maximum query tokens covered one-to-one by spelling or by sound. */
  covered: number;
  /** Whether the query's own words cover, by spelling, every candidate token off {@link FUZZY_STOPLIST}: the candidate holds no other word. */
  coversName: boolean;
  /** Maximum distinctive query tokens covered one-to-one by spelling alone, the first count admission reads: 0 when initials are all the candidate covers and it holds other words. */
  distinctiveCovered: number;
  /** Minimum tokens in `covered` matched by sound alone; every one is distinctive. 0 without a {@link SoundKey}. */
  phonetic: number;
  /**
   * What ranks ahead of `covered` between equal scores. In a query holding an
   * initial or a distinctive word of a legal form, the most of its own words
   * covered one-to-one by spelling or by sound, a name that is only letters
   * counting as one. In any other query, `covered` itself.
   */
  rankWords: number;
  /** Maximum words of the query's own name ({@link isOwnWord}) covered one-to-one by spelling, the count admission reads beside letters or a legal form. */
  wordsSpelled: number;
}

/**
 * A one-to-one matching of query words to name words along `pairs`, the name
 * words each query word may take, grown one query word at a time by Kuhn's
 * augmenting paths. `seat(i)` gives query word `i` a name word, moving the words
 * in its way, and says whether it could. It never unseats a word, so the words
 * seated so far are always a largest set of those tried.
 */
function oneToOneMatching(pairs: readonly (readonly number[])[], nameWordCount: number) {
  /** The query word holding each name word, or -1, and its inverse. */
  const holder = new Array<number>(nameWordCount).fill(-1);
  const heldBy = new Array<number>(pairs.length).fill(-1);
  const visited = new Array<boolean>(nameWordCount);
  const augment = (i: number): boolean => {
    for (const j of pairs[i] ?? []) {
      if (visited[j]) continue;
      visited[j] = true;
      const current = holder[j] ?? -1;
      if (current === -1 || augment(current)) {
        holder[j] = i;
        heldBy[i] = j;
        return true;
      }
    }
    return false;
  };
  const seat = (i: number): boolean => {
    visited.fill(false);
    return augment(i);
  };
  return { heldBy, holder, seat };
}

/**
 * {@link bestTokenScore} and one-to-one coverage over the query × candidate
 * token pairs: each pair's Jaro-Winkler is computed once, each token is split
 * into code points once, and each candidate token covers at most one query
 * token.
 *
 * `best` is the raw maximum Jaro-Winkler over every pair. A spelling
 * edge exists when `score >= threshold` and either the query token is
 * stoplisted, the two tokens are identical, or the candidate token is off
 * {@link FUZZY_STOPLIST} (no one-letter carve-out — that stays in
 * {@link oneToOneCoverage} for strict completion only). Distinctive query tokens
 * are seated by spelling first for exact maximum `distinctiveCovered`, then
 * stoplisted query tokens by spelling for exact maximum spelled coverage. Among
 * the distinctive ones the words of the query's own name go first, for exact
 * maximum `wordsSpelled`.
 *
 * An initial also takes a candidate token that starts with it
 * ({@link opensWithInitial}), and says little alone: `V.` is in every `S.A. DE
 * C.V.`. So a candidate that covers initials and no longer word counts 0 toward
 * `distinctiveCovered`, and an initial's pair never sets `best`. Two cases read
 * both: a longer word covered by sound alone, never admitted by itself (`M.
 * Gaddafi` admits `M. Qadhafi` on its `m`), and a name of two letters or more
 * and no longer word, every one of them in the query (`M.S.D. Group` admits
 * `M.S.D.`), which has nothing else to be matched on.
 *
 * A letter is as weak a reason to rank a name first. `M/V Vladimir Tikhonov`
 * covers three tokens of `Mazur Vladimir Vladimirovich` and two of the vessel
 * that holds both of its words, and `public` or `cv` says as little of a
 * company. So beside either, `rankWords` counts the query's own words alone, and
 * letters only order names that hold as many of them.
 *
 * With a `soundKey`, a distinctive query token and a candidate token sharing a
 * key at Jaro-Winkler {@link SOUND_MIN_SIMILARITY} or above (and below
 * `threshold`) form a cost-1 sound edge. Successive shortest 0/1-cost augmenting
 * paths then maximize total `covered` while minimizing `phonetic` among
 * maximum-cardinality matchings. Beside no initial, sound edges never affect
 * `best` or `distinctiveCovered`, so a gate on `distinctiveCovered` admits
 * nothing by sound.
 */
export function scoreTokenPairs(
  query: readonly ScoringToken[],
  candidateTokens: readonly string[],
  threshold: number,
  soundKey?: SoundKey,
): TokenPairScores {
  if (query.length === 0 || candidateTokens.length === 0) {
    return {
      best: 0,
      covered: 0,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 0,
      rankWords: 0,
      wordsSpelled: 0,
    };
  }
  const candidate = candidateTokens.map((text) => ({
    text,
    codePoints: codePoints(text),
    stoplisted: isStoplistToken(text),
  }));
  const n = query.length;
  const m = candidate.length;
  let bestOfWords = 0;
  let bestOfInitials = 0;
  let hasSoundEdge = false;
  const spellAdj: number[][] = [];
  const soundAdj: number[][] = [];

  for (const q of query) {
    const qKey = soundKey && q.distinctive && !q.initial ? soundKey(q.text) : undefined;
    const spells: number[] = [];
    const sounds: number[] = [];
    for (const [j, c] of candidate.entries()) {
      const score = q.text === c.text ? 1 : jaroWinklerOf(q.codePoints, c.codePoints);
      if (q.initial) bestOfInitials = Math.max(bestOfInitials, score);
      else bestOfWords = Math.max(bestOfWords, score);
      if (opensWithInitial(q, c)) {
        spells.push(j);
      } else if (score >= threshold) {
        if (!q.distinctive || q.text === c.text || !c.stoplisted) spells.push(j);
      } else if (
        qKey !== undefined &&
        score >= SOUND_MIN_SIMILARITY &&
        soundKey?.(c.text) === qKey
      ) {
        sounds.push(j);
        hasSoundEdge = true;
      }
    }
    spellAdj.push(spells);
    soundAdj.push(sounds);
  }

  const { heldBy: matchOfQ, holder, seat } = oneToOneMatching(spellAdj, m);
  /** Seats every query token `wanted` keeps that a spelling edge has room for, and counts them. */
  const seatAll = (wanted: (q: ScoringToken) => boolean): number =>
    query.filter((q, i) => wanted(q) && seat(i)).length;

  // An augmenting path never unseats a token, so each group keeps its own maximum:
  // the query's own words, then those of a legal form, then initials, then stoplisted tokens.
  const wordsSpelled = seatAll(isOwnWord);
  const longerWordsSpelled =
    wordsSpelled + seatAll((q) => q.distinctive && !q.initial && q.formWord);
  const initialsCovered = seatAll((q) => q.initial);
  let covered = longerWordsSpelled + initialsCovered + seatAll((q) => !q.distinctive);

  let phonetic = 0;
  if (hasSoundEdge && covered < n && covered < m) {
    const matchedBySound = new Array<boolean>(m).fill(false);
    const distQ = new Array<number>(n);
    const distC = new Array<number>(m);
    const prevQ = new Array<number>(m);
    const prevIsSound = new Array<boolean>(m);
    const inQueue = new Array<boolean>(n);

    while (covered < n && covered < m) {
      distQ.fill(Number.POSITIVE_INFINITY);
      distC.fill(Number.POSITIVE_INFINITY);
      inQueue.fill(false);
      const queue: number[] = [];
      let head = 0;
      for (let i = 0; i < n; i++) {
        if (matchOfQ[i] === -1) {
          distQ[i] = 0;
          queue.push(i);
          inQueue[i] = true;
        }
      }

      const relax = (i: number, j: number, cost: number, isSound: boolean): void => {
        if (holder[j] === i) return;
        const nd = (distQ[i] ?? Number.POSITIVE_INFINITY) + cost;
        if (nd >= (distC[j] ?? Number.POSITIVE_INFINITY)) return;
        distC[j] = nd;
        prevQ[j] = i;
        prevIsSound[j] = isSound;
        const u = holder[j] ?? -1;
        if (u !== -1) {
          const nu = nd - (matchedBySound[j] ? 1 : 0);
          if (nu < (distQ[u] ?? Number.POSITIVE_INFINITY)) {
            distQ[u] = nu;
            if (!inQueue[u]) {
              queue.push(u);
              inQueue[u] = true;
            }
          }
        }
      };

      while (head < queue.length) {
        const i = queue[head++];
        if (i === undefined) break;
        inQueue[i] = false;
        for (const j of spellAdj[i] ?? []) relax(i, j, 0, false);
        for (const j of soundAdj[i] ?? []) relax(i, j, 1, true);
      }

      let bestJ = -1;
      let bestCost = Number.POSITIVE_INFINITY;
      for (let j = 0; j < m; j++) {
        const cost = distC[j] ?? Number.POSITIVE_INFINITY;
        if (holder[j] === -1 && cost < bestCost) {
          bestCost = cost;
          bestJ = j;
        }
      }
      if (bestJ === -1) break;

      let c = bestJ;
      while (c !== -1) {
        const q = prevQ[c] ?? -1;
        const prevC = matchOfQ[q] ?? -1;
        holder[c] = q;
        matchedBySound[c] = Boolean(prevIsSound[c]);
        matchOfQ[q] = c;
        c = prevC;
      }
      covered++;
      phonetic += bestCost;
    }
  }

  // Only a longer word is covered by sound, so `phonetic` counts longer words.
  const bySoundAlone = longerWordsSpelled === 0 && phonetic > 0;
  // A letter is opened by the same letter alone, so covering as many as the name has takes them all.
  const nameWords = candidate.filter((c) => !c.stoplisted);
  const allItsLetters =
    initialsCovered > 1 &&
    initialsCovered === nameWords.length &&
    nameWords.every((c) => INITIAL.test(c.text));
  const readsInitials = bySoundAlone || allItsLetters;

  /**
   * The most of the query's own words the name holds, in a matching of their own:
   * the one above can seat an initial where a word it matches by sound would go.
   */
  const ownWordsCovered = (): number => {
    if (!hasSoundEdge) return wordsSpelled;
    const own = oneToOneMatching(
      spellAdj.map((spells, i) => [...spells, ...(soundAdj[i] ?? [])]),
      m,
    );
    return query.filter((q, i) => isOwnWord(q) && own.seat(i)).length;
  };
  const ranksOwnWords = query.some((q) => q.initial || (q.formWord && q.distinctive));
  return {
    best: readsInitials ? Math.max(bestOfWords, bestOfInitials) : bestOfWords,
    covered,
    coversName: wordsSpelled > 0 && wordsSpelled === nameWords.length,
    distinctiveCovered:
      longerWordsSpelled > 0 || readsInitials ? longerWordsSpelled + initialsCovered : 0,
    phonetic,
    rankWords: !ranksOwnWords ? covered : allItsLetters ? 1 : ownWordsCovered(),
    wordsSpelled,
  };
}

/**
 * The least Jaro-Winkler at which a word covered by sound counts in
 * {@link scoreTokenPairs} and {@link oneToOneCoverage}. Sound keys join
 * transliterations (`qasim`/`kassem` 0.70, `husayn`/`hossein` 0.6786) and words
 * that share no spelling at all (`ping`/`bank` 0.5, `aqssa`/`acoes` 0.64);
 * the floor keeps the first. Its known cost: `oleksiy`/`alexei` (0.6429).
 */
export const SOUND_MIN_SIMILARITY = 0.65;

/**
 * How many of the query's distinct distinctive words ({@link queryWords}) a
 * candidate name covers one to one: the size of a maximum matching between
 * those words and the name's words, each name word taken by at most one query
 * word. A strict screen's completion keeps a candidate when every word gets
 * one, or when the name holds exactly every word beside a legal form's letters
 * ({@link completionWords}; see `ScreeningService.runFuzzy`). A query word,
 * through the token that spells it, and a name word pair when:
 *
 *  - the query word is an initial the name word starts with
 *    ({@link opensWithInitial}: `v` takes `vladimir`);
 *  - their Jaro-Winkler clears `threshold`, unless the name word is on
 *    {@link FUZZY_STOPLIST}, the two differ, and the query word is longer than
 *    one letter (`an` never takes `and`). A lone letter, which the fold makes of
 *    `A-Emmeh` or `70.º`, spells only itself and a two-letter word opening with
 *    it at the default 0.85, often a stoplisted one (`a` takes `al`, `o` takes
 *    `of`); or
 *  - they sound alike (`soundKey`) and their Jaro-Winkler is at least
 *    {@link SOUND_MIN_SIMILARITY} (`gaddafi`/`qadhafi` 0.8095; never `ping`/`bank`).
 *
 * {@link scoreTokenPairs} applies the same one-to-one matching and sound floor
 * to every fuzzy pass without the one-letter carve-out, which stays here for
 * strict completion's every-word gate only. Kuhn's augmenting paths bound the
 * matching: each of the n query words searches the at most n × m pairs once,
 * O(n² · m) beside the n · m Jaro-Winkler comparisons that build them.
 */
export function oneToOneCoverage(
  query: readonly ScoringToken[],
  candidateTokens: readonly string[],
  threshold: number,
  soundKey: SoundKey,
): number {
  const words = queryWords(query);
  const candidate = candidateTokens.map((text) => ({
    text,
    codePoints: codePoints(text),
    stoplisted: isStoplistToken(text),
  }));
  // Each query word's pairable name words, by index into `candidate`.
  const pairs = words.map((q) => {
    const key = soundKey(q.text);
    const letter = q.codePoints.length === 1;
    const reachable: number[] = [];
    for (const [j, c] of candidate.entries()) {
      const score = q.text === c.text ? 1 : jaroWinklerOf(q.codePoints, c.codePoints);
      const paired =
        opensWithInitial(q, c) ||
        (score >= threshold
          ? q.text === c.text || !c.stoplisted || letter
          : key !== undefined && score >= SOUND_MIN_SIMILARITY && soundKey(c.text) === key);
      if (paired) reachable.push(j);
    }
    return reachable;
  });

  const { seat } = oneToOneMatching(pairs, candidate.length);
  return words.filter((_, i) => seat(i)).length;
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

// ─── Fuzzy stoplist ───────────────────────────────────────────────────────────

/** The legal forms on {@link FUZZY_STOPLIST}. */
const STOPLISTED_FORMS: readonly string[] = [
  // English
  'company co limited ltd llc inc incorporated corp corporation plc llp lp',
  'joint stock liability',
  // Russian, transliterated and Cyrillic
  'jsc ojsc cjsc pjsc ao oao zao pao ooo obshchestvo ogranichennoi ogranichennoy',
  'otvetstvennostyu aktsionernoe aktsionernoye otkrytoe zakrytoe kompaniya',
  'общество ограниченнои ответственностью акционерное компания ооо ао пао зао оао',
  // German, Romance, Dutch, Hungarian, Turkish, Balkan, Polish
  'gmbh ag kg aktiengesellschaft sa sarl srl spa sl sas ltda cia sociedad anonima',
  'societatea actiuni bv nv kft reszvenytarsasag sirketi anonim doo spolka',
  // Gulf free zones, South and Southeast Asia
  'fze fzco fzc fz dmcc pte pvt pty sdn bhd',
]
  .join(' ')
  .split(' ');

/** The articles, conjunctions, and prepositions on {@link FUZZY_STOPLIST}. Letters typed apart that join to one spell no form: `D.E.S. International` is a name. */
const STOPLISTED_FUNCTION_WORDS: readonly string[] =
  'al el la le les de des du del der die the of and for ve wa und et en'.split(' ');

/** The jurisdiction codes on {@link FUZZY_STOPLIST}. */
const STOPLISTED_JURISDICTIONS: readonly string[] = ['uk', 'usa', 'uae', 'rf'];

/**
 * Folded query tokens that say what kind of entity a name is, not which one:
 * legal forms, articles and other function words, and bare jurisdiction codes.
 * A candidate that shares only these with a query matches nothing about it —
 * `Sovcomflot Ltd` fuzzy-admitted fifty unrelated `… LTD` entities at coverage
 * 1/2 — and counting them raised the share a real match had to cover:
 * `SOVCOMFLOT (UK) LTD` matched three Sovcomflot designations on its one
 * distinctive word and failed the half-coverage gate at 1/3.
 *
 * Built from token counts over `name.normalized` of the 2026-10-03 lists (102,467
 * names): every legal-form word in a language the lists publish that occurs in
 * at least 5 names, the articles, conjunctions, and prepositions those names
 * carry inside organization names, and the codes `uk`, `usa`, `uae`, `rf`. Left
 * out on purpose: country names, which are listed names in their own right
 * (`Iran Air`); one-letter tokens, which are also initials (`s a` from `S.A.`);
 * and person-name particles that are not articles (`bin`, `abu`, `ibn`, `van`).
 * Some entries are also person-name syllables (`uk` in `Pae Won Uk`, `co` in
 * `Augusto Mario Co`, `ag` in `Iyad Ag Ghali`, `sa` from `Sa'id`). Such a name
 * still covers its other words, so it keeps its place; the syllable only stops
 * counting toward admission and stops forming a blocking lookup of its own.
 *
 * The list changes the fuzzy admission gate, blocking, matching by sound, and
 * which candidate words can cover a distinctive query word (see
 * `ScreeningService.admitFuzzy`, `poolCandidates`, {@link soundKeys},
 * {@link scoreTokenPairs}, and {@link oneToOneCoverage}). The normalized query,
 * strict matching, the surfaced score, and the whole-string arm count every token.
 */
export const FUZZY_STOPLIST: ReadonlySet<string> = new Set([
  ...STOPLISTED_FORMS,
  ...STOPLISTED_FUNCTION_WORDS,
  ...STOPLISTED_JURISDICTIONS,
]);

/** True when a folded token is on {@link FUZZY_STOPLIST}. */
export function isStoplistToken(token: string): boolean {
  return FUZZY_STOPLIST.has(token);
}

/**
 * A fuzzy query's tokens split on {@link FUZZY_STOPLIST}: `distinctive` holds the
 * tokens off the list, in query order, and `stoplisted` the rest. A query made
 * only of stoplist tokens has nothing else to match on, so all of them are then
 * distinctive and none stoplisted.
 */
export function splitOnStoplist(tokens: readonly string[]): {
  distinctive: string[];
  stoplisted: string[];
} {
  const distinctive = tokens.filter((token) => !isStoplistToken(token));
  return distinctive.length === 0
    ? { distinctive: [...tokens], stoplisted: [] }
    : { distinctive, stoplisted: tokens.filter(isStoplistToken) };
}

// ─── Legal-form spellings ─────────────────────────────────────────────────────

/**
 * The legal forms spelled in more than their letters, keyed by canonical token,
 * the canonical first. A transliterated or Cyrillic Russian form is a spelling
 * of its English form: `OOO`, `ООО`, and `Obshchestvo s Ogranichennoi
 * Otvetstvennostyu` are `LLC`.
 *
 * Built from the alias pairs of one designation that differ only in how a form
 * is spelled, over the 2026-11-19 lists; every spelling here is paired so at
 * least once, except those held so a longer form never reads as a word of
 * another (`Limited Partnership` as `Ltd`): the non-public JSC, a bare
 * `limited liability`, and the LP and PLC rows. Forms the lists pair for one
 * entity's re-registration or in translation are different forms, never one
 * row: JSC, PJSC, OJSC, and CJSC are four forms, LLC and Ltd two, Company and
 * Corporation two.
 *
 * The public-company spellings of PLC ({@link PUBLIC_COMPANY_SPELLINGS}) are a
 * semantic call rather than a pairing: the lists publish them beside a
 * `Limited` or `Ltd` alias of the same entity and never beside `PLC`, and a
 * public company limited by shares is the PLC form. A name holding one, the
 * query or a stored name, is also read word by word ({@link legalFormReadings}),
 * so a `Ltd` query still reaches it, as it reaches the entity's `Limited`
 * alias, and a query spelling one still reaches a name that holds the same
 * words but spells no PLC (`X Public Co Ltd`).
 */
const SPELLINGS_IN_WORDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['ltd', ['ltd', 'limited']],
  ['co', ['co', 'company']],
  ['corp', ['corp', 'corporation']],
  ['inc', ['inc', 'incorporated']],
  ['llp', ['llp', 'limited liability partnership']],
  ['lp', ['lp', 'limited partnership']],
  [
    'plc',
    ['plc', 'public limited company', 'public company limited', 'public company ltd', 'public ltd'],
  ],
  ['ag', ['ag', 'aktiengesellschaft']],
  [
    'llc',
    [
      'llc',
      'limited liability company',
      'limited liability corporation',
      'limited liability',
      'l l c',
      'ooo',
      'obshchestvo s ogranichennoi otvetstvennostyu',
      'obshchestvo s ogranichennoy otvetstvennostyu',
      'obschestvo s ogranichennoi otvetstvennostyu',
      'obschestvo s ogranichennoy otvetstvennostyu',
      'ооо',
      'общество с ограниченнои ответственностью',
      // The same form as the lists also publish it, the preposition a Latin `c` (U+0063).
      'общество c ограниченнои ответственностью',
    ],
  ],
  [
    'jsc',
    [
      'jsc',
      'joint stock company',
      'non public joint stock company',
      'ao',
      'aktsionernoe obshchestvo',
      'aktsionernoye obshchestvo',
      'aktsionernoe obschestvo',
      'ао',
      'акционерное общество',
      'непубличное акционерное общество',
    ],
  ],
  [
    'pjsc',
    [
      'pjsc',
      'public joint stock company',
      'pao',
      'publichnoe aktsionernoe obshchestvo',
      'publichnoye aktsionernoye obshchestvo',
      'publichnoe aktsionernoe obschestvo',
      'publichnoye joint stock company',
      'пао',
      'публичное акционерное общество',
    ],
  ],
  [
    'ojsc',
    [
      'ojsc',
      'open joint stock company',
      'oao',
      'otkrytoe aktsionernoe obshchestvo',
      'otkrytoye aktsionernoye obshchestvo',
      'otkrytoe aktsionernoe obschestvo',
      'оао',
      'открытое акционерное общество',
    ],
  ],
  [
    'cjsc',
    [
      'cjsc',
      'closed joint stock company',
      'zao',
      'zakrytoe aktsionernoe obshchestvo',
      'zakrytoye aktsionernoye obshchestvo',
      'зао',
      'закрытое акционерное общество',
    ],
  ],
  // The Polish and Hebrew limited companies, cut where the fold cuts `Sp. z o.o.` and `בע"מ`.
  ['zoo', ['zoo', 'z o o', 'z oo', 'sp z o o', 'sp z oo', 'sp zoo', 'spzoo']],
  ['בעמ', ['בעמ', 'בע מ']],
]);

/**
 * The forms also spelled letter by letter, as the fold leaves one written with
 * dots or spaces (`S.A.L.` is `s a l`): every legal form the lists publish that
 * way for an organization, and `gmbh`, `spa`, `wll`, and the joint stock and
 * partnership forms they publish joined but a caller may dot.
 */
const LETTERED_FORMS: readonly string[] = [
  // Also in SPELLINGS_IN_WORDS, which holds the dotted LLC itself.
  'ltd plc pjsc jsc ojsc cjsc ag llp lp',
  // Romance
  'sa sas sasu sarl srl srls spa sl sc sca scs cv rl pr spr sapi sac saca ca ac eirl',
  // German, Dutch, Belgian, Nordic
  'gmbh ohg ek ev eu bv nv ua vzw asbl ab as',
  // Czech, Slovak, Balkan
  'sro doo dd',
  // Gulf, Iranian, Yemeni, Japanese
  'sal fze wll psc bsc pjs ysc kk',
  // Arabic
  'شذمم ذمم ممح مدمس شمح شمل شمم شمخ شمي',
]
  .join(' ')
  .split(' ');

/** A form spelled letter by letter: `s a l` for `sal`. */
const lettered = (form: string): string => [...form].join(' ');

/**
 * Each legal form strict matching reads as one word, keyed by its canonical
 * token, with every folded spelling of it, the canonical first: its spellings
 * in words ({@link SPELLINGS_IN_WORDS}), then its letters
 * ({@link LETTERED_FORMS}). Forms are distinct whatever they share, so `S.A.`
 * and `S.A.L.` are two.
 *
 * The table reaches strict matching, through {@link legalFormReadings} and
 * {@link buildLegalFormFtsMatch}; the words a strict screen's completion needs
 * ({@link completionWords}); and which words of a fuzzy query are its own name's
 * ({@link scoringQuery}, {@link wordsBesideForm}), which the fuzzy gate and the
 * order of its hits read, in sanctions screening and GLEIF name resolution
 * alike. The normalized query, the stored name index, the fuzzy score, and the
 * strict pass over GLEIF names never see it.
 */
export const LEGAL_FORM_SPELLINGS: ReadonlyMap<string, readonly string[]> = new Map(
  [...new Set([...SPELLINGS_IN_WORDS.keys(), ...LETTERED_FORMS])].map((form) => [
    form,
    [
      ...(SPELLINGS_IN_WORDS.get(form) ?? [form]),
      ...(LETTERED_FORMS.includes(form) ? [lettered(form)] : []),
    ],
  ]),
);

/**
 * Why a spelling is also read word by word ({@link legalFormReadings}): its
 * words hold another form, or its letters are as likely a person's initials.
 */
type WordByWord = 'initials' | 'public-company';

/**
 * The spellings of `plc` a name is also read word by word, as `public co ltd`
 * and `public ltd`. `public limited company` is not among them, so `Ltd` never
 * reads inside it.
 */
const PUBLIC_COMPANY_SPELLINGS: ReadonlySet<string> = new Set([
  'public company limited',
  'public company ltd',
  'public ltd',
]);

/** The spellings a name is also read letter by letter. `l l c` is not among them: it spells no one's initials. */
const INITIALS_SPELLINGS: ReadonlySet<string> = new Set(
  [
    ...LETTERED_FORMS.map(lettered),
    ...['zoo', 'בעמ'].flatMap((form) => SPELLINGS_IN_WORDS.get(form) ?? []),
  ].filter((spelling) => spelling.includes(' ')),
);

/** One spelling's tokens, its form's canonical token, and why it is also read word by word, if it is. */
interface LegalFormSpelling {
  readonly canonical: string;
  readonly tokens: readonly string[];
  readonly wordByWord: WordByWord | undefined;
}

/** Every spelling, keyed by its first token, the longest first within a key. */
const SPELLINGS_BY_FIRST_TOKEN = new Map<string, LegalFormSpelling[]>();
for (const [canonical, spellings] of LEGAL_FORM_SPELLINGS) {
  for (const spelling of spellings) {
    // `split` always returns at least one element.
    const tokens = spelling.split(' ') as [string, ...string[]];
    const bucket = SPELLINGS_BY_FIRST_TOKEN.get(tokens[0]) ?? [];
    const wordByWord = PUBLIC_COMPANY_SPELLINGS.has(spelling)
      ? 'public-company'
      : INITIALS_SPELLINGS.has(spelling)
        ? 'initials'
        : undefined;
    bucket.push({ canonical, tokens, wordByWord });
    SPELLINGS_BY_FIRST_TOKEN.set(tokens[0], bucket);
  }
}
for (const bucket of SPELLINGS_BY_FIRST_TOKEN.values()) {
  bucket.sort((a, b) => b.tokens.length - a.tokens.length);
}

/** One step of {@link scanLegalForms}: the legal-form spelling that opens at token `at`, or that token alone. */
interface ScannedWord {
  readonly at: number;
  readonly spelling: LegalFormSpelling | undefined;
  /** The form's canonical token, or the token itself. */
  readonly text: string;
}

/**
 * One left-to-right scan of `tokens`, taking the longest spelling that opens at
 * each token and passing over those of a kind in `wordByWord`, whose words are
 * then scanned one by one.
 */
function scanLegalForms(
  tokens: readonly string[],
  wordByWord: readonly WordByWord[] = [],
): ScannedWord[] {
  const scanned: ScannedWord[] = [];
  let next = 0;
  for (const [at, token] of tokens.entries()) {
    if (at < next) continue;
    const spelling = SPELLINGS_BY_FIRST_TOKEN.get(token)?.find(
      (candidate) =>
        !(candidate.wordByWord && wordByWord.includes(candidate.wordByWord)) &&
        candidate.tokens.every((part, k) => tokens[at + k] === part),
    );
    scanned.push({ at, spelling, text: spelling?.canonical ?? token });
    next = at + (spelling?.tokens.length ?? 1);
  }
  return scanned;
}

/**
 * The readings strict matching gives a name, the query and every stored name
 * alike. The first is its tokens with every legal-form spelling replaced by its
 * form's canonical token ({@link LEGAL_FORM_SPELLINGS}): the scan runs left to
 * right and takes the longest spelling that opens at each token, so `limited
 * liability company` is `llc`, never `ltd liability co`, and `public joint stock
 * company` is `pjsc`, never `public jsc`.
 *
 * Another reading follows for each kind of {@link WordByWord} spelling that scan
 * took, its words read one by one: `public co ltd` for a public-company spelling
 * of PLC, and `a s yakovlev` for `as yakovlev`, so one initial still reaches a
 * name that holds two. A name with both kinds is read all four ways. A scan that
 * took none of a kind equals the one passing it over, since every token then
 * takes the same spelling in both. Each reading reads every spelling of a kind
 * the same way, so no reading holds both `plc` and a `ltd` one of them spells.
 *
 * With `letters: 'initials'`, for a person's name, letters are never a form:
 * `S.A. Hassan` stays `s a hassan`, which a `Sa'id Hassan` (`sa id hassan`)
 * does not hold.
 *
 * At most four scans, each linear in the tokens: a token tries only the few
 * spellings that open with it, each at most five tokens long.
 */
export function legalFormReadings(
  normalized: string,
  letters: 'form' | 'initials' = 'form',
): string[][] {
  const tokens = tokenize(normalized);
  const never: WordByWord[] = letters === 'initials' ? ['initials'] : [];
  const first = scanLegalForms(tokens, never);
  const took = [...new Set(first.flatMap(({ spelling }) => spelling?.wordByWord ?? []))];
  const others = [...took.map((kind) => [kind]), ...(took.length > 1 ? [took] : [])];
  return [
    first,
    ...others.map((wordByWord) => scanLegalForms(tokens, [...never, ...wordByWord])),
  ].map((scan) => scan.map(({ text }) => text));
}

/** The legal forms and jurisdiction codes on {@link FUZZY_STOPLIST}, which separate letters may spell. */
const STOPLISTED_FORMS_AND_CODES: ReadonlySet<string> = new Set([
  ...STOPLISTED_FORMS,
  ...STOPLISTED_JURISDICTIONS,
]);

/**
 * The words that name a query's company beside its legal form: its distinct
 * distinctive words ({@link queryWords}) less those of a form or a jurisdiction
 * code on {@link FUZZY_STOPLIST}, spelled letter by letter or in words, so
 * `B.V.`, `U.K.`, and `Public Joint Stock Company` add none, as `BV`, `UK`, and
 * `PJSC` add none. A strict screen's completion keeps a name that holds them all
 * ({@link holdsEveryWord}). A query with no other word keeps every one, and so
 * does one made only of stoplisted words: `The Limited Liability Company` never
 * asks for `the` alone.
 *
 * With `letters: 'form'`, for any name but a person's, the letters of a ship's
 * prefix go too ({@link spellsForms}), and so does a form off the stoplist however
 * it is spelled: `S.A.L.`, `SAL`, `Sp. z o.o.`. Otherwise another company's
 * `S.R.L.` holds the `s` of `S/S Megion`, and the vessel listed as `Megion` on the
 * next list would be asked for one.
 */
export function completionWords(
  query: readonly ScoringToken[],
  letters: 'form' | 'initials' = 'initials',
): ScoringToken[] {
  const ofForm = new Set<number>();
  for (const run of letterRuns(query)) {
    const isForm =
      letters === 'form'
        ? spellsForms(run)
        : !run.ampersand && STOPLISTED_FORMS_AND_CODES.has(run.letters.join(''));
    if (!isForm) continue;
    for (let k = run.at; k < run.end; k++) ofForm.add(k);
  }
  // The table finds a form in words, and one inside a longer run of letters: `S.A.` in `M/V S.A.`.
  const allStoplisted = query.every((q) => isStoplistToken(q.text));
  for (const { at, spelling } of scanLegalForms(query.map((q) => q.word))) {
    if (allStoplisted || !spelling) continue;
    // Off the stoplist, letters alone were read above, as a whole run: `S.C.` is no form in `M.S.C. Group`.
    const isForm =
      isStoplistToken(spelling.canonical) ||
      (letters === 'form' && spelling.tokens.some((token) => token.length > 1));
    if (!isForm) continue;
    for (const k of spelling.tokens.keys()) ofForm.add(at + k);
  }
  const words = queryWords(query.filter((_, i) => !ofForm.has(i)));
  return words.length > 0 ? words : queryWords(query);
}

/** Ships' prefixes people write as letters: `M/V`, `S/S`, `Т/Х`. */
const SHIP_PREFIXES: readonly string[] = 'mv mt ms mf my ss sy ts fv rv тх тк пх'.split(' ');

/**
 * Legal forms the lists publish beside a name that neither
 * {@link LEGAL_FORM_SPELLINGS} nor {@link FUZZY_STOPLIST} holds, joined (`BVBA`)
 * or as letters (`C.I.`), and `hk`, the one other jurisdiction code they publish
 * as letters. They are held only as what separate letters may spell; joined, each
 * is still a word of the name.
 */
const OTHER_LETTERED_FORMS: readonly string[] = [
  // Baltic, Finnish, Hungarian
  'uab sia ou oy rt nyrt zrt',
  // Bulgarian, Ukrainian, Belarusian, Kazakh, Kyrgyz
  'ad ead ood eood tov zat too osoo ад оод еоод тов зат тоо аат таа',
  // Russian and Belarusian state enterprises and nonprofits
  'fgup fsue gup rup fgbu ano nko фгуп гуп уп фгбу ано нко',
  // Belgian, French, Portuguese, Spanish
  'bvba sprl sarlu lda eireli ri ci',
  // Gulf, Indonesian, Kosovar; a joint venture
  'spc pt bi jv',
  'hk',
]
  .join(' ')
  .split(' ');

/** Every legal form {@link LEGAL_FORM_SPELLINGS} spells in one word: `sal`, `limited`. */
const LEGAL_FORM_WORDS: ReadonlySet<string> = new Set(
  [...LEGAL_FORM_SPELLINGS.values()].flat().filter((spelling) => !spelling.includes(' ')),
);

/** Every form, code, and prefix a run of letters can spell, joined: `ao` for `A.O.`, `mv` for `M/V`. */
const SPELLED_BY_LETTERS: ReadonlySet<string> = new Set([
  ...STOPLISTED_FORMS_AND_CODES,
  ...LEGAL_FORM_WORDS,
  ...SHIP_PREFIXES,
  ...OTHER_LETTERED_FORMS,
]);
const LONGEST_SPELLED_BY_LETTERS = Math.max(...[...SPELLED_BY_LETTERS].map((form) => form.length));

/**
 * Whether a run's letters are one entry of {@link SPELLED_BY_LETTERS} after
 * another, with no ampersand among them: `sa` then `cv` for `S.A. C.V.`. Each
 * position is settled once, by the few lengths an entry can have, so the cost is
 * linear in the run whatever it holds.
 */
function spellsForms({ ampersand, letters }: LetterRun): boolean {
  if (ampersand) return false;
  const reached = [true];
  for (let end = 1; end <= letters.length; end++) {
    let spelled = '';
    reached[end] = false;
    for (let start = end - 1; start >= 0 && end - start <= LONGEST_SPELLED_BY_LETTERS; start--) {
      spelled = `${letters[start]}${spelled}`;
      if (reached[start] && SPELLED_BY_LETTERS.has(spelled)) {
        reached[end] = true;
        break;
      }
    }
  }
  return reached[letters.length] === true;
}

/** What stands beside the words of a query's own name, as {@link wordsBesideForm} reads it. */
export interface WordsBesideForm {
  /**
   * `form` when a legal form or a ship's prefix does. `two-letters` when the only
   * sign of one is separate letters by twos (`A.O.`, `S.A. de C.V.`), which
   * beside a person's name are as likely the person's initials. `none` when
   * nothing does, or when what does may be the name's own: a run of letters that
   * spells neither (`M.S.D. Group`, `S & A Trading`), or a form or a prefix off
   * {@link FUZZY_STOPLIST} ahead of words that are fewer than half of the query
   * (`SC Johnson Company`, `M.S. General Trading Co Ltd`).
   */
  readonly beside: 'form' | 'none' | 'two-letters';
  /** The query's tokens, each run of separate letters counted once, as its joined spelling has it. */
  readonly total: number;
  /** The distinct words of the name itself: no letter, no word of a legal form, none on {@link FUZZY_STOPLIST}. */
  readonly words: number;
}

/**
 * Counts a query's own words apart from the legal form or the separate letters
 * beside them, for the fuzzy gate: a listed name often leaves either out, so its
 * words alone may have to admit it (`ScreeningService.admitFuzzy`).
 */
export function wordsBesideForm(query: readonly ScoringToken[]): WordsBesideForm {
  const runs = letterRuns(query);
  const spelled = runs.filter(({ letters }) => letters.length > 1);
  const total =
    query.length - runs.reduce((letters, run) => letters + run.letters.length, 0) + runs.length;
  const words = queryWords(query.filter(isOwnWord)).length;
  if (words === 0 || !spelled.every(spellsForms)) {
    return { beside: 'none', total, words };
  }
  /**
   * Where the name's own words start, when they are fewer than the half of the query
   * a name has to hold. A form or prefix off the stoplist ahead of them may be the
   * name's own word, and its joined spelling is asked for like one: `SC Johnson
   * Company`, `M.S. General Trading Co Ltd`.
   */
  const wordsStart = total > 2 * words ? query.findIndex(isOwnWord) : -1;
  const settling = spelled.filter(
    ({ end, letters }) => end > wordsStart || STOPLISTED_FORMS_AND_CODES.has(letters.join('')),
  );
  const form =
    settling.some(({ letters }) => letters.length > 2) ||
    query.some(
      (q, i) =>
        q.formWord &&
        q.distinctive &&
        !q.initial &&
        (i > wordsStart || !LEGAL_FORM_WORDS.has(q.word)),
    );
  return { beside: form ? 'form' : settling.length > 0 ? 'two-letters' : 'none', total, words };
}

/**
 * The FTS5 `MATCH` expression for one legal-form reading of a name
 * ({@link legalFormReadings}): each distinct token quoted as
 * {@link buildFtsMatch} quotes it, a canonical one widened to any spelling of
 * its form — a multi-word spelling as a phrase, which FTS5 matches on adjacent
 * tokens only. Null when the reading holds no legal form.
 */
export function buildLegalFormFtsMatch(foldTokens: readonly string[]): string | null {
  const distinct = [...new Set(foldTokens)];
  if (!distinct.some((token) => LEGAL_FORM_SPELLINGS.has(token))) return null;
  return distinct
    .map((token) => {
      const spellings = LEGAL_FORM_SPELLINGS.get(token);
      return spellings ? `(${spellings.map((s) => `"${s}"`).join(' OR ')})` : `"${token}"`;
    })
    .join(' AND ');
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
