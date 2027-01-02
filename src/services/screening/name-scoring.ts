/**
 * @fileoverview Holds one listed name to a query, both read into parts
 * (`name-reading`), and measures how alike they are.
 *
 * Shared forms and articles count toward coverage. When a query of place and
 * common words mixes tiers without a rare word, a shared form also makes a
 * listed name of one common word a name in full, which ranks above a match on
 * the place alone: `PJSC Gazprom` for `Gazprom PAO Singapore` when `gazprom`
 * is common and `singapore` is a place.
 * @module services/screening/name-scoring
 */

import type { NameOwner, NamePart, NameReading } from '@/services/screening/name-reading.js';
import {
  type CodePoints,
  codePoints,
  doubleMetaphone,
  isWithinOneEdit,
  jaroWinkler,
  jaroWinklerOf,
  lengthRatio,
} from '@/services/screening/text-matching.js';

/**
 * The least Jaro-Winkler at which two words that sound alike count. Sound keys
 * join transliterations (`qasim`/`kassem` 0.70, `husayn`/`hossein` 0.6786) and
 * words that share no spelling at all (`ping`/`bank` 0.5, `aqssa`/`acoes` 0.64).
 * Its known cost: `oleksiy`/`alexei` (0.6429).
 */
export const SOUND_MIN_SIMILARITY = 0.65;

/**
 * The least Jaro-Winkler similarity at which a loose spelling pair counts as
 * `near` regardless of edit distance. Preserves deletions and adjacent
 * transpositions (`kalashnikv`/`kalashnikov` 0.9818, `gazprmo`/`gazprom` 0.9714,
 * `belvaia`/`belavia` 0.9667) while blocking edit-distance-2 noise
 * (`idmon`/`imone` 0.8800, `idmon`/`dimon` 0.9333, `nest`/`nestle` 0.9333).
 * Single-edit pairs at length >= {@link MIN_ONE_EDIT_LENGTH} also qualify as
 * `near` (gated behind `minScore`).
 */
const LOOSE_RARE_MIN_SIMILARITY = 0.94;

/**
 * Shortest word length (in code points, on both sides) at which a single
 * Levenshtein edit qualifies as `near` below {@link LOOSE_RARE_MIN_SIMILARITY}.
 * Admits 5–7 letter single-letter substitutions (`huavei`/`huawei` 0.9222,
 * `gasprom`/`gazprom` 0.9238, `sepeh`/`sepah` 0.9067, `lukeil`/`lukoil` 0.9222,
 * `maersc`/`maersk` 0.9333) while keeping 4-letter neighbors (`iran`/`iraq`,
 * `bark`/`bars`) blocked.
 */
const MIN_ONE_EDIT_LENGTH = 5;

/** The shortest primary Double-Metaphone key that says anything: `wei` and `yu` are both `A`. */
const MIN_SOUND_KEY_LENGTH = 3;

/**
 * The least length ratio, shorter over longer, at which two whole names are
 * compared as strings. Jaro-Winkler rewards a shared prefix, so a one-word name
 * scores 0.87 against a three-word query that opens with it. Such pairs lie at
 * 0.375 and under; names that differ in spacing alone (`van den Berg`,
 * `Vandenberg`), which this comparison is for, at 0.83 and over.
 */
const WHOLE_NAME_MIN_LENGTH_RATIO = 0.5;

/** A name's own word prepared for comparing. */
interface Word {
  readonly latin: CodePoints;
  readonly letter: boolean;
  readonly part: NamePart;
  readonly text: CodePoints;
}

/** A reading prepared to be matched. */
export interface PreparedName {
  /** Of a query, its mid-frequency commercial or brand words between distinctive and common: `security`, `gas`, `logistics`, `huawei`. */
  readonly broad: ReadonlySet<string>;
  /** Of a query, its own words that many listed names hold: `group`, `trading`, `vladimir`. */
  readonly common: ReadonlySet<string>;
  /** The name without its forms, as one string, and romanized. */
  readonly core: { readonly latin: string; readonly text: string };
  /**
   * Of a query, whether the two letters it writes apart (`E.P.`) are a person's
   * initials, so that no company's `EP` spells them. Otherwise they are an acronym.
   */
  readonly initials: boolean;
  /** Of a query, its words derived from mirror address segments: `tehran`, `dubai`, `hong`/`kong`. */
  readonly places: ReadonlySet<string>;
  readonly reading: NameReading;
  readonly words: readonly Word[];
}

/** How a listed name matches a query. */
export interface NameMatch {
  /** Every distinct word of the query's own has a word of the name, and so does a form that may be its own word. */
  readonly complete: boolean;
  /** Words of the query, as typed, that the name accounts for. */
  readonly covered: number;
  /**
   * On sanctions screens, `spelledWords` when the name spells more than half the
   * query's distinct own words (at least one exact) and pairs at least two
   * distinctive words by exact or near spelling; zero otherwise (including GLEIF).
   */
  readonly distinctiveMajority: number;
  /**
   * Of the query's distinctive words (non-common, non-place, non-broad), how many
   * this name holds. Zero unless the query mixes tiers.
   */
  readonly distinctiveWords: number;
  /** Of `distinctiveWords`, those paired by exact spelling (`similarity === 1`). */
  readonly exactDistinctiveWords: number;
  /** Of `rareWords`, those paired by exact spelling (`similarity === 1`). */
  readonly exactRareWords: number;
  /** Of `rankWords`, those paired by exact spelling (`similarity === 1`, or an exact entity acronym). */
  readonly exactWords: number;
  /** Whether the words of `fullNameWords` stand together in the query, in the name's order. */
  readonly fullNameInOrder: boolean;
  /**
   * The words of a listed name whose own words all pair exactly with the query,
   * zero unless the query mixes word tiers or if the name holds another word of
   * its own. Requires an exact word from the query's highest rare tier when
   * one is present (`distinctive`, else `broad`); when only place and common words
   * are present, requires an exact place word, a shared legal form, or two or more
   * words standing together in order.
   */
  readonly fullNameWords: number;
  /** Whether it shares only the query's two-letter acronym, beside words few names hold: `AN Marine` for `A.N. Tupolev`. */
  readonly lettersAlone: boolean;
  /** Of distinctiveWords, those paired by near spelling after exact pairs were assigned. */
  readonly nearDistinctiveWords: number;
  /** Of rareWords, those paired by near spelling, including nearDistinctiveWords. */
  readonly nearRareWords: number;
  /** On the lists, a whole name of two or more common or broad words together in order. */
  readonly orderedCommonName: boolean;
  /** Of `covered`, those matched by sound alone. */
  readonly phonetic: number;
  /**
   * Of the query's non-common place words, how many this name pairs by exact spelling.
   * Zero unless the query mixes tiers.
   */
  readonly placeWords: number;
  /** The distinct words of the query's own, its initials left out. */
  readonly queryWords: number;
  /** The query's own words the name holds, by spelling or by sound. */
  readonly rankWords: number;
  /**
   * Of the query's non-place, non-common words (distinctive and broad), how many
   * this name holds. Zero unless the query mixes tiers.
   */
  readonly rareWords: number;
  /** The raw Jaro-Winkler maximum over pairs of own words and over the two names without their forms. */
  readonly score: number;
  /** In a query that mixes tiers, the words a name spells when it spells three or more, one of them exactly. */
  readonly spelledPairs: number;
  /**
   * Where a company's name may be a part of the query, whether it is that company's
   * whole name: every word of its own pairs exactly, one of them distinctive.
   */
  readonly wholeCompanyName: boolean;
  /** Whether nothing but `wholeCompanyName` admits it: it leaves out more of the query than any other rule allows. */
  readonly wholeCompanyNameAlone: boolean;
}

const NONE: ReadonlySet<string> = new Set();

/** The non-form parts joined as one string, published and romanized. */
function coreOf(parts: readonly NamePart[]): { readonly latin: string; readonly text: string } {
  const named = parts.filter((part) => part.kind !== 'form');
  const core = named.length > 0 ? named : parts;
  return {
    text: core.map((part) => part.text).join(' '),
    latin: core.map((part) => part.latin).join(' '),
  };
}

/** Prepares a reading once for matching against many. `common`, `initials`, `places`, and `broad` are a query's (see {@link PreparedName}). */
export function prepareName(
  reading: NameReading,
  common = NONE,
  initials = false,
  places = NONE,
  broad = NONE,
): PreparedName {
  return {
    broad,
    common,
    initials,
    places,
    reading,
    core: coreOf(reading.parts),
    words: reading.own.map((part) => {
      const text = codePoints(part.text);
      return {
        part,
        letter: part.kind === 'letter',
        text,
        latin: part.latin === part.text ? text : codePoints(part.latin),
      };
    }),
  };
}

/** A word's key for matching by sound, or undefined when it never matches so. */
export type SoundKey = (word: string) => string | undefined;

/** A {@link SoundKey} that keys each distinct word once: thousands of names share words. */
export function soundKeys(): SoundKey {
  const memo = new Map<string, string | undefined>();
  return (word) => {
    if (memo.has(word)) return memo.get(word);
    const key = doubleMetaphone(word);
    const soundKey = key.length >= MIN_SOUND_KEY_LENGTH ? key : undefined;
    memo.set(word, soundKey);
    return soundKey;
  };
}

/** Jaro-Winkler of two words, the better of their spellings as published and romanized. */
function similarity(a: Word, b: Word): number {
  if (a.part.text === b.part.text) return 1;
  // One letter is like another only when it is the same one.
  if (a.text.length === 1 || b.text.length === 1) return 0;
  const published = jaroWinklerOf(a.text, b.text);
  if (a.latin === a.text && b.latin === b.text) return published;
  if (a.part.latin !== '' && a.part.latin === b.part.latin) return 1;
  return Math.max(published, jaroWinklerOf(a.latin, b.latin));
}

/**
 * Whether two words pair on a letter. In a person's name it is an initial, and
 * takes any word it opens: `v` takes `vladimir`. In another name it is itself.
 */
function pairsOnLetter(a: Word, b: Word, owner: NameOwner): boolean {
  if (a.part.text === b.part.text) return true;
  const [initial, word] = a.letter ? [a.part, b.part] : [b.part, a.part];
  return (
    owner === 'person' &&
    initial.text.length === 1 &&
    (word.text.startsWith(initial.text) ||
      (initial.latin !== '' && word.latin.startsWith(initial.latin)))
  );
}

/** Whether two words are one initial, as published or romanized. */
const isSameLetter = (a: Word, b: Word): boolean =>
  a.letter &&
  b.letter &&
  (a.part.text === b.part.text || (a.part.latin !== '' && a.part.latin === b.part.latin));

/** How two words can pair, in the order pairs are made. Exact and near-exact pairs precede looser spelling. */
const PAIRINGS = ['exact', 'near', 'spelling', 'letter', 'sound'] as const;
type Pairing = (typeof PAIRINGS)[number];

/** For each query word, the name words it can take by each {@link Pairing}. */
type Reach = Readonly<Record<Pairing, number[]>>;

/**
 * Pairs query words with name words, each with at most one, and says how each
 * query word was paired. Exact spelling pairs come first, then loose spelling,
 * then letters, then sound. A later pair may move an earlier one to another word
 * it reaches in the same way, never undo it (Kuhn's augmenting paths, at most one
 * search of every edge for each query word and way).
 */
function pairWords(reach: readonly Reach[], nameWords: number): (Pairing | undefined)[] {
  const pairedBy = new Array<Pairing | undefined>(reach.length).fill(undefined);
  const holder = new Array<number>(nameWords).fill(-1);
  const seat = (i: number, by: Pairing, visited: Set<number>): boolean => {
    for (const j of reach[i]?.[by] ?? []) {
      if (visited.has(j)) continue;
      visited.add(j);
      const held = holder[j] ?? -1;
      const heldBy = pairedBy[held];
      if (heldBy === undefined || seat(held, heldBy, visited)) {
        holder[j] = i;
        pairedBy[i] = by;
        return true;
      }
    }
    return false;
  };
  for (const by of PAIRINGS) {
    for (const [i, edges] of reach.entries()) {
      if (pairedBy[i] === undefined && edges[by].length > 0) seat(i, by, new Set());
    }
  }
  return pairedBy;
}

/**
 * Whether a non-exact spelling pair at `minScore` or over qualifies as `near`:
 * either its Jaro-Winkler score reaches {@link LOOSE_RARE_MIN_SIMILARITY}, or
 * the two spellings (published or romanized) are at least {@link MIN_ONE_EDIT_LENGTH}
 * code points long and within one Levenshtein edit.
 */
function isNearSpelling(q: Word, c: Word, score: number): boolean {
  if (score >= LOOSE_RARE_MIN_SIMILARITY) return true;
  if (
    Math.min(q.text.length, c.text.length) >= MIN_ONE_EDIT_LENGTH &&
    isWithinOneEdit(q.text, c.text)
  ) {
    return true;
  }
  return (
    (q.latin !== q.text || c.latin !== c.text) &&
    Math.min(q.latin.length, c.latin.length) >= MIN_ONE_EDIT_LENGTH &&
    isWithinOneEdit(q.latin, c.latin)
  );
}

/**
 * Which name words each query word reaches, the best Jaro-Winkler of any pair of
 * words, and whether both names write one same initial.
 */
function compareWords(
  query: PreparedName,
  name: PreparedName,
  minScore: number,
  soundKey: SoundKey | undefined,
): { best: number; reach: Reach[]; sameLetter: boolean } {
  let best = 0;
  let sameLetter = false;
  const reach = query.words.map((q) => {
    const key = q.letter ? undefined : soundKey?.(q.part.latin);
    const edges = {
      exact: [] as number[],
      near: [] as number[],
      spelling: [] as number[],
      letter: [] as number[],
      sound: [] as number[],
    };
    for (const [j, c] of name.words.entries()) {
      if (q.letter || c.letter) {
        if (
          name.reading.owner === 'entity' &&
          q.part.text === c.part.text &&
          q.part.text.length >= 2 &&
          (q.part.tokenCount === 1) !== (c.part.tokenCount === 1) &&
          !(q.letter && query.initials)
        ) {
          // A joined 2-letter entity acronym (`BP`) matching its dotted form (`B.P.`)
          // spells the same word, while two-sided spaced initials (`V. V.`) stay letters,
          // as do the ones a query writes for a person.
          best = 1;
          edges.exact.push(j);
          continue;
        }
        sameLetter ||= isSameLetter(q, c);
        if (pairsOnLetter(q, c, name.reading.owner)) edges.letter.push(j);
        continue;
      }
      const score = similarity(q, c);
      if (score > best) best = score;
      if (score === 1) edges.exact.push(j);
      else if (score >= minScore) {
        (isNearSpelling(q, c, score) ? edges.near : edges.spelling).push(j);
      } else if (key && score >= SOUND_MIN_SIMILARITY && soundKey?.(c.part.latin) === key) {
        edges.sound.push(j);
      }
    }
    return edges;
  });
  return { best, reach, sameLetter };
}

/** The Jaro-Winkler of two cores, or 0 where they differ too much in length. */
function wholeCoreScore(
  a: { readonly latin: string; readonly text: string },
  b: { readonly latin: string; readonly text: string },
): number {
  const score = (x: string, y: string) =>
    lengthRatio(x, y) >= WHOLE_NAME_MIN_LENGTH_RATIO ? jaroWinkler(x, y) : 0;
  const published = score(a.text, b.text);
  return a.latin === a.text && b.latin === b.text
    ? published
    : Math.max(published, score(a.latin, b.latin));
}

const isWord = (part: NamePart): boolean => part.kind === 'word';

const isPair = ({ kind, tokenCount }: NamePart): boolean => kind === 'letter' && tokenCount === 2;

const isSpelled = (pair: Pairing | undefined): boolean =>
  pair === 'exact' || pair === 'near' || pair === 'spelling';

const isTight = (pair: Pairing | undefined): boolean => pair === 'exact' || pair === 'near';

const distinctOf = (parts: readonly NamePart[]): number =>
  new Set(parts.map((part) => part.text)).size;

const tokenCount = (parts: readonly NamePart[]): number =>
  parts.reduce((count, part) => count + part.tokenCount, 0);

/**
 * Match one listed name to the query, or undefined when it explains too little of it.
 *
 * Words pair one to one: exact spelling, loose spelling at `minScore` or over, an
 * initial with a word it opens, or alike in sound (`soundKey`). A name is admitted
 * when the two names without their forms are alike as strings and near in length
 * (stripping two-letter initials on entity names when no word paired by spelling),
 * or when it spells a word of the query and any of these holds. Where it spells
 * none, a word alike in sound will do if both write the same initial, which then
 * is the pair that scores 1: `M. Kaddafi` finds `Sayed M. Gaddef Eddam`.
 *
 * - It accounts for half of the query's parts, or for all of the query's own when
 *   those are fewer. A form counts among the parts, so `Rosneft Oil Company` asks
 *   for both words and never admits every `… Oil …`. A form that may be the
 *   query's own word is asked for too (`SC Johnson Company`).
 * - It has no other word and spells at least half the query's distinct words,
 *   leaving forms and initials out of the threshold: `Triniti` for `Triniti JSC Singapore`.
 * - It spells every distinctive word of a mixed-tier query (or every broad word
 *   when no distinctive word is present; loose-only pairs that are neither >= 0.94
 *   nor within one edit at length >= 5 additionally require `holdsNoOther` or at
 *   least two spelled words): `Fidesys` for `Fidesys Oil Group` and `Fidesys Gas Group`.
 *   Place words never trigger rare-word admission.
 * - Where `screening` is `company`, it is a company's whole name inside the query,
 *   even in a single-tier one: every own word pairs exactly, a distinctive one among
 *   them. {@link compareNameMatch} ranks a name that only this admits below the rest
 *   that match as well.
 */
export function matchName(
  query: PreparedName,
  name: PreparedName,
  minScore: number,
  soundKey?: SoundKey,
  screening?: 'company' | 'other',
): NameMatch | undefined {
  if (query.words.length === 0 || name.words.length === 0) return;
  const { best, reach, sameLetter } = compareWords(query, name, minScore, soundKey);
  const pairs = pairWords(reach, name.words.length);
  const count = (by: Pairing) => pairs.filter((pair) => pair === by).length;
  const exact = count('exact');
  const near = count('near');
  const spelled = exact + near + count('spelling');
  const soundCount = count('sound');
  const onInitial = spelled === 0 && sameLetter && soundCount > 0;

  const { hasWord, openingForm, own, parts } = query.reading;
  const distinct = distinctOf(own);
  const spelledLetterParts = new Set(
    own.filter((part, i) => part.kind === 'letter' && isSpelled(pairs[i])),
  );
  const size = parts.reduce(
    (n, part) =>
      n + (part.kind === 'letter' && !spelledLetterParts.has(part) ? part.tokenCount : 1),
    0,
  );
  const asked = Math.min(Math.ceil(size / 2), distinct + Number(openingForm !== undefined));
  const holdsOpening = openingForm !== undefined && name.reading.forms.has(openingForm);
  const holdsNoOther = spelled === name.words.length;

  // Four mutually exclusive word tiers: distinctive > broad > place > common.
  const distinctivePairs: (Pairing | undefined)[] = [];
  const broadPairs: (Pairing | undefined)[] = [];
  const placePairs: (Pairing | undefined)[] = [];
  let hasCommon = false;
  for (const [i, part] of own.entries()) {
    if (!isWord(part)) continue;
    if (query.common.has(part.text)) hasCommon = true;
    else if (query.places.has(part.text)) placePairs.push(pairs[i]);
    else if (query.broad.has(part.text)) broadPairs.push(pairs[i]);
    else distinctivePairs.push(pairs[i]);
  }
  const hasDistinctive = distinctivePairs.length > 0;
  const hasBroad = broadPairs.length > 0;
  const hasNonPlaceRare = hasDistinctive || hasBroad;
  const mixed =
    Number(hasDistinctive) + Number(hasBroad) + Number(placePairs.length > 0) + Number(hasCommon) >=
    2;

  // When two separate letters are a person's initials and no word paired by spelling,
  // whole-name similarity must hold on the remaining words alone (`EP-MNT` for `E.P. Montague`).
  let whole = wholeCoreScore(query.core, name.core);
  let wholeAdmits = whole >= minScore;
  if (query.initials && name.reading.owner === 'entity' && spelled === 0 && wholeAdmits) {
    const queryPairs = new Set(own.filter(isPair).map((part) => part.text));
    if (queryPairs.size > 0) {
      const qRest = coreOf(parts.filter((part) => !isPair(part)));
      const nRest = coreOf(
        name.reading.parts.filter(
          (part) => !(queryPairs.has(part.text) && (part.kind === 'word' || isPair(part))),
        ),
      );
      whole = qRest.text !== '' && nRest.text !== '' ? wholeCoreScore(qRest, nRest) : 0;
      wholeAdmits = whole >= minScore;
    }
  }

  const targetRare = hasDistinctive ? distinctivePairs : broadPairs;
  const rareAdmits =
    mixed &&
    hasNonPlaceRare &&
    targetRare.every(isSpelled) &&
    (targetRare.every(isTight) || holdsNoOther || spelled >= 2);
  const accounted = spelled + count('letter') + Number(holdsOpening);
  const allExact = exact === name.words.length;
  const queryWords = distinctOf(own.filter(isWord));
  const accountsForEnough =
    wholeAdmits ||
    ((spelled > 0 || onInitial) &&
      (accounted >= asked || (holdsNoOther && spelled * 2 >= queryWords) || rareAdmits));
  const wholeCompanyName =
    screening === 'company' && allExact && distinctivePairs.includes('exact');
  if (!accountsForEnough && !wholeCompanyName) return;

  const covered = own.filter((_, i) => pairs[i] !== undefined);
  // An article cut to its letter: the `a` of `A-Emmeh` is the `al` of `Al-Aemeh`.
  const cutArticle = (part: NamePart) =>
    part.kind === 'letter' &&
    name.reading.parts.some(({ kind, text }) => kind === 'particle' && text.startsWith(part.text));
  const beside = (hasWord ? parts : []).filter(
    (part) =>
      (part.kind === 'form' && name.reading.forms.has(part.text)) ||
      (part.kind === 'particle' && name.reading.parts.some((held) => held.latin === part.latin)),
  );
  const rankWords = spelled + soundCount;
  // Loose pairs alone (`irgc` with `irg`, `basij` with `basis`) say less than an exact word.
  const spelledWords = mixed && exact > 0 ? spelled : 0;
  const inOrder = ` ${query.core.latin} `.includes(` ${name.core.latin} `);
  const sharedForm = beside.some((part) => part.kind === 'form');
  const distinctiveWords = mixed ? distinctivePairs.filter((pair) => pair !== undefined).length : 0;
  const exactDistinctiveWords = mixed
    ? distinctivePairs.filter((pair) => pair === 'exact').length
    : 0;
  const rareWords = mixed
    ? distinctiveWords + broadPairs.filter((pair) => pair !== undefined).length
    : 0;
  const exactRareWords = mixed
    ? exactDistinctiveWords + broadPairs.filter((pair) => pair === 'exact').length
    : 0;
  const placeWords = mixed ? placePairs.filter((pair) => pair === 'exact').length : 0;
  const nearDistinctiveWords =
    mixed && near > 0 ? distinctivePairs.filter((pair) => pair === 'near').length : 0;
  const nearRareWords =
    mixed && near > nearDistinctiveWords
      ? nearDistinctiveWords + broadPairs.filter((pair) => pair === 'near').length
      : nearDistinctiveWords;
  const inFull =
    mixed &&
    allExact &&
    (hasDistinctive
      ? exactDistinctiveWords > 0
      : hasBroad
        ? exactRareWords > 0
        : placeWords > 0 || sharedForm || (exact > 1 && inOrder));
  const fullNameWords = inFull ? exact : 0;
  return {
    complete:
      distinctOf([...covered, ...own.filter(cutArticle)]) === distinct &&
      (openingForm === undefined || holdsOpening || holdsNoOther),
    covered: tokenCount(covered) + tokenCount(beside),
    distinctiveMajority:
      screening !== undefined &&
      spelledWords > queryWords / 2 &&
      exactDistinctiveWords + nearDistinctiveWords >= 2
        ? spelledWords
        : 0,
    distinctiveWords,
    exactDistinctiveWords,
    exactRareWords,
    exactWords: exact,
    fullNameInOrder: fullNameWords > 0 && inOrder,
    fullNameWords,
    lettersAlone:
      hasNonPlaceRare &&
      !mixed &&
      spelledLetterParts.size > 0 &&
      spelledLetterParts.size === rankWords,
    nearDistinctiveWords,
    nearRareWords,
    orderedCommonName:
      screening !== undefined &&
      mixed &&
      allExact &&
      exact >= 2 &&
      inOrder &&
      own.every(
        (part, i) =>
          pairs[i] !== 'exact' ||
          (!query.places.has(part.text) &&
            (query.common.has(part.text) || query.broad.has(part.text))),
      ),
    phonetic: tokenCount(own.filter((_, i) => pairs[i] === 'sound')),
    placeWords,
    queryWords,
    rankWords,
    rareWords,
    score: onInitial ? 1 : Math.max(best, wholeAdmits ? whole : 0),
    spelledPairs: spelledWords > 2 ? spelledWords : 0,
    wholeCompanyName,
    wholeCompanyNameAlone: wholeCompanyName && !accountsForEnough,
  };
}

/** The words of a name held in full, unless it is one only the company rule admits. */
const fullNameRank = ({ fullNameWords, wholeCompanyNameAlone }: NameMatch): number =>
  wholeCompanyNameAlone ? 0 : fullNameWords;

/**
 * The words a name spells, mapped to a single scalar per match so {@link compareNameMatch}
 * stays a strict weak ordering:
 * - At least as many spelled pairs as distinct own words (`spelledPairs >= queryWords`, >= 3):
 *   `queryWords + spelledPairs` (`2 * queryWords` when every distinct own word pairs once,
 *   preserving higher counts when a dotted entity acronym or repeated query word also pairs).
 * - On sanctions, more than half the query's words spelled (at least one exact) with at
 *   least two exact or near distinctive words (`distinctiveMajority > 0`): `queryWords + distinctiveMajority`.
 * - A name only the company rule admits (`wholeCompanyNameAlone && fullNameWords > 0`): `queryWords - 0.5`.
 * - Any other match with three or more spelled pairs: `spelledPairs`.
 */
const spelledRank = (match: NameMatch): number => {
  if (match.wholeCompanyNameAlone && match.fullNameWords > 0) return match.queryWords - 0.5;
  if (match.spelledPairs > 0 && match.spelledPairs >= match.queryWords) {
    return match.queryWords + match.spelledPairs;
  }
  if (match.distinctiveMajority > 0) return match.queryWords + match.distinctiveMajority;
  return match.spelledPairs;
};

/**
 * Ranks two names that match one query, the better first. Every key is a number of one
 * name alone, so the order is total up to ties, which callers break by identity.
 *
 * The leading keys say something only of a query that mixes word tiers
 * (distinctive > broad > place > common). A listed name held in full goes first, then one
 * that shares three of its words ({@link spelledRank} says where a name only the company
 * rule admits falls among them), then (on sanctions only) a complete ordered common or
 * broad name. More distinctive words come next, then more rare (distinctive or broad)
 * words, each by exact then near then looser spelling, then more place words, then an
 * in-order full name. After score and letters-alone tie-break, more matched own words go
 * first, exact before loose.
 */
export function compareNameMatch(a: NameMatch, b: NameMatch): number {
  return (
    fullNameRank(b) - fullNameRank(a) ||
    spelledRank(b) - spelledRank(a) ||
    b.fullNameWords - a.fullNameWords ||
    Number(b.orderedCommonName) - Number(a.orderedCommonName) ||
    b.distinctiveWords - a.distinctiveWords ||
    b.exactDistinctiveWords - a.exactDistinctiveWords ||
    b.nearDistinctiveWords - a.nearDistinctiveWords ||
    b.rareWords - a.rareWords ||
    b.exactRareWords - a.exactRareWords ||
    b.nearRareWords - a.nearRareWords ||
    b.placeWords - a.placeWords ||
    Number(b.fullNameInOrder) - Number(a.fullNameInOrder) ||
    b.score - a.score ||
    Number(a.lettersAlone) - Number(b.lettersAlone) ||
    b.rankWords - a.rankWords ||
    b.exactWords - a.exactWords ||
    b.covered - a.covered ||
    a.phonetic - b.phonetic
  );
}

/** What a completion keeps a name for: it accounts for the whole query, or is a company's whole name in it. */
const completionRank = ({ complete, wholeCompanyName }: NameMatch): number =>
  complete ? 2 : Number(wholeCompanyName);

/**
 * {@link compareNameMatch} for a completion beside a strict hit: a name that accounts for
 * the whole query goes before a company's shorter one, which that order can put first.
 */
export function compareCompletedName(a: NameMatch, b: NameMatch): number {
  return completionRank(b) - completionRank(a) || compareNameMatch(a, b);
}
