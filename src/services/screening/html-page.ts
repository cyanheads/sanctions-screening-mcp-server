/**
 * @fileoverview Reading a list that its publisher keeps only as a table on a web
 * page. A page is not well-formed XML, so `parse5` builds its tree as a browser
 * would; these are the few things a list reader asks of that tree.
 * @module services/screening/html-page
 */

import { type DefaultTreeAdapterTypes, parse } from 'parse5';
import { layoutChanged } from '@/services/screening/document-ingest.js';
import { oneLine } from '@/services/screening/published-name.js';
import type { SourceCode } from '@/services/screening/types.js';

/** Any node of a page's tree. */
export type PageNode = DefaultTreeAdapterTypes.Node;
/** An element of a page's tree. */
export type PageElement = DefaultTreeAdapterTypes.Element;

/**
 * Parse a whole page. Throws {@link layoutChanged} for a body without `</html>` at
 * its end: a parser closes whatever a cut body left open, so its tables would
 * read as complete.
 */
export function parsePage(source: SourceCode, html: string): PageNode {
  if (!/<\/html>\s*$/iu.test(html.slice(-256))) {
    throw layoutChanged(source, 'the page ended before </html>.');
  }
  return parse(html);
}

/** True for an element, and not for a text, comment, or document node. */
export function isElement(node: PageNode): node is PageElement {
  return 'tagName' in node;
}

/** `node`'s own children, none for a text or comment node. */
export function childNodes(node: PageNode): readonly PageNode[] {
  return 'childNodes' in node ? node.childNodes : [];
}

/** Every element below `node`, in document order; only those of `tagNames` when any is named. */
export function elementsIn(node: PageNode, ...tagNames: readonly string[]): PageElement[] {
  return childNodes(node).flatMap((child) => {
    const below = elementsIn(child, ...tagNames);
    const named = isElement(child) && (tagNames.length === 0 || tagNames.includes(child.tagName));
    return named ? [child, ...below] : below;
  });
}

/** An element's attribute, undefined when it has none by that name. */
export function attributeOf(element: PageElement, name: string): string | undefined {
  return element.attrs.find((attribute) => attribute.name === name)?.value;
}

/** The text a node holds, each `<br>` a line break and all else as written. */
export function publishedText(node: PageNode): string {
  if ('value' in node) return node.value;
  if (isElement(node) && node.tagName === 'br') return '\n';
  return childNodes(node).map(publishedText).join('');
}

/** The text a node holds, on one line. */
export function lineText(node: PageNode): string {
  return oneLine(publishedText(node));
}
