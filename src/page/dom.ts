import { parse, type DefaultTreeAdapterTypes } from 'parse5';

/**
 * Small helpers over parse5. Every traversal is iterative: a hostile page with
 * thousands of nested tags must not overflow the stack.
 */
export type Element = DefaultTreeAdapterTypes.Element;
export type Node = DefaultTreeAdapterTypes.Node;

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
export const HIDDEN = new Set(['script', 'style', 'noscript', 'template', 'svg', 'title']);
export const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'mark', 'q',
  's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

export const isElement = (node: Node): node is Element => 'tagName' in node;
export const childrenOf = (node: Node): Node[] => ('childNodes' in node ? node.childNodes : []);

export const attr = (el: Element | undefined, name: string): string | undefined =>
  el?.attrs.find((a) => a.name === name)?.value;

/** Hidden by its own attributes: style sheets are not read. */
export const isConcealed = (el: Element): boolean =>
  attr(el, 'hidden') !== undefined || attr(el, 'aria-hidden') === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attr(el, 'style') ?? '');

/** Parts repeated on every page, or that are not text to read. */
export const BOILERPLATE: ReadonlySet<string> = new Set(['nav', 'header', 'footer', 'aside', 'form', 'button', 'select', 'dialog']);

/** The same parts, when they are only marked for screen readers. */
const ROLES: Record<string, string> = {
  navigation: 'nav', menu: 'nav', menubar: 'nav', search: 'nav', banner: 'header', contentinfo: 'footer', complementary: 'aside', dialog: 'dialog',
};
export const isSkipped = (el: Element, skip: ReadonlySet<string>) => {
  const role = attr(el, 'role')?.trim().toLowerCase() ?? '';
  return skip.has(el.tagName) || (Object.hasOwn(ROLES, role) && skip.has(ROLES[role]!));
};

/** HTML elements below a node, in document order. SVG, MathML and `skip` tags are left out. */
export function descendants(root: Node, skip?: ReadonlySet<string>): Element[] {
  const found: Element[] = [];
  const stack = [...childrenOf(root)].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (skip && isElement(node) && isSkipped(node, skip)) continue;
    if (isElement(node) && (node.namespaceURI as string) === HTML_NAMESPACE) found.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}

interface TextOptions {
  raw?: boolean;
  skip?: ReadonlySet<string>;
  /** Marks the limits of blocks with a "|". */
  breaks?: boolean;
}

/** Visible text; `raw` keeps the content of scripts and titles. */
export function textOf(root: Node, { raw = false, skip, breaks = false }: TextOptions = {}): string {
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
      if (skip && isSkipped(node, skip)) {
        // Not a plain space: words around a removed link are not a phrase.
        parts.push(' | ');
        continue;
      }
      // Blocks are separated so that "<p>a</p><p>b</p>" counts as two words.
      const separator = INLINE.has(node.tagName) ? '' : breaks ? ' | ' : ' ';
      parts.push(separator);
      stack.push(separator);
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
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
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return undefined;
}

export function parseHtml(html: string): { elements: Element[]; body?: Element } {
  const elements = descendants(parse(html));
  return { elements, body: elements.find((el) => el.tagName === 'body') };
}
