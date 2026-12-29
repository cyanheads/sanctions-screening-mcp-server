/**
 * @fileoverview Opening a streamed source download — a sanctions list or a GLEIF
 * golden copy — whose body is drained at ingest speed. The wait for response
 * headers is bounded; the body is bounded only by the caller's signal, so a
 * healthy transfer runs as long as it takes.
 *
 * Under Bun, `fetch` advertises TLS ALPN `http/1.1`, which some origins (notably
 * Canada's `www.international.gc.ca`) reset during the handshake with `ECONNRESET`.
 * Bun's `node:https` omits ALPN, so on `https:` URLs under Bun an `ECONNRESET`
 * network failure falls back to `node:https` within the same attempt while keeping
 * `fetchWithTimeout` primary for `http://` overrides, Node, and stubbed tests.
 * @module services/screening/source-fetch
 */

import {
  type ClientRequest,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, type Transform } from 'node:stream';
import * as zlib from 'node:zlib';
import {
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  httpErrorFromResponse,
  type RequestContext,
} from '@cyanheads/mcp-ts-core/utils';

/** The `User-Agent` the sanctions and CSL downloads send: this server's own name. */
export const SOURCE_USER_AGENT = 'sanctions-screening-mcp-server';

/** How long a source download may wait for its response headers. */
export const SOURCE_HEADERS_TIMEOUT_MS = 120_000;

/**
 * `fetchWithTimeout`'s timeout bounds the whole exchange, body included. It is
 * set to the longest delay a timer accepts (~24.8 days), out of reach of any
 * run, so the headers timer and the caller's signal are what bound a download.
 */
const NO_EXCHANGE_DEADLINE_MS = 2 ** 31 - 1;

/** Maximum redirects followed by the `node:https` fallback. */
const MAX_FALLBACK_REDIRECTS = 10;

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUS = new Set([204, 205, 304]);
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
] as const;
const CROSS_ORIGIN_DROPPED_HEADERS = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'host',
] as const;

const HAS_ZSTD = typeof zlib.createZstdDecompress === 'function';
const FALLBACK_ACCEPT_ENCODING = HAS_ZSTD ? 'gzip, deflate, br, zstd' : 'gzip, deflate, br';
type ContentCoding = 'br' | 'deflate' | 'gzip' | 'x-gzip' | 'zstd';
const SUPPORTED_CODINGS: ReadonlySet<string> = new Set<ContentCoding>([
  'gzip',
  'x-gzip',
  'deflate',
  'br',
  ...(HAS_ZSTD ? (['zstd'] as const) : []),
]);
const EMBEDDED_URL = /https?:\/\/[^\s"'`<>]+/giu;

/** Options for {@link fetchSourceDownload}. */
export interface SourceDownloadOptions {
  context: RequestContext;
  /** Overrides {@link SOURCE_HEADERS_TIMEOUT_MS}. */
  headersTimeoutMs?: number;
  init?: Omit<RequestInit, 'signal'>;
  /** Bounds the whole download: the run's time bound, or a caller's cancel. */
  signal: AbortSignal;
  /** What the download fetches, as named in a failure. */
  source: string;
}

/**
 * Fetch a source download whose body the caller streams. The response headers
 * must arrive within the headers bound, or the download fails as a `Timeout`
 * naming the source. Once they arrive the bound is spent: the body drains until
 * it ends or `signal` aborts it. An abort of `signal`, in the headers wait or the
 * body read, fails as the framework classifies it: `Timeout` when its reason is a
 * `TimeoutError` (a run's time bound), `RequestCancelled` otherwise. A non-2xx
 * answer keeps the framework's status mapping.
 */
export async function fetchSourceDownload(
  url: string,
  options: SourceDownloadOptions,
): Promise<Response> {
  const { context, headersTimeoutMs = SOURCE_HEADERS_TIMEOUT_MS, init, signal, source } = options;
  const headers = new AbortController();
  const timer = setTimeout(() => headers.abort(), headersTimeoutMs);
  try {
    try {
      return await fetchWithTimeout(url, NO_EXCHANGE_DEADLINE_MS, context, {
        ...init,
        signal: AbortSignal.any([signal, headers.signal]),
      });
    } catch (err) {
      const parsed = URL.parse(url);
      if (
        !('Bun' in globalThis) ||
        parsed?.protocol !== 'https:' ||
        signal.aborted ||
        headers.signal.aborted ||
        !isConnectionReset(err)
      ) {
        throw err;
      }
      return await fetchViaNodeHttps(parsed, {
        headersSignal: headers.signal,
        ...(init ? { init } : {}),
        signal,
        source,
      });
    }
  } catch (err) {
    // The headers timer aborts with the default reason, which the framework
    // reports as a cancellation; its abort is this bound expiring instead.
    if (headers.signal.aborted && !signal.aborted) {
      throw timeout(
        `${source} sent no response headers within ${headersTimeoutMs / 1000} s.`,
        { source, headersTimeoutMs },
        { cause: err },
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function redactUrl(url: URL): string {
  const path = url.pathname === '/' ? '' : '/…';
  const query = url.search ? '?…' : '';
  return `${url.origin}${path}${query}`;
}

function redactEmbeddedUrls(text: string): string {
  return text.replace(EMBEDDED_URL, (match) => {
    const parsed = URL.parse(match);
    return parsed ? redactUrl(parsed) : '[unparseable URL]';
  });
}

/** True for a network-layer `ECONNRESET` from `fetchWithTimeout` (never an HTTP status or abort). */
function isConnectionReset(err: unknown): boolean {
  if (err instanceof McpError && err.data?.errorSource !== 'FetchNetworkErrorWrapper') {
    return false;
  }
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (
    let depth = 0;
    depth < 6 && typeof current === 'object' && current !== null && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    const record = current as {
      cause?: unknown;
      code?: unknown;
      errno?: unknown;
      message?: unknown;
    };
    if (record.code === 'ECONNRESET' || record.errno === 'ECONNRESET') return true;
    if (typeof record.message === 'string' && /\bECONNRESET\b/u.test(record.message)) return true;
    current = record.cause;
  }
  return false;
}

/** Classify a caller-signal abort identically to `fetchWithTimeout`. */
function classifySignalAbort(signal: AbortSignal, operationDescription: string): McpError {
  const reason: unknown = signal.reason;
  if (
    typeof reason === 'object' &&
    reason !== null &&
    'name' in reason &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  ) {
    const reasonMessage =
      'message' in reason && typeof (reason as { message?: unknown }).message === 'string'
        ? (reason as { message: string }).message.trim()
        : '';
    const message = reasonMessage
      ? `${operationDescription}: ${redactEmbeddedUrls(reasonMessage)}`
      : `${operationDescription} timed out.`;
    return timeout(message, { errorSource: 'FetchSignalTimeout' });
  }
  return requestCancelled(`${operationDescription} was aborted.`, { errorSource: 'FetchAborted' });
}

/** Wrap a transport or decompression error identically to `fetchWithTimeout`. */
function networkFailure(error: unknown, operationDescription: string): McpError {
  if (error instanceof McpError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const errorMessage = redactEmbeddedUrls(raw);
  const originalErrorName = error instanceof Error ? error.name : 'UnknownError';
  return serviceUnavailable(
    `Network error during ${operationDescription}: ${errorMessage}`,
    { originalErrorName, errorSource: 'FetchNetworkErrorWrapper' },
    error instanceof Error ? { cause: error } : undefined,
  );
}

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function isSupportedCoding(coding: string | undefined): coding is ContentCoding {
  return coding !== undefined && SUPPORTED_CODINGS.has(coding);
}

function createContentDecoder(coding: ContentCoding, firstByte: number): Transform {
  switch (coding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      return zlib.createZstdDecompress();
    case 'deflate':
      return (firstByte & 0x0f) === 8 ? zlib.createInflate() : zlib.createInflateRaw();
  }
}

/** Open a single `node:http` or `node:https` hop, bounded by `headersSignal` and `signal` until `'response'`. */
function openNodeHop(
  target: URL,
  method: string,
  headers: Headers,
  body: RequestInit['body'] | undefined,
  signal: AbortSignal,
  headersSignal: AbortSignal,
  operationDescription: string,
): Promise<{ req: ClientRequest; res: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(classifySignalAbort(signal, operationDescription));
      return;
    }
    if (headersSignal.aborted) {
      reject(new DOMException('Headers timed out.', 'AbortError'));
      return;
    }
    const requestFn = target.protocol === 'http:' ? httpRequest : httpsRequest;
    const req = requestFn(target, {
      method,
      headers: Object.fromEntries(headers.entries()),
    });

    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', onCallerAbort);
      headersSignal.removeEventListener('abort', onHeadersAbort);
      req.off('error', onError);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Keep an error sink attached while tearing down `req` so `req.destroy()`
      // cannot emit an unhandled `socket hang up` event.
      req.on('error', () => undefined);
      req.destroy();
      reject(err);
    };
    const onCallerAbort = () => fail(classifySignalAbort(signal, operationDescription));
    const onHeadersAbort = () => fail(new DOMException('Headers timed out.', 'AbortError'));
    const onError = (err: Error) => {
      if (signal.aborted) fail(classifySignalAbort(signal, operationDescription));
      else if (headersSignal.aborted) fail(new DOMException('Headers timed out.', 'AbortError'));
      else fail(networkFailure(err, operationDescription));
    };

    signal.addEventListener('abort', onCallerAbort, { once: true });
    headersSignal.addEventListener('abort', onHeadersAbort, { once: true });
    req.on('error', onError);
    req.once('response', (res) => {
      if (settled) {
        res.on('error', () => undefined);
        res.destroy();
        return;
      }
      settled = true;
      cleanup();
      // Keep an error sink on `req` after hand-off so late socket errors route through `res`.
      req.on('error', () => undefined);
      resolve({ req, res });
    });

    if (typeof body === 'string') {
      req.end(body);
    } else if (body instanceof ArrayBuffer) {
      req.end(Buffer.from(body));
    } else if (ArrayBuffer.isView(body)) {
      req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
    } else {
      req.end();
    }
  });
}

/**
 * Stream an `IncomingMessage` (decoding single `Content-Encoding` via `node:zlib`)
 * as a `ReadableStream<Uint8Array>`. Bound only by `signal`; fails loudly on
 * truncated/corrupted compressed streams or premature EOF.
 */
function streamNodeBody(
  req: ClientRequest,
  res: IncomingMessage,
  resHeaders: Headers,
  signal: AbortSignal,
  operationDescription: string,
): ReadableStream<Uint8Array> {
  const codings = (resHeaders.get('content-encoding') ?? '')
    .toLowerCase()
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && entry !== 'identity');
  const coding = codings.length === 1 && isSupportedCoding(codings[0]) ? codings[0] : undefined;

  // Attaching the async iterator immediately registers error listeners and keeps `res` paused until pulled.
  const rawIter = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let decoder: Transform | undefined;
  let activeIter: AsyncIterator<Buffer> | undefined;
  let finished = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const destroyAll = () => {
    decoder?.destroy();
    res.destroy();
    req.destroy();
  };
  const detach = () => {
    signal.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    if (finished) return;
    finished = true;
    detach();
    destroyAll();
    streamController?.error(classifySignalAbort(signal, operationDescription));
  };

  async function initIterator(): Promise<AsyncIterator<Buffer> | undefined> {
    if (!coding) return rawIter;
    let first = await rawIter.next();
    while (!first.done && first.value.byteLength === 0) first = await rawIter.next();
    if (first.done) {
      if (!res.complete) throw new Error('Response stream ended prematurely.');
      return;
    }
    const head = first.value;
    const dec = createContentDecoder(coding, head[0] ?? 0);
    decoder = dec;
    const received = async function* () {
      yield head;
      for (;;) {
        const next = await rawIter.next();
        if (next.done) {
          if (!res.complete) throw new Error('Response stream ended prematurely.');
          return;
        }
        yield next.value;
      }
    };
    pipeline(received(), dec, () => undefined);
    return dec[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      if (finished) return;
      try {
        activeIter ??= await initIterator();
        if (finished) return;
        if (!activeIter) {
          finished = true;
          detach();
          controller.close();
          return;
        }
        const next = await activeIter.next();
        if (finished) return;
        if (next.done) {
          if (!coding && !res.complete) {
            throw new Error('Response stream ended prematurely.');
          }
          finished = true;
          detach();
          controller.close();
          return;
        }
        const { buffer, byteOffset, byteLength } = next.value;
        controller.enqueue(new Uint8Array(buffer, byteOffset, byteLength));
      } catch (error) {
        if (finished) return;
        finished = true;
        detach();
        destroyAll();
        controller.error(
          signal.aborted
            ? classifySignalAbort(signal, operationDescription)
            : networkFailure(error, operationDescription),
        );
      }
    },
    cancel() {
      if (finished) return;
      finished = true;
      detach();
      destroyAll();
    },
  });
}

/** Fallback `node:https` download preserving `fetchWithTimeout`'s redirect, decoding, timeout, abort, and error contracts. */
async function fetchViaNodeHttps(
  initialUrl: URL,
  options: {
    headersSignal: AbortSignal;
    init?: Omit<RequestInit, 'signal'>;
    signal: AbortSignal;
    source: string;
  },
): Promise<Response> {
  const { headersSignal, init, signal, source } = options;
  let method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  if (!headers.has('accept-encoding')) headers.set('Accept-Encoding', FALLBACK_ACCEPT_ENCODING);
  let body = init?.body;
  const follows = (init?.redirect ?? 'follow') === 'follow';
  let currentUrl = initialUrl;
  let redirectCount = 0;

  for (;;) {
    const operationDescription = `fetch ${method} ${redactUrl(currentUrl)}`;
    const { req, res } = await openNodeHop(
      currentUrl,
      method,
      headers,
      body,
      signal,
      headersSignal,
      operationDescription,
    );
    const status = res.statusCode ?? 0;
    const statusText = res.statusMessage ?? '';
    const resHeaders = toWebHeaders(res.headers);
    const location = follows && REDIRECT_STATUS.has(status) ? resHeaders.get('location') : null;

    if (location) {
      res.on('error', () => undefined);
      res.resume();
      res.destroy();
      req.destroy();
      redirectCount += 1;
      if (redirectCount > MAX_FALLBACK_REDIRECTS) {
        throw validationError(
          `Too many redirects (${MAX_FALLBACK_REDIRECTS}) — possible redirect loop`,
          { maxRedirects: MAX_FALLBACK_REDIRECTS, reason: 'too_many_redirects' },
        );
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch (error) {
        throw networkFailure(error, operationDescription);
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw validationError('Only HTTP and HTTPS URLs are allowed.', { reason: 'invalid_url' });
      }
      const asGet =
        ((status === 301 || status === 302) && method === 'POST') ||
        (status === 303 && method !== 'GET' && method !== 'HEAD');
      if (asGet) {
        method = 'GET';
        body = undefined;
        for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
      }
      if (currentUrl.origin !== next.origin) {
        for (const name of CROSS_ORIGIN_DROPPED_HEADERS) headers.delete(name);
      }
      currentUrl = next;
      continue;
    }

    const isErrorStatus = status < 200 || status >= 300;
    const nullBody = method === 'HEAD' || NULL_BODY_STATUS.has(status);
    if (nullBody) res.resume();
    // Bound non-2xx diagnostic body capture to headersSignal as fetchWithTimeout does;
    // healthy 2xx bodies stay bounded only by the caller's signal.
    const bodySignal = isErrorStatus ? AbortSignal.any([signal, headersSignal]) : signal;
    const responseBody = nullBody
      ? null
      : streamNodeBody(req, res, resHeaders, bodySignal, operationDescription);
    const response = new Response(responseBody, { status, statusText, headers: resHeaders });
    const finalUrl = new URL(currentUrl.href);
    finalUrl.hash = '';
    Object.defineProperty(response, 'url', { value: finalUrl.href, configurable: true });
    Object.defineProperty(response, 'redirected', {
      value: redirectCount > 0,
      configurable: true,
    });

    if (isErrorStatus) {
      const httpError = await httpErrorFromResponse(response, { service: source });
      res.on('error', () => undefined);
      res.destroy();
      req.destroy();
      if (signal.aborted) throw classifySignalAbort(signal, operationDescription);
      throw httpError;
    }
    return response;
  }
}
