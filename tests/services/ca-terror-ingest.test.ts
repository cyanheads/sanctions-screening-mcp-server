/**
 * @fileoverview The reader of the terrorist entities listed under Canada's Criminal
 * Code, run through its ingester with the network stubbed: what an item becomes, how
 * its brackets divide into names, and the documents that must yield nothing. The items
 * are the publisher's own, some with names left out.
 * @module tests/services/ca-terror-ingest.test
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { buildCaTerrorIngester } from '@/services/screening/ca-terror-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import {
  entryId,
  itemXml,
  rawItem,
  responses,
  TERROR_GROUP,
  TERROR_PERSON,
  terrorDocument,
} from './_documents/ca_terror.js';
import { freshService, type SeededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

afterEach(() => vi.unstubAllGlobals());

/** What one harvest of `body` yielded, and the error that ended it. */
async function harvest(body: string, config = getServerConfig()) {
  vi.stubGlobal('fetch', async () => new Response(body));
  const ingester = buildCaTerrorIngester(config);
  const entries: NormalizedDesignation[] = [];
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

const item = (text: string, fid = '1000001') => itemXml({ fid, since: '2018-05-23', text });

/** The name and the aliases one item's text becomes. */
async function namesOf(text: string): Promise<[string, string[]]> {
  const { entries, error } = await harvest(terrorDocument([item(text)]));
  expect(error).toBeUndefined();
  expect(entries).toHaveLength(1);
  const [{ primaryName, payload } = {} as NormalizedDesignation] = entries;
  expect(payload.aliases.every(({ nameType }) => nameType === 'aka')).toBe(true);
  return [primaryName, payload.aliases.map(({ name }) => name)];
}

describe('the entities listed under the Criminal Code', () => {
  it('requests the configured address and reads a group and a person', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response(responses.get(url));
    });
    const ingester = buildCaTerrorIngester(getServerConfig());
    const entries: NormalizedDesignation[] = [];
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);

    expect(requested).toEqual([
      'https://raw.githubusercontent.com/justicecanada/laws-lois-xml/main/eng/regulations/SOR-2002-284.xml',
    ]);
    // Neither has a type, and neither has a designation date: the file states no listing date.
    const common = { source: 'ca_terror', entityType: 'unknown', program: 'Criminal Code' };
    const empty = { addresses: [], datesOfBirth: [], identifiers: [], nationalities: [] };
    expect(entries).toEqual([
      {
        ...common,
        id: 'ca_terror:694403',
        sourceEntryId: '694403',
        primaryName: 'Babbar Khalsa International',
        legalBasis: 'SOR/2002-284',
        payload: {
          ...empty,
          aliases: [
            { name: 'BKI', nameType: 'aka' },
            { name: 'Babbar Khalsa (BK)', nameType: 'aka' },
          ],
          features: [{ type: 'inforce-start-date', value: '2018-05-23' }],
          remarks:
            'Babbar Khalsa International (BKI) (also known among other names as Babbar Khalsa (BK))',
        },
      },
      {
        ...common,
        id: `ca_terror:${entryId}`,
        sourceEntryId: entryId,
        primaryName: 'James Mason',
        legalBasis: 'SOR/2002-284',
        payload: {
          ...empty,
          aliases: [{ name: 'James Nolan Mason', nameType: 'aka' }],
          features: [{ type: 'inforce-start-date', value: '2021-06-25' }],
          remarks: 'James Mason (also known among other names as James Nolan Mason)',
        },
      },
    ]);
    expect(ingester.report()).toEqual({
      source: 'ca_terror',
      accepted: 2,
      publishedAt: '2026-11-29',
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it('reads a file: copy, its byte-order mark included, and reports no path', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ca-terror-'));
    try {
      const file = join(folder, 'list.xml');
      await writeFile(file, [...responses.values()][0] as string, 'utf8');
      const { entries, error, report } = await harvest('unused', {
        ...getServerConfig(),
        caTerrorUrl: pathToFileURL(file).href,
      });
      expect(error).toBeUndefined();
      expect(entries).toHaveLength(2);
      expect(report.localCopy).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(JSON.stringify(report)).not.toContain(folder);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('keeps an entry without a date, and dates no document that carries none', async () => {
    const undated = terrorDocument([item('764', '1550367')])
      .replace('<Item lims:inforce-start-date="2018-05-23"', '<Item')
      .replace(' lims:current-date="2026-11-29"', '');
    const { entries, error, report } = await harvest(undated);
    expect(error).toBeUndefined();
    expect(entries).toMatchObject([{ primaryName: '764', payload: { features: [] } }]);
    expect(report).not.toHaveProperty('publishedAt');
  });
});

describe('the names of an item', () => {
  it.each<[string, string, string, string[]]>([
    ['a name alone', '764', '764', []],
    [
      'a name with commas and an `and` of its own',
      'Gulbuddin Hekmatyar’s Faction of the Hezb-e Islami, the Hezb-e Islami Gulbuddin (HIG)',
      'Gulbuddin Hekmatyar’s Faction of the Hezb-e Islami, the Hezb-e Islami Gulbuddin',
      ['HIG'],
    ],
    [
      'two bracketed names, one in quotes',
      'Hamas (Harakat Al-Muqawama Al-Islamiya) (“Islamic Resistance Movement”)',
      'Hamas',
      ['Harakat Al-Muqawama Al-Islamiya', 'Islamic Resistance Movement'],
    ],
    ['an ampersand', 'Blood &amp; Honour (B&amp;H)', 'Blood & Honour', ['B&H']],
    [
      'the short opening and one name',
      'Tren de Aragua (TdA) (also known as los Gollegos)',
      'Tren de Aragua',
      ['TdA', 'los Gollegos'],
    ],
    [
      'the opening in capitals',
      'Tren de Aragua (Also Known As los Gollegos)',
      'Tren de Aragua',
      ['los Gollegos'],
    ],
    [
      'an `or` inside the bracket of a name',
      'Islamic State – Mozambique (also known among other names as Islamic State Central Africa Province (ISCAP or ISCA) and Al-Shabaab)',
      'Islamic State – Mozambique',
      ['Islamic State Central Africa Province (ISCAP or ISCA)', 'Al-Shabaab'],
    ],
    [
      'an `and` before the last of a list',
      'Three Percenters (also known among other names as 3%ers, III%ers and Threepers)',
      'Three Percenters',
      ['3%ers', 'III%ers', 'Threepers'],
    ],
    [
      'two names and no comma, the second with two brackets',
      'Samidoun (also known among other names as Palestinian Prisoner Solidarity Network and Masar Badil (MB) (The Palestinian Alternative Revolutionary Path Movement))',
      'Samidoun',
      [
        'Palestinian Prisoner Solidarity Network',
        'Masar Badil (MB) (The Palestinian Alternative Revolutionary Path Movement)',
      ],
    ],
    [
      'a last part that opens with `and` and holds commas in a bracket',
      'Fuerzas Armadas Revolucionarias de Colombia (FARC) (also known among other names as Revolutionary Armed Forces of Colombia, and Revolutionary Armed Forces of Colombia-People’s Army (Fuerzas Armadas Revolucionarias de Colombia-Ejército del Pueblo, FARC-EP))',
      'Fuerzas Armadas Revolucionarias de Colombia',
      [
        'FARC',
        'Revolutionary Armed Forces of Colombia',
        'Revolutionary Armed Forces of Colombia-People’s Army (Fuerzas Armadas Revolucionarias de Colombia-Ejército del Pueblo, FARC-EP)',
      ],
    ],
    [
      'a last part that opens with `and` and holds another',
      'Al Qaida in the Maghreb (AQIM) (also known among other names as GSPC, and Salafist Group for Preaching and Combat)',
      'Al Qaida in the Maghreb',
      ['AQIM', 'GSPC', 'Salafist Group for Preaching and Combat'],
    ],
    [
      'one name whose bracket holds a comma and an `and`',
      'Boko Haram (also known among other names as Jama’atu Ahlis Sunna Lidda’awati Wal-Jihad (JAS, People of the Tradition of the Prophet for Preaching and Striving / Group Committed to Propagating the Prophet’s Teachings and Jihad))',
      'Boko Haram',
      [
        'Jama’atu Ahlis Sunna Lidda’awati Wal-Jihad (JAS, People of the Tradition of the Prophet for Preaching and Striving / Group Committed to Propagating the Prophet’s Teachings and Jihad)',
      ],
    ],
    [
      'a colon after the opening, and `et` before the last',
      'Ansar al-islam (AI) (also known among other names as: Partisans de l’islam, Jund al-Islam et Ansar al-Sunna)',
      'Ansar al-islam',
      ['AI', 'Partisans de l’islam', 'Jund al-Islam', 'Ansar al-Sunna'],
    ],
    [
      'an `and` inside names before the last',
      'Islamic State (IS) (also known among other names as Islamic State in Iraq and the Levant, al-Tawhid and al-Jihad, Unity and Jihad Group and al-Zarqawi Network)',
      'Islamic State',
      [
        'IS',
        'Islamic State in Iraq and the Levant',
        'al-Tawhid and al-Jihad',
        'Unity and Jihad Group',
        'al-Zarqawi Network',
      ],
    ],
    [
      'the one name whose commas are its own',
      'Sendero Luminoso (SL) (also known among other names as Shining Path, The Communist Party of Peru by the Shining Path of Jose Carlos Mariategui and Marxism, Leninism, Maoism and the Thoughts of Chairman Gonzalo, PCP and PCP-SL)',
      'Sendero Luminoso',
      [
        'SL',
        'Shining Path',
        'The Communist Party of Peru by the Shining Path of Jose Carlos Mariategui and Marxism, Leninism, Maoism and the Thoughts of Chairman Gonzalo',
        'PCP',
        'PCP-SL',
      ],
    ],
    [
      'a last name with a bracket in its middle',
      'Ansar Dine (also known among other names as Ansar Dine Sud and Ansar Dine katiba (brigade) Khalid Ibn al-Walid)',
      'Ansar Dine',
      ['Ansar Dine Sud', 'Ansar Dine katiba (brigade) Khalid Ibn al-Walid'],
    ],
    [
      'its own name, and one given twice',
      'Kahane Chai (Kach) (also known among other names as Kahane Chai, DOV, Kach and Kahane Movement)',
      'Kahane Chai',
      ['Kach', 'DOV', 'Kahane Movement'],
    ],
    [
      'a name in French as a whole, and names in French inside the list',
      '<Language xml:lang="fr">Front de Libération du Macina</Language> (also known among other names as FLM, <Language xml:lang="fr">La Force de Libération du Macina</Language>, ML Movement and MLM)',
      'Front de Libération du Macina',
      ['FLM', 'La Force de Libération du Macina', 'ML Movement', 'MLM'],
    ],
    [
      'two names in one passage marked as French',
      'Movement for Oneness and Jihad in West Africa (also known among other names as MOJWA, <Language xml:lang="fr">Mouvement pour l’unicité et le jihad en Afrique de l’Ouest, MUJAO</Language>, Jamat Tawhid wal Jihad fi Garbi Afriqqiya and Jamaat Tawhid Wal Jihad Fi Garbi Ifriqiya)',
      'Movement for Oneness and Jihad in West Africa',
      [
        'MOJWA',
        'Mouvement pour l’unicité et le jihad en Afrique de l’Ouest',
        'MUJAO',
        'Jamat Tawhid wal Jihad fi Garbi Afriqqiya',
        'Jamaat Tawhid Wal Jihad Fi Garbi Ifriqiya',
      ],
    ],
    [
      'white space the file wraps lines with, a no-break space, and a passage after a space',
      '\n  Al-Ashtar\u{a0}Brigades\n\t(AAB) (also  known as\n <Language xml:lang="fr">Les Almoravides</Language> <Language>du Nord</Language> )\n',
      'Al-Ashtar Brigades',
      ['AAB', 'Les Almoravides du Nord'],
    ],
  ])('are read from %s', async (_case, text, name, aliases) => {
    expect(await namesOf(text)).toEqual([name, aliases]);
  });
});

describe('a document that is not the list', () => {
  const good = terrorDocument([TERROR_GROUP, TERROR_PERSON].map(itemXml));
  const withItem = (body: string) => terrorDocument([rawItem('1000001', body), item('764', '2')]);
  const withText = (text: string) => withItem(`<Text>${text}</Text>`);

  it.each<[string, string, RegExp]>([
    [
      'has another root',
      good.replace('<Regulation ', '<Statute ').replace('</Regulation>', '</Statute>'),
      /opens with <Statute .*, not <Regulation>/,
    ],
    [
      'is another regulation',
      terrorDocument([item('764')], 'SOR/2001-360'),
      /the regulation is SOR\/2001-360, not SOR\/2002-284/,
    ],
    [
      'is the French text',
      terrorDocument([item('764')], 'DORS/2002-284'),
      /the regulation is DORS\/2002-284, not/,
    ],
    [
      'carries no number',
      good.replace(/<InstrumentNumber>.*<\/InstrumentNumber>/, ''),
      /the regulation is unnumbered/,
    ],
    ['lists no one', terrorDocument([]), /the document holds no entry/],
    ['names its items another way', good.replaceAll('Item ', 'Entity '), /holds no entry/],
    [
      'leaves a bracket open',
      withText('Haqqani Network (also known as (HQN)'),
      /an item has a bracket with no partner: Haqqani Network/,
    ],
    [
      'closes a bracket it never opened',
      withText('Haqqani Network) (HQN'),
      /a bracket with no partner/,
    ],
    [
      'has text after the last bracket',
      withText('Haqqani Network (HQN) of Pakistan'),
      /an item has text after a bracket: Haqqani Network/,
    ],
    [
      'has text between brackets',
      withText('Haqqani Network (HQN) or (HN)'),
      /an item has text after a bracket/,
    ],
    ...[
      'Haqqani Network (also known by the name HQN)',
      'Haqqani Network (also called HQN)',
      'Haqqani Network (also known as)',
      'Haqqani Network (formerly known as HQN)',
      'Haqqani Network (known as HQN)',
      'Haqqani Network (a.k.a. HQN)',
      'Haqqani Network (also known as HQN, formerly the Miran Shah Shura)',
      'Haqqani Network (also known as HQN, or HN)',
      'Haqqani Network (also known as HQN or HN)',
      'Haqqani Network (also known as the Miran Shah Shura, HQN or HN)',
      'Haqqani Network (Formerly the Miran Shah Shura)',
      'Haqqani Network (previously the Miran Shah Shura)',
      'Haqqani Network (HQN, known under the name HN)',
      'Haqqani Network (AKA HQN)',
      'Haqqani Network (HQN or HN)',
      'Haqqani Network, Also Known As HQN',
      'Haqqani Network, also known as HQN',
    ].map((text): [string, string, RegExp] => [
      `gives other names as ${JSON.stringify(text.slice(15))}`,
      withText(text),
      /an item gives other names in a form not known: Haqqani Network/,
    ]),
    [
      'marks an item as repealed',
      withText('<Repealed>[Repealed, SOR/2027-1, s. 1]</Repealed>'),
      /an item's text holds <Repealed>/,
    ],
    [
      'has an item with a list of its own',
      withItem(`<Text>Groups</Text><List>${item('Haqqani Network', '3')}</List>`),
      /an item holds something other than one text/,
    ],
    ['has an item with no text', withItem(''), /an item holds something other than one text/],
    [
      'has an item of two texts',
      withItem('<Text>764</Text><Text>Taliban</Text>'),
      /something other than one text/,
    ],
    ['has an item whose text stands bare', withItem('Taliban'), /something other than one text/],
    ['has an item with an empty text', withText(' '), /1 of 2 records have no key or no name/],
    ['has an item that names no one', withText('(HQN)'), /1 of 2 records have no key or no name/],
    [
      'has an item with no ID',
      terrorDocument([item('764'), item('Taliban').replace(/ lims:fid="\d+"/, '')]),
      /1 of 2 records have no key or no name/,
    ],
    [
      'gives two items one ID',
      terrorDocument([item('764'), item('Taliban')]),
      /two entries share the ID ca_terror:1000001/,
    ],
  ])('yields nothing when it %s', async (_case, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'ca_terror', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
    expect(report).not.toHaveProperty('publishedAt');
  });

  it.each([
    [
      'is cut inside its list',
      good.slice(0, good.indexOf('James Mason')),
      /ended before its closing <\/Regulation>/,
    ],
    ['is cut before its end', good.slice(0, -8), /ended before its closing <\/Regulation>/],
    [
      'is a page with status 200',
      '<!DOCTYPE html><html><body>Not found</body></html>',
      /opens with <html>, not <Regulation>/,
    ],
    ['is empty', '', /ended before its XML root element opened/],
  ])('yields nothing when it %s', async (_case, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({ message: expect.stringMatching(message) });
    expect(report.accepted).toBe(0);
  });
});

/** One item's text in the forms that cost its reader most. */
const COSTLY: readonly [string, (length: number) => string][] = [
  ['nested brackets', (n) => `x (also known as ${'('.repeat(n / 2)}${')'.repeat(n / 2)})`],
  ['brackets in a row', (n) => `x ${'(a) '.repeat(n / 4)}`],
  ['commas', (n) => `x (also known as ${'a, '.repeat(n / 3)}b)`],
  ['commas the one name could hold', (n) => `x (also known as ${'Leninism, '.repeat(n / 10)}b)`],
  ['`and` after `and`', (n) => `x (also known as ${'a and '.repeat(n / 6)}b)`],
  ['one long line with a break at its end', (n) => `${'x '.repeat(n / 2)}\n(y)`],
  ['line breaks throughout', (n) => `x${'  \r\n'.repeat(n / 4)}(y)`],
];

it.each(COSTLY)(
  'reads an item with %s in time linear in it',
  async (_case, text) => {
    const read = async (body: string) => {
      const { error } = await harvest(body);
      if (error) throw error;
    };
    await expectLinearTime(read, (length) => terrorDocument([item(text(length))]), 320_000, 250);
  },
  0,
);

describe('screening the stored list', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await freshService();
    const { entries } = await harvest(
      terrorDocument([
        itemXml(TERROR_GROUP),
        itemXml(TERROR_PERSON),
        item('764', '1550367'),
        item(
          'Al Qaida (also known among other names as Al Jihad (AJ), The Base and Qa’idat al-Jihad)',
          '694383',
        ),
        item('The Base', '1283987'),
      ]),
    );
    await seeded.service.ingestDesignations(entries);
  });
  afterEach(() => seeded.cleanup());

  const screen = (query: string, entityType: 'any' | 'organization' | 'person') =>
    seeded.service.screenName(
      { query, matchMode: 'strict', entityType, sources: ['ca_terror'], limit: 5 },
      createMockContext(),
    );

  it.each<[string, string[]]>([
    ['Babbar Khalsa International', ['694403']],
    ['BKI', ['694403']],
    ['764', ['1550367']],
    ['the base', ['694383', '1283987']],
    ['James Nolan Mason', [entryId]],
  ])('finds %j exactly', async (query, ids) => {
    const { hits } = await screen(query, 'any');
    expect(hits.map((hit) => [hit.sourceEntryId, hit.matchType])).toEqual(
      ids.map((id) => [id, 'exact']),
    );
  });

  it.each(['person', 'organization'] as const)(
    'returns an entry with no type to a screen for one %s',
    async (entityType) => {
      const { hits } = await screen('James Mason', entityType);
      expect(hits).toMatchObject([
        { entityType: 'unknown', matchType: 'exact', sourceEntryId: entryId },
      ]);
    },
  );

  it('opens an entry by its ID', async () => {
    expect(await seeded.service.resolveDesignation('ca_terror', entryId)).toMatchObject({
      kind: 'found',
      designation: { primaryName: 'James Mason', legalBasis: 'SOR/2002-284' },
    });
  });
});
