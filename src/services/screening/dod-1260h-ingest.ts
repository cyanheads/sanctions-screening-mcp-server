/**
 * @fileoverview Reader for the Defense Department's list of Chinese military
 * companies, which section 1260H requires and which the department publishes only as
 * Federal Register notices. An annual list names every company. Notices between two
 * annual lists add or remove some. The list as it stands is the newest annual list
 * with each later notice applied in order.
 *
 * A notice is prose, so it is read strictly: a kind of notice, a paragraph, or a
 * footnote that this reader does not know fails the list, since any of them could
 * change who is on it.
 * @module services/screening/dod-1260h-ingest
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildDocumentIngester,
  entryKey,
  fetchDocument,
  type ListDocument,
  layoutChanged,
} from '@/services/screening/document-ingest.js';
import { createRejections, isUsableName } from '@/services/screening/ingest-validation.js';
import {
  type CellReading,
  companyKey,
  divideCompanies,
  NOT_A_NAME,
  oneLine,
  readNameCell,
} from '@/services/screening/published-name.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import { fold } from '@/services/screening/text-matching.js';
import type { NameRecord, NormalizedDesignation } from '@/services/screening/types.js';
import { type OrderedElement, parseXmlInOrder } from '@/services/screening/xml.js';

const SOURCE = 'dod_1260h';

/** A notice as the search describes it. */
const NoticeSchema = z.object({
  action: z.string().nullish(),
  document_number: z.string().min(1),
  /** The reader fetches only web addresses that the search names. */
  full_text_xml_url: z.url({ protocol: /^https?$/ }).nullish(),
  publication_date: z.iso.date(),
  title: z.string(),
});
type Notice = z.infer<typeof NoticeSchema>;

const SearchSchema = z.object({
  /** How many notices match, on this page of results or not. */
  count: z.number(),
  results: z.array(NoticeSchema).default([]),
});

/** The ingester for the section 1260H list. */
export function buildDod1260hIngester(config: ServerConfig): SanctionsIngester {
  const url = () => config.dod1260hUrl;
  return buildDocumentIngester({ source: SOURCE, url, read: (signal) => readList(url(), signal) });
}

/** Read the search, then every notice the list needs, oldest first. */
async function readList(searchUrl: string, signal: AbortSignal): Promise<ListDocument> {
  const fetchText = (url: string, Accept: string) =>
    fetchDocument(url, { source: SOURCE, headers: { Accept }, signal });
  const found = readSearch(await fetchText(searchUrl, 'application/json'));
  const list: CompanyList = { listed: new Map(), removed: new Set() };
  let publishedAt: string | undefined;
  for (const { kind, notice } of noticesToApply(found)) {
    if (!notice.full_text_xml_url) {
      throw layoutChanged(SOURCE, `notice ${notice.document_number} has no full text to read.`);
    }
    const xml = await fetchText(notice.full_text_xml_url, 'application/xml, text/xml');
    applyNotice(list, kind, notice, readParagraphs(xml, notice.document_number));
    publishedAt = notice.publication_date;
  }
  return { ...toDocument(list), ...(publishedAt ? { publishedAt } : {}) };
}

// ─── Choosing the notices ────────────────────────────────────────────────────

/** The notices in the search's answer. Throws when it is another answer, or not all of the results. */
function readSearch(body: string): Notice[] {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch (cause) {
    throw layoutChanged(SOURCE, 'the notice search did not answer with JSON.', cause);
  }
  const search = SearchSchema.safeParse(answer);
  if (!search.success) {
    const at = search.error.issues[0]?.path.join('.') || 'its top level';
    throw layoutChanged(SOURCE, `the notice search answered in another form, at ${at}.`);
  }
  const { count, results } = search.data;
  if (count !== results.length) {
    throw layoutChanged(SOURCE, `the notice search gave ${results.length} of ${count} notices.`);
  }
  return results;
}

/** What a notice does to the list. */
type NoticeKind = 'addition' | 'annual' | 'removal';

/**
 * Each kind's title and action, both matched whole. The titles of an annual list and
 * an addition differ by a plural at most, and a correction repeats the title of what
 * it corrects, so neither says enough alone.
 */
const NOTICE_KINDS: readonly { action: RegExp; kind: NoticeKind; title: RegExp }[] = [
  {
    kind: 'annual',
    title:
      /^Notice of (?:Availability of )?Designation of Chinese Military Companies(?: Under [^;]+)?$/iu,
    action: /^Notice of Chinese military companies(?: operating in the United States)?\.?$/iu,
  },
  {
    kind: 'addition',
    title: /^Notice of Designation of Chinese Military Compan(?:y|ies)$/iu,
    action: /^Notice of addition of (?!.*\bremoval\b)[^;]+$/iu,
  },
  {
    kind: 'removal',
    title: /^Notice of Removal of Designated Chinese Military Compan(?:y|ies)$/iu,
    action: /^Notice of removal of (?!.*\b(?:addition|designation)\b)[^;]+$/iu,
  },
];

function kindOf({ action, title }: Notice): NoticeKind | undefined {
  const [heading, does] = [oneLine(title), oneLine(action ?? '')];
  return NOTICE_KINDS.find((kind) => kind.title.test(heading) && kind.action.test(does))?.kind;
}

/**
 * True for a notice about the list, from its title and action. One that only uses the
 * phrase in its text is not, and nor is a request for comments on a form, which every
 * agency publishes under the Paperwork Reduction Act: a contract clause that asks
 * bidders about the list is renewed that way.
 */
function isAboutList({ action, title }: Notice): boolean {
  const text = `${title} ${action ?? ''}`;
  return (
    /Chinese military compan|\b1260H\b/iu.test(text) &&
    !/\binformation collection\b|\bcollection of information\b|\bcomment request\b/iu.test(text)
  );
}

/** Orders `2024-9999` before `2024-10000`. */
const DOCUMENT_ORDER = new Intl.Collator('en', { numeric: true });

/**
 * The newest annual list and every later notice about the list, oldest first. The
 * notices of one day run in document order, as the Federal Register printed them.
 */
function noticesToApply(found: readonly Notice[]): { kind: NoticeKind; notice: Notice }[] {
  const inOrder = found.toSorted((a, b) =>
    DOCUMENT_ORDER.compare(
      `${a.publication_date} ${a.document_number}`,
      `${b.publication_date} ${b.document_number}`,
    ),
  );
  const annual = inOrder.findLastIndex((notice) => kindOf(notice) === 'annual');
  if (annual < 0) throw layoutChanged(SOURCE, 'the notice search found no annual list.');
  return inOrder
    .slice(annual)
    .filter(isAboutList)
    .map((notice) => {
      const kind = kindOf(notice);
      if (kind) return { kind, notice };
      throw layoutChanged(
        SOURCE,
        `notice ${notice.document_number} (“${notice.title}”, action “${notice.action ?? ''}”) is about the list and is not an annual list, an addition, or a removal.`,
      );
    });
}

// ─── Reading a notice ────────────────────────────────────────────────────────

/** One paragraph of a notice, on one line, by its element: `FP`, `P`, `HD`, `FTNT`, `SIG`. */
interface Paragraph {
  tag: string;
  text: string;
}

/** A company as a notice lists it, with the text bulleted under it. */
interface ListedCell {
  bullets: string[];
  cell: string;
}

/** An element's text, a page break inside it read as a space. */
function textOf(node: OrderedElement | string): string {
  if (typeof node === 'string') return node;
  return node.name === 'PRTPAGE' ? ' ' : node.children.map(textOf).join('');
}

/** The first element named `name` below `node`, in document order. */
function findElement(node: OrderedElement, name: string): OrderedElement | undefined {
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    const found = child.name === name ? child : findElement(child, name);
    if (found) return found;
  }
  return;
}

/** The paragraphs of a notice's supplementary information. Throws when it was cut, or is another document. */
function readParagraphs(xml: string, number: string): Paragraph[] {
  if (!/<\/NOTICE>\s*$/u.test(xml.slice(-256))) {
    throw layoutChanged(SOURCE, `notice ${number} ended before </NOTICE>.`);
  }
  const document = parseXmlInOrder(xml);
  const filed = findElement(document, 'FRDOC');
  if (!filed || !textOf(filed).includes(number)) {
    throw layoutChanged(SOURCE, `the text of notice ${number} is another document's.`);
  }
  const body = findElement(document, 'SUPLINF');
  if (!body) {
    throw layoutChanged(SOURCE, `notice ${number} has no supplementary information.`);
  }
  const paragraphsIn = ({ children }: OrderedElement): Paragraph[] =>
    children.flatMap((child) =>
      typeof child !== 'string' && child.name === 'EXTRACT'
        ? paragraphsIn(child)
        : { tag: typeof child === 'string' ? 'text' : child.name, text: oneLine(textOf(child)) },
    );
  return paragraphsIn(body).filter(({ text }) => text !== '');
}

/** Introduces the companies that an annual list or an addition lists. */
const LIST_INTRO =
  /\bfollowing entit(?:y|ies) (?:qualif(?:y|ies)|satisf(?:y|ies)|should be added)\b/iu;
/** Introduces the companies that a notice removes: a removal, or an annual list from the one before it. */
const REMOVAL_INTRO =
  /\b(?:delist|remove) the following (?:previously listed )?entit(?:y|ies)\b|\bfollowing (?:previously listed )?entit(?:y|ies) should be removed\b/iu;
const SUBSIDIARIES_NOTE = /^\* Subsidiaries Listed with Parent Companies$/iu;
const BULLET = /^•\s*/u;

const isIntro = (paragraph: Paragraph | undefined, intro: RegExp): boolean =>
  paragraph?.tag === 'P' && paragraph.text.endsWith(':') && intro.test(paragraph.text);

/** True for what may follow the companies of a notice: a paragraph on where to write, or the signature. */
function isClosing({ tag, text }: Paragraph): boolean {
  if (tag === 'SIG') return true;
  return (
    /^(?:Reconsideration Process$|Any correspondence related to the 1260H List\b)/iu.test(text) ||
    (/\bin Mandarin\b/iu.test(text) && /\bdocket\b/iu.test(text))
  );
}

/**
 * A plain company paragraph precedes a bullet opening with its name. In a removal
 * notice the name can instead be a heading and the bullet a determination naming
 * the company by its short name (Federal Register 2026-26493).
 */
function isBulletedCompany(
  paragraph: Paragraph,
  next: Paragraph | undefined,
  kind: NoticeKind,
): boolean {
  const { tag, text } = paragraph;
  if (tag !== 'P' && !(kind === 'removal' && tag === 'HD')) return false;
  if (next?.tag !== 'P' || !BULLET.test(next.text) || isClosing(paragraph)) return false;
  const { aliases, name } = readNameCell(text);
  const bullet = `${fold(next.text)} `;
  const decision = bullet.replace(
    /^the deputy secretary of (?:defense|war) has determined that /u,
    '',
  );
  return [name, ...aliases.map((alias) => alias.name)].some((known) => {
    const subject = fold(known);
    return (
      (tag === 'P' && bullet.startsWith(`${subject} `)) ||
      (kind === 'removal' && decision.startsWith(`${subject} should be removed `))
    );
  });
}

/** The companies from `at` on, and where they end. */
function readCells(
  paragraphs: readonly Paragraph[],
  at: number,
  kind: NoticeKind,
): { cells: ListedCell[]; end: number } {
  const cells: ListedCell[] = [];
  let end = at;
  for (let next = paragraphs[end]; next; next = paragraphs[++end]) {
    const last = cells.at(-1);
    if (next.tag === 'P' && BULLET.test(next.text) && last) {
      // A second determination needs its own company cell or the other company could stay listed.
      if (kind === 'removal' && last.bullets.length && /\bshould be removed\b/iu.test(next.text)) {
        break;
      }
      last.bullets.push(next.text.replace(BULLET, ''));
    } else if (next.tag === 'FP' || isBulletedCompany(next, paragraphs[end + 1], kind)) {
      cells.push({ bullets: [], cell: next.text });
    } else break;
  }
  return { cells, end };
}

/** Elements allowed outside the list: headings and prose before it, plus the signature after. */
const BEFORE_TAGS: ReadonlySet<string> = new Set(['HD', 'P']);
const AFTER_TAGS: ReadonlySet<string> = new Set(['HD', 'P', 'SIG']);

/** True for a paragraph outside the list that could hold or introduce companies. */
function isStrayParagraph(paragraph: Paragraph, allowedTags: ReadonlySet<string>): boolean {
  return (
    !allowedTags.has(paragraph.tag) ||
    BULLET.test(paragraph.text) ||
    LIST_INTRO.test(paragraph.text) ||
    REMOVAL_INTRO.test(paragraph.text)
  );
}

/**
 * The companies that a notice introduces, and those an annual list says it drops.
 * Throws where anything but the companies, or what is known to follow them, stands
 * between the introduction and the notice's closing paragraphs, or where stray
 * non-prose, bulleted, or introductory blocks appear before or after the list.
 */
function readCompanies(
  paragraphs: readonly Paragraph[],
  kind: NoticeKind,
  number: string,
): { cells: ListedCell[]; dropped: ListedCell[] } {
  const intro = kind === 'removal' ? REMOVAL_INTRO : LIST_INTRO;
  const start = paragraphs.findIndex((paragraph) => isIntro(paragraph, intro));
  if (start < 0) {
    throw layoutChanged(SOURCE, `notice ${number} does not introduce the companies it is about.`);
  }
  const { cells, end } = readCells(paragraphs, start + 1, kind);
  let after = end;
  let dropped: ListedCell[] = [];
  if (kind === 'annual') {
    if (SUBSIDIARIES_NOTE.test(paragraphs[after]?.text ?? '')) after++;
    if (isIntro(paragraphs[after], REMOVAL_INTRO)) {
      ({ cells: dropped, end: after } = readCells(paragraphs, after + 1, 'removal'));
    }
  }
  const next = paragraphs[after];
  if (!next || !isClosing(next)) {
    const found = next ? `a ${next.tag} paragraph, “${next.text.slice(0, 120)}”,` : 'nothing';
    throw layoutChanged(
      SOURCE,
      `notice ${number} has ${found} where its list should go on or end, after ${cells.at(-1)?.cell ?? 'its introduction'}.`,
    );
  }
  for (const [where, slice, allowedTags] of [
    ['before', paragraphs.slice(0, start), BEFORE_TAGS],
    ['after', paragraphs.slice(after), AFTER_TAGS],
  ] as const) {
    const stray = slice.find((paragraph) => isStrayParagraph(paragraph, allowedTags));
    if (stray) {
      throw layoutChanged(
        SOURCE,
        `notice ${number} has “${stray.text.slice(0, 120)}” ${where} its list.`,
      );
    }
  }
  if (cells.length === 0) throw layoutChanged(SOURCE, `notice ${number} names no company.`);
  return { cells, dropped };
}

// ─── Keeping the list ────────────────────────────────────────────────────────

/** A company's name, and its {@link companyKey}, which two spellings of its legal form share. */
interface CompanyName {
  identity: string;
  name: string;
}

/** One company on the list. */
interface ListedCompany extends CompanyName {
  aliases: NameRecord[];
  grounds: string[];
  /** The notice that lists it now. */
  notice: Notice;
  /** The company that a notice names it a subsidiary of. */
  parent?: CompanyName;
}

/** The list as the notices applied so far leave it. */
interface CompanyList {
  /** By entry key, in the order they were listed. */
  listed: Map<string, ListedCompany>;
  /** The {@link companyKey} of each company taken off, since a notice can be printed twice. */
  removed: Set<string>;
}

function applyNotice(
  list: CompanyList,
  kind: NoticeKind,
  notice: Notice,
  paragraphs: readonly Paragraph[],
): void {
  const { cells, dropped } = readCompanies(paragraphs, kind, notice.document_number);
  if (kind === 'removal') {
    removeCompanies(list, cells, notice.document_number);
    return;
  }
  for (const { cell } of dropped) list.removed.add(companyKey(readNameCell(cell).name));
  addCompanies(
    list,
    cells.flatMap((listing) => companiesOf(listing, notice)),
  );
}

/**
 * Names that a notice printed with no comma between them, and what they are. The
 * department's list of January 2025 names COMAC America Corporation alone. No rule
 * could divide them: `China South Industries Group Corporation No. 59 Research
 * Institute Co., Ltd.` is one company.
 */
const RUN_TOGETHER: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'COMAC America Corporation Shanghai Aircraft Design and Research Institute',
    ['COMAC America Corporation', 'Shanghai Aircraft Design and Research Institute'],
  ],
]);

/** The company a paragraph lists, and each subsidiary it names. Only the company has the grounds. */
function companiesOf({ bullets, cell }: ListedCell, notice: Notice): ListedCompany[] {
  const { aliases, name, subsidiaries } = readCompany(cell, notice.document_number);
  const parent = { identity: companyKey(name), name };
  return [
    { ...parent, aliases, grounds: bullets, notice },
    ...subsidiaries.flatMap((subsidiary) =>
      (RUN_TOGETHER.get(subsidiary.name) ?? [subsidiary.name]).map(
        (own): ListedCompany => ({
          identity: companyKey(own),
          name: own,
          aliases: subsidiary.aliases,
          grounds: [],
          notice,
          parent,
        }),
      ),
    ),
  ];
}

/** {@link readNameCell}, for a cell that must hold nothing but names. */
function readCompany(cell: string, number: string): CellReading {
  const reading = readNameCell(cell);
  for (const { aliases, includes, name, unparsed } of [reading, ...reading.subsidiaries]) {
    const names = [name, ...aliases.map((alias) => alias.name)];
    const unread = includes[0]?.name ?? unparsed[0] ?? names.find((text) => NOT_A_NAME.test(text));
    if (unread !== undefined) {
      throw layoutChanged(
        SOURCE,
        `notice ${number} has “${unread.slice(0, 120)}” where a company's name should be.`,
      );
    }
  }
  return reading;
}

/**
 * Add one notice's companies. One already on the list is listed anew by this notice,
 * and stays the subsidiary an earlier one named it.
 */
function addCompanies({ listed }: CompanyList, companies: readonly ListedCompany[]): void {
  const before = new Map(listed);
  const added = new Set<string>();
  for (const company of companies) {
    const key = entryKey(company.name);
    if (added.has(key)) {
      throw layoutChanged(
        SOURCE,
        `notice ${company.notice.document_number} lists ${company.name} twice.`,
      );
    }
    added.add(key);
    const held = namedAs(before, company.name);
    for (const earlier of held) if (earlier !== key) listed.delete(earlier);
    const parent = company.parent ?? before.get(held[0] ?? key)?.parent;
    listed.set(key, parent ? { ...company, parent } : company);
  }
}

/** The keys of the listed companies with this name, its legal form in any spelling. */
function namedAs(listed: CompanyList['listed'], name: string): string[] {
  const identity = companyKey(name);
  return [...listed].flatMap(([key, held]) => (held.identity === identity ? key : []));
}

/** The keys of the listed companies with this other or former name. */
function alsoNamed(listed: CompanyList['listed'], name: string): string[] {
  const identity = companyKey(name);
  return [...listed].flatMap(([key, { aliases }]) =>
    aliases.some((alias) => companyKey(alias.name) === identity) ? key : [],
  );
}

/**
 * Take a notice's companies off the list. Each must be exactly one listed company, or
 * one that an earlier notice took off.
 */
function removeCompanies(
  { listed, removed }: CompanyList,
  cells: readonly ListedCell[],
  number: string,
): void {
  const keys = new Set<string>();
  for (const company of cells.flatMap(({ cell }) => companiesRemoved(listed, cell, number))) {
    const [key, ...others] = findListed(listed, company);
    const identity = companyKey(company.name);
    if (!key && removed.has(identity)) continue;
    if (!key || others.length > 0) {
      throw layoutChanged(
        SOURCE,
        `notice ${number} removes “${company.name}”, which matches ${key ? others.length + 1 : 'no'} listed companies.`,
      );
    }
    keys.add(key);
    removed.add(identity);
  }
  const gone = [...keys].map((key) => listed.get(key) as ListedCompany);
  for (const key of keys) listed.delete(key);
  const left = byParent(listed);
  for (const company of gone) {
    removed.add(company.identity);
    if (left.has(company.identity)) {
      throw layoutChanged(
        SOURCE,
        `notice ${number} removes ${company.name} and does not say whether its listed subsidiaries stay.`,
      );
    }
  }
}

/** The companies one paragraph of a removal names: one with any subsidiaries, or several divided by commas. */
function companiesRemoved(
  listed: CompanyList['listed'],
  cell: string,
  number: string,
): CellReading[] {
  const whole = readCompany(cell, number);
  const isOne = namedAs(listed, whole.name).length > 0 || alsoNamed(listed, whole.name).length > 0;
  const named = isOne ? [whole] : divideCompanies(cell).map((one) => readCompany(one, number));
  return named.flatMap((company) => [company, ...company.subsidiaries]);
}

/**
 * A removal can introduce a new short name, but one already on the list must
 * agree with the full name. Return every distinct match for the ambiguity check.
 */
function findListed(listed: CompanyList['listed'], { aliases, name }: CellReading): string[] {
  return [
    ...new Set(
      [name, ...aliases.map((alias) => alias.name)].flatMap((candidate) => [
        ...namedAs(listed, candidate),
        ...alsoNamed(listed, candidate),
      ]),
    ),
  ];
}

/** The listed companies that a notice names as subsidiaries, by their parent's {@link companyKey}. */
function byParent(listed: CompanyList['listed']): Map<string, ListedCompany[]> {
  const subsidiaries = [...listed.values()].filter(({ parent }) => parent);
  return Map.groupBy(subsidiaries, ({ parent }) => (parent as CompanyName).identity);
}

// ─── Entries ─────────────────────────────────────────────────────────────────

function toDocument({ listed }: CompanyList): ListDocument {
  const rejected = createRejections();
  const designations: NormalizedDesignation[] = [];
  const subsidiaries = byParent(listed);
  for (const [key, company] of listed) {
    const own = subsidiaries.get(company.identity) ?? [];
    if (!isUsableName(company.name)) rejected.unusableName++;
    else if (!key) rejected.missingIdentifier++;
    else {
      designations.push(
        toEntry(
          key,
          company,
          own.map(({ name }) => name),
        ),
      );
    }
  }
  return { designations, rejected };
}

function toEntry(
  key: string,
  { aliases, grounds, name, notice, parent }: ListedCompany,
  subsidiaries: string[],
): NormalizedDesignation {
  return {
    id: `${SOURCE}:${key}`,
    source: SOURCE,
    sourceEntryId: key,
    primaryName: name,
    entityType: 'organization',
    program: 'Section 1260H',
    designationDate: notice.publication_date,
    payload: {
      aliases,
      addresses: [],
      identifiers: [],
      datesOfBirth: [],
      nationalities: [],
      features: [
        ...grounds.map((value) => ({ type: 'Grounds', value })),
        {
          type: 'Federal Register Notice',
          value: `https://www.federalregister.gov/d/${notice.document_number}`,
        },
      ],
      ...(parent ? { parentCompanies: [parent.name] } : {}),
      ...(subsidiaries.length > 0 ? { subsidiaries } : {}),
    },
  };
}
