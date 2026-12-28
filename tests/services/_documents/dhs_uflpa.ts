/**
 * @fileoverview The smallest page the UFLPA Entity List's reader accepts: one
 * company under each section that has entities.
 * @module tests/services/_documents/dhs_uflpa
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

const table = (description: string, clause: string, name: string, date: string) =>
  `<p><strong>${description}</strong><br><a href="#">Section 2(d)(2)(B)(${clause})</a></p><table><thead><tr><th>Name of Entity</th><th>Effective Date</th></tr></thead><tbody><tr><td>${name}</td><td>${date}</td></tr></tbody></table>`;

const page = `<!DOCTYPE html>
<html lang="en"><body>
${table('A list of entities in Xinjiang that use forced labor', 'i', 'Hetian Taida Apparel Co., Ltd', 'June 21, 2022')}
${table('A list of entities working with the government of Xinjiang', 'ii', 'COFCO Sugar Holdings Co., Ltd.', 'December 11, 2023')}
${table('A list of entities that source material from Xinjiang', 'v', 'Esquel Group', 'November 1, 2024')}
<div class="last-updated"><span>Last Updated:</span> 10/28/2026</div>
</body></html>
`;

export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.dhsUflpa, page],
]);

export const entryId = 'cofco-sugar-holdings-co-ltd';
