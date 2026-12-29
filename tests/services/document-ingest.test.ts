/**
 * @fileoverview What the lists published as one small document share: the harvest
 * that checks a whole document before it yields an entry, the keys made for
 * entries whose publisher gives them none, and the download itself, over a real
 * local HTTP server.
 * @module tests/services/document-ingest.test
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDocumentIngester,
  contentSuffix,
  type DocumentSourceSpec,
  entryKey,
  fetchDocument,
  fetchDocumentContent,
  type ListDocument,
} from '@/services/screening/document-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';

const entry = (sourceEntryId: string): NormalizedDesignation => ({
  id: `ca:${sourceEntryId}`,
  source: 'ca',
  sourceEntryId,
  entityType: 'organization',
  primaryName: `Fictional ${sourceEntryId}`,
  payload: {
    addresses: [],
    aliases: [],
    datesOfBirth: [],
    features: [],
    identifiers: [],
    nationalities: [],
  },
});

const listDocument = (over: Partial<ListDocument> = {}): ListDocument => ({
  designations: [entry('a'), entry('b')],
  rejected: { missingIdentifier: 0, unusableName: 0 },
  ...over,
});

const ingesterOf = (read: DocumentSourceSpec['read']) =>
  buildDocumentIngester({ source: 'ca', url: () => 'https://offline.test/list', read });

/** The IDs a harvest yielded, and the error that ended it. */
async function harvest(read: DocumentSourceSpec['read'], signal = new AbortController().signal) {
  const ingester = ingesterOf(read);
  const ids: string[] = [];
  let error: unknown;
  try {
    for await (const { id } of ingester.harvest(signal)) ids.push(id);
  } catch (err) {
    error = err;
  }
  return { error, ids, report: ingester.report() };
}

describe('buildDocumentIngester', () => {
  it('yields every entry and reports the document it read', async () => {
    const read = async () =>
      listDocument({
        publishedAt: '2026-11-27',
        designations: Array.from({ length: 99 }, (_, i) => entry(String(i))),
        rejected: { missingIdentifier: 1, unusableName: 0 },
      });
    const { error, ids, report } = await harvest(read);
    expect(error).toBeUndefined();
    expect(ids).toHaveLength(99);
    expect(ids[0]).toBe('ca:0');
    expect(report).toEqual({
      source: 'ca',
      accepted: 99,
      publishedAt: '2026-11-27',
      rejected: { missingIdentifier: 1, unusableName: 0 },
    });
  });

  it('reports no date for a document that carries none', async () => {
    const { report } = await harvest(async () => listDocument());
    expect(report).toEqual({
      source: 'ca',
      accepted: 2,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it.each<[string, Partial<ListDocument>, RegExp]>([
    ['holds no entry', { designations: [] }, /ca: the document holds no entry/],
    [
      'gives two entries one ID',
      { designations: [entry('a'), entry('b'), entry('a')] },
      /ca: two entries share the ID ca:a/,
    ],
    [
      'loses more than one record in a hundred',
      {
        designations: Array.from({ length: 98 }, (_, i) => entry(String(i))),
        rejected: { missingIdentifier: 1, unusableName: 1 },
      },
      /ca: 2 of 100 records have no key or no name/,
    ],
  ])('fails before it yields anything when the document %s', async (_case, over, message) => {
    const { error, ids, report } = await harvest(async () => listDocument(over));
    expect(ids).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'ca', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
  });

  it('starts each harvest afresh', async () => {
    const documents = [
      listDocument({ publishedAt: '2026-11-27' }),
      listDocument({ designations: [entry('c')] }),
    ];
    const ingester = ingesterOf(async () => documents.shift() as ListDocument);
    const signal = new AbortController().signal;
    for await (const _ of ingester.harvest(signal));
    const ids: string[] = [];
    for await (const { id } of ingester.harvest(signal)) ids.push(id);
    expect(ids).toEqual(['ca:c']);
    expect(ingester.report()).toEqual({
      source: 'ca',
      accepted: 1,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it('stops between entries once the run is aborted', async () => {
    const controller = new AbortController();
    const ingester = ingesterOf(async () => listDocument());
    const ids: string[] = [];
    await expect(async () => {
      for await (const { id } of ingester.harvest(controller.signal)) {
        ids.push(id);
        controller.abort();
      }
    }).rejects.toMatchObject({ name: 'AbortError' });
    expect(ids).toEqual(['ca:a']);
  });

  it('flags wholeDocument and propagates localCopy onto report before the first entry is consumed (#152, #159)', async () => {
    const localCopy = {
      harvestedAt: '2026-03-01T12:00:00.000Z',
      mtimeMs: Date.parse('2026-03-01T12:00:00.000Z'),
      sha256: 'c'.repeat(64),
    };
    const ingester = ingesterOf(async () => listDocument({ localCopy }));
    expect(ingester.wholeDocument).toBe(true);
    const iter = ingester.harvest(new AbortController().signal);
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(ingester.report().localCopy).toEqual(localCopy);
    expect(ingester.report().accepted).toBe(0);
    await iter.return(undefined);
    expect(ingester.report().accepted).toBe(0);
  });
});

describe('entryKey', () => {
  it.each<[string[], string]>([
    [['COFCO Sugar Holdings Co., Ltd.'], 'cofco-sugar-holdings-co-ltd'],
    // An edit to case, accents, or punctuation keeps the key.
    [['Cofco Sugar Holdings Co. Ltd'], 'cofco-sugar-holdings-co-ltd'],
    [['Institución de Banca Múltiple'], 'institucion-de-banca-multiple'],
    [['Baxodir Log’on Teksil'], 'baxodir-log-on-teksil'],
    // Several parts, an empty one left out.
    [['Russia', '1, Part 2', '904'], 'russia-1-part-2-904'],
    [['Russia', '', '904'], 'russia-904'],
    // A dot counts only between digits, where it tells two parts apart.
    [['Russia', '1, Part 1.1', '12'], 'russia-1-part-1.1-12'],
    [['Russia', '1, Part 11', '12'], 'russia-1-part-11-12'],
    [['A.K.A. No. 5.'], 'a-k-a-no-5'],
    // A name in another script keeps its letters.
    [['ООО «Ромашка»'], 'ооо-ромашка'],
    [['华为技术有限公司'], '华为技术有限公司'],
    // Full-width forms are the same letters.
    [['ＡＢＣ　Ｌｔｄ'], 'abc-ltd'],
    [['—'], ''],
  ])('makes %j into %s', (parts, key) => {
    expect(entryKey(...parts)).toBe(key);
  });
});

describe('contentSuffix', () => {
  it('is eight hex digits that follow the content', () => {
    expect(contentSuffix('2030-01-01')).toMatch(/^[0-9a-f]{8}$/);
    expect(contentSuffix('2030-01-01')).toBe(contentSuffix('2030-01-01'));
    expect(contentSuffix('2030-01-01')).not.toBe(contentSuffix('2031-01-01'));
  });
});

describe('fetchDocument', () => {
  let server: Server;
  let url: string;
  let answers: { body: string; location?: string; status: number }[];
  let seen: IncomingHttpHeaders[];

  beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => {
      seen.push(req.headers);
      const { status, body, location } = answers.shift() ?? { status: 500, body: 'no answer left' };
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        ...(location && { location }),
      });
      res.end(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/list`;
  });

  afterEach(() => {
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
  });

  const fetchList = (signal = new AbortController().signal) =>
    fetchDocument(url, { headers: { Accept: 'text/html' }, signal, source: 'dhs_uflpa' });

  it('returns an HTML page as text, sent for with the server’s own name', async () => {
    answers = [{ status: 200, body: '<html><p>Múltiple</p></html>' }];
    expect(await fetchList()).toBe('<html><p>Múltiple</p></html>');
    expect(seen[0]).toMatchObject({
      accept: 'text/html',
      'user-agent': 'sanctions-screening-mcp-server',
    });
  });

  it('asks again after a failure that can pass', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
    answers = [
      { status: 503, body: 'busy' },
      { status: 200, body: '<html></html>' },
    ];
    expect(await fetchList()).toBe('<html></html>');
    expect(seen).toHaveLength(2);
  });

  it('does not ask again for a page that is gone', async () => {
    answers = [
      { status: 404, body: 'gone' },
      { status: 200, body: '<html></html>' },
    ];
    await expect(fetchList()).rejects.toMatchObject({ data: { status: 404 } });
    expect(seen).toHaveLength(1);
  });

  it('asks for nothing once the run is aborted', async () => {
    answers = [];
    await expect(fetchList(AbortSignal.abort())).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it('follows a redirect unless its reader refuses one', async () => {
    const moved = { status: 303, body: '', location: '/moved' };
    answers = [moved, { status: 200, body: '<html></html>' }];
    expect(await fetchList()).toBe('<html></html>');
    expect(seen).toHaveLength(2);

    answers = [moved, { status: 200, body: '<html></html>' }];
    const options = {
      headers: {},
      redirect: 'manual',
      signal: new AbortController().signal,
    } as const;
    await expect(fetchDocument(url, { ...options, source: 'eu_833' })).rejects.toThrow();
    expect(seen).toHaveLength(3);
  });

  describe('from a local copy', () => {
    let folder: string;

    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), 'local copy '));
    });
    afterEach(() => rm(folder, { recursive: true }));

    const read = (name: string, signal = new AbortController().signal) =>
      fetchDocument(pathToFileURL(join(folder, name)).href, { headers: {}, signal, source: 'ca' });

    it('returns the file as text', async () => {
      await writeFile(join(folder, 'list é.xml'), '<data-set>Montréal</data-set>');
      expect(await read('list é.xml')).toBe('<data-set>Montréal</data-set>');
      expect(seen).toHaveLength(0);
    });

    it('fails at once, without its path, when the file is missing', async () => {
      const error = await read('missing.xml').catch((err: unknown) => err);
      expect(error).toMatchObject({
        message: 'ca: the local copy could not be read (ENOENT).',
        data: { reason: 'local_copy_unreadable', source: 'ca' },
        cause: { code: 'ENOENT' },
      });
    });

    it('reads nothing once the run is aborted', async () => {
      await writeFile(join(folder, 'list.xml'), '<data-set/>');
      await expect(read('list.xml', AbortSignal.abort())).rejects.toThrow();
    });

    it('returns mtime, sha256, and clamped harvestedAt for a local copy, and no localCopy over HTTP (#159)', async () => {
      const content = '<data-set>Montréal</data-set>';
      const expectedSha = createHash('sha256').update(content, 'utf8').digest('hex');
      const filePath = join(folder, 'dated.xml');
      const past = new Date('2026-03-01T12:00:00.000Z');
      await writeFile(filePath, content, 'utf8');
      await utimes(filePath, past, past);

      const pastDoc = await fetchDocumentContent(pathToFileURL(filePath).href, {
        headers: {},
        signal: new AbortController().signal,
        source: 'ca',
      });
      expect(pastDoc).toEqual({
        text: content,
        localCopy: {
          harvestedAt: '2026-03-01T12:00:00.000Z',
          mtimeMs: past.getTime(),
          sha256: expectedSha,
        },
      });

      const future = new Date('2036-06-01T00:00:00.000Z');
      await utimes(filePath, future, future);
      const before = Date.now();
      const futureDoc = await fetchDocumentContent(pathToFileURL(filePath).href, {
        headers: {},
        signal: new AbortController().signal,
        source: 'ca',
      });
      const after = Date.now();
      expect(futureDoc.localCopy?.mtimeMs).toBe(future.getTime());
      expect(futureDoc.localCopy?.sha256).toBe(expectedSha);
      const clampedMs = Date.parse(futureDoc.localCopy?.harvestedAt ?? '');
      expect(clampedMs).toBeGreaterThanOrEqual(before - 1000);
      expect(clampedMs).toBeLessThanOrEqual(after + 1000);

      answers = [{ status: 200, body: '<html></html>' }];
      const httpDoc = await fetchDocumentContent(url, {
        headers: { Accept: 'text/html' },
        signal: new AbortController().signal,
        source: 'dhs_uflpa',
      });
      expect(httpDoc).toEqual({ text: '<html></html>' });
    });
  });
});
