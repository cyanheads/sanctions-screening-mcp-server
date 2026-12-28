/**
 * @fileoverview The few things a list reader asks of a web page's tree.
 * @module tests/services/html-page.test
 */

import { describe, expect, it } from 'vitest';
import {
  attributeOf,
  elementsIn,
  lineText,
  parsePage,
  publishedText,
} from '@/services/screening/html-page.js';

const PAGE = `<!DOCTYPE html><html><body>
  <!-- <table id="old"></table> -->
  <table id="list"><tr><th>Name</th></tr>
    <tr><td>Caf&eacute; &amp;\n   Sons<br>Ltd<td>2024
  </table>
</body></html>
`;

describe('parsePage', () => {
  it('reads tables as a browser does: tags closed, entities decoded, comments left out', () => {
    const page = parsePage('fincen_sm', PAGE);
    const tables = elementsIn(page, 'table');
    expect(tables.map((table) => attributeOf(table, 'id'))).toEqual(['list']);
    expect(attributeOf(tables[0]!, 'class')).toBeUndefined();
    const cells = elementsIn(page, 'th', 'td');
    expect(cells.map(lineText)).toEqual(['Name', 'Café & Sons Ltd', '2024']);
    expect(publishedText(cells[1]!)).toBe('Café &\n   Sons\nLtd');
  });

  it.each([
    ['cut inside its table', PAGE.slice(0, PAGE.indexOf('2024'))],
    ['cut before its last tag', PAGE.replace('</html>', '')],
    ['empty', ''],
  ])('fails a page that is %s', (_case, body) => {
    expect(() => parsePage('fincen_sm', body)).toThrow(
      expect.objectContaining({ data: { source: 'fincen_sm', reason: 'layout_changed' } }),
    );
  });
});
