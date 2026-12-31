/**
 * @fileoverview The look-up for EU sanctions regulations newer than the stored `eu`
 * file, with the network stubbed: which acts count, which days it asks about, what an
 * earlier look-up found and a later one left out, and the answers that must change
 * nothing. The rows are the Publications Office's own.
 * @module tests/services/eu-regulations.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, resetServerConfig } from '@/config/server-config.js';
import {
  checkRegulations,
  countsAsNewer,
  heldCheck,
  regulationNumber,
  regulationUrl,
} from '@/services/screening/eu-regulations.js';
import {
  type Act,
  answerOf,
  COUNTED,
  checkOf,
  FILE_DATE,
  IRAQ,
  NOT_COUNTED,
} from './_eu-regulations.js';
import { freshService, type SeededService } from './_helpers.js';
import { LOOKUP_DOCUMENTS, serveLookupCorpus } from './_lookup-corpus.js';

const NOW = '2026-12-31T04:02:00.000Z';

/** The body of each request the look-up made. */
let asked: string[];

/** Answer every request with `respond`, keeping what was asked. */
function serve(respond: (request: number) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', async (_url: string, init: { body: URLSearchParams }) => {
    asked.push(init.body.get('query') ?? '');
    return respond(asked.length);
  });
}

const serveActs = (acts: readonly Act[]) => serve(() => new Response(answerOf(acts)));

/** Run the look-up, letting its timers pass, for a file dated `fileDate`. */
async function check(
  held?: Parameters<typeof checkRegulations>[1],
  { fileDate = FILE_DATE, signal = new AbortController().signal } = {},
) {
  const result = checkRegulations(fileDate, held, signal).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return result;
}

const found = async (...args: Parameters<typeof check>) => {
  const outcome = await check(...args);
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
};

const daysAsked = (query = asked[0]) => query?.match(/\d{4}-\d{2}-\d{2}/gu) ?? [];

beforeEach(() => {
  asked = [];
  vi.useFakeTimers({ now: new Date(NOW) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('countsAsNewer', () => {
  it.each(COUNTED)('counts %s', (celex, _published, title) => {
    expect(countsAsNewer(celex, title)).toBe(true);
  });

  it.each(NOT_COUNTED)('leaves out %s', (celex, _published, title) => {
    expect(countsAsNewer(celex, title)).toBe(false);
  });

  it('counts the Iraq regime, whose title says restrictions and not restrictive measures', () => {
    expect(countsAsNewer(IRAQ[0], IRAQ[2])).toBe(true);
  });

  it('counts one that founds a regime, and one that changes 833/2014 beside another', () => {
    expect(
      countsAsNewer(
        '32026R2796',
        'Council Regulation (CFSP) 2026/2796 of 14 December 2026 on restrictive measures to combat the serious threats posed by certain organised actions or policies originating outside the European Union',
      ),
    ).toBe(true);
    expect(
      countsAsNewer(
        '32027R0012',
        'Council Regulation (EU) 2027/12 of 8 January 2027 amending Regulations (EU) No 269/2014 and (EU) No 833/2014 concerning restrictive measures',
      ),
    ).toBe(true);
    expect(
      countsAsNewer(
        '32027R0012',
        'Council Regulation (EU) 2027/12 of 8 January 2027 amending Regulation (EU) No 833/2014 concerning restrictive measures',
      ),
    ).toBe(false);
  });
});

describe('a regulation as a result names it', () => {
  it.each([
    ['32026R2829', '2026/2829'],
    ['32027R0012', '2027/12'],
  ])('%s is %s, linked to EUR-Lex', (celex, number) => {
    expect(regulationNumber(celex)).toBe(number);
    expect(regulationUrl(celex)).toBe(
      `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${celex}`,
    );
  });
});

describe('checkRegulations', () => {
  it('finds the regulations of the days after the file, by day and number, each once', async () => {
    serveActs([...NOT_COUNTED, ...COUNTED, ...COUNTED.slice(0, 2)]);
    expect(await found()).toEqual({
      checkedAt: NOW,
      regulations: [
        { celex: '32026R2828', publishedOn: '2026-12-17' },
        { celex: '32026R2829', publishedOn: '2026-12-17' },
        { celex: '32026R2843', publishedOn: '2026-12-17' },
        { celex: '32026R2845', publishedOn: '2026-12-17' },
        { celex: '32026R2836', publishedOn: '2026-12-21' },
        { celex: '32026R2839', publishedOn: '2026-12-21' },
        { celex: '32026R2841', publishedOn: '2026-12-21' },
        { celex: '32026R2864', publishedOn: '2026-12-21' },
      ],
    });
  });

  it('names each day from the one after the file through today, and no other', async () => {
    serveActs(NOT_COUNTED);
    expect(await found()).toEqual({ checkedAt: NOW, regulations: [] });
    expect(asked).toHaveLength(1);
    expect(daysAsked()).toEqual([
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
      '2026-12-27',
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
    ]);
  });

  it('posts one query to the configured address, by publication day and for English titles', async () => {
    vi.stubEnv('EU_PUBLICATIONS_BASE_URL', 'https://mirror.test/eu/');
    resetServerConfig();
    const requests: { init: RequestInit; url: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ init, url });
      return new Response(answerOf([]));
    });
    try {
      await found(undefined, { fileDate: '2026-12-29' });
    } finally {
      vi.unstubAllEnvs();
      resetServerConfig();
    }
    expect(requests).toHaveLength(1);
    const [{ init, url } = {} as (typeof requests)[number]] = requests;
    expect(url).toBe('https://mirror.test/eu/webapi/rdf/sparql');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: {
        Accept: 'application/sparql-results+json',
        'User-Agent': 'sanctions-screening-mcp-server',
      },
    });
    expect([...(init.body as URLSearchParams)]).toEqual([
      [
        'query',
        'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> SELECT DISTINCT ?celex ?published ?title WHERE { VALUES ?published { "2026-12-30"^^xsd:date "2026-12-31"^^xsd:date } ?act cdm:official-journal-act_date_publication ?published ; cdm:resource_legal_id_celex ?celex . ?text cdm:expression_belongs_to_work ?act ; cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> ; cdm:expression_title ?title . }',
      ],
    ]);
  });

  it('reads the day a file prints, not the one it is in UTC', async () => {
    serveActs([]);
    // 23:30 UTC on 28 December.
    await found(undefined, { fileDate: '2026-12-29T00:30:00.000+01:00' });
    expect(daysAsked()).toEqual(['2026-12-30', '2026-12-31']);
  });

  it('does not count a regulation of the file’s own day, though the answer holds one', async () => {
    serveActs([
      ['32026R2807', '2026-12-16', COUNTED[0]?.[2] ?? ''],
      // Dated before the file and published after it.
      ['32026R2784', '2026-12-17', COUNTED[0]?.[2] ?? ''],
    ]);
    expect((await found())?.regulations).toEqual([
      { celex: '32026R2784', publishedOn: '2026-12-17' },
    ]);
  });

  it('asks nothing about a file made today, and finds nothing', async () => {
    serveActs(COUNTED);
    expect(await found(undefined, { fileDate: '2026-12-31' })).toEqual({
      checkedAt: NOW,
      regulations: [],
    });
    expect(asked).toEqual([]);
  });

  it('names the latest 98 days for a file older than that, and keeps what it found before', async () => {
    serveActs([IRAQ]);
    const held = checkOf([['32026R1000', '2026-05-04', '']]);
    expect((await found(held, { fileDate: '2026-01-15' }))?.regulations).toEqual([
      { celex: '32026R1000', publishedOn: '2026-05-04' },
      { celex: '32026R2388', publishedOn: '2026-10-23' },
    ]);
    const days = daysAsked();
    expect([days.length, days[0], days.at(-1)]).toEqual([98, '2026-09-25', '2026-12-31']);
  });

  it.each([
    ['2026-12-24', 7, { checkedAt: NOW, regulations: [] }],
    ['2026-12-23', 8, undefined],
  ])(
    'reads an answer without any act since %s (%i days) as none found only up to a week',
    async (fileDate, days, expected) => {
      serveActs([]);
      expect(await found(undefined, { fileDate })).toEqual(expected);
      expect(daysAsked()).toHaveLength(days);
    },
  );

  it('makes no look-up for a file without a day', async () => {
    serveActs(COUNTED);
    expect(await found(undefined, { fileDate: '2026-12' })).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('keeps a regulation found earlier that this answer leaves out', async () => {
    serveActs(COUNTED.filter(([celex]) => !['32026R2836', '32026R2839'].includes(celex)));
    const { regulations } = (await found(checkOf(COUNTED, '2026-12-30T04:00:00.000Z'))) ?? {};
    expect(regulations).toEqual(checkOf().regulations);
  });

  it('drops one found earlier once the file is of its day', async () => {
    serveActs(NOT_COUNTED);
    const { regulations } = (await found(checkOf(), { fileDate: '2026-12-17' })) ?? {};
    expect(regulations?.map(({ celex }) => celex)).toEqual([
      '32026R2836',
      '32026R2839',
      '32026R2841',
      '32026R2864',
    ]);
  });

  describe('when the look-up fails', () => {
    /** Made anew each time: a failed look-up hands back the very object it was given. */
    const held = () => checkOf(COUNTED.slice(0, 1), '2026-12-30T04:00:00.000Z');

    it.each<[string, () => Response, number]>([
      ['a server error', () => new Response('down', { status: 503 }), 2],
      ['a refusal', () => new Response('Forbidden', { status: 403 }), 1],
      ['a redirect', () => Response.redirect('http://publications.europa.eu/x', 303), 1],
      ['a page instead of JSON', () => new Response('<html>busy</html>'), 1],
      ['JSON of another form', () => new Response('{"results":{}}'), 1],
      [
        'an act without a day',
        () => new Response(answerOf([['32026R2829', 'soon', COUNTED[1]?.[2] ?? '']])),
        1,
      ],
      ['no act of any kind in fifteen days', () => new Response(answerOf([])), 1],
    ])('%s leaves what was held, and its time', async (_label, respond, requests) => {
      serve(respond);
      expect(await found(held())).toEqual(held());
      expect(asked).toHaveLength(requests);
      expect(await found(undefined)).toBeUndefined();
    });

    it('goes on after one failure when the retry succeeds', async () => {
      serve((request) =>
        request === 1 ? new Response('down', { status: 503 }) : new Response(answerOf(COUNTED)),
      );
      expect((await found(held()))?.regulations).toHaveLength(8);
      expect(asked).toHaveLength(2);
    });

    it('gives up thirty seconds after it began, the retry included', async () => {
      const began = Date.now();
      const ended = vi.fn();
      vi.stubGlobal(
        'fetch',
        (_url: string, { body, signal }: { body: URLSearchParams; signal: AbortSignal }) => {
          asked.push(body.get('query') ?? '');
          if (asked.length === 1) return Promise.resolve(new Response('down', { status: 503 }));
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              ended(Date.now() - began);
              reject(signal.reason);
            });
          });
        },
      );
      expect(await found(held())).toEqual(held());
      expect(asked).toHaveLength(2);
      expect(ended).toHaveBeenCalledExactlyOnceWith(30_000);
    });

    it('passes the caller’s cancellation on instead of calling it a failed look-up', async () => {
      const controller = new AbortController();
      vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => {
        controller.abort(new Error('stopped by the caller'));
        return Promise.reject(signal.reason);
      });
      const outcome = await check(held(), { signal: controller.signal });
      expect(outcome).toHaveProperty('error');
    });
  });
});

describe('a refresh, through the service', () => {
  let seeded: SeededService;
  const lookupUrl = `${DEFAULT_SOURCE_URLS.euPublicationsBase}/webapi/rdf/sparql`;

  /**
   * Serve every list, `eu` from a file dated `fileDate` or cut short, and answer the
   * look-up with `respond`.
   */
  function publish(fileDate: string | undefined, respond: () => Response): void {
    serveLookupCorpus({
      eu:
        fileDate === undefined
          ? '<?xml version="1.0"?><export>'
          : LOOKUP_DOCUMENTS.eu.replace('<export', `<export generationDate="${fileDate}"`),
    });
    const lists = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const lookup = url === lookupUrl && init.method === 'POST';
      return lookup ? respond() : lists(url, init);
    });
  }
  const answering = (acts: readonly Act[]) => () => new Response(answerOf(acts));
  const refused = () => new Response('Forbidden', { status: 403 });

  const refresh = (signal = new AbortController().signal) =>
    seeded.service.syncSanctions('refresh', signal).then(
      () => undefined,
      (error: unknown) => error,
    );
  const euRow = async () =>
    (await seeded.service.sanctionsFreshness()).sources.find(({ code }) => code === 'eu');
  const statusOf = async () => (await seeded.service.designations.store.readState()).status;

  beforeEach(async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    seeded = await freshService();
  });
  afterEach(() => seeded.cleanup());

  it('stores what it found with the harvest', async () => {
    publish(FILE_DATE, answering([...COUNTED, ...NOT_COUNTED]));
    expect(await refresh()).toBeUndefined();
    expect(await euRow()).toEqual({
      code: 'eu',
      lastHarvestedAt: NOW,
      publishedAt: FILE_DATE,
      regulationCheck: checkOf(),
    });
    expect(await statusOf()).toBe('complete');
  });

  it('never fails the harvest, and keeps what the last finished look-up found and when', async () => {
    publish(FILE_DATE, answering(COUNTED));
    await refresh();
    const first = await euRow();
    const count = async () =>
      (await seeded.service.sourceCounts()).find(({ code }) => code === 'eu')?.recordCount;
    const stored = await count();

    const later = '2027-01-01T04:02:00.000Z';
    for (const respond of [refused, () => new Response('<html>busy</html>')]) {
      vi.setSystemTime(new Date(later));
      publish(FILE_DATE, respond);
      expect(await refresh()).toBeUndefined();
      expect(await euRow()).toEqual({ ...first, lastHarvestedAt: later });
    }
    expect(await count()).toBe(stored);
    expect(await statusOf()).toBe('complete');
  });

  it('records nothing of a look-up that has never finished', async () => {
    publish(FILE_DATE, refused);
    expect(await refresh()).toBeUndefined();
    expect(await euRow()).toEqual({ code: 'eu', lastHarvestedAt: NOW, publishedAt: FILE_DATE });
  });

  it('keeps what this answer leaves out, and drops what a newer file can hold', async () => {
    publish(FILE_DATE, answering(COUNTED));
    await refresh();
    publish(FILE_DATE, answering(COUNTED.slice(0, 2)));
    await refresh();
    expect((await euRow())?.regulationCheck?.regulations).toEqual(checkOf().regulations);

    publish('2026-12-21T17:00:00.000+01:00', refused);
    await refresh();
    expect((await euRow())?.regulationCheck).toEqual(checkOf([]));
  });

  it('looks nothing up when the eu harvest fails, and keeps what was found', async () => {
    publish(FILE_DATE, answering(COUNTED));
    await refresh();
    const lookup = vi.fn(answering([]));
    publish(undefined, lookup);
    expect(await refresh()).toBeInstanceOf(Error);
    expect(lookup).not.toHaveBeenCalled();
    expect((await euRow())?.regulationCheck).toEqual(checkOf());
  });

  it('ends a run cancelled while it waits as cancelled, with the eu harvest and earlier finds kept', async () => {
    publish(FILE_DATE, answering(COUNTED));
    await refresh();
    vi.setSystemTime(new Date('2027-01-01T04:02:00.000Z'));
    const controller = new AbortController();
    publish(FILE_DATE, () => {
      controller.abort();
      return refused();
    });
    expect(await refresh(controller.signal)).toBeInstanceOf(Error);
    expect(await statusOf()).toBe('error');
    expect(await euRow()).toMatchObject({
      lastHarvestedAt: '2027-01-01T04:02:00.000Z',
      regulationCheck: checkOf(),
    });
    const states = await seeded.service.harvestStates(['eu', 'uk']);
    expect(states.map(({ standing }) => standing.status)).toEqual(['current', 'behind']);
  });
});

describe('heldCheck', () => {
  it('keeps the time and the regulations later than the file', () => {
    expect(heldCheck(checkOf(), FILE_DATE)).toEqual(checkOf());
    expect(heldCheck(checkOf(), '2026-12-22')).toEqual({ checkedAt: NOW, regulations: [] });
  });

  it('is nothing once the file is of the day the check finished, or later', () => {
    const check = checkOf([], '2026-12-17T04:02:00.000Z');
    expect(heldCheck(check, FILE_DATE)).toEqual(check);
    expect(heldCheck(check, '2026-12-17T17:00:00.000+01:00')).toBeUndefined();
    expect(heldCheck(check, '2026-12-29T17:00:00.000+01:00')).toBeUndefined();
  });

  it('is nothing without an earlier check, or a day to compare with', () => {
    expect(heldCheck(undefined, FILE_DATE)).toBeUndefined();
    expect(heldCheck(checkOf(), undefined)).toBeUndefined();
  });
});
