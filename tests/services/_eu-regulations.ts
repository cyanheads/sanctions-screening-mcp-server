/**
 * @fileoverview The Publications Office's answer about newly published acts, as rows it
 * returned on 31 December 2026 for the days after the `eu` file of 16 December, trimmed
 * to the acts a reading of titles can get wrong.
 * @module tests/services/_eu-regulations
 */

import type { RegulationCheck } from '@/services/screening/eu-regulations.js';

/** The date the `eu` file of 16 December prints. */
export const FILE_DATE = '2026-12-16T17:36:34.526+01:00';

/** One act: its CELEX number, publication day, and title. */
export type Act = readonly [celex: string, published: string, title: string];

const RUSSIA =
  'concerning restrictive measures in respect of actions undermining or threatening the territorial integrity, sovereignty and independence of Ukraine';
const BELARUS =
  'of Regulation (EC) No 765/2006 concerning restrictive measures in view of the situation in Belarus and the involvement of Belarus in the Russian aggression against Ukraine';

/** The eight that count. The last title has no-break spaces, as the endpoint prints it. */
export const COUNTED: readonly Act[] = [
  [
    '32026R2828',
    '2026-12-17',
    `Council Regulation (EU) 2026/2828 of 17 December 2026 amending Regulation (EU) No 269/2014 ${RUSSIA}`,
  ],
  [
    '32026R2829',
    '2026-12-17',
    `Council Implementing Regulation (EU) 2026/2829 of 17 December 2026 implementing Regulation (EU) No 269/2014 ${RUSSIA}`,
  ],
  [
    '32026R2836',
    '2026-12-21',
    'Council Implementing Regulation (EU) 2026/2836 of 18 December 2026 implementing Regulation (EU) 2024/287 concerning restrictive measures in view of the situation in Guatemala',
  ],
  [
    '32026R2839',
    '2026-12-21',
    'Council Implementing Regulation (CFSP) 2026/2839 of 18 December 2026 implementing Regulation (EC) No 1183/2005 concerning restrictive measures in view of the situation in the Democratic Republic of the Congo',
  ],
  [
    '32026R2841',
    '2026-12-21',
    'Council Implementing Regulation (EU) 2026/2841 of 18 December 2026 implementing Regulation (EU) 2024/2642 concerning restrictive measures in view of Russia’s destabilising activities',
  ],
  [
    '32026R2843',
    '2026-12-17',
    `Council Implementing Regulation (EU) 2026/2843 of 17 December 2026 implementing Article 8a(1) ${BELARUS}`,
  ],
  [
    '32026R2845',
    '2026-12-17',
    `Council Regulation (EU) 2026/2845 of 17 December 2026 amending Regulation (EC) No 765/2006 ${BELARUS.slice(BELARUS.indexOf('concerning'))}`,
  ],
  [
    '32026R2864',
    '2026-12-21',
    "Commission Implementing Regulation (EU) 2026/2864 of 18\u{a0}December 2026 amending for the 365th time Council Regulation (EC)\u{a0}No\u{a0}881/2002 imposing certain specific restrictive measures directed against certain persons and entities associated with the ISIL (Da'esh) and Al-Qaida organisations",
  ],
];

/** Acts of the same days that do not: the 833/2014 amendment, decisions, a corrigendum, and one on chemicals. */
export const NOT_COUNTED: readonly Act[] = [
  [
    '32026R2846',
    '2026-12-17',
    'Council Regulation (EU) 2026/2846 of 17 December 2026 amending Regulation (EU) No 833/2014 concerning restrictive measures in view of Russia’s actions destabilising the situation in Ukraine',
  ],
  [
    '32026D2827',
    '2026-12-17',
    `Council Decision (CFSP) 2026/2827 of 17 December 2026 amending Decision 2014/145/CFSP ${RUSSIA}`,
  ],
  [
    '32026R2839R(01)',
    '2026-12-22',
    'Corrigendum to Council Implementing Decision (CFSP) 2026/2839 of 18 December 2026 implementing Regulation (EC) No 1183/2005 concerning restrictive measures in view of the situation in the Democratic Republic of the Congo (OJ L, 2026/2839, 21.12.2026)',
  ],
  [
    '32026R2754',
    '2026-12-17',
    'Commission Regulation (EU) 2026/2754 of 16 December 2026 amending Regulation (EC) No 1907/2006 of the European Parliament and of the Council as regards carcinogens, germ cell mutagens or reproductive toxicants subject to restrictions',
  ],
  [
    '52026M12682(01)',
    '2026-12-29',
    'Non-opposition to a notified concentration (Case M.12682 – DVV / EVH GE / HSBC / EGE-DVV)',
  ],
];

/** The Iraq regime's regulation, whose title never says "restrictive measures". */
export const IRAQ: Act = [
  '32026R2388',
  '2026-10-23',
  'Commission Implementing Regulation (EU) 2026/2388 of 21\u{a0}October 2026 amending Council Regulation (EC)\u{a0}No\u{a0}1210/2003 concerning certain specific restrictions on economic and financial relations with Iraq',
];

/** The endpoint's JSON for `acts`. */
export const answerOf = (acts: readonly Act[]): string =>
  JSON.stringify({
    head: { link: [], vars: ['celex', 'published', 'title'] },
    results: {
      distinct: false,
      ordered: true,
      bindings: acts.map(([celex, published, title]) => ({
        celex: { type: 'literal', value: celex },
        published: {
          type: 'literal',
          datatype: 'http://www.w3.org/2001/XMLSchema#date',
          value: published,
        },
        title: { type: 'literal', 'xml:lang': 'en', value: title },
      })),
    },
  });

/** A finished check that found `acts`, those of the 16 December file unless given. */
export const checkOf = (
  acts: readonly Act[] = COUNTED,
  checkedAt = '2026-12-31T04:02:00.000Z',
): RegulationCheck => ({
  checkedAt,
  regulations: acts
    .map(([celex, publishedOn]) => ({ celex, publishedOn }))
    .sort((a, b) => a.publishedOn.localeCompare(b.publishedOn) || a.celex.localeCompare(b.celex)),
});
