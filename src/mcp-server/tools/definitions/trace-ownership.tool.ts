/**
 * @fileoverview `sanctions_trace_ownership` — the GLEIF Level 2 ownership graph
 * for an LEI: every relationship type GLEIF publishes, of which two are about
 * accounting consolidation and the others join a fund to its manager, umbrella, or
 * master fund, or an international branch to its head office. It is traversed
 * breadth-first to a bounded depth — up from the root to its parents and
 * down to its children, never sideways, with ultimate-parent edges returned but
 * never counted as a hop. Each node whose parents the walk read also says what
 * GLEIF publishes about its direct and ultimate parent — a relationship, a
 * reporting exception with its reasons, or nothing — so "its parent is a natural
 * person" never reads as "it has no parent". Optionally cross-references every
 * node against the watchlists by the same rule as `sanctions_get_entity` — its
 * names strict, its LEI and country-matched registration number as identifiers,
 * a node with no Level 1 record by its LEI alone — the cross-source workflow that
 * justifies one server over two.
 * @module mcp-server/tools/definitions/trace-ownership.tool
 */

import { createHash } from 'node:crypto';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { canonicalLei, LeiInputSchema } from '@/mcp-server/normalize-inputs.js';
import {
  type CrossReferenceResult,
  crossReferenceEntity,
} from '@/services/screening/cross-reference.js';
import { leiChecksumValid } from '@/services/screening/lei-checksum.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import {
  earlierParserNotices,
  harvestNotices,
  regulationNotices,
} from '@/services/screening/source-harvest.js';
import {
  type NormalizedLeiRelationship,
  SOURCE_CODES,
  SOURCE_LABELS,
} from '@/services/screening/types.js';
import {
  alsoListedText,
  CROSS_REFERENCE_MATCH_TYPE_TEXT,
  CrossReferenceScoreSchema,
  crossReferencePointer,
  ENTRY_ID_TEXT,
  EXCEPTIONS_LOAD_TEXT,
  entryRefText,
  GLEIF_NOT_LOADED_RECOVERY,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  HitSourcesSchema,
  MatchedIdentifierSchema,
  matchedIdentifierText,
  renderNotice,
  SCREENING_CAVEAT,
  ScreenedInputSchema,
  screenedInputText,
} from './_shared.js';

const PAGE_LIMIT = 100;

const BoundarySchema = z
  .object({
    lei: z.string().describe('Start a new trace from this LEI to follow the branch.'),
    direction: z.enum(['parents', 'children']).describe('The direction to pass to that trace.'),
    reason: z
      .enum(['depth_limit', 'ultimate_leaf'])
      .describe(
        'Why this trace stopped here: depth_limit, the branch goes past depth; ultimate_leaf, only an ultimate-parent link leads to this company, and a trace does not follow it further.',
      ),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .describe('The depth to pass to that trace, which counts from its own root.'),
    includeFundLinks: z
      .literal(false)
      .optional()
      .describe(
        'Pass false to that trace too, or it returns the fund links this one left out. Present only when this trace ran with includeFundLinks false.',
      ),
  })
  .describe('One branch this trace did not follow, with the inputs of the trace that does.');
type Boundary = z.infer<typeof BoundarySchema>;

const CursorSchema = z.strictObject({
  version: z.literal(1),
  query: z.strictObject({
    lei: z.string(),
    direction: z.enum(['parents', 'children', 'both']),
    depth: z.number().int(),
    screenNodes: z.boolean(),
    limit: z.number().int(),
    /** Written only when false, so a default trace keeps the cursors earlier releases wrote. */
    includeFundLinks: z.literal(false).optional(),
  }),
  offset: z.number().int().nonnegative(),
  topology: z.string(),
});

/** Code-unit lexical ordering is stable across hosts and process restarts. */
const lexical = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Only JSON decoding may fail here; cursor shape and query/topology checks stay explicit. */
function decodeCursor(cursor: string): z.infer<typeof CursorSchema> | undefined {
  let value: unknown;
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) return undefined;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  const parsed = CursorSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const ParentLevelSchema = z.object({
  status: z
    .enum(['relationship', 'exception', 'none', 'unknown'])
    .describe(
      "relationship = GLEIF publishes a link to a parent at this level, which is in edges when that parent is also in this graph (a subsidiary's other parents, and the parents of a node with reachedVia, are read for this status but not followed); exception = the company gave GLEIF a reason for naming no parent, in exceptionReasons; none = GLEIF publishes neither; unknown = GLEIF publishes no link, and reporting exceptions are not loaded here, so whether one was filed is not known.",
    ),
  exceptionReasons: z
    .array(z.string())
    .optional()
    .describe(
      'Every reason given in the reporting exception (e.g. NATURAL_PERSONS, NON_CONSOLIDATING, NO_KNOWN_PERSON). Present only when status is exception.',
    ),
});

/**
 * Potential matches returned per node by the cross-reference, after its merge. A
 * graph of ten nodes would otherwise carry ten full screening result sets, so the
 * per-node list is a preview, not the whole set: every screened node reports its
 * own `sanctionsScreen.totalAvailable` / `hasMore`, and a node with more matches
 * than this is re-screened in full with `sanctions_screen_name` and
 * `sanctions_screen_identifier`.
 */
const PER_NODE_SCREEN_LIMIT = 10;

/** The Level 2 relationship type, and the reporting-exception category, of each parent level. */
const PARENT_LEVELS = {
  direct: {
    relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
    exceptionCategory: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
  },
  ultimate: {
    relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
    exceptionCategory: 'ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT',
  },
} as const;

type ParentLevel = keyof typeof PARENT_LEVELS;

/** What GLEIF publishes about one parent level of a node. */
interface ParentLevelStatus {
  exceptionReasons?: string[] | undefined;
  status: 'relationship' | 'exception' | 'none' | 'unknown';
}

/**
 * GLEIF's shortcut from an entity to the top of its group. It is returned as an
 * edge but never counts as a hop: following it would put every group member one
 * level below its head, whatever the direct chain between them.
 */
const ULTIMATE_TYPE = PARENT_LEVELS.ultimate.relationshipType;

/**
 * The relationship types `includeFundLinks: false` leaves out. They are named, not
 * the types that stay, so a type GLEIF adds later is followed and never dropped
 * unseen. An international branch and its head office are one legal entity, so that
 * link is not among them.
 */
const FUND_LINK_TYPES: ReadonlySet<string> = new Set([
  'IS_FUND-MANAGED_BY',
  'IS_SUBFUND_OF',
  'IS_FEEDER_TO',
]);

const isFundLink = (rel: NormalizedLeiRelationship): boolean =>
  FUND_LINK_TYPES.has(rel.relationshipType);

interface GraphNode {
  /** Depth from the root (root = 0), counted over every relationship type but {@link ULTIMATE_TYPE}. */
  depth: number;
  jurisdiction?: string;
  legalName: string;
  lei: string;
  /** Set when only an ultimate-parent edge reaches the node within the depth: a leaf, never walked. */
  reachedVia?: 'ultimate';
  /** 'root', or the side of the walk that reached the node: parents → 'parent', children → 'child'. */
  role: 'root' | 'parent' | 'child';
  status?: string;
}

interface GraphEdge {
  childLei: string;
  parentLei: string;
  relationshipStatus?: string;
  relationshipType: string;
}

/** Stable identity for a relationship row — the traversal's edge dedup key. */
const edgeKeyOf = (rel: {
  childLei: string;
  parentLei: string;
  relationshipType: string;
}): string => `${rel.childLei}|${rel.parentLei}|${rel.relationshipType}`;

/** Each walk side: the end of a row it moves to, and the role it gives what it reaches. */
const SIDES = {
  parents: { far: (rel: NormalizedLeiRelationship) => rel.parentLei, role: 'parent' },
  children: { far: (rel: NormalizedLeiRelationship) => rel.childLei, role: 'child' },
} as const;

type Side = keyof typeof SIDES;

/**
 * Breadth-first walk over the relationship table to `depth`. `both` is a parents
 * walk plus a children walk from the root, each to `depth`: the parents walk
 * never reads an ancestor's children and the children walk never follows a
 * descendant's other parents, so siblings and co-parents are never reached. Each
 * side keeps its own visited set, so a node both sides reach (a cycle) is still
 * walked on each; it appears once, with the parents walk's placement, since that
 * side runs first.
 *
 * {@link ULTIMATE_TYPE} rows never extend a walk. Their far ends are resolved
 * after both walks, so a node any other edge reaches within `depth` is placed by
 * that edge whatever order the rows arrive in; a node only an ultimate row
 * reaches becomes a leaf flagged `reachedVia: 'ultimate'`, its depth that one hop.
 *
 * On a parents or both walk, every node short of the depth limit — a flagged leaf
 * and a children-side node included — has its own parent rows read for its
 * parent status; those rows never extend the walk. Edges are the rows read whose
 * two ends are both returned nodes.
 *
 * `truncated` distinguishes a graph that leaves relationships out from one that
 * simply ran out of them. Frontier-emptiness alone cannot: a node discovered
 * exactly at the boundary may publish no further relationships, in which case the
 * graph is honestly complete there. So each side's boundary nodes are probed one
 * hop further on that side, and the result is used only as a yes/no — the probed
 * relationships are never materialized into the returned graph, which stays
 * bounded by `depth`. A flagged leaf is never walked, so it is probed the same
 * way on the side that reached it: a leaf whose own direct parent (or child) the
 * graph does not show leaves it a partial view at any depth. A probed row the
 * graph already shows (the cycle case) is not truncation. An ultimate row is
 * truncation only when it leads to an entity the graph does not return, which
 * one more hop would add as a flagged leaf; one leading to a returned node is a
 * shortcut to an entity already shown.
 *
 * Without `includeFundLinks`, {@link FUND_LINK_TYPES} rows are dropped where they
 * are read, so nothing above sees one: no node, edge, or boundary comes from it, and
 * no more rows are read than a walk over every type reads. `fundOnlySides` names each
 * side walked where the root does have links to other entities and every one was
 * dropped: that side reaches no entity, which nothing else in the graph explains.
 */
async function traverse(
  svc: ScreeningService,
  rootLei: string,
  direction: 'parents' | 'children' | 'both',
  depth: number,
  includeFundLinks: boolean,
  signal: AbortSignal,
): Promise<{
  edges: GraphEdge[];
  nodes: Map<string, GraphNode>;
  parentTypesByLei: Map<string, Set<string>>;
  boundaries: Boundary[];
  fundOnlySides: Side[];
}> {
  const nodes = new Map<string, GraphNode>([
    [rootLei, { lei: rootLei, legalName: rootLei, depth: 0, role: 'root' }],
  ]);
  const rowsRead = new Map<string, NormalizedLeiRelationship>();
  const parentRows = new Map<string, NormalizedLeiRelationship[]>();
  const fundOnlySides = new Set<Side>();
  const readRows = async (lei: string, side: Side): Promise<NormalizedLeiRelationship[]> => {
    const published = await svc.getRelationships(lei, side);
    published.sort((a, b) => lexical(edgeKeyOf(a), edgeKeyOf(b)));
    if (includeFundLinks) return published;
    if (lei === rootLei) {
      const toOthers = published.filter((rel) => SIDES[side].far(rel) !== rootLei);
      if (toOthers.length > 0 && toOthers.every(isFundLink)) fundOnlySides.add(side);
    }
    return published.filter((rel) => !isFundLink(rel));
  };
  const readParents = async (lei: string): Promise<NormalizedLeiRelationship[]> => {
    const cached = parentRows.get(lei);
    if (cached) return cached;
    const rows = await readRows(lei, 'parents');
    parentRows.set(lei, rows);
    return rows;
  };
  const readSide = (lei: string, side: Side) =>
    side === 'parents' ? readParents(lei) : readRows(lei, side);
  const ultimateLeaves: { depth: number; lei: string; role: 'parent' | 'child' }[] = [];
  /** The nodes probed one hop further on their side: each side's boundary, and every flagged leaf. */
  const probes: { lei: string; side: Side; reason: Boundary['reason'] }[] = [];

  const sides: Side[] = direction === 'both' ? ['parents', 'children'] : [direction];
  for (const side of sides) {
    const { far, role } = SIDES[side];
    const visited = new Set([rootLei]);
    let frontier = [rootLei];
    for (let level = 0; level < depth && frontier.length > 0; level++) {
      const next: string[] = [];
      for (const lei of frontier) {
        signal.throwIfAborted();
        for (const rel of await readSide(lei, side)) {
          rowsRead.set(edgeKeyOf(rel), rel);
          const neighbor = far(rel);
          if (rel.relationshipType === ULTIMATE_TYPE) {
            ultimateLeaves.push({ lei: neighbor, depth: level + 1, role });
          } else if (!visited.has(neighbor)) {
            visited.add(neighbor);
            next.push(neighbor);
            if (!nodes.has(neighbor)) {
              nodes.set(neighbor, { lei: neighbor, legalName: neighbor, depth: level + 1, role });
            }
          }
        }
      }
      frontier = next;
    }
    probes.push(...frontier.map((lei) => ({ lei, side, reason: 'depth_limit' as const })));
  }

  const leafProbes = new Set<string>();
  for (const leaf of ultimateLeaves) {
    if (!nodes.has(leaf.lei)) {
      nodes.set(leaf.lei, { ...leaf, legalName: leaf.lei, reachedVia: 'ultimate' });
    }
    const side = leaf.role === 'parent' ? 'parents' : 'children';
    const probeKey = `${leaf.lei}|${side}`;
    // Placement belongs to the parents walk; omitted branches belong to each side independently.
    if (nodes.get(leaf.lei)?.reachedVia === 'ultimate' && !leafProbes.has(probeKey)) {
      leafProbes.add(probeKey);
      probes.push({
        lei: leaf.lei,
        side,
        reason: 'ultimate_leaf',
      });
    }
  }

  const parentTypesByLei = new Map<string, Set<string>>();
  if (direction !== 'children') {
    for (const node of nodes.values()) {
      signal.throwIfAborted();
      if (node.depth >= depth) continue;
      const rows = await readParents(node.lei);
      for (const rel of rows) rowsRead.set(edgeKeyOf(rel), rel);
      parentTypesByLei.set(node.lei, new Set(rows.map((rel) => rel.relationshipType)));
    }
  }

  const shown = (rel: NormalizedLeiRelationship): boolean =>
    rowsRead.has(edgeKeyOf(rel)) && nodes.has(rel.childLei) && nodes.has(rel.parentLei);
  const edges: GraphEdge[] = [...rowsRead.values()].filter(shown).map((rel) => ({
    childLei: rel.childLei,
    parentLei: rel.parentLei,
    relationshipType: rel.relationshipType,
    ...(rel.relationshipStatus ? { relationshipStatus: rel.relationshipStatus } : {}),
  }));

  const boundaries: Boundary[] = [];
  for (const { lei, side, reason } of probes) {
    signal.throwIfAborted();
    const { far } = SIDES[side];
    const rels = await readSide(lei, side);
    if (
      rels.some(
        (rel) => !shown(rel) && (rel.relationshipType !== ULTIMATE_TYPE || !nodes.has(far(rel))),
      )
    ) {
      boundaries.push({
        lei,
        direction: side,
        reason,
        depth,
        ...(includeFundLinks ? {} : { includeFundLinks }),
      });
    }
  }
  edges.sort((a, b) => lexical(edgeKeyOf(a), edgeKeyOf(b)));
  boundaries.sort((a, b) =>
    lexical(`${a.lei}|${a.direction}|${a.reason}`, `${b.lei}|${b.direction}|${b.reason}`),
  );
  return { nodes, edges, parentTypesByLei, boundaries, fundOnlySides: [...fundOnlySides] };
}

/**
 * What GLEIF publishes about each parent level of every node whose parents the
 * walk read: a relationship row of that level's type, else a reporting exception
 * with its reasons, else nothing. With no recorded exception load, a level with no
 * relationship row is `unknown` — never `none`, which would claim GLEIF publishes
 * nothing. An exception never supplies a parent; it explains a missing one.
 */
async function parentStatuses(
  svc: ScreeningService,
  parentTypesByLei: Map<string, Set<string>>,
  exceptionsLoaded: boolean,
): Promise<Map<string, Record<ParentLevel, ParentLevelStatus>>> {
  const exceptions = exceptionsLoaded
    ? await svc.getReportingExceptions([...parentTypesByLei.keys()])
    : new Map<string, { category: string; reasons: string[] }[]>();
  const statuses = new Map<string, Record<ParentLevel, ParentLevelStatus>>();
  for (const [lei, parentTypes] of parentTypesByLei) {
    const level = (name: ParentLevel): ParentLevelStatus => {
      const { relationshipType, exceptionCategory } = PARENT_LEVELS[name];
      if (parentTypes.has(relationshipType)) return { status: 'relationship' };
      if (!exceptionsLoaded) return { status: 'unknown' };
      const exception = exceptions.get(lei)?.find((e) => e.category === exceptionCategory);
      return exception
        ? { status: 'exception', exceptionReasons: exception.reasons }
        : { status: 'none' };
    };
    statuses.set(lei, { direct: level('direct'), ultimate: level('ultimate') });
  }
  return statuses;
}

/**
 * How each parent-level status reads in the markdown: in the expanded block of a
 * node with potential matches, and on the one line of a node without.
 */
const PARENT_STATUS_TEXT: Record<ParentLevelStatus['status'], Record<'block' | 'line', string>> = {
  relationship: { block: 'relationship published', line: 'relationship' },
  exception: { block: 'reporting exception', line: 'reporting exception' },
  none: { block: 'none published', line: 'none published' },
  unknown: { block: 'unknown — reporting exceptions not loaded', line: 'unknown' },
};

/**
 * One parent level of a node — the exception's reasons included. A published
 * relationship says whether its edge is in this graph: a flagged leaf's parents
 * and a children-side node's other parents are read for status, never walked.
 */
function parentLevelText(
  level: ParentLevelStatus,
  form: 'block' | 'line',
  edgeShown: boolean,
  paged = false,
): string {
  const reasons = level.exceptionReasons?.length
    ? ` (${escapeMarkdownInline(level.exceptionReasons.join(', '))})`
    : '';
  const where =
    level.status !== 'relationship'
      ? ''
      : paged && !edgeShown
        ? ' (edge not on this page; if no page has it, the parent is not in this graph)'
        : !edgeShown
          ? ' (parent not in this graph)'
          : form === 'block'
            ? ' (see edges)'
            : '';
  return `${PARENT_STATUS_TEXT[level.status][form]}${reasons}${where}`;
}

export const traceOwnershipTool = tool('sanctions_trace_ownership', {
  title: 'sanctions-screening-mcp-server: trace ownership',
  description:
    "Trace a company, fund, or international branch from its LEI (sanctions_resolve_entity finds one), up to its parents and down to its children, and with screenNodes screen each of them against every loaded list. The links come from GLEIF, and a parent can be the company that consolidates the child's accounts, a fund's manager, umbrella fund, or master fund, or a head office: relationshipType says which. No link shows who owns a company or gives a percentage, and siblings are not returned. When a group's funds bury its subsidiaries, set includeFundLinks to false. Results come in pages of nodes, then edges, then boundaries: pass nextCursor as cursor, with the other inputs unchanged, while hasMore is true. Then start a new trace from each entry in boundaries, with its lei, direction, depth, and any includeFundLinks; each names a branch this trace did not follow, because it is past depth or was reached only through an ultimate-parent link. Branches can overlap, so skip a lei and direction already traced. Read parentStatus before saying that a company has no parent: it covers accounting consolidation, and can hold the reason the company gave GLEIF for naming none, or unknown. screenNodes screens the nodes of each page as sanctions_get_entity does: legal, other and transliterated names strict, never fuzzy, plus LEI and registration number, with up to ten hits a node. Entries OFAC has removed are not shown: screen the name with sanctions_screen_name to look for them. A hit is a candidate to verify, and no hit is not a clearance. This is a screening aid, not a compliance determination.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { maxDepth: 'depth', max_depth: 'depth' },
  input: z.object({
    lei: LeiInputSchema.describe('The 20-character GLEIF LEI at the root of the graph.'),
    direction: z
      .enum(['parents', 'children', 'both'])
      .default('both')
      .describe(
        "parents follows links up from the root, children follows them down, and both (default) goes each way from the root. What a parent is to its child is in relationshipType. Siblings and a child's other parents are never followed.",
      ),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .default(3)
      .describe(
        'How many levels to follow from the root (1–5), on each side when direction is both. An ultimate-parent link does not count as a level.',
      ),
    includeFundLinks: z
      .boolean()
      .default(true)
      .describe(
        'Set false to leave out the links between a fund and its manager, umbrella fund, or master fund (IS_FUND-MANAGED_BY, IS_SUBFUND_OF, IS_FEEDER_TO), and with them every entity that only such a link reaches. Use it to see which companies a group consolidates when its funds bury them, as at a bank or an insurer. A fund whose accounts the group consolidates stays in, and so does an international branch. Keep true (default) when the root is itself a fund or a fund manager: most have no other links, so the trace would return the root alone.',
      ),
    screenNodes: z
      .boolean()
      .default(false)
      .describe(
        'Set true to screen every node on the page against all loaded lists: its legal, other, and transliterated names, strict, and its LEI and registration number as identifiers. The number counts only where the countries match, and so does a name listed without its legal form. A node with no GLEIF record has only its LEI looked up. A page that holds only edges or boundaries screens nothing.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(50)
      .describe(
        'Records per page, counting nodes, edges, and boundaries together; every page but the last holds exactly this many. Default 50; a value above 100 is lowered to 100, and notice says so. Lower it for smaller pages: a screened node can carry ten hits.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        'nextCursor from the page before, with every other input unchanged. Omit it to start a trace.',
      ),
  }),
  output: z.object({
    rootLei: z.string().describe('The LEI this trace started from.'),
    includeFundLinks: z
      .literal(false)
      .optional()
      .describe(
        'Present only when includeFundLinks was false: links between a fund and its manager, umbrella fund, or master fund were left out, and complete, truncated, and boundaries describe the graph without them.',
      ),
    nodes: z
      .array(
        z
          .object({
            lei: z.string().describe("The node's LEI."),
            legalName: z
              .string()
              .describe(
                "The node's legal name, or its LEI when no GLEIF record of it is loaded here.",
              ),
            jurisdiction: z.string().optional().describe('Jurisdiction (ISO code), when known.'),
            status: z.string().optional().describe('GLEIF registration status, when known.'),
            depth: z
              .number()
              .describe(
                'Levels from the root (0). An ultimate-parent link does not count as a level, except for a node with reachedVia, where it counts as one and the direct chain can be longer.',
              ),
            role: z
              .enum(['root', 'parent', 'child'])
              .describe(
                'The side of the trace that reached this node, not a corporate relationship: root, where the trace started; parent, reached by following links up; or child, reached by following them down. A node reached both ways is a parent. relationshipType says what each link is.',
              ),
            reachedVia: z
              .enum(['ultimate'])
              .optional()
              .describe(
                'Present when only an ultimate-parent link leads to this node. The trace does not follow it further; if that leaves links out, the node is in boundaries. A greater depth helps only if a direct chain leads here from the root.',
              ),
            parentStatus: z
              .object({
                direct: ParentLevelSchema.describe(
                  "What GLEIF publishes about the direct parent, the closest company that consolidates this one's accounts.",
                ),
                ultimate: ParentLevelSchema.describe(
                  "What GLEIF publishes about the ultimate parent, the most distant company that consolidates this one's accounts.",
                ),
              })
              .optional()
              .describe(
                "What GLEIF publishes about the companies that consolidate this one's accounts, and about no other parent: a link to a fund's manager, umbrella fund, or master fund never counts here. An international branch usually reads none at both levels, because GLEIF takes no parent report from one: read the status of its head office, which is the same legal entity. Present when direction is parents or both, on nodes short of depth.",
              ),
            sanctionsScreen: z
              .object({
                totalAvailable: z
                  .number()
                  .int()
                  .describe(
                    'How many designations matched this node, before the ten-hit cap. An OFAC party on both OFAC lists counts once.',
                  ),
                totalAvailableBasis: z
                  .enum(['exact', 'lower_bound'])
                  .describe('Always exact: every name and identifier match is counted.'),
                hasMore: z
                  .boolean()
                  .describe(
                    "True when more matched than the ten returned. To see them all, screen the node's names with sanctions_screen_name and look up its LEI and registration number with sanctions_screen_identifier; a node with no GLEIF record has only its LEI to look up.",
                  ),
                screenedInputs: z
                  .array(ScreenedInputSchema)
                  .describe(
                    'What was screened beside the legal name and LEI: other and transliterated names, then the registration number when GLEIF publishes one with a jurisdiction (a placeholder such as N/A is skipped). Empty when there was nothing more, or no GLEIF record.',
                  ),
              })
              .optional()
              .describe(
                'What was screened for this node and how much matched. Present only when the node was screened.',
              ),
            sanctionsHits: z
              .array(
                z
                  .object({
                    source: z
                      .enum(SOURCE_CODES)
                      .describe(
                        "The list whose record this hit's fields come from. For a party on both OFAC lists, ofac_sdn unless the Consolidated record matched alone or better; the match fields and sources cover both.",
                      ),
                    sourceLabel: z.string().describe('Human-readable source list name.'),
                    sourceEntryId: z
                      .string()
                      .describe(
                        `Source entry ID — pass to sanctions_get_designation. ${ENTRY_ID_TEXT}`,
                      ),
                    sources: HitSourcesSchema,
                    primaryName: z.string().describe('Primary published name of the designation.'),
                    matchedName: z
                      .string()
                      .optional()
                      .describe(
                        "The designation's name or alias that matched best. Absent when only an identifier matched.",
                      ),
                    matchType: z
                      .enum(['exact', 'strong', 'approximate'])
                      .optional()
                      .describe(CROSS_REFERENCE_MATCH_TYPE_TEXT),
                    score: CrossReferenceScoreSchema,
                    matchedIdentifiers: z
                      .array(MatchedIdentifierSchema)
                      .optional()
                      .describe(
                        "Published identifiers equal to the node's LEI, or to its registration number in the same country. Absent when only a name matched.",
                      ),
                    matchedOn: z
                      .array(ScreenedInputSchema)
                      .describe(
                        'Every name and identifier of the node that matched, in the order screened.',
                      ),
                  })
                  .describe('A potential watchlist match on this node — verify, do not assume.'),
              )
              .optional()
              .describe(
                'Potential matches on this node, up to ten, one per designation (an OFAC party on both OFAC lists counts once): exact name and identifier matches first, then strong name matches. Present only when the node was screened.',
              ),
          })
          .describe('One entity in the graph.'),
      )
      .describe(
        'The entities on this page, by depth and then LEI. The root is on the first page only.',
      ),
    edges: z
      .array(
        z
          .object({
            childLei: z
              .string()
              .describe('LEI of the lower end of the link, the entity that has this parent.'),
            parentLei: z
              .string()
              .describe(
                'LEI of the upper end of the link. relationshipType says what it is to the child.',
              ),
            relationshipType: z
              .string()
              .describe(
                "What the parent is to the child, as a GLEIF code. Two codes are about accounting consolidation: IS_DIRECTLY_CONSOLIDATED_BY, the closest company that fully consolidates the child's accounts, and IS_ULTIMATELY_CONSOLIDATED_BY, the most distant one. The others are not: IS_FUND-MANAGED_BY, the fund's manager, which can be the fund itself; IS_SUBFUND_OF, its umbrella fund; IS_FEEDER_TO, its master fund; IS_INTERNATIONAL_BRANCH_OF, the branch's head office, which is the same legal entity.",
              ),
            relationshipStatus: z
              .string()
              .optional()
              .describe(
                'ACTIVE; INACTIVE, the link has ended; or NULL, GLEIF gives no status. A trace follows a link whatever its status.',
              ),
          })
          .describe(
            'One GLEIF link from a child to its parent. No link shows who owns the child, and none gives a percentage.',
          ),
      )
      .describe('The links on this page. A link can name a node from another page.'),
    boundaries: z
      .array(BoundarySchema)
      .describe(
        'The branches on this page that this trace did not follow. After its last page, start a new trace from each.',
      ),
    totalAvailable: z
      .number()
      .int()
      .describe(
        'How many records this trace has across all its pages: nodes plus edges plus boundaries.',
      ),
    totalAvailableBasis: z
      .literal('exact')
      .describe('Always exact: the whole trace is worked out before it is split into pages.'),
    hasMore: z
      .boolean()
      .describe(
        'True when this trace has more pages. False does not mean that all ownership was found.',
      ),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Pass as cursor, with every other input unchanged, for the next page. Absent on the last page.',
      ),
    truncationReasons: z
      .array(z.enum(['page_limit', 'depth_limit', 'ultimate_leaf']))
      .describe(
        'Why this response is not the whole graph: page_limit, more pages remain; depth_limit, links go past depth; ultimate_leaf, a node with reachedVia has links that were not followed. Empty when none applies.',
      ),
    missingEntityCount: z
      .number()
      .int()
      .describe(
        'How many nodes of the whole trace, on every page, have no GLEIF record loaded here.',
      ),
    complete: z
      .boolean()
      .describe(
        'True on the last page when no branch was left out and every node has a GLEIF record. Fund links that includeFundLinks false left out do not count against it. Check parentStatus for unknown parents. A complete trace does not establish full beneficial ownership.',
      ),
    truncated: z.boolean().describe('True while pages remain or this trace left a branch out.'),
    reportingExceptionsLoaded: z
      .boolean()
      .describe(
        'Whether GLEIF reporting exceptions are loaded here. When false, a parent level with no published link reads unknown, not exception or none.',
      ),
    missingEntityLeis: z
      .array(z.string())
      .describe(
        'Nodes on this page with no GLEIF record loaded here. Each shows its LEI as legalName, has no jurisdiction or status, and is screened by its LEI alone. missingEntityCount covers the whole trace.',
      ),
    screeningStatus: z
      .enum(['screened', 'not_requested', 'not_ready'])
      .describe(
        'screened = every node on this page was screened (none on a page with only edges or boundaries); not_requested = screenNodes was false; not_ready = the lists have never finished loading here, so nothing was screened and an absence of hits means nothing.',
      ),
    screenedNodeCount: z.number().describe('How many nodes on this page were screened.'),
    flaggedNodeCount: z
      .number()
      .describe('How many nodes on this page have at least one potential match.'),
    caveat: z
      .string()
      .describe('Decision-support caveat — node screening is an aid, not a determination.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        `Says when limit was clamped, and when includeFundLinks false left out every link the root has to other entities on a side it traced. When this page screened at least one node: ${HARVEST_AND_PARSER_NOTICE_TEXT}`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The cursor is damaged, points past the end, or was issued for other inputs.',
      recovery:
        'Start sanctions_trace_ownership again with the same inputs and no cursor, then read its new pages.',
    },
    {
      reason: 'stale_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The links changed after the cursor was issued.',
      recovery:
        'Start sanctions_trace_ownership again with the same inputs and no cursor, then read its new pages.',
    },
    {
      reason: 'lei_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No GLEIF entity in the mirror carries the root LEI, and its check digits are valid.',
      recovery:
        'Resolve the entity name with sanctions_resolve_entity to obtain a valid root LEI first.',
    },
    {
      reason: 'invalid_lei_checksum',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'No GLEIF entity in the mirror carries the root LEI, and its ISO 17442 check digits fail.',
      recovery:
        'Re-check the root LEI for a mistyped or transposed character, or resolve the entity name with sanctions_resolve_entity to obtain a valid LEI.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The GLEIF (LEI) mirror has never completed an initial sync.',
      retryable: true,
      recovery: GLEIF_NOT_LOADED_RECOVERY,
    },
  ],

  async handler(input, ctx) {
    const lei = canonicalLei(input.lei, 'sanctions_trace_ownership', ctx);
    const svc = getScreeningService();
    if (!(await svc.leiReady())) {
      throw ctx.fail('mirror_not_ready', 'The local GLEIF (LEI) mirror is not yet populated.');
    }

    const rootExists = (await svc.existingLeiEntities([lei])).has(lei);
    if (!rootExists && !(await svc.hasRelationshipReference(lei))) {
      throw leiChecksumValid(lei)
        ? ctx.fail('lei_not_found', `No GLEIF entity with LEI "${lei}".`)
        : ctx.fail(
            'invalid_lei_checksum',
            `LEI "${lei}" fails its ISO 17442 check digits, and no GLEIF entity carries it.`,
          );
    }

    const { nodes, edges, parentTypesByLei, boundaries, fundOnlySides } = await traverse(
      svc,
      lei,
      input.direction,
      input.depth,
      input.includeFundLinks,
      ctx.signal,
    );
    /** The setting as the cursor and the output carry it: only when it is false. */
    const fundLinks = input.includeFundLinks ? {} : { includeFundLinks: input.includeFundLinks };
    const orderedNodes = [...nodes.values()].sort(
      (a, b) => a.depth - b.depth || lexical(a.lei, b.lei),
    );
    const limit = Math.min(input.limit, PAGE_LIMIT);
    const notices: string[] = [];
    if (input.limit > PAGE_LIMIT) {
      notices.push(`Requested limit ${input.limit} clamped to ${PAGE_LIMIT} records.`);
    }
    if (fundOnlySides.length > 0) {
      notices.push(
        `includeFundLinks false left out every link between ${lei} and another entity on its ${fundOnlySides.join(' and ')} side${fundOnlySides.length > 1 ? 's' : ''}, because all of them are fund links. Set it to true to follow them.`,
      );
    }
    const query = {
      lei,
      direction: input.direction,
      depth: input.depth,
      screenNodes: input.screenNodes,
      limit,
      ...fundLinks,
    };
    const topology = createHash('sha256')
      .update(JSON.stringify({ nodes: orderedNodes, edges, boundaries }))
      .digest('hex');
    const totalAvailable = orderedNodes.length + edges.length + boundaries.length;
    let offset = 0;
    if (input.cursor?.trim()) {
      // Decode is deliberately separate from validation: malformed JSON is caller input.
      const decoded = decodeCursor(input.cursor);
      if (!decoded || JSON.stringify(decoded.query) !== JSON.stringify(query)) {
        throw ctx.fail('invalid_cursor', 'The ownership cursor is invalid for these inputs.');
      }
      if (decoded.topology !== topology)
        throw ctx.fail('stale_cursor', 'The links changed between pages.');
      if (decoded.offset > totalAvailable)
        throw ctx.fail('invalid_cursor', 'The ownership cursor points past the end of this trace.');
      offset = decoded.offset;
    }
    const existing = await svc.existingLeiEntities(orderedNodes.map((node) => node.lei));
    const missingEntityCount = orderedNodes.length - existing.size;
    const reportingExceptionsLoaded = await svc.reportingExceptionsLoaded();

    const sanctionsReady = await svc.sanctionsReady();
    const screened = input.screenNodes && sanctionsReady;
    const screeningStatus: 'screened' | 'not_requested' | 'not_ready' = screened
      ? 'screened'
      : input.screenNodes
        ? 'not_ready'
        : 'not_requested';

    const stream = [
      ...orderedNodes.map((node) => ({ kind: 'node' as const, node })),
      ...edges.map((edge) => ({ kind: 'edge' as const, edge })),
      ...boundaries.map((boundary) => ({ kind: 'boundary' as const, boundary })),
    ];
    const page = stream.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const pageNodes = page.flatMap((record) => (record.kind === 'node' ? [record.node] : []));
    const pageEdges = page.flatMap((record) => (record.kind === 'edge' ? [record.edge] : []));
    const pageBoundaries = page.flatMap((record) =>
      record.kind === 'boundary' ? [record.boundary] : [],
    );

    // Only this page's nodes are hydrated, given parent statuses, and screened.
    const entityByLei = new Map(
      (pageNodes.length > 0
        ? await svc.getLeiEntitiesBatch(pageNodes.map((node) => node.lei))
        : []
      ).map((e) => [e.lei, e]),
    );
    const missingEntityLeis: string[] = [];
    for (const node of pageNodes) {
      const e = entityByLei.get(node.lei);
      if (!e) {
        missingEntityLeis.push(node.lei);
        continue;
      }
      node.legalName = e.legalName;
      if (e.jurisdiction) node.jurisdiction = e.jurisdiction;
      if (e.status) node.status = e.status;
    }
    const statusByLei = await parentStatuses(
      svc,
      new Map(
        pageNodes.flatMap((node) => {
          const parentTypes = parentTypesByLei.get(node.lei);
          return parentTypes ? [[node.lei, parentTypes] as const] : [];
        }),
      ),
      reportingExceptionsLoaded,
    );
    const screensByLei = new Map<string, CrossReferenceResult>();
    if (screened && pageNodes.length > 0) {
      const harvestStates = await svc.harvestStates(SOURCE_CODES);
      notices.push(
        ...harvestNotices(harvestStates),
        ...regulationNotices(harvestStates, offset === 0),
        ...earlierParserNotices(harvestStates, 'identifiers'),
      );
      for (const node of pageNodes) {
        ctx.signal.throwIfAborted();
        screensByLei.set(
          node.lei,
          await crossReferenceEntity(
            svc,
            entityByLei.get(node.lei) ?? { lei: node.lei },
            PER_NODE_SCREEN_LIMIT,
            ctx,
          ),
        );
      }
    }
    const flaggedNodeCount = [...screensByLei.values()].filter((s) => s.hits.length > 0).length;
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      rootLei: lei,
      ...fundLinks,
      nodes: pageNodes.map((node) => {
        const screen = screensByLei.get(node.lei);
        const parentStatus = statusByLei.get(node.lei);
        return {
          lei: node.lei,
          legalName: node.legalName,
          ...(node.jurisdiction ? { jurisdiction: node.jurisdiction } : {}),
          ...(node.status ? { status: node.status } : {}),
          depth: node.depth,
          role: node.role,
          ...(node.reachedVia ? { reachedVia: node.reachedVia } : {}),
          ...(parentStatus ? { parentStatus } : {}),
          ...(screen
            ? {
                sanctionsScreen: {
                  totalAvailable: screen.totalAvailable,
                  totalAvailableBasis: screen.totalAvailableBasis,
                  // The per-node screen never pages, so whatever the cap left
                  // behind is everything past the hits returned here.
                  hasMore: screen.hits.length < screen.totalAvailable,
                  screenedInputs: screen.screenedInputs,
                },
                sanctionsHits: screen.hits.map((h) => ({
                  source: h.source,
                  sourceLabel: SOURCE_LABELS[h.source],
                  sourceEntryId: h.sourceEntryId,
                  sources: h.sources,
                  primaryName: h.primaryName,
                  ...(h.matchedName !== undefined ? { matchedName: h.matchedName } : {}),
                  ...(h.matchType !== undefined ? { matchType: h.matchType } : {}),
                  ...(h.score !== undefined ? { score: h.score } : {}),
                  ...(h.matchedIdentifiers ? { matchedIdentifiers: h.matchedIdentifiers } : {}),
                  matchedOn: h.matchedOn,
                })),
              }
            : {}),
        };
      }),
      edges: pageEdges,
      boundaries: pageBoundaries,
      totalAvailable,
      totalAvailableBasis: 'exact' as const,
      hasMore: nextOffset < totalAvailable,
      ...(nextOffset < totalAvailable
        ? {
            nextCursor: Buffer.from(
              JSON.stringify({ version: 1, query, topology, offset: nextOffset }),
            ).toString('base64url'),
          }
        : {}),
      truncationReasons: [
        ...(nextOffset < totalAvailable ? ['page_limit' as const] : []),
        ...(['depth_limit', 'ultimate_leaf'] as const).filter((reason) =>
          boundaries.some((b) => b.reason === reason),
        ),
      ],
      missingEntityCount,
      complete:
        nextOffset === totalAvailable && boundaries.length === 0 && missingEntityCount === 0,
      truncated: nextOffset < totalAvailable || boundaries.length > 0,
      reportingExceptionsLoaded,
      missingEntityLeis,
      screeningStatus,
      screenedNodeCount: screensByLei.size,
      flaggedNodeCount,
      caveat: SCREENING_CAVEAT,
    };
  },

  /**
   * GLEIF and list text is escaped with escapeMarkdownInline at this boundary, never
   * in the handler, so content[] reads back what structuredContent carries as
   * published (crossReferencePointer returns its clause already escaped). A joined
   * list is escaped as one string: an authored `; ` after a value ending `&amp`
   * would otherwise complete an entity reference. LEIs stay code spans.
   */
  format: (r) => {
    const lines = [`# GLEIF graph for \`${r.rootLei}\``, ''];
    lines.push(`**${r.nodes.length} node(s), ${r.edges.length} edge(s).**`);
    lines.push(
      `**Page:** totalAvailable: ${r.totalAvailable} records (nodes + edges + boundaries); totalAvailableBasis: ${r.totalAvailableBasis}; hasMore: ${r.hasMore}; missingEntityCount: ${r.missingEntityCount}; truncationReasons: ${JSON.stringify(r.truncationReasons)}.`,
    );
    lines.push(
      'Each page reads the data loaded at that moment. Put the nodes and edges of all pages together; a finished trace is not proof of full beneficial ownership.',
    );
    const fundLinksLeftOut = r.includeFundLinks === false;
    if (r.nextCursor)
      lines.push(
        `Continue sanctions_trace_ownership with the same lei, direction, depth, screenNodes and limit, ${fundLinksLeftOut ? 'includeFundLinks: false, ' : ''}and cursor: ${r.nextCursor}`,
      );
    if (fundLinksLeftOut)
      lines.push(
        '**Fund links:** left out (includeFundLinks: false), with every entity that only a link between a fund and its manager, umbrella fund, or master fund reaches.',
      );

    lines.push(
      r.complete
        ? `**Graph coverage:** complete within the loaded relationship data: ${fundLinksLeftOut ? 'fund links aside, no link was left out' : 'no link was left out'}, and every node has a GLEIF record. Each followed node's parent status says what GLEIF publishes about its direct and ultimate parents.`
        : '**Graph coverage:** incomplete — the graph below is a partial view of what is loaded here.',
    );
    if (r.truncationReasons.some((reason) => reason !== 'page_limit')) {
      lines.push(
        r.truncationReasons.includes('ultimate_leaf')
          ? '- Truncated: more links are loaded than this graph shows, past the requested depth or beyond a node reached only through an ultimate-parent link, which is not followed. Read every page, then start a new trace from each omitted branch.'
          : '- Truncated at the requested depth: further links are loaded beyond it. Read every page, then start a new trace from each omitted branch, which counts depth from its own root, so this works at depth 5 too.',
      );
    }
    if (r.missingEntityLeis.length > 0) {
      lines.push(
        `- No GLEIF record loaded here (${r.missingEntityLeis.length}): ${r.missingEntityLeis
          .map((lei) => `\`${lei}\``)
          .join(
            ', ',
          )}. Each shows its LEI in place of a legal name, and only that LEI can be screened.`,
      );
    }
    if (r.boundaries.length) {
      lines.push(
        '\n## Omitted branches',
        'Each line is a new trace to start, with screenNodes set to screen that branch too. It counts depth and role from its own root. Branches can overlap: skip a lei and direction already traced.\n',
      );
      for (const boundary of r.boundaries) {
        lines.push(
          `- ${boundary.reason}: sanctions_trace_ownership ${JSON.stringify({ lei: boundary.lei, direction: boundary.direction, depth: boundary.depth, includeFundLinks: boundary.includeFundLinks })}`,
        );
      }
    }

    // A blank line ends any truncation or branch list above, which these lines would otherwise continue.
    lines.push('');
    if (!r.reportingExceptionsLoaded) {
      lines.push(
        `**Reporting exceptions:** not loaded — a parent level with no published relationship reads unknown, never "no parent". ${EXCEPTIONS_LOAD_TEXT}`,
      );
    }

    lines.push(
      r.screeningStatus === 'not_ready'
        ? '**Node screening:** requested but NOT run — the lists have never finished loading here, so no node was screened. That is not a clearance for any node.'
        : r.screeningStatus === 'not_requested'
          ? '**Node screening:** not requested — no node was cross-referenced against the watchlists (set screenNodes: true).'
          : `**Node screening:** screened ${r.screenedNodeCount} node(s); ${r.flaggedNodeCount} had potential matches; ${r.nodes.filter((node) => node.sanctionsScreen?.hasMore).length} capped.`,
    );

    // Which parent levels have their relationship edge in this graph.
    const shownParentEdges = new Set(r.edges.map((e) => `${e.childLei}|${e.relationshipType}`));
    const recordless = new Set(r.missingEntityLeis);
    lines.push('\n## Entities');
    for (const node of r.nodes) {
      const meta = escapeMarkdownInline(
        [node.jurisdiction, node.status].filter(Boolean).join(', '),
      );
      const via = node.reachedVia
        ? ', reached only through an ultimate-parent link (not followed further)'
        : '';
      const entity = `- **${escapeMarkdownInline(node.legalName)}** \`${node.lei}\` — ${node.role}, depth ${node.depth}${meta ? ` (${meta})` : ''}${via}`;
      const levelText = (name: ParentLevel, form: 'block' | 'line'): string =>
        node.parentStatus
          ? parentLevelText(
              node.parentStatus[name],
              form,
              shownParentEdges.has(`${node.lei}|${PARENT_LEVELS[name].relationshipType}`),
              r.totalAvailable > r.nodes.length + r.edges.length + r.boundaries.length,
            )
          : '';
      const hits = node.sanctionsHits ?? [];
      const hasRecord = !recordless.has(node.lei);
      // What a screen ran beyond the legal name and LEI; a node with no Level 1
      // record had no name screened, only its LEI looked up.
      const screenedInputs = node.sanctionsScreen?.screenedInputs ?? [];
      const screenedNote = !hasRecord
        ? ': the LEI lookup only (no GLEIF record, so no name was screened)'
        : screenedInputs.length > 0
          ? ` beyond the legal name and LEI: ${escapeMarkdownInline(screenedInputs.map(screenedInputText).join('; '))}`
          : undefined;

      // A node with no potential matches — screened or not — is one line carrying
      // every field it has, so the nodes with matches stand out below the fold.
      if (hits.length === 0) {
        const parts = [entity];
        if (node.parentStatus) {
          parts.push(
            `parents — direct: ${levelText('direct', 'line')}; ultimate: ${levelText('ultimate', 'line')}`,
          );
        }
        if (node.sanctionsScreen) {
          parts.push(
            `screen: no potential matches (not a clearance), 0 of ${node.sanctionsScreen.totalAvailable} (count basis: ${node.sanctionsScreen.totalAvailableBasis})`,
          );
          if (screenedNote) parts.push(`screened${screenedNote}`);
        }
        lines.push(parts.join(' · '));
        continue;
      }

      lines.push(entity);
      if (node.parentStatus) {
        lines.push(`  - direct parent: ${levelText('direct', 'block')}`);
        lines.push(`  - ultimate parent: ${levelText('ultimate', 'block')}`);
      }
      for (const h of hits) {
        const scoreStr = h.score !== undefined ? ` · score ${h.score.toFixed(3)}` : '';
        const matched = [
          ...(h.matchedName !== undefined
            ? [`matched "${h.matchedName}" — ${h.matchType}${scoreStr}`]
            : []),
          ...(h.matchedIdentifiers ?? []).map(matchedIdentifierText),
        ].join('; ');
        const matchedOn = h.matchedOn.map(screenedInputText).join('; ');
        const entry = entryRefText(h.sourceEntryId, alsoListedText(h.source, h.sources));
        lines.push(
          `  - ⚠ ${escapeMarkdownInline(h.primaryName)} — ${h.sourceLabel} (\`${h.source}\`, ${entry}): ${escapeMarkdownInline(matched)} — matched on: ${escapeMarkdownInline(matchedOn)}`,
        );
      }
      if (node.sanctionsScreen) {
        const s = node.sanctionsScreen;
        lines.push(
          `  - Screen coverage: showing ${hits.length} of ${s.totalAvailable} potential match(es) (count basis: ${s.totalAvailableBasis}); more available: ${s.hasMore}${
            s.hasMore
              ? ` — ${crossReferencePointer(hasRecord ? node.legalName : undefined, node.lei, s.screenedInputs)}`
              : ''
          }`,
        );
        if (screenedNote) lines.push(`  - Screened${screenedNote}`);
      }
    }
    if (r.edges.length > 0) {
      lines.push('\n## Links');
      for (const e of r.edges) {
        lines.push(
          `- \`${e.childLei}\` ${escapeMarkdownInline(e.relationshipType)} \`${e.parentLei}\`${e.relationshipStatus ? ` (${escapeMarkdownInline(e.relationshipStatus)})` : ''}`,
        );
      }
    }
    lines.push(`\n> ${r.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
