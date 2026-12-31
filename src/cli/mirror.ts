/**
 * @fileoverview The mirror's lifecycle commands, `sanctions-screening-mcp-server
 * mirror <init|refresh|verify|seed>`. Compiled into `dist/` with the server, so an
 * installed package runs them under Node or Bun from any directory, against the same
 * configuration the server reads. Results go to stdout; the framework's log records,
 * which carry a long run's progress, go to stderr.
 * @module cli/mirror
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '@cyanheads/mcp-ts-core/config';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { SyncResult } from '@cyanheads/mcp-ts-core/mirror';
import {
  logger,
  type RequestContext,
  requestContextService,
  withExtra,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  FIXTURE_CHANGE_FILES,
  FIXTURE_DESIGNATIONS,
  FIXTURE_LEI_ENTITIES,
  FIXTURE_LEI_RELATIONSHIPS,
  FIXTURE_REPORTING_EXCEPTIONS,
} from '@/services/screening/fixtures.js';
import {
  type GleifRefreshOutcome,
  loadGleifGoldenCopies,
} from '@/services/screening/gleif-sync.js';
import {
  type RemovalsSyncResult,
  syncOfacRemovals,
} from '@/services/screening/ofac-removals-sync.js';
import {
  longRunSignal,
  REFRESH_HOURS,
  refreshMirrors,
} from '@/services/screening/sanctions-refresh.js';
import {
  buildScreeningService,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import type { SourceFreshness } from '@/services/screening/source-harvest.js';
import { SOURCE_CODES } from '@/services/screening/types.js';

/** Process exit codes: success, an operational failure, a usage error. */
const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** Hours a full load may run before it is aborted. */
const INIT_HOURS = 8;

const USAGE = `Usage: sanctions-screening-mcp-server mirror <init|refresh|verify|seed>

  init     Load every list and the entries OFAC has removed from its own, then the GLEIF company data. GLEIF takes hours and several GB of disk; SANCTIONS_INIT_SKIP_GLEIF=1 leaves it out. An interrupted run starts over, except for OFAC's removed entries, which go on where they stopped.
  refresh  Reload the lists, read what OFAC has removed since, and apply the GLEIF changes published since the last load. SANCTIONS_REFRESH_SKIP_GLEIF=1 leaves GLEIF out.
  verify   Report what is loaded and how current it is. Exits 1 when no sanctions data has finished loading.
  seed     Load a few invented records for a smoke test. Refuses a mirror that holds real data.

The mirror is SANCTIONS_MIRROR_PATH, or $XDG_DATA_HOME/sanctions-screening-mcp-server/sanctions.db (~/.local/share when XDG_DATA_HOME is unset, empty, or relative). GLEIF data is kept beside it, in sanctions.gleif.db.
`;

const count = (n: number) => n.toLocaleString('en-US');

const print = (line: string) => process.stdout.write(`${line}\n`);

/** What `verify` says of the EU regulations newer than the stored `eu` file. */
function newerRegulations({ regulationCheck }: SourceFreshness): string {
  if (!regulationCheck) return ', newer EU regulations not looked up yet';
  const { checkedAt, regulations } = regulationCheck;
  const latest = regulations.at(-1)?.publishedOn;
  const found = latest
    ? `at least ${count(regulations.length)}, the latest known one on ${latest}`
    : 'none found';
  return `, newer EU regulations: ${found} (looked up ${checkedAt})`;
}

/** What every action receives. */
interface MirrorRun {
  ctx: RequestContext;
  mirrorPath: string;
  service: ScreeningService;
}

/**
 * Run a load under its time bound, stopped early by the first SIGINT or SIGTERM. The
 * sync records its failure and rebuilds its indexes before it unwinds; a second signal
 * finds no listener and ends the process outright. A stopped run fails with the reason
 * it was stopped, not with whichever download that cut short.
 */
async function interruptible<T>(
  hours: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    process.stderr.write(`${signal} received, stopping.\n`);
    controller.abort(new DOMException(`Interrupted by ${signal}.`, 'AbortError'));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const signal = AbortSignal.any([longRunSignal(hours), controller.signal]);
  try {
    return await run(signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(describeFailure(signal.reason), { cause: error });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

const printSanctionsResult = (result: SyncResult) =>
  print(
    `Sanctions lists loaded: ${count(result.recordsApplied)} records applied, ${count(result.tombstonesApplied)} removed, ${count(result.total)} stored.`,
  );

/** What was read of OFAC's change archive; what was not goes to stderr, and changes no exit code. */
function printRemovalsResult(result: RemovalsSyncResult): void {
  const { filesRead, filesUnread, problem, removals, stopped } = result;
  print(
    `OFAC removals loaded: ${count(removals)} removed entries in ${count(filesRead)} change files.`,
  );
  if (!problem && !stopped) return;
  const unread = filesUnread > 0 ? ` ${count(filesUnread)} change files are still unread.` : '';
  const why = problem ? ` ${problem}` : ' The load reached its time limit.';
  process.stderr.write(
    `Not every OFAC change file was read, so some removed entries may be missing.${unread}${why}\nThe lists are not affected, and the next \`sanctions-screening-mcp-server mirror refresh\` goes on from here.\n`,
  );
}

/** What the GLEIF refresh leg applied, or that it was skipped or needs `mirror init`. */
function printGleifResult(gleif: GleifRefreshOutcome | undefined): void {
  if (!gleif) {
    print('SANCTIONS_REFRESH_SKIP_GLEIF is set: GLEIF data was not refreshed.');
    return;
  }
  if (gleif.needsInit.length > 0) {
    process.stderr.write(
      `GLEIF ${gleif.needsInit.join(', ')} cannot be caught up from delta files, so no GLEIF data was changed. Run \`sanctions-screening-mcp-server mirror init\` to load it in full.\n`,
    );
    return;
  }
  for (const [dataset, applied] of Object.entries(gleif.applied)) {
    print(
      `GLEIF ${dataset}: ${count(applied.records)} records applied (${applied.source}), current to ${applied.contentDate}.`,
    );
  }
}

const ACTIONS = {
  /**
   * Every leg streams, so peak memory tracks the ingest batch, not the size of a source
   * document. A re-run over a populated mirror removes what each list no longer
   * publishes, as a refresh does, and reads only the change files it has not read. A
   * list that fails, or removals that can't be stored, do not stop the GLEIF load, which
   * is hours of work that depends on neither; the run still fails at the end, and
   * `mirror refresh` then picks them up. The exact-name index is built last; it is
   * the one strict resolution reads first.
   */
  init: ({ ctx, service }: MirrorRun) =>
    interruptible(INIT_HOURS, async (signal) => {
      print('Loading the sanctions and export-control lists…');
      const failures: unknown[] = [];
      try {
        printSanctionsResult(await service.syncSanctions('init', signal));
      } catch (error) {
        // Another process is writing this mirror, or the run was stopped.
        if (signal.aborted || (error instanceof McpError && error.data?.reason === 'sync_locked'))
          throw error;
        failures.push(error);
        process.stderr.write(
          `Not every list loaded: ${describeFailure(error)}\nContinuing with the rest. Run \`sanctions-screening-mcp-server mirror refresh\` afterwards to load the lists again.\n`,
        );
      }
      print(
        'Loading the entries OFAC has removed from its lists. A first load can take 25–30 minutes…',
      );
      const skipGleif = process.env.SANCTIONS_INIT_SKIP_GLEIF === '1';
      try {
        printRemovalsResult(await syncOfacRemovals(service, signal, { context: ctx }));
      } catch (error) {
        if (signal.aborted) throw error;
        failures.push(error);
        process.stderr.write(
          `OFAC removals failed: ${describeFailure(error)}\n${
            skipGleif ? '' : 'Continuing with GLEIF. '
          }Run \`sanctions-screening-mcp-server mirror refresh\` afterwards to load them again.\n`,
        );
      }
      const finish = (): number => {
        if (failures.length > 1)
          throw new AggregateError(failures, 'Several parts of the load failed.');
        if (failures.length === 1) throw failures[0];
        return EXIT.ok;
      };
      if (skipGleif) {
        print('SANCTIONS_INIT_SKIP_GLEIF is set: GLEIF data was not loaded.');
        return finish();
      }
      print('Loading the GLEIF golden copies…');
      try {
        const gleif = await loadGleifGoldenCopies(service, signal, ctx);
        logger.info(
          'mirror init: GLEIF loaded',
          withExtra(ctx, {
            checkpoint: gleif.checkpoint,
            rejectedMissingIdentifier: gleif.rejections.missingIdentifier,
            rejectedUnusableName: gleif.rejections.unusableName,
          }),
        );
        await service.indexLeiExactNames();
        await service.indexLeiFuzzyNames();
        print(
          `GLEIF loaded: ${count(gleif.entities)} entities, ${count(gleif.relationships)} relationships, ${count(gleif.exceptions)} reporting exceptions.`,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        failures.push(error);
      }
      return finish();
    }),

  /**
   * The HTTP server's cron runs the same {@link refreshMirrors}, with deltas only. A
   * run by hand also fills in what an earlier release never loaded.
   */
  refresh: ({ ctx, service }: MirrorRun) =>
    interruptible(REFRESH_HOURS, async (signal) => {
      print(
        "Refreshing the sanctions lists, OFAC's removed entries (a first load can take 25–30 minutes), then GLEIF…",
      );
      const { gleif } = await refreshMirrors(service, signal, {
        context: ctx,
        loadMissingExceptions: true,
        onSanctions: printSanctionsResult,
        onRemovals: printRemovalsResult,
        onGleif: printGleifResult,
      });
      return gleif && gleif.needsInit.length > 0 ? EXIT.failed : EXIT.ok;
    }),

  /**
   * Loads nothing, but opens both mirrors as the server does: one an earlier release
   * wrote is upgraded in place on that first open.
   */
  async verify({ service }: MirrorRun): Promise<number> {
    const [counts, sanctions, lei] = await Promise.all([
      service.sourceCounts(),
      service.sanctionsReadiness(),
      service.leiReadiness(),
    ]);
    const [
      checkpoint,
      alternateNames,
      exactNames,
      misspelledNames,
      entityStatus,
      removalCount,
      removals,
    ] = await Promise.all([
      service.gleifCheckpoint(),
      service.leiNamesIndexed(),
      service.leiExactNamesIndexed(),
      service.leiFuzzyNamesIndexed(),
      service.leiEntityStatusLoaded(),
      service.removalCount(),
      service.removalCoverage(),
    ]);
    const { lastRefresh } = sanctions;
    const harvests = new Map(sanctions.sources.map((source) => [source.code, source]));
    print(
      [
        'sanctions',
        `  ready:                ${sanctions.ready}`,
        `  completedAt:          ${sanctions.completedAt ?? 'never'}`,
        // A run reads in_progress until its index rebuild records its outcomes, as sanctions_list_sources reports it.
        `  lastRefresh:          ${lastRefresh.status}`,
        ...(sanctions.error ? [`  lastError:            ${sanctions.error}`] : []),
        ...(lastRefresh.status === 'error' && lastRefresh.failedSources
          ? [`  failedSources:        ${lastRefresh.failedSources.join(', ') || 'none'}`]
          : []),
        ...counts.map(({ code, recordCount }) => {
          const harvest = harvests.get(code);
          // A list with no recorded harvest has an unknown age, not an old one.
          const harvested = harvest?.lastHarvestedAt ?? 'not recorded';
          const localCopy = harvest?.fromLocalCopy ? ' (local copy)' : '';
          const published = harvest?.publishedAt ? `, published ${harvest.publishedAt}` : '';
          const withheld = harvest?.withheld ? `, ${count(harvest.withheld)} withheld` : '';
          const newer = code === 'eu' && harvest?.lastHarvestedAt ? newerRegulations(harvest) : '';
          return `  ${`${code}:`.padEnd(21)} ${count(recordCount)} records, harvested ${harvested}${localCopy}${published}${withheld}${newer}`;
        }),
        `  ofacRemovals:         ${
          removals.status === 'loaded'
            ? `${count(removalCount)} entries, ${removals.coversFrom} to ${removals.coversThrough}, checked ${removals.lastCheckedAt}, ${count(removals.filesUnread)} files unread`
            : 'not loaded'
        }`,
        'gleif',
        `  ready:                ${lei.ready}`,
        `  completedAt:          ${lei.completedAt ?? 'never'}`,
        `  status:               ${lei.status}`,
        ...(lei.error ? [`  lastError:            ${lei.error}`] : []),
        `  entities:             ${count(lei.entityCount)}`,
        `  relationships:        ${count(lei.relationshipCount)}`,
        `  reportingExceptions:  ${lei.exceptionsLoaded ? count(lei.exceptionCount) : 'not loaded'}`,
        `  alternateNames:       ${alternateNames ? 'indexed' : 'not indexed'}`,
        `  exactNames:           ${exactNames ? 'indexed' : 'not indexed'}`,
        `  misspelledNames:      ${misspelledNames ? 'indexed' : 'not indexed'}`,
        `  entityStatus:         ${entityStatus ? 'loaded' : 'not loaded for every entity'}`,
        `  checkpoint:           ${
          Object.entries(checkpoint)
            .map(([dataset, at]) => `${dataset} ${at}`)
            .join(', ') || 'none'
        }`,
      ].join('\n'),
    );
    if (sanctions.ready) return EXIT.ok;
    process.stderr.write(
      'No sanctions data has finished loading. Run `sanctions-screening-mcp-server mirror init`.\n',
    );
    return EXIT.failed;
  },

  /**
   * Seeding a loaded mirror would list invented parties beside designated ones and drop
   * the GLEIF checkpoint, which only a full load restores.
   */
  async seed({ mirrorPath, service }: MirrorRun): Promise<number> {
    const fixtureIds = new Set(FIXTURE_DESIGNATIONS.map(({ id }) => id));
    const held = await Promise.all(
      SOURCE_CODES.map((source) => service.staleDesignationIds(source, fixtureIds)),
    );
    const { entityCount } = await service.leiReadiness();
    const removals = await service.removalCoverage();
    if (
      held.some((ids) => ids.length > 0) ||
      entityCount > FIXTURE_LEI_ENTITIES.length ||
      (removals.status === 'loaded' && removals.filesListed > FIXTURE_CHANGE_FILES.length)
    ) {
      process.stderr.write(
        'This mirror holds real data, so nothing was seeded. Set SANCTIONS_MIRROR_PATH to a new file for a smoke test.\n',
      );
      return EXIT.failed;
    }
    await service.seedFixtures({
      changeFiles: FIXTURE_CHANGE_FILES,
      designations: FIXTURE_DESIGNATIONS,
      leiEntities: FIXTURE_LEI_ENTITIES,
      leiRelationships: FIXTURE_LEI_RELATIONSHIPS,
      reportingExceptions: FIXTURE_REPORTING_EXCEPTIONS,
    });
    print(
      `Seeded ${FIXTURE_DESIGNATIONS.length} invented designations and ${FIXTURE_LEI_ENTITIES.length} invented companies, none of them real sanctions data. Delete ${mirrorPath} and the .gleif file beside it before running mirror init.`,
    );
    return EXIT.ok;
  },
} satisfies Record<string, (run: MirrorRun) => Promise<number>>;

type MirrorAction = keyof typeof ACTIONS;

function isMirrorAction(name: string | undefined): name is MirrorAction {
  return name !== undefined && Object.hasOwn(ACTIONS, name);
}

/** The reasons a run failed, one per line: a refresh can fail on both of its legs. */
function describeFailure(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(describeFailure).join('\n');
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run `mirror <action>` and return the process exit code: 0 on success, 1 when the run
 * fails or `verify` finds nothing loaded, 2 on a usage error. A usage error writes the
 * usage to stderr and returns before any configuration, logger, or database is touched.
 *
 * The caller ends the process with the code. Under Bun the logger's worker threads can
 * outlive `close()`, and a run started by cron would then never finish.
 */
export async function runMirrorCli(args: readonly string[]): Promise<number> {
  const [action, ...extra] = args;
  if (!isMirrorAction(action) || extra.length > 0) {
    process.stderr.write(USAGE);
    return EXIT.usage;
  }
  const ctx = requestContextService.createRequestContext({ operation: `mirror.${action}` });
  try {
    /**
     * Only `createApp()` initializes the logger, and records logged before
     * `initialize()` are dropped. Reading the framework config first also loads `.env`
     * from the working directory, as the server does, before the server config reads
     * `process.env`.
     */
    await logger.initialize(config.logLevel, 'stdio');
    const mirrorPath = resolve(getServerConfig().mirrorPath);
    /** Printed before the database opens: a GUI client may resolve `XDG_DATA_HOME` differently. */
    print(`mirror path: ${mirrorPath}`);
    /** Opening the store creates it, so a verify of a mistyped path would leave an empty mirror there. */
    if (action === 'verify' && !existsSync(mirrorPath)) {
      process.stderr.write(
        `No mirror at ${mirrorPath}. Build one with \`sanctions-screening-mcp-server mirror init\`.\n`,
      );
      return EXIT.failed;
    }
    const service = buildScreeningService();
    try {
      return await ACTIONS[action]({ ctx, mirrorPath, service });
    } finally {
      await service.close();
    }
  } catch (error) {
    logger.error(
      `mirror ${action} failed`,
      error instanceof Error ? error : new Error(String(error)),
      ctx,
    );
    process.stderr.write(`mirror ${action} failed: ${describeFailure(error)}\n`);
    return EXIT.failed;
  } finally {
    await logger.close();
  }
}
