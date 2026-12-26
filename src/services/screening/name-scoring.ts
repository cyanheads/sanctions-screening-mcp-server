/**
 * @fileoverview Holds one listed name to a query, both read into parts
 * (`name-reading`), and measures how alike they are.
 *
 * Only a name's own words match: they set the score, decide admission, and rank
 * first. A legal form or an article the two share counts toward the surfaced
 * coverage and orders names that are otherwise equal, so another company that
 * is only a `PJSC` too never stands beside the one that was asked for.
 * @module services/screening/name-scoring
 */

import type { NameOwner, NamePart, NameReading } from '@/services/screening/name-reading.js';
import {
  type CodePoints,
  codePoints,
  doubleMetaphone,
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
  /** Of a query, its own words that many listed names hold: `group`, `trading`, `vladimir`. */
  readonly common: ReadonlySet<string>;
  /** The name without its forms, as one string, and romanized. */
  readonly core: { readonly latin: string; readonly text: string };
  readonly reading: NameReading;
  readonly words: readonly Word[];
}

/** How a listed name matches a query. */
export interface NameMatch {
  /** Every distinct word of the query's own has a word of the name, and so does a form that may be its own word. */
  readonly complete: boolean;
  /** Words of the query, as typed, that the name accounts for. */
  readonly covered: number;
  /** A whole phrase in that query, or one word corroborated by a shared form. */
  readonly mixedNameInFull: boolean;
  /** Spelling pairs in a mixed query when at least two pair and one is exact. */
  readonly mixedSpellingPairs: number;
  /** Of `covered`, those matched by sound alone. */
  readonly phonetic: number;
  /** The query's own words the name holds, by spelling or by sound. */
  readonly rankWords: number;
  /**
   * Of the query's words that few names hold, how many this one does.
   * Zero unless the query mixes them with common ones.
   */
  readonly rareWords: number;
  /** The raw Jaro-Winkler maximum over pairs of own words and over the two names without their forms. */
  readonly score: number;
}

const NONE: ReadonlySet<string> = new Set();

/** Prepares a reading once for matching against many. `common` is a query's (see {@link PreparedName}). */
export function prepareName(reading: NameReading, common = NONE): PreparedName {
  const named = reading.parts.filter((part) => part.kind !== 'form');
  const core = named.length > 0 ? named : reading.parts;
  return {
    common,
    reading,
    core: {
      text: core.map((part) => part.text).join(' '),
      latin: core.map((part) => part.latin).join(' '),
    },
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

/** How two words can pair, in the order pairs are made. */
const PAIRINGS = ['spelling', 'letter', 'sound'] as const;
type Pairing = (typeof PAIRINGS)[number];

/** For each query word, the name words it can take by each {@link Pairing}. */
type Reach = Readonly<Record<Pairing, number[]>>;

/**
 * Pairs query words with name words, each with at most one, and says how each
 * query word was paired. Spelling pairs come first, as many as fit, then
 * letters, then sound. A later pair may move an earlier one to another word it
 * reaches in the same way, never undo it (Kuhn's augmenting paths, at most one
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
    const edges = { spelling: [] as number[], letter: [] as number[], sound: [] as number[] };
    for (const [j, c] of name.words.entries()) {
      if (q.letter || c.letter) {
        if (
          name.reading.owner === 'entity' &&
          q.part.text === c.part.text &&
          q.part.text.length >= 2 &&
          (q.part.tokenCount === 1) !== (c.part.tokenCount === 1)
        ) {
          // A joined 2-letter entity acronym (`BP`) matching its dotted form (`B.P.`)
          // spells the same word, while two-sided spaced initials (`V. V.`) stay letters.
          best = 1;
          edges.spelling.push(j);
          continue;
        }
        sameLetter ||= isSameLetter(q, c);
        if (pairsOnLetter(q, c, name.reading.owner)) edges.letter.push(j);
        continue;
      }
      const score = similarity(q, c);
      if (score > best) best = score;
      if (score >= minScore) edges.spelling.push(j);
      else if (key && score >= SOUND_MIN_SIMILARITY && soundKey?.(c.part.latin) === key) {
        edges.sound.push(j);
      }
    }
    return edges;
  });
  return { best, reach, sameLetter };
}

/** The Jaro-Winkler of the two names without their forms, or 0 where they differ too much in length. */
function wholeNameScore({ core: a }: PreparedName, { core: b }: PreparedName): number {
  const score = (x: string, y: string) =>
    lengthRatio(x, y) >= WHOLE_NAME_MIN_LENGTH_RATIO ? jaroWinkler(x, y) : 0;
  const published = score(a.text, b.text);
  return a.latin === a.text && b.latin === b.text
    ? published
    : Math.max(published, score(a.latin, b.latin));
}

const isWord = (part: NamePart): boolean => part.kind === 'word';

const distinctOf = (parts: readonly NamePart[]): number =>
  new Set(parts.map((part) => part.text)).size;

const tokenCount = (parts: readonly NamePart[]): number =>
  parts.reduce((count, part) => count + part.tokenCount, 0);

/**
 * Match one listed name to the query, or undefined when it explains too little of it.
 *
 * Words pair one to one: spelled alike at `minScore` or over, an initial with a
 * word it opens, or alike in sound (`soundKey`). A name is admitted when the two
 * names without their forms are alike as strings and near in length, or when it
 * spells a word of the query and any of these holds. Where it spells none, a word
 * alike in sound will do if both write the same initial, which then is the pair
 * that scores 1: `M. Kaddafi` finds `Sayed M. Gaddef Eddam`.
 *
 * - It accounts for half of the query's parts, or for all of the query's own when
 *   those are fewer. A form counts among the parts, so `Rosneft Oil Company` asks
 *   for both words and never admits every `… Oil …`. A form that may be the
 *   query's own word is asked for too (`SC Johnson Company`).
 * - It has no other word and spells at least half the query's distinct words,
 *   leaving forms and initials out of the threshold: `Triniti` for `Triniti JSC Singapore`.
 * - It spells every word of the query that few names hold, the rest being common:
 *   `Fidesys` for `Fidesys Oil Group`.
 */
export function matchName(
  query: PreparedName,
  name: PreparedName,
  minScore: number,
  soundKey?: SoundKey,
): NameMatch | undefined {
  if (query.words.length === 0 || name.words.length === 0) return;
  const { best, reach, sameLetter } = compareWords(query, name, minScore, soundKey);
  const pairs = pairWords(reach, name.words.length);
  const count = (by: Pairing) => pairs.filter((pair) => pair === by).length;
  const spelled = count('spelling');
  const onInitial = spelled === 0 && sameLetter && count('sound') > 0;

  const { hasWord, openingForm, own, parts } = query.reading;
  const distinct = distinctOf(own);
  const spelledLetterParts = new Set(
    own.filter((part, i) => part.kind === 'letter' && pairs[i] === 'spelling'),
  );
  const size = parts.reduce(
    (n, part) =>
      n + (part.kind === 'letter' && !spelledLetterParts.has(part) ? part.tokenCount : 1),
    0,
  );
  const asked = Math.min(Math.ceil(size / 2), distinct + Number(openingForm !== undefined));
  const holdsOpening = openingForm !== undefined && name.reading.forms.has(openingForm);
  const holdsNoOther = spelled === name.words.length;
  // The query's words that few names hold, when it mixes them with common ones.
  const rare = own.flatMap((part, i) =>
    isWord(part) && !query.common.has(part.text) ? [pairs[i]] : [],
  );
  const mixed = rare.length > 0 && own.some((part) => query.common.has(part.text));
  const whole = wholeNameScore(query, name);
  const accounted = spelled + count('letter') + Number(holdsOpening);
  const admitted =
    whole >= minScore ||
    ((spelled > 0 || onInitial) &&
      (accounted >= asked ||
        (holdsNoOther && spelled * 2 >= distinctOf(own.filter(isWord))) ||
        (mixed && rare.every((pair) => pair === 'spelling'))));
  if (!admitted) return;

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
  return {
    complete:
      distinctOf([...covered, ...own.filter(cutArticle)]) === distinct &&
      (openingForm === undefined || holdsOpening || holdsNoOther),
    covered: tokenCount(covered) + tokenCount(beside),
    phonetic: tokenCount(own.filter((_, i) => pairs[i] === 'sound')),
    mixedSpellingPairs: mixed && spelled > 1 && best === 1 ? spelled : 0,
    mixedNameInFull:
      mixed &&
      holdsNoOther &&
      (spelled > 1 || beside.some((part) => part.kind === 'form')) &&
      ` ${query.core.text} `.includes(` ${name.core.text} `),
    rankWords: spelled + count('sound'),
    rareWords: mixed ? rare.filter((pair) => pair !== undefined).length : 0,
    score: onInitial ? 1 : Math.max(best, whole),
  };
}
