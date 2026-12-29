/**
 * @fileoverview The source-download timeouts (issue #47), over a real local HTTP
 * server. The headers bound ends a download whose server never answers, as a
 * timeout naming the source; once headers arrive it is spent, and the body
 * drains for as long as the transfer runs, until it ends or the caller's signal
 * aborts it.
 *
 * `fetchSourceDownload` is driven with a short headers bound in real time. The
 * two call sites — a sanctions harvest and a GLEIF golden-copy stream — run at
 * the production bound under fake timers, with the body held open across it.
 * @module tests/services/source-fetch.test
 */

import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https, { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  brotliCompressSync,
  createGzip,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { openGleifFile } from '@/services/screening/gleif-ingest.js';
import { buildSanctionsIngesters } from '@/services/screening/sanctions-ingest.js';
import {
  fetchSourceDownload,
  SOURCE_HEADERS_TIMEOUT_MS,
} from '@/services/screening/source-fetch.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let base: string;
let handler: Handler;
/** Interval timers a handler started — real timers, cleared after each test. */
const intervals: NodeJS.Timeout[] = [];

beforeEach(async () => {
  server = createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const interval of intervals.splice(0)) clearInterval(interval);
  server.closeAllConnections();
  server.close();
});

/** Send `chunks` one per `everyMs` after the headers, then end the response. */
function trickle(chunks: readonly string[], everyMs: number): Handler {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/xml' });
    let next = 0;
    const interval = setInterval(() => {
      const chunk = chunks[next++];
      if (chunk === undefined) {
        clearInterval(interval);
        res.end();
        return;
      }
      res.write(chunk);
    }, everyMs);
    intervals.push(interval);
  };
}

/** A small document split into `count` chunks. */
function trickledDocument(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? '<doc>' : i === count - 1 ? '</doc>' : `<a>${i}</a>`,
  );
}

const PENDING = Symbol('pending');

/** Resolve `promise`, or PENDING if it has not settled within `ms` of real time. */
function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  return Promise.race([
    promise,
    new Promise<typeof PENDING>((resolve) => setTimeout(() => resolve(PENDING), ms)),
  ]);
}

function download(
  path: string,
  signal: AbortSignal = new AbortController().signal,
  headersTimeoutMs = 300,
): Promise<Response> {
  return fetchSourceDownload(`${base}${path}`, {
    source: 'test-list',
    signal,
    headersTimeoutMs,
    context: requestContextService.createRequestContext({ operation: 'source-fetch-test' }),
  });
}

async function failureOf(promise: Promise<unknown>): Promise<Error & { code?: number }> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: Error & { code?: number }) => err,
  );
}

describe('fetchSourceDownload', () => {
  it('drains a body that keeps arriving long after the headers bound', async () => {
    const chunks = trickledDocument(24);
    handler = trickle(chunks, 50);

    const started = performance.now();
    const response = await download('/doc.xml');
    const text = await response.text();

    expect(text).toBe(chunks.join(''));
    // The transfer ran well past the 300 ms bound.
    expect(performance.now() - started).toBeGreaterThan(1000);
  });

  it('fails a download whose headers never arrive as a timeout naming the source', async () => {
    handler = () => {
      // The request is read; nothing is ever sent back.
    };

    const started = performance.now();
    const error = await failureOf(download('/doc.xml'));

    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.message).toBe('test-list sent no response headers within 0.3 s.');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('keeps a caller abort during the headers wait a cancellation', async () => {
    handler = () => {
      // Never answers.
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const error = await failureOf(download('/doc.xml', controller.signal));

    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('ends the body read at a caller abort, as a cancellation', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.write('<doc><a>1</a>');
      // The transfer stalls here, the connection held open.
    };
    const controller = new AbortController();

    const response = await download('/doc.xml', controller.signal, 60_000);
    const body = response.text();
    expect(await settledWithin(body, 400)).toBe(PENDING);
    controller.abort();

    const error = await failureOf(body);
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it("keeps the framework's status mapping for a non-2xx answer", async () => {
    handler = (_req, res) => {
      res.writeHead(404).end('gone');
    };

    const error = await failureOf(download('/doc.xml'));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });
});

describe('fetchSourceDownload of a compressed body', () => {
  const HEAD = '<doc><a>1</a>';
  const TAIL = '<a>2</a></doc>';
  /** Sends the rest of the document and ends the response. */
  let finish: () => void;
  /** Resolves when the connection carrying the response has closed. */
  let connectionClosed: Promise<void>;

  /** Serve {@link HEAD} gzipped, then hold the transfer open until `finish()` sends {@link TAIL}. */
  function holdOpenGzipped(): void {
    let closed: () => void = () => undefined;
    connectionClosed = new Promise((resolve) => {
      closed = resolve;
    });
    handler = (_req, res) => {
      res.on('close', () => closed());
      res.writeHead(200, { 'content-type': 'application/xml', 'content-encoding': 'gzip' });
      const gzip = createGzip();
      gzip.pipe(res);
      gzip.write(HEAD);
      gzip.flush();
      finish = () => gzip.end(TAIL);
    };
  }

  /** Read decoded text until it reaches `length`, or the body ends. */
  async function readText(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    length = Number.POSITIVE_INFINITY,
  ): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';
    while (text.length < length) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  }

  it('hands over what has arrived while the transfer is still open', async () => {
    holdOpenGzipped();

    const response = await download('/doc.xml', undefined, 60_000);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    expect(await readText(reader, HEAD.length)).toBe(HEAD);
    finish();
    expect(await readText(reader)).toBe(TAIL);
  });

  it.each([
    ['a caller abort as a cancellation', undefined, JsonRpcErrorCode.RequestCancelled],
    [
      "the run's time bound as a timeout",
      new DOMException('The run is out of time.', 'TimeoutError'),
      JsonRpcErrorCode.Timeout,
    ],
  ])('ends the body read at %s', async (_label, reason, code) => {
    holdOpenGzipped();
    const controller = new AbortController();

    const response = await download('/doc.xml', controller.signal, 60_000);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await readText(reader, HEAD.length);
    const rest = readText(reader);
    controller.abort(reason);

    expect((await failureOf(rest)).code).toBe(code);
    await connectionClosed;
  });

  it('closes the connection when the reader stops early', async () => {
    holdOpenGzipped();

    const response = await download('/doc.xml', undefined, 60_000);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await readText(reader, HEAD.length);
    await reader.cancel();

    await connectionClosed;
  });
});

describe('fetchSourceDownload of a body larger than its buffers', () => {
  const DOCUMENT = randomBytes(16 * 1024 * 1024);
  const BLOCK_BYTES = 64 * 1024;

  it.each([
    // Stored, not deflated, so the wire carries as many bytes as the document holds.
    ['gzip', gzipSync(DOCUMENT, { level: 0 })],
    ['identity', DOCUMENT],
  ])('streams a body under %s rather than collecting it first', async (coding, wire) => {
    let sent = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': coding });
      const blocks = function* () {
        for (; sent < wire.length; sent += BLOCK_BYTES) {
          yield wire.subarray(sent, sent + BLOCK_BYTES);
        }
      };
      Readable.from(blocks()).pipe(res);
    };

    const response = await download('/doc.bin', undefined, 60_000);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const { value } = await reader.read();
    const sentAtFirstRead = sent;
    await reader.cancel();

    expect(DOCUMENT.subarray(0, value?.length).equals(value as Uint8Array)).toBe(true);
    // A client that collected the body would have taken all of it before the first read.
    expect(sentAtFirstRead).toBeLessThan(wire.length / 2);
  });
});

describe('source downloads past the production headers bound', () => {
  /** Resolves when the server has sent the headers and the first chunk. */
  let firstChunkSent: Promise<void>;
  /** Sends the rest of the document and ends the response. */
  let finish: () => void;

  /** Serve `head`, hold the transfer open, then send `tail` on `finish()`. */
  function holdOpen(head: string, tail: string): void {
    let sent: () => void = () => undefined;
    firstChunkSent = new Promise((resolve) => {
      sent = resolve;
    });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.write(head, () => sent());
      finish = () => res.end(tail);
    };
  }

  /**
   * The real `fetch`, reporting when a response's headers have arrived — so the
   * clock is advanced only once the download is past its headers wait.
   */
  function watchHeaders(): Promise<void> {
    const realFetch = globalThis.fetch;
    return new Promise((resolve) => {
      vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
        const response = await realFetch(...args);
        resolve();
        return response;
      });
    });
  }

  /**
   * Drain `source` to the key of each item, or to the error that ended it —
   * settled either way, so a failure mid-drain waits for the assertion.
   */
  async function outcome<T>(
    source: AsyncIterable<T>,
    key: (item: T) => string,
  ): Promise<{ items: string[] } | { error: unknown }> {
    const items: string[] = [];
    try {
      for await (const item of source) items.push(key(item));
      return { items };
    } catch (error) {
      return { error };
    }
  }

  /** Let the download settle what follows its headers — real time, not faked. */
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    delete process.env.UN_SC_URL;
    resetServerConfig();
  });

  it('lets a sanctions harvest drain a transfer that outlasts the headers bound', async () => {
    const document =
      '<?xml version="1.0"?><CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>UN-47</DATAID><FIRST_NAME>SLOW</FIRST_NAME><SECOND_NAME>TRANSFER</SECOND_NAME></INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>';
    const split = document.indexOf('<SECOND_NAME>');
    holdOpen(document.slice(0, split), document.slice(split));
    process.env.UN_SC_URL = `${base}/un.xml`;
    resetServerConfig();
    const un = buildSanctionsIngesters().find((ingester) => ingester.source === 'un');
    if (!un) throw new Error('no UN ingester');
    const headersArrived = watchHeaders();

    const harvested = outcome(un.harvest(new AbortController().signal), (d) => d.id);
    await Promise.all([headersArrived, firstChunkSent]);
    await flush();
    await vi.advanceTimersByTimeAsync(SOURCE_HEADERS_TIMEOUT_MS + 60_000);
    finish();

    expect(await harvested).toEqual({ items: ['un:UN-47'] });
  });

  it('lets a GLEIF golden-copy stream drain a transfer that outlasts the headers bound', async () => {
    const record = (lei: string, name: string) =>
      `<LEIRecord><LEI>${lei}</LEI><Entity><LegalName>${name}</LegalName></Entity></LEIRecord>`;
    holdOpen(
      `<?xml version="1.0"?><LEIData><LEIHeader><ContentDate>2026-09-25T08:08:49Z</ContentDate></LEIHeader><LEIRecords>${record('5493001KJTIIGC8Y1R12', 'First Slow Holdings')}`,
      `${record('5493001KJTIIGC8Y1R13', 'Second Slow Holdings')}</LEIRecords></LEIData>`,
    );
    const headersArrived = watchHeaders();

    const streamed = openGleifFile('lei2', `${base}/lei2.xml`, new AbortController().signal).then(
      (file) => outcome(file.records, (entity) => entity.lei),
    );
    await Promise.all([headersArrived, firstChunkSent]);
    await flush();
    await vi.advanceTimersByTimeAsync(SOURCE_HEADERS_TIMEOUT_MS + 60_000);
    finish();

    expect(await streamed).toEqual({ items: ['5493001KJTIIGC8Y1R12', '5493001KJTIIGC8Y1R13'] });
  });
});

// ─── #158: Bun https: ECONNRESET → node:https fallback ─────────────────────────

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTlv = (tag: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
const derSeq = (...parts: Buffer[]): Buffer => derTlv(0x30, Buffer.concat(parts));
const derSet = (...parts: Buffer[]): Buffer => derTlv(0x31, Buffer.concat(parts));
const derCtx = (num: number, body: Buffer): Buffer => derTlv(0xa0 | num, body);
const derInt = (bytes: number[]): Buffer => derTlv(0x02, Buffer.from(bytes));
const derBitString = (body: Buffer): Buffer =>
  derTlv(0x03, Buffer.concat([Buffer.from([0x00]), body]));
const derOctet = (body: Buffer): Buffer => derTlv(0x04, body);
const derUtf8 = (s: string): Buffer => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derUtc = (d: Date): Buffer =>
  derTlv(
    0x17,
    Buffer.from(
      `${String(d.getUTCFullYear()).slice(-2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`,
      'ascii',
    ),
  );
const derOid = (nums: readonly number[]): Buffer => {
  const out = [(nums[0] ?? 0) * 40 + (nums[1] ?? 0)];
  for (const n of nums.slice(2)) {
    const enc = [n & 0x7f];
    let v = n >> 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
};

/** Self-signed ECDSA P-256 certificate valid for 127.0.0.1 and localhost. */
function makeLocalTlsCredentials(): { cert: string; key: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]));
  const cn = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8('127.0.0.1'))));
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000);
  const san = derSeq(
    derTlv(0x87, Buffer.from([127, 0, 0, 1])),
    derTlv(0x82, Buffer.from('localhost', 'ascii')),
  );
  const bc = derSeq(derTlv(0x01, Buffer.from([0xff])));
  const extensions = derCtx(
    3,
    derSeq(
      derSeq(derOid([2, 5, 29, 19]), derTlv(0x01, Buffer.from([0xff])), derOctet(bc)),
      derSeq(derOid([2, 5, 29, 17]), derOctet(san)),
    ),
  );
  const tbs = derSeq(
    derCtx(0, derInt([2])),
    derInt([1]),
    algId,
    cn,
    derSeq(derUtc(now), derUtc(later)),
    cn,
    spki,
    extensions,
  );
  const sig = sign('sha256', tbs, privateKey);
  const der = derSeq(tbs, algId, derBitString(sig));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END CERTIFICATE-----\n`;
  return { cert: pem, key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })) };
}

const LOCAL_TLS = makeLocalTlsCredentials();

describe('fetchSourceDownload — Bun https ECONNRESET fallback (#158)', () => {
  let tlsServer: HttpsServer;
  let tlsBase: string;
  let routes: Map<string, Handler>;
  let prevCa: typeof https.globalAgent.options.ca;

  beforeEach(async () => {
    routes = new Map();
    tlsServer = createHttpsServer(LOCAL_TLS, (req, res) => {
      const target = routes.get(req.url ?? '/');
      if (typeof target === 'function') target(req, res);
      else res.writeHead(404).end('no route');
    });
    tlsServer.listen(0, '127.0.0.1');
    await once(tlsServer, 'listening');
    tlsBase = `https://127.0.0.1:${(tlsServer.address() as AddressInfo).port}`;
    prevCa = https.globalAgent.options.ca;
    https.globalAgent.options.ca = LOCAL_TLS.cert;
  });

  afterEach(() => {
    https.globalAgent.options.ca = prevCa;
    https.globalAgent.destroy();
    tlsServer.closeAllConnections();
    tlsServer.close();
  });

  /** Stub global fetch to fail with Bun's ECONNRESET shape and simulate Bun runtime when on Node. */
  function stubBunEconnreset(): ReturnType<typeof vi.fn> {
    if (!('Bun' in globalThis)) vi.stubGlobal('Bun', {});
    const fetchMock = vi.fn(async () => {
      const err = Object.assign(
        new TypeError('ECONNRESET: The socket connection was closed unexpectedly.'),
        { code: 'ECONNRESET' },
      );
      throw err;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function tlsDownload(
    urlOrPath: string,
    options: {
      headersTimeoutMs?: number;
      init?: Omit<RequestInit, 'signal'>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const url = urlOrPath.startsWith('http') ? urlOrPath : `${tlsBase}${urlOrPath}`;
    return fetchSourceDownload(url, {
      source: 'ca',
      signal: options.signal ?? new AbortController().signal,
      headersTimeoutMs: options.headersTimeoutMs ?? 5000,
      ...(options.init ? { init: options.init } : {}),
      context: requestContextService.createRequestContext({ operation: 'tls-fallback-test' }),
    });
  }

  it('falls back to node:https within the same attempt on Bun ECONNRESET and sends Accept-Encoding', async () => {
    const fetchMock = stubBunEconnreset();
    let seenHeaders: IncomingMessage['headers'] | undefined;
    routes.set('/sema-lmes.xml', (req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/xml' }).end('<data-set>ok</data-set>');
    });

    const response = await tlsDownload('/sema-lmes.xml', {
      init: { headers: { 'User-Agent': 'sanctions-screening-mcp-server', Accept: 'text/xml' } },
    });

    expect(await response.text()).toBe('<data-set>ok</data-set>');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenHeaders?.['user-agent']).toBe('sanctions-screening-mcp-server');
    expect(seenHeaders?.accept).toBe('text/xml');
    expect(seenHeaders?.['accept-encoding']).toContain('gzip');
  });

  it.each<[string, Buffer]>([
    ['gzip', gzipSync('<doc>gzip-ok</doc>')],
    ['deflate', deflateSync('<doc>deflate-zlib-ok</doc>')],
    ['deflate', deflateRawSync('<doc>deflate-raw-ok</doc>')],
    ['br', brotliCompressSync('<doc>brotli-ok</doc>')],
    ['zstd', zstdCompressSync('<doc>zstd-ok</doc>')],
  ])('decodes %s responses over node:https', async (encoding, payload) => {
    stubBunEconnreset();
    routes.set('/compressed', (_req, res) => {
      res.writeHead(200, { 'content-encoding': encoding }).end(payload);
    });

    const response = await tlsDownload('/compressed');
    expect(await response.text()).toContain('-ok</doc>');
  });

  it.each<[string, Buffer]>([
    ['gzip', gzipSync('<doc>this payload is cut in half</doc>').subarray(0, 14)],
    ['br', brotliCompressSync('<doc>this brotli payload is cut in half</doc>').subarray(0, 10)],
    ['zstd', zstdCompressSync('<doc>this zstd payload is cut in half</doc>').subarray(0, 12)],
    ['deflate', deflateSync('<doc>this deflate payload is cut in half</doc>').subarray(0, 12)],
  ])('fails loudly on a truncated %s stream over node:https', async (encoding, truncated) => {
    stubBunEconnreset();
    routes.set('/truncated', (_req, res) => {
      res.writeHead(200, { 'content-encoding': encoding }).end(truncated);
    });

    const response = await tlsDownload('/truncated');
    const error = await failureOf(response.text());
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('enforces headersTimeoutMs before headers and clears it once headers arrive', async () => {
    stubBunEconnreset();
    routes.set('/hang', () => {
      // Never sends response headers.
    });
    const hung = await failureOf(tlsDownload('/hang', { headersTimeoutMs: 200 }));
    expect(hung.code).toBe(JsonRpcErrorCode.Timeout);
    expect(hung.message).toBe('ca sent no response headers within 0.2 s.');

    const chunks = trickledDocument(18);
    routes.set('/trickle', trickle(chunks, 60));
    const started = performance.now();
    const response = await tlsDownload('/trickle', { headersTimeoutMs: 500 });
    expect(await response.text()).toBe(chunks.join(''));
    expect(performance.now() - started).toBeGreaterThan(800);
  });

  it.each([
    ['caller cancel as RequestCancelled', undefined, JsonRpcErrorCode.RequestCancelled],
    [
      'TimeoutError signal reason as Timeout',
      new DOMException('deadline hit', 'TimeoutError'),
      JsonRpcErrorCode.Timeout,
    ],
  ])('classifies %s during headers wait and mid-body read', async (_label, reason, code) => {
    stubBunEconnreset();
    routes.set('/hang', () => {});
    const ctrl1 = new AbortController();
    setTimeout(() => ctrl1.abort(reason), 80);
    expect((await failureOf(tlsDownload('/hang', { signal: ctrl1.signal }))).code).toBe(code);

    const { promise: connectionClosed, resolve: onClose } = Promise.withResolvers<void>();
    routes.set('/stall', (_req, res) => {
      res.on('close', onClose);
      res.writeHead(200, { 'content-encoding': 'gzip' });
      const gz = createGzip();
      gz.pipe(res);
      gz.write('<doc>');
      gz.flush();
    });
    const ctrl2 = new AbortController();
    const response = await tlsDownload('/stall', { signal: ctrl2.signal });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const pending = reader.read();
    ctrl2.abort(reason);
    expect((await failureOf(pending)).code).toBe(code);
    await connectionClosed;
  });

  it('honors redirect manual vs follow with relative Location, cross-origin stripping, and hop cap', async () => {
    stubBunEconnreset();
    let seenDestHeaders: IncomingMessage['headers'] | undefined;
    routes.set('/manual-303', (_req, res) => {
      res.writeHead(303, { location: '/never-reached' }).end();
    });
    routes.set('/never-reached', (_req, res) => {
      res.writeHead(200).end('should not follow');
    });
    const manualErr = await failureOf(tlsDownload('/manual-303', { init: { redirect: 'manual' } }));
    expect(manualErr.code).toBe(JsonRpcErrorCode.InvalidRequest);
    expect((manualErr as { data?: { status?: number } }).data?.status).toBe(303);

    // Same-origin relative redirect preserves auth; cross-origin redirect to http strips credentials.
    let seenSameOriginAuth: string | undefined;
    routes.set('/hop-1', (_req, res) => {
      res.writeHead(302, { location: '/hop-2' }).end();
    });
    routes.set('/hop-2', (req, res) => {
      seenSameOriginAuth = req.headers.authorization;
      res.writeHead(307, { location: `${base}/final` }).end();
    });
    handler = (req, res) => {
      seenDestHeaders = req.headers;
      res.writeHead(200).end('landed-cross-origin');
    };
    const followed = await tlsDownload('/hop-1', {
      init: {
        headers: {
          Authorization: 'Bearer secret-token',
          Cookie: 'sid=abc',
          'Proxy-Authorization': 'Basic xyz',
          Accept: 'application/xml',
        },
      },
    });
    expect(await followed.text()).toBe('landed-cross-origin');
    expect(followed.redirected).toBe(true);
    expect(followed.url).toBe(`${base}/final`);
    expect(seenSameOriginAuth).toBe('Bearer secret-token');
    expect(seenDestHeaders?.authorization).toBeUndefined();
    expect(seenDestHeaders?.cookie).toBeUndefined();
    expect(seenDestHeaders?.['proxy-authorization']).toBeUndefined();
    expect(seenDestHeaders?.accept).toBe('application/xml');

    // Hop cap prevents infinite redirect loops.
    routes.set('/loop', (_req, res) => {
      res.writeHead(302, { location: '/loop' }).end();
    });
    const loopErr = await failureOf(tlsDownload('/loop'));
    expect(loopErr.code).toBe(JsonRpcErrorCode.ValidationError);
    expect((loopErr as { data?: { reason?: string } }).data?.reason).toBe('too_many_redirects');

    // Non-http(s) Location fails cleanly.
    routes.set('/bad-scheme', (_req, res) => {
      res.writeHead(302, { location: 'file:///etc/passwd' }).end();
    });
    const schemeErr = await failureOf(tlsDownload('/bad-scheme'));
    expect(schemeErr.code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it('maps non-2xx statuses identically and cooperates with withRetry without burning attempts on ECONNRESET', async () => {
    const fetchMock = stubBunEconnreset();
    let hits = 0;
    routes.set('/flaky', (_req, res) => {
      hits += 1;
      if (hits === 1) {
        res.writeHead(503).end('busy');
        return;
      }
      res.writeHead(200).end('recovered');
    });
    routes.set('/gone', (_req, res) => {
      res.writeHead(404).end('missing');
    });
    routes.set('/rate', (_req, res) => {
      res.writeHead(429, { 'retry-after': '7' }).end('slow down');
    });

    const recovered = await withRetry(async () => (await tlsDownload('/flaky')).text(), {
      operation: 'retry-test',
      baseDelayMs: 10,
      signal: new AbortController().signal,
    });
    expect(recovered).toBe('recovered');
    expect(hits).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const notFoundErr = await failureOf(tlsDownload('/gone'));
    expect(notFoundErr.code).toBe(JsonRpcErrorCode.NotFound);
    expect((notFoundErr as { data?: { status?: number; statusCode?: number } }).data).toMatchObject(
      { status: 404, statusCode: 404 },
    );

    const rateErr = await failureOf(tlsDownload('/rate'));
    expect(rateErr.code).toBe(JsonRpcErrorCode.RateLimited);
    expect((rateErr as { data?: { retryAfter?: number } }).data?.retryAfter).toBe(7);
  });

  it('bounds a stalled non-2xx error body to headersTimeoutMs on node:https fallback', async () => {
    stubBunEconnreset();
    routes.set('/stall-500', (_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.write('partial error body ');
    });
    const err = await failureOf(
      tlsDownload('/stall-500', {
        headersTimeoutMs: 150,
        signal: AbortSignal.timeout(2000),
      }),
    );
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.message).toBe('ca sent no response headers within 0.15 s.');
    expect((err as { data?: { errorSource?: string } }).data?.errorSource).toBeUndefined();
  });

  it('does not fall back on http:// URLs or non-ECONNRESET failures, and stays off under Node', async () => {
    // http:// URL never falls back even under simulated Bun + ECONNRESET.
    stubBunEconnreset();
    handler = (_req, res) => {
      res.writeHead(200).end('should not be reached via fallback');
    };
    const httpErr = await failureOf(tlsDownload(`${base}/doc.xml`));
    expect(httpErr.code).toBe(JsonRpcErrorCode.ServiceUnavailable);

    // Non-ECONNRESET error (e.g. ECONNREFUSED) does not fall back.
    let tlsHits = 0;
    routes.set('/ok', (_req, res) => {
      tlsHits += 1;
      res.writeHead(200).end('ok');
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Object.assign(new TypeError('Connection refused'), { code: 'ECONNREFUSED' });
      }),
    );
    await failureOf(tlsDownload('/ok'));
    expect(tlsHits).toBe(0);

    // When running natively under Node (no Bun global), ECONNRESET does NOT fall back.
    vi.unstubAllGlobals();
    if (!('Bun' in globalThis)) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw Object.assign(new TypeError('ECONNRESET'), { code: 'ECONNRESET' });
        }),
      );
      await failureOf(tlsDownload('/ok'));
      expect(tlsHits).toBe(0);
    }
  });
});
