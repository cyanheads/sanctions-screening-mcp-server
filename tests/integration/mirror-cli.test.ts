/**
 * @fileoverview The `mirror` commands as a terminal user meets them: where the mirror
 * goes when no path is set, what each command prints and exits with, and what it leaves
 * alone. `refresh` over a populated GLEIF mirror is covered in `mirror-refresh.test.ts`.
 * @module tests/integration/mirror-cli.test
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';
import { DOCUMENT_BODIES } from '../services/_documents/all.js';
import {
  type GleifStandIn,
  leiFile,
  repexFile,
  rrFile,
  startGleifStandIn,
} from '../services/_gleif-publication.js';
import {
  LIST_BODIES,
  runMirror,
  sourceEnv,
  startMirror,
  withMirror as withMirrorAt,
} from './_mirror-command.js';

const LEI = '213800AAAAAAAAAAAA11';
const GOLDEN_DATE = '2026-09-25T08:00:00Z';
/** The default path below a home directory. */
const UNDER_HOME = join('.local', 'share', 'sanctions-screening-mcp-server', 'sanctions.db');

let cwd: string;
let mirrorPath: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mirror-cli-')));
  mirrorPath = join(cwd, 'mirror', 'sanctions.db');
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const withMirror = <T>(use: Parameters<typeof withMirrorAt<T>>[1]): Promise<T> =>
  withMirrorAt(mirrorPath, use);

const storedRecords = () =>
  withMirror(async (service) =>
    (await service.sourceCounts()).reduce((total, { recordCount }) => total + recordCount, 0),
  );

describe('mirror — usage', () => {
  it.each([
    ['no action', []],
    ['an unknown action', ['rebuild']],
    ['an inherited property name', ['constructor']],
    ['an extra argument', ['verify', 'now']],
  ])('prints the usage and exits 2 on %s, touching nothing', async (_label, args) => {
    const run = await runMirror(args, { cwd });
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      'Usage: sanctions-screening-mcp-server mirror <init|refresh|verify|seed>',
    );
    expect(run.stdout).toBe('');
    expect(existsSync(join(cwd, UNDER_HOME))).toBe(false);
    expect(existsSync(join(cwd, 'logs'))).toBe(false);
  });
});

describe('mirror — where the mirror goes', () => {
  it.each([
    ['XDG_DATA_HOME', 'data', join('data', 'sanctions-screening-mcp-server', 'sanctions.db')],
    ['the home directory when XDG_DATA_HOME is unset', undefined, UNDER_HOME],
    ['the home directory when XDG_DATA_HOME is empty', '', UNDER_HOME],
  ])('puts it under %s', async (_label, xdg, expected) => {
    const run = await runMirror(['seed'], {
      cwd,
      env: xdg === undefined ? {} : { XDG_DATA_HOME: xdg && join(cwd, xdg) },
    });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(`mirror path: ${join(cwd, expected)}\n`);
    expect(existsSync(join(cwd, expected))).toBe(true);
  });

  it('ignores a relative XDG_DATA_HOME and reads a blank path as unset', async () => {
    const run = await runMirror(['verify'], {
      cwd,
      env: { SANCTIONS_MIRROR_PATH: '', XDG_DATA_HOME: 'data' },
    });
    expect(run.stdout).toBe(`mirror path: ${join(cwd, UNDER_HOME)}\n`);
  });
});

describe('mirror verify', () => {
  it('exits 1 on a missing mirror without creating one', async () => {
    const run = await runMirror(['verify'], { cwd, env: { SANCTIONS_MIRROR_PATH: mirrorPath } });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`No mirror at ${mirrorPath}.`);
    expect(existsSync(join(cwd, 'mirror'))).toBe(false);
  });

  it('exits 1 on a mirror that was opened and never loaded', async () => {
    mkdirSync(join(cwd, 'mirror'));
    await storedRecords();
    const run = await runMirror(['verify'], { cwd, env: { SANCTIONS_MIRROR_PATH: mirrorPath } });
    expect(run.code).toBe(1);
    expect(run.stdout).toMatch(/completedAt: +never/);
    expect(run.stderr).toContain('No sanctions data has finished loading.');
  });

  it('reports what is loaded whatever the log level', async () => {
    const env = { MCP_LOG_LEVEL: 'error', SANCTIONS_MIRROR_PATH: mirrorPath };
    await runMirror(['seed'], { cwd, env });
    const run = await runMirror(['verify'], { cwd, env });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/ofac_sdn: +2 records, harvested not recorded/);
    expect(run.stdout).toMatch(/bis_el: +0 records/);
    expect(run.stdout).toMatch(/exactNames: +indexed/);
    expect(run.stdout).toMatch(/misspelledNames: +indexed/);
  });

  it('reports withheld removals beside the list count', async () => {
    const env = { MCP_LOG_LEVEL: 'error', SANCTIONS_MIRROR_PATH: mirrorPath };
    await runMirror(['seed'], { cwd, env });
    await withMirror(async (service) => {
      const state = await service.designations.store.readState();
      const startedAt = state.startedAt ?? null;
      const harvestedAt = '2026-12-25T00:00:00Z';
      const handle = await service.designations.raw();
      handle
        .prepare(
          `INSERT OR REPLACE INTO source_harvest
           (source, harvested_at, published_at, attempt_started_at, attempt_status, parser_stamp, withheld_stamp)
           VALUES ('ofac_sdn', ?, '2026-12-25', ?, 'harvested', NULL, ?)`,
        )
        .run(harvestedAt, startedAt, `12345:${harvestedAt}|${startedAt ?? ''}`);
    });
    const run = await runMirror(['verify'], { cwd, env });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toMatch(
      /ofac_sdn: +2 records, harvested 2026-12-25T00:00:00Z, published 2026-12-25, 12,345 withheld/,
    );
  });

  it('appends (local copy) beside harvested date when a list came from a local file (#159)', async () => {
    const env = { MCP_LOG_LEVEL: 'error', SANCTIONS_MIRROR_PATH: mirrorPath };
    await runMirror(['seed'], { cwd, env });
    await withMirror(async (service) => {
      const state = await service.designations.store.readState();
      const startedAt = state.startedAt ?? null;
      const harvestedAt = '2026-03-01T12:00:00.000Z';
      const mtimeMs = Date.parse(harvestedAt);
      const sha256 = 'a'.repeat(64);
      const handle = await service.designations.raw();
      handle
        .prepare(
          `INSERT OR REPLACE INTO source_harvest
           (source, harvested_at, published_at, attempt_started_at, attempt_status, parser_stamp, withheld_stamp, local_copy_stamp)
           VALUES ('ca', ?, NULL, ?, 'harvested', NULL, NULL, ?)`,
        )
        .run(harvestedAt, startedAt, `${mtimeMs}:${sha256}:${harvestedAt}|${startedAt ?? ''}`);
    });
    const run = await runMirror(['verify'], { cwd, env });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toMatch(
      /ca: +0 records, harvested 2026-03-01T12:00:00\.000Z \(local copy\)/,
    );
    expect(run.stdout).not.toMatch(/ofac_sdn:.*\(local copy\)/);
  });

  it.each([
    [
      [{ celex: '32026R2829', publishedOn: '2026-12-17' }],
      ', newer EU regulations: at least 1, the latest known one on 2026-12-17 (looked up 2026-12-31T04:02:00.000Z)',
    ],
    [[], ', newer EU regulations: none found (looked up 2026-12-31T04:02:00.000Z)'],
    [undefined, ', newer EU regulations not looked up yet'],
  ])('says which EU regulations are newer than the eu file: %j', async (found, says) => {
    const env = { MCP_LOG_LEVEL: 'error', SANCTIONS_MIRROR_PATH: mirrorPath };
    await runMirror(['seed'], { cwd, env });
    await withMirror((service) =>
      service.rebuildSearchIndexes([
        {
          source: 'eu',
          status: 'harvested',
          harvestedAt: '2026-12-31T04:01:00.000Z',
          publishedAt: '2026-12-16',
          ...(found
            ? { regulationCheck: { checkedAt: '2026-12-31T04:02:00.000Z', regulations: found } }
            : {}),
        },
      ]),
    );
    const run = await runMirror(['verify'], { cwd, env });
    expect(run.code, run.stderr).toBe(0);
    const eu = run.stdout.split('\n').find((line) => line.startsWith('  eu:'));
    expect(eu?.endsWith(`harvested 2026-12-31T04:01:00.000Z, published 2026-12-16${says}`)).toBe(
      true,
    );
    expect(run.stdout.split('newer EU regulations')).toHaveLength(2);
  });
});

describe('mirror seed', () => {
  it('refuses a mirror that holds real data and leaves it as it was', async () => {
    const checkpoint = { lei2: GOLDEN_DATE, repex: GOLDEN_DATE, rr: GOLDEN_DATE };
    mkdirSync(join(cwd, 'mirror'));
    await withMirror(async (service) => {
      await service.ingestDesignations([
        {
          id: 'un:REAL-1',
          source: 'un',
          sourceEntryId: 'REAL-1',
          entityType: 'person',
          primaryName: 'Hazel Crane',
          payload: {
            addresses: [],
            aliases: [],
            datesOfBirth: [],
            features: [],
            identifiers: [],
            nationalities: [],
          },
        },
      ]);
      await service.markSanctionsReady(1);
      await service.markLeiReady(0, checkpoint);
    });

    const run = await runMirror(['seed'], { cwd, env: { SANCTIONS_MIRROR_PATH: mirrorPath } });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('This mirror holds real data, so nothing was seeded.');
    expect(await storedRecords()).toBe(1);
    expect(await withMirror((service) => service.gleifCheckpoint())).toEqual(checkpoint);
  });

  it('refuses a mirror that holds only OFAC’s removals', async () => {
    mkdirSync(join(cwd, 'mirror'));
    await withMirror(async (service) => {
      await service.recordChangePublications(
        [631, 632].map((publicationId) => ({ publicationId, uploadedAt: '2025-03-21T10:00:00' })),
        '2025-03-21T12:00:00.000Z',
      );
      await service.ingestChangeFile({
        publicationId: 632,
        publishedDate: '2025-03-21',
        rejected: 0,
        removals: [],
        removedFromOneList: 0,
      });
    });
    const run = await runMirror(['seed'], { cwd, env: { SANCTIONS_MIRROR_PATH: mirrorPath } });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('This mirror holds real data, so nothing was seeded.');
  });

  it('seeds a seeded mirror again', async () => {
    const env = { SANCTIONS_MIRROR_PATH: mirrorPath };
    expect((await runMirror(['seed'], { cwd, env })).code).toBe(0);
    const again = await runMirror(['seed'], { cwd, env });
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain('none of them real sanctions data');
    expect(await storedRecords()).toBe(10);
  });
});

describe('mirror init', () => {
  let standIn: GleifStandIn;

  beforeEach(async () => {
    standIn = await startGleifStandIn();
    const header = { contentDate: GOLDEN_DATE };
    standIn.serve(
      {
        lei2: { full: leiFile(header, [{ lei: LEI, legalName: 'A HOLDINGS' }]), deltas: {} },
        rr: { full: rrFile(header, []), deltas: {} },
        repex: { full: repexFile(header, []), deltas: {} },
      },
      LIST_BODIES,
    );
  });

  afterEach(() => standIn.close());

  const env = () => ({ ...sourceEnv(standIn.base), SANCTIONS_MIRROR_PATH: mirrorPath });

  it('loads every list and the GLEIF golden copies', async () => {
    const run = await runMirror(['init'], { cwd, env: env() });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(
      'Sanctions lists loaded: 26 records applied, 0 removed, 26 stored.',
    );
    expect(run.stdout).toContain(
      'GLEIF loaded: 1 entities, 0 relationships, 0 reporting exceptions.',
    );
    await withMirror(async (service) => {
      expect(await service.sanctionsReady()).toBe(true);
      expect(await service.leiExactNamesIndexed()).toBe(true);
      expect((await service.getLeiEntitiesBatch([LEI])).map((e) => e.legalName)).toEqual([
        'A HOLDINGS',
      ]);
    });
  });

  it('loads the lists alone with SANCTIONS_INIT_SKIP_GLEIF=1', async () => {
    const run = await runMirror(['init'], {
      cwd,
      env: { ...env(), SANCTIONS_INIT_SKIP_GLEIF: '1' },
    });
    expect(run.code, run.stderr).toBe(0);
    expect(standIn.requested.filter((path) => path.includes('golden-copies'))).toEqual([]);
    expect(await withMirror((service) => service.sanctionsReady())).toBe(true);
  });

  it('loads GLEIF past a failed list, names it, exits 1, and a refresh completes the mirror', async () => {
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    const header = { contentDate: GOLDEN_DATE };
    const window = { deltaStart: '2026-09-18T02:00:00Z', contentDate: GOLDEN_DATE };
    const files = {
      lei2: {
        full: leiFile(header, [{ lei: LEI, legalName: 'A HOLDINGS' }]),
        deltas: { LastWeek: leiFile(window, []) },
      },
      rr: { full: rrFile(header, []), deltas: { LastWeek: rrFile(window, []) } },
      repex: { full: repexFile(header, []), deltas: { LastWeek: repexFile(window, []) } },
    };
    standIn.serve(files, others);
    const run = await runMirror(['init'], { cwd, env: env() });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/^mirror init failed: .*\bun\b/m);
    expect(run.stdout).toContain('GLEIF loaded: 1 entities');
    expect(await withMirror((service) => service.sanctionsReady())).toBe(false);
    expect(await withMirror((service) => service.leiReady())).toBe(true);

    standIn.serve(files, LIST_BODIES);
    const refresh = await runMirror(['refresh'], { cwd, env: env() });
    expect(refresh.code, refresh.stderr).toBe(0);
    expect(await withMirror((service) => service.sanctionsReady())).toBe(true);
  });

  it('loads the removals after the lists, with GLEIF skipped too, and verify reports them', async () => {
    const run = await runMirror(['init'], {
      cwd,
      env: { ...env(), SANCTIONS_INIT_SKIP_GLEIF: '1' },
    });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries in 1 change files.\n');
    expect(run.stderr).not.toContain('Not every OFAC change file was read');
    expect(standIn.requested.indexOf('/changes/history/2023')).toBeGreaterThan(
      standIn.requested.indexOf('/csl.json'),
    );
    const verify = await runMirror(['verify'], { cwd, env: env() });
    expect(verify.stdout).toMatch(
      /ofacRemovals: +1 entries, 2025-03-21 to 2025-03-21, checked \d{4}-\d{2}-\d{2}T[\d:.]+Z, 0 files unread\n/,
    );
  });

  it('exits 0 with the lists and GLEIF current when the change archive cannot be read, and says so', async () => {
    const lists = Object.fromEntries(
      Object.entries(LIST_BODIES).filter(([path]) => !path.startsWith('/changes')),
    );
    const header = { contentDate: GOLDEN_DATE };
    standIn.serve(
      {
        lei2: { full: leiFile(header, [{ lei: LEI, legalName: 'A HOLDINGS' }]), deltas: {} },
        rr: { full: rrFile(header, []), deltas: {} },
        repex: { full: repexFile(header, []), deltas: {} },
      },
      lists,
    );
    const run = await runMirror(['init'], { cwd, env: env() });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toMatch(/^Not every OFAC change file was read, so .*404/m);
    expect(run.stdout).toContain('GLEIF loaded: 1 entities');
    expect(await withMirror((service) => service.removalCoverage())).toEqual({
      status: 'not_loaded',
    });
    const verify = await runMirror(['verify'], { cwd, env: env() });
    expect(verify.stdout).toMatch(/ofacRemovals: +not loaded\n/);
  });

  it('loads the removals when a list failed, and still exits 1 for the list', async () => {
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve({}, others);
    const run = await runMirror(['init'], {
      cwd,
      env: { ...env(), SANCTIONS_INIT_SKIP_GLEIF: '1' },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('25–30 minutes');
    expect(run.stdout).toContain('OFAC removals loaded: 1 removed entries');
  });

  it('prints a thrown removals storage error immediately, still loads GLEIF, and exits 1', async () => {
    mkdirSync(join(cwd, 'mirror'));
    await withMirror(async (service) => {
      await service.sourceCounts();
      (await service.designations.raw()).exec(
        "CREATE TRIGGER refuse_removals BEFORE INSERT ON ofac_removal BEGIN SELECT RAISE(ABORT, 'disk full removals'); END",
      );
    });
    const run = await runMirror(['init'], { cwd, env: env() });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('OFAC removals failed: disk full removals');
    expect(run.stdout).toContain('GLEIF loaded: 1 entities');
    expect(run.stderr).toMatch(/^mirror init failed: .*disk full removals/m);
    expect(await withMirror((service) => service.sanctionsReady())).toBe(true);
    expect(await withMirror((service) => service.leiReady())).toBe(true);
  });

  it('preserves earlier sanctions and removals failures in AggregateError when GLEIF fails afterwards', async () => {
    mkdirSync(join(cwd, 'mirror'));
    await withMirror(async (service) => {
      await service.sourceCounts();
      (await service.designations.raw()).exec(
        "CREATE TRIGGER refuse_removals BEFORE INSERT ON ofac_removal BEGIN SELECT RAISE(ABORT, 'disk full removals'); END",
      );
    });
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve({}, others);
    const run = await runMirror(['init'], { cwd, env: env() });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Not every list loaded:');
    expect(run.stderr).toContain('OFAC removals failed: disk full removals');
    const finalError = run.stderr.slice(run.stderr.indexOf('mirror init failed:'));
    expect(finalError).toMatch(/\bun\b/);
    expect(finalError).toContain('disk full removals');
    expect(finalError).toMatch(/404/);
  });

  it('exits 1 on a failed list when GLEIF is skipped', async () => {
    const { '/un.xml': _un, ...others } = LIST_BODIES;
    standIn.serve({}, others);
    const run = await runMirror(['init'], {
      cwd,
      env: { ...env(), SANCTIONS_INIT_SKIP_GLEIF: '1' },
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/^mirror init failed: .*\bun\b/m);
  });

  it('stops on SIGTERM and exits 1', async () => {
    const { promise: stalled, resolve: requested } = Promise.withResolvers<void>();
    standIn.serve({}, { ...LIST_BODIES, '/sdn.xml': () => requested() });
    const { child, done } = startMirror(['init'], { cwd, env: env() });
    await stalled;
    child.kill('SIGTERM');
    const run = await done;
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('SIGTERM received, stopping.');
    expect(run.stderr).toMatch(/^mirror init failed: .*Interrupted by SIGTERM/m);
  });

  it('dates a file: copy by mtime, exits 1 on refresh when unchanged, and exits 0 once replaced (#159)', async () => {
    const copyPath = join(cwd, 'secret-ca-copy.xml');
    const oldTime = new Date('2026-03-01T12:00:00.000Z');
    writeFileSync(copyPath, DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caSanctions) as string, 'utf8');
    utimesSync(copyPath, oldTime, oldTime);
    const localEnv = {
      ...env(),
      CA_SANCTIONS_URL: pathToFileURL(copyPath).href,
      SANCTIONS_INIT_SKIP_GLEIF: '1',
      SANCTIONS_REFRESH_SKIP_GLEIF: '1',
    };

    // Seed initial local-copy harvest in-process so CLI runs focus on refresh exit codes.
    const savedEnv = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(localEnv)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    try {
      await withMirror((service) => service.syncSanctions('init', new AbortController().signal));
    } finally {
      for (const [k, v] of savedEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const before = await withMirror((service) => service.sanctionsFreshness());
    expect(before.sources.find((s) => s.code === 'ca')).toMatchObject({
      lastHarvestedAt: '2026-03-01T12:00:00.000Z',
      fromLocalCopy: true,
    });

    const staleRefresh = await runMirror(['refresh'], { cwd, env: localEnv });
    expect(staleRefresh.code).toBe(1);
    expect(staleRefresh.stderr).toContain('ca: the local copy has not changed');
    expect(staleRefresh.stderr).not.toContain('secret-ca-copy.xml');

    const newTime = new Date('2026-03-02T12:00:00.000Z');
    utimesSync(copyPath, newTime, newTime);
    const freshRefresh = await runMirror(['refresh'], { cwd, env: localEnv });
    expect(freshRefresh.code, freshRefresh.stderr).toBe(0);

    const after = await withMirror((service) => service.sanctionsFreshness());
    expect(after.sources.find((s) => s.code === 'ca')).toMatchObject({
      lastHarvestedAt: '2026-03-02T12:00:00.000Z',
      fromLocalCopy: true,
    });
  });
});
