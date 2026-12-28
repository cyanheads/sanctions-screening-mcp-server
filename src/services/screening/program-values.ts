/**
 * @fileoverview The sanctioning programs the lists publish: how an entry's
 * published text divides into programs, which entries a caller's text asks for,
 * and every program a list carries, for a caller whose text matched none.
 *
 * Programs compare through {@link fold}, so letter case, accents, and which
 * punctuation stands between two words never decide a match. A program is
 * compared whole: one that only holds the caller's text is named, never matched.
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

/**
 * The programs `text` names on `source`, as written, by their folded form. A part
 * with no letter or digit folds to nothing and names no program.
 */
function programsIn(source: SourceCode, text: string): Map<string, string> {
  const delimiter = programDelimiter(source);
  const programs = new Map<string, string>();
  for (const part of delimiter ? text.split(delimiter) : [text]) {
    const folded = fold(part);
    if (folded && !programs.has(folded)) programs.set(folded, part.trim());
  }
  return programs;
}

/** The programs a caller's text names on a list, folded. */
type AskedPrograms = (source: SourceCode) => readonly string[];

/**
 * Read a caller's text as each list writes programs. The text is as long as the
 * caller made it, so it is folded once per delimiter and not once per list.
 */
export function askedPrograms(text: string): AskedPrograms {
  const byDelimiter = new Map<string | undefined, readonly string[]>();
  return (source) => {
    const delimiter = programDelimiter(source);
    const held = byDelimiter.get(delimiter);
    if (held) return held;
    const asked = [...programsIn(source, text).keys()];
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
      program !== undefined && others.length === 0 && programsIn(source, cell).has(program);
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
    for (const [folded, value] of programsIn(source, program ?? '')) {
      const held = programs.get(folded);
      if (held) held.entries += entries;
      else programs.set(folded, { entries, folded, value });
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
  const matching = (test: (program: string, asked: readonly string[]) => boolean) =>
    withPrograms.flatMap(({ source, programs }) => {
      const found = programs.filter(({ folded }) => test(folded, asked(source)));
      return found.length > 0 ? { source, programs: found } : [];
    });
  return {
    equal: matching((program, [only, ...others]) => others.length === 0 && program === only),
    containing: matching((program, parts) => parts.some((part) => program.includes(part))),
    published,
    severalOn: withPrograms
      .map(({ source }) => source)
      .filter((source) => asked(source).length > 1),
  };
}
