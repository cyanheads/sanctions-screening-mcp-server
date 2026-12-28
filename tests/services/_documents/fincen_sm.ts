/**
 * @fileoverview FinCEN's special measures page in its own markup, unquoted attributes
 * included, in the smallest form its reader accepts: the table's header, one
 * institution, and the row of footnotes.
 * @module tests/services/_documents/fincen_sm
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

/** A cell that says nothing. */
export const BLANK = '&nbsp;';

/** One row of the table: the name, then its Finding, Proposed, Final, and Rescinded cells. */
export const row = (...cells: readonly string[]) =>
  `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`;

/** A date as the table prints it, linked to its notice. */
export const dated = (date: string, href = '/system/files/shared/notice.pdf') =>
  `<a href=${href}>${date}</a>`;

export const HEADER = `<tr>${[BLANK, 'Finding**', 'Notice of Proposed Rulemaking', 'Final Rule', 'Rescinded'].map((title) => `<th data-label="Column Header">${title}</th>`).join('')}</tr>`;

/** The row that ends the table, trimmed to four of its six notes. */
export const FOOTNOTES =
  '<tr><td colspan=5><p>* <a href=https://www.govinfo.gov/content/pkg/FR-2004-09-30/pdf/04-22009.pdf>9/30/04 notice extended the comment period</a><br>** For any institutions/jurisdictions without a link in this column, FinCEN issued the finding in the same notice as the proposed rulemaking in the adjacent column.</p><p>*****<a href=/system/files/2025-08/Commercial-Bank-of-Syria-Exceptive-Relief.pdf>Notice of Exceptive Relief&nbsp;</a></p><p>******<a href=https://www.federalregister.gov/documents/2026/07/24/2026-15030/proposed-amendment>7/22/2026 notice extended the comment period</a></p></td></tr>';

export const MEXC_GLOBAL = row(
  'MEXC Global',
  BLANK,
  BLANK,
  `${dated('11/06/2026', 'https://www.federalregister.gov/documents/2026/11/10/2026-22962/order')} (Order)<br>${dated('12/08/2026', 'https://www.federalregister.gov/public-inspection/2026-24887/amended')} (Amended Order)`,
  BLANK,
);

/** A whole page around the table's rows. */
export const fincenPage = (...rows: readonly string[]) => `<!DOCTYPE html>
<html lang=en><head><meta charset=utf-8><title>Special Measures | FinCEN.gov</title></head><body>
<main id=content><h1>Special Measures</h1><table id=another><tr><td>Search</td></tr></table>
<table class="table usa-table" id=special-measures-table><thead scope=col>${rows[0] ?? ''}</thead><tbody>${rows.slice(1).join('')}</tbody></table>
<ul><li><a href=/resources><span>Resources</span></a></ul></main>
</body></html>
`;

/** Every address the reader requests under the default settings, and what it answers. */
export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.fincenSm, fincenPage(HEADER, MEXC_GLOBAL, FOOTNOTES)],
]);

/** An entry {@link responses} yields. */
export const entryId = 'mexc-global';
