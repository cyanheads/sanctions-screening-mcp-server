/**
 * @fileoverview The HTTP server's scheduled sanctions refresh, run through the
 * real scheduler job against a real local HTTP server. Registering the job
 * proves `node-cron` resolves at runtime — the scheduler loads it lazily, so an
 * undeclared dependency surfaces only when a job is scheduled, never at build,
 * typecheck, or lint time. Running it proves the job body: the sanctions sync
 * under a time bound, then the name-index rebuild. A source whose transfer
 * stalls mid-body ends the run as a failure the scheduler logs, and the next
 * tick runs instead of being skipped as an overlap (issue #43). After the
 * sanctions lists, the same run applies the GLEIF delta windows its checkpoint
 * calls for, under the same bound; a gap that needs `mirror init` is logged and
 * never attempted in-process (issue #49).
 * @module tests/integration/scheduled-refresh.test
 */

import { once } from 'node:events';
import { watch } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { logger, requestContextService, schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig, resetServerConfig } from '@/config/server-config.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { FIXTURE_DESIGNATIONS } from '@/services/screening/fixtures.js';
import {
  longRunSignal,
  REFRESH_HOURS,
  refreshMirrors,
  SANCTIONS_REFRESH_JOB,
  scheduleSanctionsRefresh,
  stopSanctionsRefresh,
} from '@/services/screening/sanctions-refresh.js';
import {
  ScheduledRefreshProcess,
  scheduledRefreshProcess,
} from '@/services/screening/scheduled-refresh-process.js';
import { LEI_NAME_NORMALIZED_INDEX, NAME_TABLE } from '@/services/screening/schema.js';
import {
  getScreeningService,
  initScreeningService,
  resetScreeningService,
} from '@/services/screening/screening-service.js';
import { archiveBodies, changeFileXml, TORNADO_CASH } from '../services/_change-files.js';
import { cslDocument } from '../services/_csl-fixture.js';
import { DOCUMENT_BODIES, DOCUMENT_FEEDS, documentEnv } from '../services/_documents/all.js';
import {
  deltaFiles,
  type GleifStandIn,
  leiFile,
  repexFile,
  rrFile,
  startGleifStandIn,
} from '../services/_gleif-publication.js';
import { emptyGlobalService, type SeededService } from '../services/_helpers.js';

/** One small document per source, by path, with the env var that points at it. */
const FEEDS = {
  '/sdn.xml': [
    'OFAC_SDN_URL',
    '<?xml version="1.0"?><sdnList><sdnEntry><uid>SDN-1</uid><firstName>Alder</firstName><lastName>Quill</lastName><sdnType>Individual</sdnType></sdnEntry></sdnList>',
  ],
  '/cons.xml': [
    'OFAC_CONSOLIDATED_URL',
    '<?xml version="1.0"?><sdnList><sdnEntry><uid>CONS-1</uid><firstName>Cedar</firstName><lastName>Wren</lastName><sdnType>Individual</sdnType></sdnEntry></sdnList>',
  ],
  '/eu.xml': [
    'EU_FSF_URL',
    '<?xml version="1.0"?><export><sanctionEntity logicalId="EU-1"><subjectType code="person"/><nameAlias wholeName="Dahlia Finch" strong="true"/></sanctionEntity></export>',
  ],
  '/uk.xml': [
    'UK_SANCTIONS_URL',
    '<?xml version="1.0"?><Designations><Designation><UniqueID>UK-1</UniqueID><IndividualEntityShip>Individual</IndividualEntityShip><Names><Name><Name6>Fern Lark</Name6><NameType>Primary Name</NameType></Name></Names></Designation></Designations>',
  ],
  '/un.xml': [
    'UN_SC_URL',
    '<?xml version="1.0"?><CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>UN-1</DATAID><FIRST_NAME>Hazel</FIRST_NAME><SECOND_NAME>Crane</SECOND_NAME></INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>',
  ],
  // Without a stand-in the child would download the live 34 MB file on every run.
  '/csl.json': ['CSL_URL', cslDocument()],
} as const;

/** OFAC's change archive, by path: one publication, which removes one entry. */
const ARCHIVE: Record<string, string | undefined> = archiveBodies(
  632,
  changeFileXml('2025-03-21', TORNADO_CASH),
);

let server: Server;
/** While true, the change archive answers 404 to everything. */
let archiveDown = false;
let harness: SeededService;
/** While true, the UN document is sent up to its first record's close, then the transfer stalls. */
let stallUn = true;
let whenUnStalls: (() => void) | undefined;
const requested: string[] = [];

beforeEach(async () => {
  stallUn = true;
  whenUnStalls = undefined;
  requested.length = 0;
  server = createServer((req, res) => {
    const path = req.url ?? '';
    requested.push(path);
    const document = DOCUMENT_FEEDS.get(path.split('?')[0] as string);
    if (typeof document === 'function') {
      document(res);
      return;
    }
    const feed = FEEDS[path as keyof typeof FEEDS];
    if (!feed) {
      const archived = archiveDown ? undefined : ARCHIVE[path];
      if (archived === undefined) res.writeHead(404).end();
      else res.writeHead(200).end(archived);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/xml' });
    if (path === '/un.xml' && stallUn) {
      // Headers and part of the body, then silence — the connection stays open.
      res.write(feed[1].slice(0, feed[1].indexOf('</INDIVIDUAL>')));
      whenUnStalls?.();
      return;
    }
    res.end(feed[1]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  for (const [path, [env]] of Object.entries(FEEDS)) {
    process.env[env] = `http://127.0.0.1:${port}${path}`;
  }
  process.env.OFAC_CHANGES_URL = `http://127.0.0.1:${port}/changes`;
  Object.assign(process.env, documentEnv(`http://127.0.0.1:${port}`));
  archiveDown = false;
  harness = await emptyGlobalService();
});

afterEach(async () => {
  vi.useRealTimers();
  await scheduledRefreshProcess.stop();
  vi.restoreAllMocks();
  try {
    schedulerService.remove(SANCTIONS_REFRESH_JOB);
  } catch {
    // Scheduling failed, so there is no job; the assertions report that.
  }
  await harness.cleanup();
  server.closeAllConnections();
  server.close();
  for (const [env] of Object.values(FEEDS)) delete process.env[env];
  delete process.env.OFAC_CHANGES_URL;
  for (const env of Object.keys(documentEnv(''))) delete process.env[env];
  delete process.env.SANCTIONS_REFRESH_SKIP_GLEIF;
});

function job() {
  const registered = schedulerService.listJobs().find((j) => j.id === SANCTIONS_REFRESH_JOB);
  if (!registered) throw new Error('the sanctions refresh job was not registered');
  return registered;
}

async function indexedDesignations(): Promise<string[]> {
  const handle = await harness.service.designations.raw();
  return handle
    .prepare<{ id: string }>(`SELECT DISTINCT designation_id AS id FROM ${NAME_TABLE} ORDER BY id`)
    .all()
    .map((r) => r.id);
}

describe('scheduled sanctions refresh', () => {
  it('stops cron ticks before reaping the writer during teardown', async () => {
    await scheduleSanctionsRefresh();
    const order: string[] = [];
    vi.spyOn(job().task, 'stop').mockImplementation(async () => {
      order.push('cron stopped');
    });
    vi.spyOn(scheduledRefreshProcess, 'stop').mockImplementation(async () => {
      order.push('writer reaped');
    });
    await stopSanctionsRefresh();
    expect(order).toEqual(['cron stopped', 'writer reaped']);
  });
  it('repairs committed derived-index damage after forced termination before reporting success', async () => {
    await harness.service.ingestDesignations(FIXTURE_DESIGNATIONS);
    const writer = new ScheduledRefreshProcess({
      entry: fileURLToPath(new URL('./fixtures/refresh-child.mjs', import.meta.url)),
      graceMs: 50,
    });
    const marker = `${process.env.SANCTIONS_MIRROR_PATH}.child.locked`;
    const locked = Promise.withResolvers<void>();
    // Observe before spawning: readiness is the acquired lock, not startup latency.
    const watcher = watch(dirname(marker), (_event, name) => {
      if (name === basename(marker)) locked.resolve();
    });
    watcher.on('error', locked.reject);
    process.env.TEST_REFRESH_MODE = 'partial';
    const interrupted = writer.run(
      new AbortController().signal,
      requestContextService.createRequestContext({ operation: 'interrupted' }),
    );
    try {
      await Promise.race([locked.promise, interrupted]);
    } finally {
      watcher.close();
      await writer.stop();
      delete process.env.TEST_REFRESH_MODE;
    }
    await expect(interrupted).rejects.toThrow('SIGKILL');
    expect(await indexedDesignations()).toEqual([]);
    stallUn = false;
    process.env.SANCTIONS_REFRESH_SKIP_GLEIF = '1';
    await scheduleSanctionsRefresh();
    await job().task.execute();
    const handle = await harness.service.designations.raw();
    const committed = handle
      .prepare<{ id: string }>('SELECT id FROM designation ORDER BY id')
      .all()
      .map((row) => row.id);
    expect(committed).toContain('ofac_sdn:FX-1001');
    expect(committed).toContain('un:UN-1');
    expect(await indexedDesignations()).toEqual(committed);
    expect(await harness.service.sanctionsReadiness()).toMatchObject({
      ready: true,
      status: 'complete',
    });
  });
  it('keeps the serving service off the scheduled write path', async () => {
    stallUn = false;
    process.env.SANCTIONS_REFRESH_SKIP_GLEIF = '1';
    const writes = vi.spyOn(harness.service, 'syncSanctions');
    await scheduleSanctionsRefresh();
    await job().task.execute();
    expect(writes).not.toHaveBeenCalled();
    expect(await indexedDesignations()).toContain('un:UN-1');
    delete process.env.SANCTIONS_REFRESH_SKIP_GLEIF;
  });
  it('rebuilds committed pages after cancellation through the shared refresh contract', async () => {
    const controller = new AbortController();
    whenUnStalls = () => controller.abort(new DOMException('Transfer deadline.', 'TimeoutError'));
    await expect(
      refreshMirrors(harness.service, controller.signal, {
        context: requestContextService.createRequestContext({ operation: 'characterization' }),
        loadMissingExceptions: false,
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(await indexedDesignations()).toEqual([
      'eu:EU-1',
      'ofac_consolidated:CONS-1',
      'ofac_sdn:SDN-1',
      'uk:UK-1',
    ]);
  });
  it('registers the job on the configured cron expression', async () => {
    await scheduleSanctionsRefresh();
    expect(job().schedule).toBe(getServerConfig().refreshCron);
  });

  it(`bounds each run at ${REFRESH_HOURS} hours when no run signal is given`, async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(harness.service, 'syncSanctions').mockImplementation(async (_mode, signal) => {
      signals.push(signal);
      return {} as Awaited<ReturnType<SeededService['service']['syncSanctions']>>;
    });
    await scheduleSanctionsRefresh(undefined, async (signal, context) => {
      await refreshMirrors(harness.service, signal, { context, loadMissingExceptions: false });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await job().task.execute();
    await job().task.execute();

    // Each run gets its own signal, armed when that run starts.
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    vi.advanceTimersByTime(REFRESH_HOURS * 3_600_000 - 1);
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    vi.advanceTimersByTime(1);
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    expect(signals[0]?.reason).toMatchObject({
      name: 'TimeoutError',
      message: `The run exceeded its ${REFRESH_HOURS}-hour time bound and was stopped.`,
    });
  });

  it('ends a run whose transfer stalls as a logged failure, and runs the next tick', async () => {
    const errors = vi.spyOn(logger, 'error');
    const controller = new AbortController();
    let firstRun = true;
    // End the stalled transfer at its I/O boundary, independent of child startup.
    whenUnStalls = () => controller.abort(new DOMException('Transfer deadline.', 'TimeoutError'));
    await scheduleSanctionsRefresh(() => {
      if (!firstRun) return new AbortController().signal;
      firstRun = false;
      return controller.signal;
    });

    // First tick: UN's transfer stalls after its headers. The time bound ends the run.
    await job().task.execute();
    expect(controller.signal.aborted).toBe(true);
    expect(job().isRunning).toBe(false);
    expect(errors).toHaveBeenCalledWith(
      `Job '${SANCTIONS_REFRESH_JOB}' failed.`,
      expect.any(Error),
      expect.anything(),
    );
    expect(await harness.service.sanctionsReadiness()).toMatchObject({
      ready: false,
      status: 'error',
    });
    // The sources before the stall landed, and the name index was rebuilt from them.
    expect(await indexedDesignations()).toEqual([
      'eu:EU-1',
      'ofac_consolidated:CONS-1',
      'ofac_sdn:SDN-1',
      'uk:UK-1',
    ]);

    // Next tick: UN answers in full. The run starts rather than being skipped.
    stallUn = false;
    requested.length = 0;
    await job().task.execute();
    expect(requested).toEqual([
      '/sdn.xml',
      '/cons.xml',
      '/eu.xml',
      '/uk.xml',
      '/un.xml',
      '/csl.json',
      ...[...DOCUMENT_BODIES.keys()].map((address) => {
        const { pathname, search } = new URL(address);
        return pathname + search;
      }),
      ...Object.keys(ARCHIVE).filter((path) => path.includes('history')),
      '/changes/632',
    ]);
    expect(await harness.service.sanctionsReadiness()).toMatchObject({
      ready: true,
      status: 'complete',
    });
    expect(await indexedDesignations()).toContain('un:UN-1');
  });

  it('records a run the time bound ended as exceeding it, naming the source it stopped in', async () => {
    const errors = vi.spyOn(logger, 'error');
    const controller = new AbortController();
    whenUnStalls = () => {
      const deadline = longRunSignal(0.5 / 3600);
      deadline.addEventListener('abort', () => controller.abort(deadline.reason), { once: true });
    };
    await scheduleSanctionsRefresh(() => controller.signal);

    await job().task.execute();

    const failure = errors.mock.calls.find(
      ([message]) => message === `Job '${SANCTIONS_REFRESH_JOB}' failed.`,
    )?.[1];
    expect(failure).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    const recorded = (await harness.service.sanctionsReadiness()).error;
    expect(recorded).toMatch(/^Sanctions harvest of un did not finish\. .*time bound/);
    expect(recorded).not.toMatch(/was aborted/);
    expect((failure as Error).message).toBe(recorded);
  });

  it('keeps a caller abort during a stalled transfer a cancellation, not a time bound', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);

    const error = await harness.service.syncSanctions('refresh', controller.signal).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as Error).message).not.toMatch(/time bound/);
  });
});

describe('scheduled refresh — the GLEIF leg', () => {
  const LEI = '213800AAAAAAAAAAAA11';
  const CONTENT_DATE = '2026-09-25T10:00:00Z';
  const STARTS = {
    IntraDay: '2026-09-25T02:00:00Z',
    LastDay: '2026-09-24T02:00:00Z',
    LastWeek: '2026-09-18T02:00:00Z',
    LastMonth: '2026-08-25T02:00:00Z',
  };
  const SEEDED_AS_OF = '2026-09-24T09:00:00.000Z';
  let gleif: GleifStandIn;

  beforeEach(async () => {
    stallUn = false;
    gleif = await startGleifStandIn();
    const deltas = deltaFiles(
      [
        {
          at: '2026-09-25T05:00:00Z',
          dataset: 'lei2',
          record: { lei: LEI, legalName: 'A RENAMED' },
        },
        {
          at: '2026-09-25T05:00:00Z',
          dataset: 'repex',
          record: {
            lei: LEI,
            category: 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT',
            reasons: ['NATURAL_PERSONS'],
          },
        },
      ],
      CONTENT_DATE,
      STARTS,
    );
    gleif.serve({
      lei2: { full: leiFile({ contentDate: CONTENT_DATE }, []), deltas: deltas.lei2 },
      rr: { full: rrFile({ contentDate: CONTENT_DATE }, []), deltas: deltas.rr },
      repex: { full: repexFile({ contentDate: CONTENT_DATE }, []), deltas: deltas.repex },
    });
    process.env.GLEIF_GOLDEN_COPY_BASE_URL = gleif.base;
    resetServerConfig();
  });

  afterEach(async () => {
    await gleif.close();
    delete process.env.GLEIF_GOLDEN_COPY_BASE_URL;
    delete process.env.SANCTIONS_REFRESH_SKIP_GLEIF;
  });

  /** Make the global GLEIF mirror a ready one last loaded at `checkpoint`. */
  async function seedGleif(checkpoint: Record<string, string>): Promise<void> {
    await harness.service.ingestLeiEntities([{ lei: LEI, legalName: 'A OLD', otherNames: [] }]);
    await harness.service.leiEntities.store.writeState({
      status: 'complete',
      completedAt: SEEDED_AS_OF,
      total: 1,
      checkpoint: JSON.stringify(checkpoint),
    });
  }

  const legalName = async () => (await harness.service.getLeiEntity(LEI))?.legalName;

  it('refreshes a warmed reader and its exception-count cache on both output surfaces', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    expect((await harness.service.leiReadiness()).exceptionCount).toBe(0);
    const before = await runToolContract(listSourcesTool, {});
    expect(before.isError).not.toBe(true);
    await scheduleSanctionsRefresh();
    await job().task.execute();
    expect(await legalName()).toBe('A RENAMED');
    const after = await runToolContract(listSourcesTool, {});
    expect(after.structuredContent).toMatchObject({
      sanctionsReady: true,
      leiAsOf: expect.not.stringMatching(SEEDED_AS_OF),
      sources: expect.arrayContaining([
        expect.objectContaining({ code: 'gleif', reportingExceptionCount: 1 }),
      ]),
    });
    const text = after.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(text).toContain('**Reporting exceptions:** 1');
    expect(text).toContain(String((after.structuredContent as { leiAsOf: string }).leiAsOf));
    expect(text).toContain(
      String((after.structuredContent as { sanctionsAsOf: string }).sanctionsAsOf),
    );
  });

  it('applies the delta window after the sanctions lists, in the same run', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    const order: string[] = [];
    const sync = harness.service.syncSanctions.bind(harness.service);
    vi.spyOn(harness.service, 'syncSanctions').mockImplementation(async (mode, runSignal) => {
      const result = await sync(mode, runSignal);
      order.push('sanctions');
      return result;
    });
    const ingest = harness.service.ingestLeiEntities.bind(harness.service);
    vi.spyOn(harness.service, 'ingestLeiEntities').mockImplementation(async (batch) => {
      order.push('gleif');
      await ingest(batch);
    });
    /** Instrument leg order directly; other GLEIF cases exercise the compiled child. */
    await scheduleSanctionsRefresh(undefined, async (signal, context) => {
      await refreshMirrors(harness.service, signal, { context, loadMissingExceptions: false });
    });

    await job().task.execute();

    expect(order).toEqual(['sanctions', 'gleif']);
    expect(await legalName()).toBe('A RENAMED');
    expect(await harness.service.gleifCheckpoint()).toEqual({
      lei2: CONTENT_DATE,
      rr: CONTENT_DATE,
      repex: CONTENT_DATE,
    });
    expect((await harness.service.leiReadiness()).completedAt).not.toBe(SEEDED_AS_OF);
    // Deltas only: no golden copy is ever read on the schedule.
    expect(gleif.requested.filter((path) => path.endsWith('-full.xml'))).toEqual([]);
  });

  it('bounds the GLEIF leg by the same run signal', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    const week = deltaFiles([], CONTENT_DATE, STARTS);
    const controller = new AbortController();
    gleif.serve(
      {
        lei2: { full: '', deltas: week.lei2 },
        rr: { full: '', deltas: week.rr },
        repex: { full: '', deltas: week.repex },
      },
      {
        '/files/lei2-LastDay.xml': (res) => {
          // The header and nothing more — then the transfer stalls, connection open.
          const body = week.lei2.LastDay;
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.write(body.slice(0, body.indexOf('<lei:LEIRecords>')));
          controller.abort(new DOMException('GLEIF transfer deadline.', 'TimeoutError'));
        },
      },
    );
    const errors = vi.spyOn(logger, 'error');
    await scheduleSanctionsRefresh(() => controller.signal);

    await job().task.execute();

    expect(controller.signal.aborted).toBe(true);
    expect(errors).toHaveBeenCalledWith(
      `Job '${SANCTIONS_REFRESH_JOB}' failed.`,
      expect.objectContaining({ code: JsonRpcErrorCode.Timeout }),
      expect.anything(),
    );
    expect((await harness.service.leiReadiness()).completedAt).toBe(SEEDED_AS_OF);
    expect(await harness.service.gleifCheckpoint()).toMatchObject({ lei2: STARTS.LastDay });
    // The sanctions half had already completed.
    expect(await harness.service.sanctionsReadiness()).toMatchObject({ ready: true });
  });

  it('skips the leg when SANCTIONS_REFRESH_SKIP_GLEIF=1', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    process.env.SANCTIONS_REFRESH_SKIP_GLEIF = '1';
    await scheduleSanctionsRefresh();

    await job().task.execute();

    expect(gleif.requested).toEqual([]);
    expect(await legalName()).toBe('A OLD');
    expect(await harness.service.sanctionsReadiness()).toMatchObject({ ready: true });
  });

  it('logs a gap that needs mirror init and attempts nothing in-process', async () => {
    await seedGleif({ lei2: '2026-08-01T00:00:00Z', rr: '2026-08-01T00:00:00Z' });
    const errors = vi.spyOn(logger, 'error');
    const warnings = vi.spyOn(logger, 'warning');
    await scheduleSanctionsRefresh();

    await job().task.execute();

    const logged = [...errors.mock.calls, ...warnings.mock.calls].map(([message]) => message);
    expect(logged.some((message) => String(message).includes('mirror init'))).toBe(true);
    expect(logged).not.toContain(`Job '${SANCTIONS_REFRESH_JOB}' failed.`);
    expect(gleif.requested.filter((path) => path.endsWith('-full.xml'))).toEqual([]);
    expect(await legalName()).toBe('A OLD');
    expect((await harness.service.leiReadiness()).completedAt).toBe(SEEDED_AS_OF);
  });

  it('still applies the GLEIF leg when a sanctions source fails, then reports the failure', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    process.env.UN_SC_URL = `${process.env.UN_SC_URL ?? ''}.missing`;
    resetServerConfig();
    const errors = vi.spyOn(logger, 'error');
    await scheduleSanctionsRefresh();

    await job().task.execute();

    expect(errors).toHaveBeenCalledWith(
      `Job '${SANCTIONS_REFRESH_JOB}' failed.`,
      expect.any(Error),
      expect.anything(),
    );
    expect(await legalName()).toBe('A RENAMED');
  });

  describe('and the OFAC removals between the lists and GLEIF', () => {
    const refresh = (signal = new AbortController().signal) =>
      refreshMirrors(harness.service, signal, {
        context: requestContextService.createRequestContext({ operation: 'test' }),
        loadMissingExceptions: false,
      });
    const refuseRemovals = async () =>
      (await harness.service.designations.raw()).exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON ofac_removal BEGIN SELECT RAISE(ABORT, 'the disk is full'); END",
      );

    beforeEach(() =>
      seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay }),
    );

    it('loads them after the lists and before GLEIF', async () => {
      const result = await refresh();
      expect(result.removals).toEqual({ filesRead: 1, filesUnread: 0, removals: 1 });
      expect(requested.indexOf('/changes/632')).toBeGreaterThan(requested.indexOf('/csl.json'));
      expect((await harness.service.getRemoval('39796'))?.removal.removalDate).toBe('2025-03-21');
      expect(await legalName()).toBe('A RENAMED');
    });

    it('leaves the lists and GLEIF current, and the run successful, when the archive is down', async () => {
      archiveDown = true;
      const warnings = vi.spyOn(logger, 'warning');
      const result = await refresh();
      expect(result.removals).toMatchObject({ filesRead: 0, stopped: 'archive_unavailable' });
      expect(warnings).toHaveBeenCalledWith(
        expect.stringContaining('not every change file could be read'),
        expect.anything(),
      );
      const { completedAt, lastRefresh, ready, sources } =
        await harness.service.sanctionsReadiness();
      expect({ ready, status: lastRefresh.status }).toEqual({ ready: true, status: 'complete' });
      expect(completedAt).toBeDefined();
      expect(sources.find(({ code }) => code === 'ofac_sdn')?.lastHarvestedAt).toBeDefined();
      expect(await harness.service.harvestStates(['ofac_sdn'])).toMatchObject([
        { standing: { status: 'current' } },
      ]);
      expect(await legalName()).toBe('A RENAMED');
    });

    it('fails the run when they cannot be stored, after GLEIF has run', async () => {
      await refuseRemovals();
      await expect(refresh()).rejects.toThrow('the disk is full');
      expect(await legalName()).toBe('A RENAMED');
      expect(await harness.service.sanctionsReadiness()).toMatchObject({
        ready: true,
        status: 'complete',
      });
    });

    it('names each part that failed when a list did as well', async () => {
      await refuseRemovals();
      process.env.UN_SC_URL = `${process.env.UN_SC_URL ?? ''}.missing`;
      resetServerConfig();
      await harness.service.close();
      resetScreeningService();
      initScreeningService();
      harness.service = getScreeningService();
      await expect(refresh()).rejects.toMatchObject({
        name: 'AggregateError',
        message: "The refresh failed for the sanctions lists and OFAC's removed entries.",
      });
      expect(await legalName()).toBe('A RENAMED');
    });

    it('ends the run when it is stopped there, without starting GLEIF', async () => {
      const controller = new AbortController();
      vi.spyOn(harness.service, 'unreadChangeFiles').mockImplementationOnce(async () => {
        controller.abort(new DOMException('Interrupted by SIGTERM.', 'AbortError'));
        return [632];
      });
      const stored = vi.spyOn(harness.service, 'ingestChangeFile');
      await expect(refresh(controller.signal)).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });
      expect(stored).not.toHaveBeenCalled();
      expect(gleif.requested).toEqual([]);
      expect(await legalName()).toBe('A OLD');
      expect((await refresh()).removals).toMatchObject({ filesRead: 1 });
    });
  });

  it('builds the missing GLEIF name indexes by hand while a list is down, and never on the schedule', async () => {
    await seedGleif({ lei2: STARTS.LastDay, rr: STARTS.LastDay, repex: STARTS.LastDay });
    process.env.UN_SC_URL = `${process.env.UN_SC_URL ?? ''}.missing`;
    resetServerConfig();
    const { service } = harness;
    (await service.leiEntities.raw()).exec(`DROP INDEX IF EXISTS ${LEI_NAME_NORMALIZED_INDEX}`);
    const refresh = (loadMissingExceptions: boolean) =>
      refreshMirrors(service, longRunSignal(1), {
        context: requestContextService.createRequestContext({ operation: 'test' }),
        loadMissingExceptions,
      });

    await expect(refresh(false)).rejects.toThrow(/\bun\b/);
    expect(await service.leiExactNamesIndexed()).toBe(false);
    await expect(refresh(true)).rejects.toThrow(/\bun\b/);
    expect(await service.leiExactNamesIndexed()).toBe(true);
  });
});
