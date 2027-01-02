/**
 * @fileoverview What `sanctions_list_designations` says beside its rows: why a
 * page is empty, which longer programs a whole match leaves out, and which entries
 * a date window could not place. An empty page is never a clearance, and a window
 * over designation dates never says what a list published in it.
 * @module mcp-server/tools/definitions/_listing-notices
 */

import type {
  DateWindow,
  ListDesignationsOptions,
  ListDesignationsResult,
  UnplacedEntries,
  WithoutAddressAndDateEntries,
  WithoutAddressEntries,
} from '@/services/screening/designation-listing.js';
import {
  compactProgram,
  hasWholeWordCompactSpan,
  type ListPrograms,
  type ProgramReading,
} from '@/services/screening/program-values.js';
import { fold } from '@/services/screening/text-matching.js';

const count = new Intl.NumberFormat('en-US');
const and = new Intl.ListFormat('en', { type: 'conjunction' });
const or = new Intl.ListFormat('en', { type: 'disjunction' });

const NOT_A_CLEARANCE =
  'This is NOT a clearance — check sanctions_list_sources for loaded lists, or check the official source directly.';

/** The window as a noun phrase: `a designation date from … to …`. */
function windowText({ from, to }: DateWindow): string {
  if (from === undefined) return `a designation date on or before ${to}`;
  if (to === undefined) return `a designation date on or after ${from}`;
  return from === to ? `a designation date of ${from}` : `a designation date from ${from} to ${to}`;
}

/** Published programs by list, each with the entries that carry it: `uk: "…" (3,572); un: "…" (140)`. */
function programsText(lists: readonly ListPrograms[]): string {
  return lists
    .map(
      ({ source, programs }) =>
        `${source}: ${programs.map(({ entries, value }) => `"${value}" (${count.format(entries)})`).join(', ')}`,
    )
    .join('; ');
}

/**
 * Why no stored entry has `program`, and the published ones to choose from: those
 * holding the text or, when none does, every one, however many there are, since a
 * guess held by none is where a caller needs them all.
 */
function unpublishedProgram(
  program: string,
  { containing, published, severalOn }: ProgramReading,
): string[] {
  const namesNothing = !fold(program);
  const several = severalOn.length > 0;
  const it = several ? 'it or one of them' : 'it';
  const sentences: string[] = [];
  if (namesNothing) {
    sentences.push(`The program "${program}" has no letter or digit, so it matches nothing.`);
  } else if (several) {
    sentences.push(
      `No stored entry on the selected lists has "${program}" as one program.`,
      `On ${and.format(severalOn)} it reads as several, and program takes one.`,
    );
  } else {
    sentences.push(`No stored entry on the selected lists has the program "${program}".`);
  }

  const withPrograms = published.filter(({ programs }) => programs.length > 0);
  if (containing.length > 0) {
    sentences.push(`Published values containing ${it}: ${programsText(containing)}.`);
  } else if (withPrograms.length > 0) {
    if (!namesNothing) sentences.push(`No published value contains ${it}.`);
    sentences.push(`Every published value on the selected lists: ${programsText(withPrograms)}.`);
  }

  const without = published.filter(({ programs }) => programs.length === 0);
  if (without.length > 0) {
    sentences.push(
      `No stored entry on ${or.format(without.map(({ source }) => source))} carries a program.`,
    );
  }
  return [...sentences, NOT_A_CLEARANCE];
}

/**
 * The unmatched published programs that hold `program` as whole words (allowing
 * adjacent whole words to join without spaces, so `SouthSudan` surfaces UK's
 * South Sudan title without matching cross-word substrings like `broadcasting ban`),
 * which a whole-program filter did not match. Excludes only `(source, compact)`
 * pairs actually matched in `equal`, so duplicate-delimited queries like
 * `"South Sudan, SouthSudan"` still surface unmatched lists carrying the same
 * program under `"these other ones"` (keeping `"these longer ones"` when every
 * surfaced program is strictly longer). One list's name for a program can be a
 * word of another's: `Russia` is Canada's, `RUSSIA-EO14024` OFAC's. Each count
 * is of every entry with the surfaced program, one that carries both and is on
 * the page included.
 */
function longerPrograms(program: string, { equal, published }: ProgramReading): string[] {
  if (equal.length === 0) return [];
  const matchedPairs = new Set(
    equal.flatMap(({ programs, source }) =>
      programs.map(({ folded }) => `${source}\0${compactProgram(folded)}`),
    ),
  );
  const matchedCompacts = new Set(
    equal.flatMap(({ programs }) => programs.map(({ folded }) => compactProgram(folded))),
  );
  let hasSameCompact = false;
  const other = published.flatMap(({ programs, source }) => {
    const held = programs.filter(({ folded }) => {
      const compact = compactProgram(folded);
      if (matchedPairs.has(`${source}\0${compact}`)) return false;
      for (const target of matchedCompacts) {
        if (hasWholeWordCompactSpan(folded, target)) {
          if (matchedCompacts.has(compact)) hasSameCompact = true;
          return true;
        }
      }
      return false;
    });
    return held.length > 0 ? [{ source, programs: held }] : [];
  });
  if (other.length === 0) return [];
  const kind = hasSameCompact ? 'other' : 'longer';
  return [
    `"${program}" is a program of its own on ${and.format(equal.map(({ source }) => source))}. It does not match these ${kind} ones, each with the stored entries that carry it: ${programsText(other)}. Pass one of them to list its entries.`,
  ];
}

/** Why no entry matched, and what to check. */
function emptyNotice(
  { address, designated, identifierType, program }: ListDesignationsOptions,
  reading: ProgramReading | undefined,
): string[] {
  if (program !== undefined && reading && reading.equal.length === 0) {
    return unpublishedProgram(program, reading);
  }
  const addressEmpty = address !== undefined && !fold(address);
  if (addressEmpty && program === undefined) {
    return [
      `The address "${address}" has no letter or digit, so it matches nothing.`,
      NOT_A_CLEARANCE,
    ];
  }
  const others = [
    ...(address === undefined ? [] : [`address "${address}"`]),
    ...(identifierType === undefined ? [] : [`identifierType "${identifierType}"`]),
    ...(designated ? [windowText(designated)] : []),
  ];
  const othersText = and.format(others);
  return [
    ...(reading
      ? [
          `The program "${program}" is published on the selected lists: ${programsText(reading.equal)}.`,
          `None of those entries also matches ${othersText}.`,
          ...(addressEmpty
            ? [`The address "${address}" has no letter or digit, so it matches nothing.`]
            : []),
        ]
      : [`No designations found on the selected lists${othersText && ` matching ${othersText}`}.`]),
    NOT_A_CLEARANCE,
    ...(address !== undefined && !addressEmpty
      ? [
          'Only published addresses are searched, and a full address can miss where a list shortens or splits words differently (such as Wan Chai and Wanchai): try a building name or street number and name.',
        ]
      : []),
    ...(identifierType === undefined
      ? []
      : ['An identifier published only in free-text remarks or notes is not indexed by category.']),
    ...(designated
      ? [
          'A designation date is not when a list published the entry: one published in this window can carry an earlier date.',
        ]
      : []),
  ];
}

/** One sentence naming each list whose eligible entries were left out for `lead`, or empty when none. */
function leftOutSentence(
  lead: string,
  items: readonly { excluded: number; matching: number; source: string }[],
  hasOtherFilters: boolean,
): string[] {
  const every = hasOtherFilters ? 'every entry the other filters match' : 'every entry';
  const lists = items
    .filter(({ excluded }) => excluded > 0)
    .map(
      ({ excluded, matching, source }) =>
        `${count.format(excluded)} on ${source}${excluded === matching ? ` (${every})` : ''}`,
    );
  return lists.length > 0 ? [`${lead}, so left out: ${lists.join(', ')}.`] : [];
}

/** One sentence naming each list whose eligible entries were left out for having no published address. */
function withoutAddressNotices(
  withoutAddress: readonly WithoutAddressEntries[],
  { designated, identifierType, program }: ListDesignationsOptions,
): string[] {
  return leftOutSentence(
    'No published address',
    withoutAddress.map(({ matching, source, withoutAddress: excluded }) => ({
      excluded,
      matching,
      source,
    })),
    designated !== undefined || identifierType !== undefined || program !== undefined,
  );
}

/** One sentence per reason entries were left out of a date window, naming each list's count. */
function unplacedNotices(
  unplaced: readonly UnplacedEntries[],
  { address, identifierType, program }: ListDesignationsOptions,
): string[] {
  const hasOtherFilters =
    address !== undefined || identifierType !== undefined || program !== undefined;
  return (
    [
      ['undated', 'No published designation date'],
      ['unreadable', 'Published date text that is not a calendar date'],
    ] as const
  ).flatMap(([reason, lead]) =>
    leftOutSentence(
      lead,
      unplaced.map((list) => ({
        excluded: list[reason],
        matching: list.matching,
        source: list.source,
      })),
      hasOtherFilters,
    ),
  );
}

/** One sentence naming each list whose eligible entries were left out for having neither a published address nor a calendar date. */
function withoutAddressAndDateNotices(
  withoutAddressAndDate: readonly WithoutAddressAndDateEntries[],
  { identifierType, program }: ListDesignationsOptions,
): string[] {
  return leftOutSentence(
    'Neither a published address nor a calendar designation date',
    withoutAddressAndDate.map(({ matching, source, withoutAddressAndDate: excluded }) => ({
      excluded,
      matching,
      source,
    })),
    identifierType !== undefined || program !== undefined,
  );
}

/** What the page `result` of the listing `opts` asked for needs said, in order. */
export function listingNotices(
  opts: ListDesignationsOptions,
  {
    designations,
    program,
    totalAvailable,
    unplaced,
    withoutAddress,
    withoutAddressAndDate,
  }: ListDesignationsResult,
): string[] {
  const pageNotice =
    totalAvailable === 0
      ? emptyNotice(opts, program)
      : designations.length === 0
        ? [
            `Offset ${opts.offset} is past the end of this result set, which holds ${totalAvailable} designation(s). Re-request from offset 0 and page forward with nextOffset.`,
          ]
        : [];
  const leftOut =
    opts.program !== undefined && program ? longerPrograms(opts.program, program) : [];
  return [
    ...pageNotice,
    ...leftOut,
    ...withoutAddressNotices(withoutAddress, opts),
    ...unplacedNotices(unplaced, opts),
    ...withoutAddressAndDateNotices(withoutAddressAndDate, opts),
  ];
}
