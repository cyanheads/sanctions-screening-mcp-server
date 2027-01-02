/**
 * @fileoverview The sanctioning programs the lists publish: how an entry's
 * published text divides into programs, which entries a caller's text asks for,
 * and every program a list carries, for a caller whose text matched none.
 *
 * Programs compare through {@link fold} without spaces, so letter case, accents,
 * spacing, and which punctuation stands between two words never decide a match.
 * A program is compared whole: one that only holds the caller's text is named,
 * never matched.
 * @module services/screening/program-values
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import { DESIGNATION_TABLE } from '@/services/screening/schema.js';
import { fold } from '@/services/screening/text-matching.js';
import { isOfacSource, SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';

/** The lists whose multi-program strings join on `"; "`: the six CSL ones, and the UFLPA list's sections. */
const SEMICOLON_SOURCES: ReadonlySet<SourceCode> = new Set([...CSL_SOURCE_CODES, 'dhs_uflpa']);

/** What joins the programs of one entry on `source`; undefined on a list that publishes one per entry. */
function programDelimiter(source: SourceCode): string | undefined {
  if (isOfacSource(source)) return ', ';
  return SEMICOLON_SOURCES.has(source) ? '; ' : undefined;
}

/** Folded program text with word-separating spaces removed, for space-insensitive comparison. */
export function compactProgram(folded: string): string {
  return folded.replaceAll(' ', '');
}

/**
 * True when any contiguous run of whole words in `words` joins without spaces
 * to equal `target`, in linear time in the combined length of `words` and
 * `target` (KMP over the joined words checked against precomputed word-boundary
 * offsets). Keeps word boundaries so `gb` never crosses `broadcasting ban` and
 * `ssd` never crosses `cross debarment`, while `southsudan` matches `south sudan`.
 */
function hasWholeWordCompactSpanWords(words: readonly string[], target: string): boolean {
  const targetLen = target.length;
  if (targetLen === 0) return false;
  let joinedLen = 0;
  for (const word of words) joinedLen += word.length;
  if (joinedLen < targetLen) return false;

  const isBoundary = new Uint8Array(joinedLen + 1);
  isBoundary[0] = 1;
  let pos = 0;
  for (const word of words) {
    if (word.length === 0) continue;
    pos += word.length;
    isBoundary[pos] = 1;
  }
  const joined = words.join('');

  const lps = new Int32Array(targetLen);
  for (let i = 1, len = 0; i < targetLen; ) {
    if (target.charCodeAt(i) === target.charCodeAt(len)) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1] ?? 0;
    } else {
      lps[i] = 0;
      i += 1;
    }
  }

  for (let i = 0, j = 0; i < joinedLen; i += 1) {
    const ch = joined.charCodeAt(i);
    while (j > 0 && ch !== target.charCodeAt(j)) {
      j = lps[j - 1] ?? 0;
    }
    if (ch === target.charCodeAt(j)) {
      j += 1;
      if (j === targetLen) {
        const end = i + 1;
        if (isBoundary[end - targetLen] === 1 && isBoundary[end] === 1) return true;
        j = lps[j - 1] ?? 0;
      }
    }
  }
  return false;
}

/**
 * True when any contiguous run of whole words in `folded` joins without spaces
 * to equal `compactTarget`. Returns false in O(1) when `compactTarget` is longer
 * than `folded` or empty.
 */
export function hasWholeWordCompactSpan(folded: string, compactTarget: string): boolean {
  if (compactTarget.length === 0 || compactTarget.length > folded.length) return false;
  return hasWholeWordCompactSpanWords(folded.split(' '), compactTarget);
}

/**
 * The programs `text` names on `source`, as written and folded, keyed by their
 * space-stripped {@link compactProgram} form. A part with no letter or digit folds
 * to nothing and names no program.
 */
function programsIn(
  source: SourceCode,
  text: string,
): Map<string, { folded: string; value: string }> {
  const delimiter = programDelimiter(source);
  const programs = new Map<string, { folded: string; value: string }>();
  for (const part of delimiter ? text.split(delimiter) : [text]) {
    const folded = fold(part);
    if (!folded) continue;
    const compact = compactProgram(folded);
    if (!programs.has(compact)) programs.set(compact, { folded, value: part.trim() });
  }
  return programs;
}

/** One distinct program a caller's text names on a list, folded and space-stripped. */
interface AskedProgram {
  compact: string;
  folded: string;
}

/** The programs a caller's text names on a list, folded and space-stripped. */
type AskedPrograms = (source: SourceCode) => readonly AskedProgram[];

/**
 * Read a caller's text as each list writes programs. The text is as long as the
 * caller made it, so it is folded once per delimiter and not once per list.
 */
export function askedPrograms(text: string): AskedPrograms {
  const byDelimiter = new Map<string | undefined, readonly AskedProgram[]>();
  return (source) => {
    const delimiter = programDelimiter(source);
    const held = byDelimiter.get(delimiter);
    if (held) return held;
    const asked = [...programsIn(source, text).entries()].map(([compact, { folded }]) => ({
      compact,
      folded,
    }));
    byDelimiter.set(delimiter, asked);
    return asked;
  };
}

/**
 * A test of whether an entry of `source` published under `cell` carries the
 * program asked for. Text naming several programs on a list matches none of its
 * entries, since it is no one program. The lists hold some hundred distinct cells
 * over tens of thousands of entries, so each is read once.
 */
export function programFilter(asked: AskedPrograms): (source: SourceCode, cell: string) => boolean {
  const read = new Map<string, boolean>();
  return (source, cell) => {
    const key = `${source}\n${cell}`;
    const held = read.get(key);
    if (held !== undefined) return held;
    const [program, ...others] = asked(source);
    const matches =
      program !== undefined && others.length === 0 && programsIn(source, cell).has(program.compact);
    read.set(key, matches);
    return matches;
  };
}

/** One program a list publishes. */
interface PublishedProgram {
  /** Stored entries of the list that carry it, whatever else a caller filters by. */
  entries: number;
  folded: string;
  /** As the list writes it. */
  value: string;
}

/** A list with stored entries and the programs they carry: none, on a list that publishes no program. */
export interface ListPrograms {
  programs: PublishedProgram[];
  source: SourceCode;
}

/**
 * Every program of the lists `sourceFilter` restricts `d` to (` AND …`, or empty
 * for every list), in {@link SOURCE_CODES} order, each list's in folded order. A
 * list with no stored entry is left out: what it publishes is unknown.
 */
export function readListPrograms(handle: SqliteHandle, sourceFilter: string): ListPrograms[] {
  const cells = handle
    .prepare<{ entries: number; program: string | null; source: SourceCode }>(
      `SELECT d.source, d.program, COUNT(*) AS entries FROM ${DESIGNATION_TABLE} d
       WHERE TRUE${sourceFilter} GROUP BY d.source, d.program`,
    )
    .all();
  const lists = new Map<SourceCode, Map<string, PublishedProgram>>();
  for (const { entries, program, source } of cells) {
    let programs = lists.get(source);
    if (!programs) {
      programs = new Map();
      lists.set(source, programs);
    }
    for (const [compact, { folded, value }] of programsIn(source, program ?? '')) {
      const held = programs.get(compact);
      if (held) held.entries += entries;
      else programs.set(compact, { entries, folded, value });
    }
  }
  return SOURCE_CODES.flatMap((source) => {
    const programs = lists.get(source);
    return programs
      ? {
          source,
          programs: [...programs.values()].sort((a, b) =>
            a.folded < b.folded ? -1 : a.folded > b.folded ? 1 : 0,
          ),
        }
      : [];
  });
}

/** Where a caller's text stands among the programs the lists publish. */
export interface ProgramReading {
  /** The programs holding the text, or one of the programs it names, on each list with any. */
  containing: ListPrograms[];
  /** The program equal to the text, on each list that publishes it. */
  equal: ListPrograms[];
  /** Everything it was compared with. */
  published: ListPrograms[];
  /** The lists with programs whose delimiter reads the text as more than one. */
  severalOn: SourceCode[];
}

/** Compare a caller's text with the programs `published` holds. */
export function compareProgram(asked: AskedPrograms, published: ListPrograms[]): ProgramReading {
  const withPrograms = published.filter(({ programs }) => programs.length > 0);
  const prepared = withPrograms.map(({ source, programs }) => ({
    source,
    asked: asked(source),
    programs: programs.map((program) => ({
      compact: compactProgram(program.folded),
      program,
      words: program.folded.split(' ').filter(Boolean),
    })),
  }));
  const matching = (
    test: (
      item: { compact: string; program: PublishedProgram; words: string[] },
      parts: readonly AskedProgram[],
    ) => boolean,
  ) =>
    prepared.flatMap(({ source, asked: parts, programs }) => {
      const found = programs.filter((item) => test(item, parts)).map(({ program }) => program);
      return found.length > 0 ? { source, programs: found } : [];
    });
  return {
    equal: matching(
      (item, [only, ...others]) =>
        others.length === 0 && only !== undefined && item.compact === only.compact,
    ),
    containing: matching((item, parts) =>
      parts.some(
        (part) =>
          item.program.folded.includes(part.folded) ||
          (part.compact.length <= item.compact.length &&
            hasWholeWordCompactSpanWords(item.words, part.compact)),
      ),
    ),
    published,
    severalOn: prepared.filter(({ asked: parts }) => parts.length > 1).map(({ source }) => source),
  };
}
