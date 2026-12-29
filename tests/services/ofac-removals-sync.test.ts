/**
 * @fileoverview Loading OFAC's removals from its change archive, over a local
 * stand-in that lists and redirects as the archive does: what a first load and a
 * later refresh request, where a stopped run goes on, and what each kind of failure
 * leaves behind.
 * @module tests/services/ofac-removals-sync.test
 */

import type { ServerResponse } from 'node:http';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type RemovalsSyncOptions,
  syncOfacRemovals,
} from '@/services/screening/ofac-removals-sync.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import type { OfacChangeFile, OfacRemoval } from '@/services/screening/types.js';
import {
  type ChangeArchive,
  changeFileXml,
  PROGRAM_DROPPED,
  removedEntity,
  startChangeArchive,
  TORNADO_CASH,
} from './_change-files.js';
import { DAY_1, harvested, recordRun } from './_harvests.js';
import { freshService, type SeededService } from './_helpers.js';

const sleepMock = vi.hoisted(() => ({
  impl: undefined as
    | ((ms?: number, value?: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>)
    | undefined,
}));

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setTimeout: (ms?: number, value?: unknown, options?: { signal?: AbortSignal }) =>
      sleepMock.impl ? sleepMock.impl(ms, value, options) : actual.setTimeout(ms, value, options),
  };
});

const THIS_YEAR = new Date().getUTCFullYear();
const YEARS = Array.from({ length: THIS_YEAR - 2022 }, (_, at) => `history/${2023 + at}`);

let archive: ChangeArchive;
let seeded: SeededService;
let svc: ScreeningService;

beforeEach(async () => {
  archive = await startChangeArchive();
  process.env.OFAC_CHANGES_URL = archive.url;
  seeded = await freshService();
  svc = seeded.service;
});

afterEach(async () => {
  sleepMock.impl = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  await seeded.cleanup();
  await archive.close();
  delete process.env.OFAC_CHANGES_URL;
});

const load = (options: RemovalsSyncOptions = {}, signal = new AbortController().signal) =>
  syncOfacRemovals(svc, signal, { pauseMs: 0, retryDelayMs: 1, ...options });

/** Publish a file dated `date` that removes one invented entry named after its ID. */
function publish(id: number, date: string, uploadedAt = `${date}T10:00:00.5`): void {
  archive.files.set(id, {
    uploadedAt,
    body: changeFileXml(date, removedEntity({ id: String(9000 + id), name: `QUILLMARSH ${id}` })),
  });
}

/** Everything the removal tables hold, rowids aside. */
async function stored() {
  const handle = await svc.designations.raw();
  const all = (sql: string) => handle.prepare<Record<string, unknown>>(sql).all();
  return {
    removals: all('SELECT * FROM ofac_removal ORDER BY id'),
    names: all('SELECT * FROM ofac_removal_name ORDER BY designation_id, name'),
    identifiers: all('SELECT * FROM ofac_removal_identifier ORDER BY designation_id, value'),
  };
}

const storedIds = async () => (await stored()).removals.map((row) => row.source_entry_id);
const answer = (status: number) => (res: ServerResponse) => {
  res.writeHead(status).end();
};

describe('a first load', () => {
  it('lists every year since 2023, reads each file once newest first, and leaves the baseline out', async () => {
    publish(1, '2022-09-20', '2023-09-29T09:00:00');
    publish(3, '2022-09-26', '2023-09-29T09:10:00');
    publish(700, '2025-06-30');
    archive.files.set(632, {
      uploadedAt: '2025-03-21T10:00:00',
      body: changeFileXml('2025-03-21', TORNADO_CASH, PROGRAM_DROPPED),
    });

    expect(await load()).toEqual({ filesRead: 3, filesUnread: 0, removals: 3 });

    expect(archive.requested).toEqual([...YEARS, '700', '632', '3']);
    expect(await storedIds()).toEqual(['39796', '9003', '9700']);
    expect(await svc.removalCoverage()).toMatchObject({
      status: 'loaded',
      behind: false,
      coversFrom: '2022-09-26',
      coversThrough: '2025-06-30',
      filesListed: 3,
      filesUnread: 0,
    });
  });

  it('dates a removal from the file, not from the upload a year later', async () => {
    publish(3, '2022-09-26', '2023-09-29T09:10:00');
    await load();
    const { removals } = await stored();
    expect(removals).toMatchObject([{ removal_date: '2022-09-26', publication_id: 3 }]);
  });

  it('reads on from an archive address that ends in a slash', async () => {
    publish(3, '2022-09-26', '2023-09-29T09:10:00');
    await seeded.cleanup();
    process.env.OFAC_CHANGES_URL = `${archive.url}/`;
    seeded = await freshService();
    svc = seeded.service;
    expect(await load()).toMatchObject({ filesRead: 1 });
  });
});

describe('a later refresh', () => {
  it('lists from the year of the newest upload and reads only the new files', async () => {
    publish(3, '2022-09-26', '2023-09-29T09:10:00');
    publish(900, `${THIS_YEAR}-01-05`);
    await load();
    const before = await stored();
    archive.requested.length = 0;

    expect(await load()).toEqual({ filesRead: 0, filesUnread: 0, removals: 0 });
    expect(archive.requested).toEqual([`history/${THIS_YEAR}`]);
    expect(await stored()).toEqual(before);

    publish(901, `${THIS_YEAR}-01-06`);
    archive.requested.length = 0;
    expect(await load()).toEqual({ filesRead: 1, filesUnread: 0, removals: 1 });
    expect(archive.requested).toEqual([`history/${THIS_YEAR}`, '901']);
  });

  it('lists the year before as well while its upload is the newest', async () => {
    publish(890, `${THIS_YEAR - 1}-12-30`);
    await load();
    archive.requested.length = 0;
    await load();
    expect(archive.requested).toEqual([`history/${THIS_YEAR - 1}`, `history/${THIS_YEAR}`]);
  });

  it('touches neither the lists’ sync state nor their harvest records', async () => {
    await recordRun(svc, DAY_1, 'complete', harvested(DAY_1));
    const state = await svc.designations.store.readState();
    const freshness = await svc.sanctionsFreshness();
    publish(700, '2025-06-30');
    archive.files.set(701, { uploadedAt: '2025-07-01T10:00:00', body: answer(404) });
    await load();
    expect(await svc.designations.store.readState()).toEqual(state);
    expect(await svc.sanctionsFreshness()).toEqual(freshness);
  });
});

describe('a run that stops', () => {
  it('ends at its time limit and goes on with only the unread files', async () => {
    for (const id of [11, 12, 13, 14]) publish(id, `2024-01-${id}`);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28) });
    for (const file of archive.files.values()) {
      const { body } = file;
      file.body = (res) => {
        vi.setSystemTime(Date.now() + 60_000);
        res.end(body);
      };
    }

    expect(await load({ runLimitMs: 120_000 })).toEqual({
      filesRead: 2,
      filesUnread: 2,
      removals: 2,
      stopped: 'time_limit',
    });
    expect(await svc.removalCoverage()).toMatchObject({
      status: 'loaded',
      filesListed: 4,
      filesUnread: 2,
      coversFrom: '2024-01-13',
    });

    archive.requested.length = 0;
    expect(await load()).toEqual({ filesRead: 2, filesUnread: 0, removals: 2 });
    expect(archive.requested.filter((path) => !path.startsWith('history'))).toEqual(['12', '11']);
  });

  it('gives up after three failures in a row, and not after three with a success between', async () => {
    for (const id of [11, 12, 13, 14, 15, 16]) publish(id, `2024-01-${id}`);
    for (const id of [16, 15, 13])
      archive.files.set(id, { uploadedAt: '2024-01-20T00:00:00', body: answer(404) });
    expect(await load()).toMatchObject({ filesRead: 3, filesUnread: 3 });

    for (const id of [21, 22, 23])
      archive.files.set(id, { uploadedAt: '2024-02-20T00:00:00', body: answer(404) });
    publish(20, '2024-02-19');
    archive.requested.length = 0;
    const stopped = await load();
    expect(stopped).toMatchObject({ filesRead: 0, stopped: 'archive_unavailable' });
    expect(archive.requested.slice(-3)).toEqual(['23', '22', '21']);
  });

  it('is not held up for good by files the archive no longer serves', async () => {
    publish(20, '2024-02-19');
    publish(19, '2024-02-18');
    for (const id of [21, 22, 23])
      archive.files.set(id, { uploadedAt: '2024-02-20T00:00:00', body: answer(404) });
    expect(await load()).toMatchObject({ filesRead: 0, filesUnread: 5 });

    archive.requested.length = 0;
    expect(await load()).toMatchObject({ filesRead: 2, filesUnread: 3 });
    expect(archive.requested.filter((path) => !path.startsWith('history'))).toEqual([
      '20',
      '19',
      '23',
      '22',
      '21',
    ]);
  });

  it.each([
    [
      'cancelled',
      new DOMException('Interrupted by SIGTERM.', 'AbortError'),
      JsonRpcErrorCode.RequestCancelled,
      "The load of OFAC's removed entries was cancelled.",
    ],
    [
      'out of time',
      new DOMException('The run exceeded its 4-hour time bound and was stopped.', 'TimeoutError'),
      JsonRpcErrorCode.Timeout,
      "The load of OFAC's removed entries did not finish. The run exceeded its 4-hour time bound and was stopped.",
    ],
  ])(
    'fails at once when the run is %s, and stays resumable',
    async (_what, reason, code, message) => {
      for (const id of [11, 12, 13]) publish(id, `2024-01-${id}`);
      const controller = new AbortController();
      const whole = archive.files.get(12)?.body as string;
      archive.files.set(12, {
        uploadedAt: '2024-01-12T10:00:00',
        body: (res) => {
          res.write(whole.slice(0, 400));
          controller.abort(reason);
        },
      });

      await expect(load({}, controller.signal)).rejects.toMatchObject({ code, message });
      expect(archive.requested.at(-1)).toBe('12');
      expect(await storedIds()).toEqual(['9013']);

      archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: whole });
      archive.requested.length = 0;
      expect(await load()).toEqual({ filesRead: 2, filesUnread: 0, removals: 2 });
      expect(archive.requested.filter((path) => !path.startsWith('history'))).toEqual(['12', '11']);
    },
  );

  it('stops in the pause between two files', async () => {
    for (const id of [11, 12]) publish(id, `2024-01-${id}`);
    const controller = new AbortController();
    const running = load({ pauseMs: 60_000 }, controller.signal);
    await vi.waitFor(async () => expect(await svc.unreadChangeFiles()).toEqual([11]));
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('requests nothing when it was stopped before it began', async () => {
    await expect(load({}, AbortSignal.abort())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    expect(archive.requested).toEqual([]);
  });
});

describe('a file that cannot be read', () => {
  const complete = changeFileXml('2025-03-21', TORNADO_CASH, PROGRAM_DROPPED);

  it.each([
    ['is cut short', complete.slice(0, complete.indexOf('<entity id="44718"')), /truncated/],
    [
      'carries no date',
      complete.replace(/<datePublished>.*<\/datePublished>/, ''),
      /no publication date/,
    ],
    ['is not XML', 'Service temporarily unavailable', /root element/],
  ])(
    'stores nothing of one that %s, reads the rest, and tries it again',
    async (_what, body, why) => {
      const warnings = vi.spyOn(logger, 'warning');
      publish(631, '2025-03-20');
      archive.files.set(632, { uploadedAt: '2025-03-21T10:00:00', body });

      const result = await load();
      expect(result).toEqual({
        filesRead: 1,
        filesUnread: 1,
        removals: 1,
        problem: expect.stringMatching(why),
      });
      expect(await storedIds()).toEqual(['9631']);
      expect(await svc.unreadChangeFiles()).toEqual([632]);
      expect(warnings).toHaveBeenCalledWith(
        expect.stringContaining('OFAC removals'),
        expect.objectContaining({
          extra: expect.objectContaining({
            failures: [{ publicationId: 632, reason: expect.stringMatching(why) }],
          }),
        }),
      );

      archive.files.set(632, { uploadedAt: '2025-03-21T10:00:00', body: complete });
      expect(await load()).toEqual({ filesRead: 1, filesUnread: 0, removals: 1 });
      expect(await storedIds()).toEqual(['39796', '9631']);
    },
  );

  it('is asked for again within the run when the archive falters', async () => {
    let asked = 0;
    archive.files.set(632, {
      uploadedAt: '2025-03-21T10:00:00',
      body: (res) => {
        asked += 1;
        if (asked === 1) res.writeHead(503).end();
        else if (asked === 2) res.end(complete.slice(0, 900));
        else res.end(complete);
      },
    });
    expect(await load()).toEqual({ filesRead: 1, filesUnread: 0, removals: 1 });
    expect(asked).toBe(3);
  });

  it('is given up when its transfer stalls past the request limit', async () => {
    archive.files.set(632, {
      uploadedAt: '2025-03-21T10:00:00',
      body: (res) => {
        res.write(complete.slice(0, 900));
      },
    });
    expect(await load({ requestTimeoutMs: 40 })).toMatchObject({
      filesRead: 0,
      filesUnread: 1,
      problem: expect.stringMatching(/timed out/),
    });
  });
});

describe('a history that cannot be read', () => {
  it.each([
    ['is refused', answer(403), /403|denied|forbidden/i],
    ['is not JSON', (res: ServerResponse) => res.end('<html></html>'), /JSON/i],
    [
      'is another listing',
      (res: ServerResponse) => res.end('[{"id":700}]'),
      /something other than its listing/,
    ],
    ['lists nothing', (res: ServerResponse) => res.end('[]'), /lists nothing since 2023/],
  ])('fails nothing and reads as not loaded when it %s', async (_what, history, why) => {
    archive.history = history as (res: ServerResponse) => void;
    publish(700, '2025-06-30');
    expect(await load()).toEqual({
      filesRead: 0,
      filesUnread: 0,
      removals: 0,
      stopped: 'archive_unavailable',
      problem: expect.stringMatching(why),
    });
    expect(await svc.removalCoverage()).toEqual({ status: 'not_loaded' });
  });

  it('leaves the last check standing, so a list harvested since reads as ahead of it', async () => {
    publish(700, '2025-06-30');
    await load();
    const before = await svc.removalCoverage();
    expect(before).toMatchObject({ behind: false });

    const later = new Date(Date.now() + 60_000).toISOString();
    await recordRun(
      svc,
      { start: later, end: later },
      'complete',
      harvested({ start: later, end: later }),
    );
    archive.history = answer(404);
    await load();
    expect(await svc.removalCoverage()).toEqual({ ...before, behind: true });
  });
});

describe('a mirror that cannot store what was read', () => {
  it('fails the run, and keeps nothing of the file', async () => {
    publish(700, '2025-06-30');
    archive.files.set(701, {
      uploadedAt: '2025-07-01T10:00:00',
      body: changeFileXml(
        '2025-07-01',
        removedEntity({ id: '9701', name: 'QUILLMARSH 701' }),
        removedEntity({ id: '666', name: 'QUILLMARSH UNSTORED' }),
      ),
    });
    await svc.sourceCounts();
    const handle = await svc.designations.raw();
    handle.exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON ofac_removal WHEN new.source_entry_id = '666' BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
    );

    await expect(load()).rejects.toThrow('the disk is full');
    expect(await stored()).toEqual({ removals: [], names: [], identifiers: [] });
    expect(await svc.unreadChangeFiles()).toEqual([701, 700]);

    handle.exec('DROP TRIGGER refuse');
    expect(await load()).toMatchObject({ filesRead: 2, filesUnread: 0 });
  });
});

describe('an entry removed twice', () => {
  const file = (
    publicationId: number,
    publishedDate: string,
    removal: Partial<OfacRemoval>,
  ): OfacChangeFile => ({
    publicationId,
    publishedDate,
    rejected: 0,
    removedFromOneList: 0,
    removals: [
      {
        id: 'ofac_sdn:7',
        source: 'ofac_sdn',
        sourceEntryId: '7',
        entityType: 'organization',
        primaryName: 'QUILLMARSH',
        aliases: [],
        identifiers: [],
        removalDate: publishedDate,
        ...removal,
      },
    ],
  });
  const earlier = file(40, '2024-01-10', {
    aliases: [{ name: 'QUILLMARSH EARLIER', nameType: 'aka' }],
    identifiers: [{ type: 'Registration Number', value: 'EARLIER-1' }],
    program: 'OLD',
  });
  const later = file(50, '2024-06-10', {
    primaryName: 'QUILLMARSH LATER',
    identifiers: [{ type: 'Registration Number', value: 'LATER-1' }],
  });

  it.each([
    ['earlier first', [earlier, later]],
    ['later first', [later, earlier]],
    ['each twice', [later, earlier, earlier, later]],
  ])('keeps the later removal whole, read %s', async (_order, files) => {
    await svc.recordChangePublications(
      [40, 50].map((publicationId) => ({ publicationId, uploadedAt: '2024-07-01T00:00:00' })),
      '2024-07-01T00:00:00.000Z',
    );
    for (const one of files) await svc.ingestChangeFile(one);
    const { identifiers, names, removals } = await stored();
    expect(removals).toMatchObject([
      {
        removal_date: '2024-06-10',
        publication_id: 50,
        primary_name: 'QUILLMARSH LATER',
        program: null,
      },
    ]);
    expect(names.map((row) => row.name)).toEqual(['QUILLMARSH LATER']);
    expect(identifiers.map((row) => row.value)).toEqual(['LATER-1']);
    expect(await svc.unreadChangeFiles()).toEqual([]);
  });
});

describe('rate-limited archive (HTTP 429)', () => {
  const rateLimited = (retryAfter?: string) => (res: ServerResponse) => {
    res.writeHead(429, retryAfter === undefined ? {} : { 'retry-after': retryAfter }).end();
  };

  async function failedAtByPublication(): Promise<Map<number, string | null>> {
    const handle = await svc.designations.raw();
    const rows = handle
      .prepare<{ failed_at: string | null; publication_id: number }>(
        'SELECT publication_id, failed_at FROM ofac_change_file ORDER BY publication_id',
      )
      .all();
    return new Map(rows.map((row) => [row.publication_id, row.failed_at]));
  }

  function installFastSleep(): { ms: number; hasSignal: boolean }[] {
    const waits: { ms: number; hasSignal: boolean }[] = [];
    sleepMock.impl = async (ms = 0, _value, options) => {
      options?.signal?.throwIfAborted();
      waits.push({ ms, hasSignal: Boolean(options?.signal) });
      vi.setSystemTime(Date.now() + ms);
    };
    return waits;
  }

  it('waits Retry-After delta-seconds, logs at info, retries without double-retrying, resets on progress, and never marks failed_at', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    const infoLogs = vi.spyOn(logger, 'info');

    for (const id of [11, 12, 13, 14]) publish(id, `2024-01-${id}`);
    const body13 = archive.files.get(13)?.body as string;
    const body11 = archive.files.get(11)?.body as string;
    let hits13 = 0;
    let hits11 = 0;
    archive.files.set(13, {
      uploadedAt: '2024-01-13T10:00:00',
      body: (res) => {
        hits13 += 1;
        if (hits13 <= 2) rateLimited('300')(res);
        else res.writeHead(200, { 'content-type': 'text/xml' }).end(body13);
      },
    });
    archive.files.set(11, {
      uploadedAt: '2024-01-11T10:00:00',
      body: (res) => {
        hits11 += 1;
        if (hits11 <= 2) rateLimited('300')(res);
        else res.writeHead(200, { 'content-type': 'text/xml' }).end(body11);
      },
    });

    expect(await load()).toEqual({ filesRead: 4, filesUnread: 0, removals: 4 });
    expect(hits13).toBe(3);
    expect(hits11).toBe(3);
    expect(waits).toEqual([
      { ms: 300_000, hasSignal: true },
      { ms: 300_000, hasSignal: true },
      { ms: 300_000, hasSignal: true },
      { ms: 300_000, hasSignal: true },
    ]);
    expect(infoLogs).toHaveBeenCalledWith(
      expect.stringContaining('300s'),
      expect.objectContaining({
        extra: expect.objectContaining({
          publicationId: 13,
          retryAfterSeconds: 300,
          waitMs: 300_000,
          url: `${archive.url}/13`,
        }),
      }),
    );
    expect(await failedAtByPublication()).toEqual(
      new Map([
        [11, null],
        [12, null],
        [13, null],
        [14, null],
      ]),
    );
  });

  it('waits Retry-After HTTP-date (both future and past dates) and retries cleanly', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    for (const id of [11, 12]) publish(id, `2024-01-${id}`);
    const body12 = archive.files.get(12)?.body as string;
    const body11 = archive.files.get(11)?.body as string;
    let hits12 = 0;
    let hits11 = 0;
    archive.files.set(12, {
      uploadedAt: '2024-01-12T10:00:00',
      body: (res) => {
        hits12 += 1;
        if (hits12 === 1) rateLimited(new Date(Date.now() + 300_000).toUTCString())(res);
        else res.writeHead(200, { 'content-type': 'text/xml' }).end(body12);
      },
    });
    archive.files.set(11, {
      uploadedAt: '2024-01-11T10:00:00',
      body: (res) => {
        hits11 += 1;
        if (hits11 === 1) rateLimited(new Date(Date.now() - 60_000).toUTCString())(res);
        else res.writeHead(200, { 'content-type': 'text/xml' }).end(body11);
      },
    });

    expect(await load()).toEqual({ filesRead: 2, filesUnread: 0, removals: 2 });
    expect(waits.map((w) => w.ms)).toEqual([300_000, 0]);
    expect(await failedAtByPublication()).toEqual(
      new Map([
        [11, null],
        [12, null],
      ]),
    );
  });

  it('stops with time_limit without sleeping or marking failed_at when wait exceeds remaining runLimitMs, preserving queue order', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    for (const id of [11, 12, 13]) publish(id, `2024-01-${id}`);
    const body13 = archive.files.get(13)?.body as string;
    const body12 = archive.files.get(12)?.body as string;
    archive.files.set(13, {
      uploadedAt: '2024-01-13T10:00:00',
      body: (res) => {
        vi.setSystemTime(Date.now() + 250_000);
        res.writeHead(200, { 'content-type': 'text/xml' }).end(body13);
      },
    });
    archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited('300') });

    expect(await load({ runLimitMs: 500_000 })).toEqual({
      filesRead: 1,
      filesUnread: 2,
      removals: 1,
      stopped: 'time_limit',
    });
    expect(waits).toEqual([]);
    expect(await failedAtByPublication()).toEqual(
      new Map([
        [11, null],
        [12, null],
        [13, null],
      ]),
    );

    archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: body12 });
    archive.requested.length = 0;
    expect(await load()).toEqual({ filesRead: 2, filesUnread: 0, removals: 2 });
    expect(archive.requested.filter((path) => !path.startsWith('history'))).toEqual(['12', '11']);
  });

  it('stops with time_limit without sleeping when wait equals remaining runLimitMs', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    publish(12, '2024-01-12');
    archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited('300') });

    expect(await load({ runLimitMs: 300_000 })).toEqual({
      filesRead: 0,
      filesUnread: 1,
      removals: 0,
      stopped: 'time_limit',
    });
    expect(waits).toEqual([]);
    expect(await failedAtByPublication()).toEqual(new Map([[12, null]]));
  });

  it.each([
    [
      'cancelled',
      new DOMException('Interrupted by SIGTERM.', 'AbortError'),
      JsonRpcErrorCode.RequestCancelled,
      "The load of OFAC's removed entries was cancelled.",
    ],
    [
      'out of time',
      new DOMException('The run exceeded its 4-hour time bound and was stopped.', 'TimeoutError'),
      JsonRpcErrorCode.Timeout,
      "The load of OFAC's removed entries did not finish. The run exceeded its 4-hour time bound and was stopped.",
    ],
  ])(
    'wakes immediately during a real Retry-After sleep when %s, keeps stored files, and leaves failed_at null',
    async (_what, reason, code, message) => {
      for (const id of [11, 12, 13]) publish(id, `2024-01-${id}`);
      const body12 = archive.files.get(12)?.body as string;
      const controller = new AbortController();
      archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited('300') });
      const infoOrig = logger.info.bind(logger);
      vi.spyOn(logger, 'info').mockImplementation((msg, ctx) => {
        infoOrig(msg, ctx);
        if (msg.includes('429')) setImmediate(() => controller.abort(reason));
      });

      await expect(load({}, controller.signal)).rejects.toMatchObject({ code, message });
      expect(await storedIds()).toEqual(['9013']);
      expect(await failedAtByPublication()).toEqual(
        new Map([
          [11, null],
          [12, null],
          [13, null],
        ]),
      );

      archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: body12 });
      archive.requested.length = 0;
      expect(await load()).toEqual({ filesRead: 2, filesUnread: 0, removals: 2 });
      expect(archive.requested.filter((path) => !path.startsWith('history'))).toEqual(['12', '11']);
    },
  );

  it('caps consecutive 429 waits on Retry-After: 0 and stops with archive_unavailable without marking failed_at', async () => {
    for (const id of [11, 12]) publish(id, `2024-01-${id}`);
    archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited('0') });

    const result = await load();
    expect(result).toEqual({
      filesRead: 0,
      filesUnread: 2,
      removals: 0,
      stopped: 'archive_unavailable',
      problem: expect.stringMatching(/429/),
    });
    expect(archive.requested.filter((path) => path === '12')).toHaveLength(4);
    expect(archive.requested).not.toContain('11');
    expect(await failedAtByPublication()).toEqual(
      new Map([
        [11, null],
        [12, null],
      ]),
    );
  });

  it('handles short Retry-After (<= 30s) in one layer without withRetry double-retrying', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    for (const id of [11, 12]) publish(id, `2024-01-${id}`);
    archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited('5') });

    const result = await load();
    expect(result).toEqual({
      filesRead: 0,
      filesUnread: 2,
      removals: 0,
      stopped: 'archive_unavailable',
      problem: expect.stringMatching(/429/),
    });
    expect(archive.requested.filter((path) => path === '12')).toHaveLength(4);
    expect(waits.map((w) => w.ms)).toEqual([5_000, 5_000, 5_000]);
    expect(await failedAtByPublication()).toEqual(
      new Map([
        [11, null],
        [12, null],
      ]),
    );
  });

  it.each([
    ['absent', undefined],
    ['unparseable', 'soon'],
  ])(
    'keeps withRetry backoff and marks failed_at when 429 has %s Retry-After',
    async (_label, retryAfter) => {
      for (const id of [11, 12]) publish(id, `2024-01-${id}`);
      archive.files.set(12, { uploadedAt: '2024-01-12T10:00:00', body: rateLimited(retryAfter) });

      const result = await load();
      expect(result).toEqual({
        filesRead: 1,
        filesUnread: 1,
        removals: 1,
        problem: expect.stringMatching(/429/),
      });
      expect(archive.requested.filter((path) => path === '12')).toHaveLength(4);
      const failedAt = await failedAtByPublication();
      expect(failedAt.get(12)).not.toBeNull();
      expect(failedAt.get(11)).toBeNull();
    },
  );

  it('recovers after two non-429 failures when the third file hits 429 and succeeds after waiting', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    for (const id of [11, 12, 13, 14]) publish(id, `2024-01-${id}`);
    const body12 = archive.files.get(12)?.body as string;
    let hits12 = 0;
    archive.files.set(14, { uploadedAt: '2024-01-14T10:00:00', body: answer(404) });
    archive.files.set(13, { uploadedAt: '2024-01-13T10:00:00', body: answer(404) });
    archive.files.set(12, {
      uploadedAt: '2024-01-12T10:00:00',
      body: (res) => {
        hits12 += 1;
        if (hits12 === 1) rateLimited('300')(res);
        else res.writeHead(200, { 'content-type': 'text/xml' }).end(body12);
      },
    });
    archive.files.set(11, { uploadedAt: '2024-01-11T10:00:00', body: answer(404) });

    const result = await load();
    expect(result).toEqual({
      filesRead: 1,
      filesUnread: 3,
      removals: 1,
      problem: expect.stringMatching(/404/),
    });
    expect(waits.map((w) => w.ms)).toEqual([300_000]);
    const failedAt = await failedAtByPublication();
    expect(failedAt.get(14)).not.toBeNull();
    expect(failedAt.get(13)).not.toBeNull();
    expect(failedAt.get(12)).toBeNull();
    expect(failedAt.get(11)).not.toBeNull();
  });

  it('uses the same bounded Retry-After wait when listing archive history', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    publish(700, '2025-06-30');
    let historyHits = 0;
    archive.history = (res) => {
      historyHits += 1;
      if (historyHits === 1) {
        rateLimited('300')(res);
        return;
      }
      archive.history = undefined;
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify([{ publicationID: 700, datePublished: '2025-06-30T10:00:00' }]));
    };

    expect(await load()).toEqual({ filesRead: 1, filesUnread: 0, removals: 1 });
    expect(waits.map((w) => w.ms)).toEqual([300_000]);
  });

  it('stops with time_limit when listing history gets a Retry-After exceeding runLimitMs', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(THIS_YEAR, 11, 28, 12, 0, 0) });
    const waits = installFastSleep();
    publish(700, '2025-06-30');
    archive.history = rateLimited('300');

    expect(await load({ runLimitMs: 100_000 })).toEqual({
      filesRead: 0,
      filesUnread: 0,
      removals: 0,
      stopped: 'time_limit',
    });
    expect(waits).toEqual([]);
  });

  it('caps consecutive 429s when listing archive history and stops with archive_unavailable', async () => {
    const infoLogs = vi.spyOn(logger, 'info');
    publish(700, '2025-06-30');
    archive.history = rateLimited('0');

    expect(await load()).toEqual({
      filesRead: 0,
      filesUnread: 0,
      removals: 0,
      stopped: 'archive_unavailable',
      problem: expect.stringMatching(/429/),
    });
    expect(archive.requested.filter((path) => path === 'history/2023')).toHaveLength(4);
    expect(
      infoLogs.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('429')),
    ).toHaveLength(3);
  });
});
