import { parse, type DefaultTreeAdapterTypes } from 'parse5';

/**
 * Small helpers over parse5. Every traversal is iterative: a hostile page with
 * thousands of nested tags must not overflow the stack.
 */
export type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const HIDDEN = new Set(['script', 'style', 'noscript', 'template', 'svg', 'title']);
const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'mark', 'q',
  's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

const isElement = (node: Node): node is Element => 'tagName' in node;
const childrenOf = (node: Node): Node[] => ('childNodes' in node ? node.childNodes : []);

export const attr = (el: Element | undefined, name: string): string | undefined =>
  el?.attrs.find((a) => a.name === name)?.value;

/** HTML elements below a node, in document order. SVG and MathML ones are left out. */
export function descendants(root: Node): Element[] {
  const found: Element[] = [];
  const stack = [...childrenOf(root)].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node) && node.namespaceURI === HTML_NAMESPACE) found.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found;
}

/** Visible text; `raw` keeps the content of scripts and titles. */
export function textOf(root: Node, { raw = false } = {}): string {
  const parts: string[] = [];
  const stack: (Node | string)[] = [...childrenOf(root)].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (typeof node === 'string') {
      parts.push(node);
    } else if (node.nodeName === '#text') {
      parts.push((node as DefaultTreeAdapterTypes.TextNode).value);
    } else if (isElement(node)) {
      if (!raw && HIDDEN.has(node.tagName)) continue;
      // Blocks are separated so that "<p>a</p><p>b</p>" counts as two words.
      const separator = INLINE.has(node.tagName) ? '' : ' ';
      parts.push(separator);
      stack.push(separator);
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }
  return parts.join('');
}

/** Name of an icon: the aria-label or the <title> of an SVG, or the aria-label of another element. */
export function iconLabel(root: Node): string | undefined {
  const stack = [...childrenOf(root)].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node)) {
      const label = attr(node, 'aria-label') ?? (node.tagName === 'title' ? textOf(node, { raw: true }) : '');
      if (label.trim()) return label;
    }
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return undefined;
}

export function parseHtml(html: string): { elements: Element[]; body?: Element } {
  const elements = descendants(parse(html));
  return { elements, body: elements.find((el) => el.tagName === 'body') };
}
