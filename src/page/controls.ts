import { attr, childrenOf, isConcealed, isElement, type Element, type Node } from './dom';

/** Buttons and fields that software cannot understand: screen readers, and AI agents that act for a visitor. */
export interface Controls {
  /** Elements that only react to a click handler. */
  fakeButtons: string[];
  /** Fields without a label. */
  unlabelled: string[];
  /** Buttons without a name. */
  unnamed: string[];
}

/** What an element holds, whatever the depth. */
interface Summary {
  /** Text or label that everyone gets. */
  hasName: boolean;
  /** The same, hidden parts included: aria-labelledby may point to them. */
  hasText: boolean;
  /** Holds a link, a button or a field. */
  hasControl: boolean;
}
interface Place {
  node: Element;
  inHidden: boolean;
  /** The closest one around the element. */
  label?: Element;
  inControl: boolean;
}

/** Their text is not for people. `<title>` is the name of an SVG. */
const NOT_TEXT = new Set(['script', 'style', 'noscript', 'template']);
const FIELDS = new Set(['input', 'select', 'textarea']);
/** Submit and reset buttons have a default text, unless their value is empty. */
const BUTTON_INPUTS = new Set(['submit', 'reset', 'button', 'image']);
const REAL = new Set(['a', 'button', 'input', 'select', 'textarea', 'label', 'summary', 'option', 'html', 'body', 'form', 'video', 'audio']);
/** The keyboard reaches them through the list that holds them, often without a tabindex. */
const MANAGED_ROLES = new Set(['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'treeitem', 'gridcell']);
/** Handlers that only stop the event do nothing for the visitor. */
const NO_ACTION = /^(\s|;|return(\s+(true|false))?|(window\.)?(event|e)\.(stopPropagation|stopImmediatePropagation|preventDefault)\(\))*$/;

const has = (el: Element, name: string) => Boolean(attr(el, name)?.trim());
const roleOf = (el: Element) => attr(el, 'role')?.trim().toLowerCase().split(/\s+/)[0] ?? '';
const typeOf = (el: Element) => (attr(el, 'type') ?? '').trim().toLowerCase();
const isLink = (el: Element) => el.tagName === 'a' && attr(el, 'href') !== undefined;
const isButton = (el: Element) => el.tagName === 'button' || roleOf(el) === 'button' || (el.tagName === 'input' && BUTTON_INPUTS.has(typeOf(el)));
const isField = (el: Element) => FIELDS.has(el.tagName) && !isButton(el) && typeOf(el) !== 'hidden';
const isFocusable = (el: Element) =>
  MANAGED_ROLES.has(roleOf(el)) || (has(el, 'role') && attr(el, 'tabindex') !== undefined) || (attr(el, 'contenteditable') ?? 'false') !== 'false';

const MAX_TEXT = 60;
const short = (text: string) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1)}…` : clean;
};

/** Start of the text: elements in one another must not be read again and again to the end. */
function startOf(el: Element): string {
  let text = '';
  const stack: Node[] = [...childrenOf(el)].reverse();
  for (let seen = 0; stack.length && seen < 200 && text.length <= MAX_TEXT * 2; seen++) {
    const node = stack.pop()!;
    if (node.nodeName === '#text' && 'value' in node) text += `${node.value.slice(0, 1000).replace(/\s+/g, ' ')} `;
    else if (isElement(node) && !isConcealed(node) && !NOT_TEXT.has(node.tagName) && node.tagName !== 'svg' && childrenOf(node).length <= 1000) stack.push(...[...childrenOf(node)].reverse());
  }
  return short(text);
}

function describe(el: Element): string {
  const id = ['id', 'name', 'class', 'type'].flatMap((name) => (has(el, name) ? [` ${name}="${short(attr(el, name)!)}"`] : []))[0] ?? '';
  const text = startOf(el);
  return `<${el.tagName}${id}>${text ? ` "${text}"` : ''}`;
}

/** Every element, each one before those it holds. */
function placesIn(body: Element): Place[] {
  const places: Place[] = [];
  const stack: Place[] = [{ node: body, inHidden: false, inControl: false }];
  while (stack.length) {
    const place = stack.pop()!;
    const { node } = place;
    places.push(place);
    const inside = {
      inHidden: place.inHidden || isConcealed(node),
      label: node.tagName === 'label' ? node : place.label,
      inControl: place.inControl || isLink(node) || node.tagName === 'button' || node.tagName === 'label',
    };
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (isElement(child)) stack.push({ node: child, ...inside });
    }
  }
  return places;
}

/** From the deepest elements up, so that each one is read once. */
function summarize(places: Place[]): Map<Element, Summary> {
  const summaries = new Map<Element, Summary>();
  for (let i = places.length - 1; i >= 0; i--) {
    const { node } = places[i]!;
    const summary: Summary = { hasName: false, hasText: false, hasControl: false };
    summaries.set(node, summary);
    if (NOT_TEXT.has(node.tagName)) continue;
    for (const child of childrenOf(node)) {
      if (child.nodeName === '#text' && 'value' in child) {
        if (child.value.trim()) summary.hasName = summary.hasText = true;
      } else if (isElement(child)) {
        const inner = summaries.get(child)!;
        const isShown = !isConcealed(child);
        // The choices or the content of a field are not the name of what is around it.
        if (!FIELDS.has(child.tagName)) {
          const isNamed = ['aria-label', 'title'].some((name) => has(child, name)) || (child.tagName === 'img' && has(child, 'alt'));
          summary.hasText ||= isNamed || inner.hasText;
          summary.hasName ||= isShown && (isNamed || inner.hasName);
        }
        summary.hasControl ||= isShown && (inner.hasControl || isLink(child) || isButton(child) || isField(child));
      }
    }
  }
  return summaries;
}

export function readControls(body: Element | undefined): Controls {
  const found: Controls = { fakeButtons: [], unlabelled: [], unnamed: [] };
  if (!body) return found;
  const places = placesIn(body);
  const summaries = summarize(places);

  const byId = new Map<string, Element>();
  const labelled = new Set<string>();
  for (const { node } of places) {
    const id = attr(node, 'id')?.trim();
    if (id && !byId.has(id)) byId.set(id, node);
    if (node.tagName === 'label' && has(node, 'for') && summaries.get(node)!.hasText) labelled.add(attr(node, 'for')!.trim());
  }
  const isLabelled = ({ node: el, label }: Place) =>
    has(el, 'aria-label') || has(el, 'title') ||
    (attr(el, 'aria-labelledby') ?? '').split(/\s+/).some((id) => byId.has(id) && (summaries.get(byId.get(id)!)!.hasText || has(byId.get(id)!, 'aria-label'))) ||
    labelled.has(attr(el, 'id')?.trim() ?? '') || (label !== undefined && summaries.get(label)!.hasName);
  const isNamedInput = (el: Element) => {
    const type = typeOf(el);
    if (type === 'image') return has(el, 'alt');
    return has(el, 'value') || (type !== 'button' && attr(el, 'value') === undefined);
  };

  for (const place of places) {
    const { node, inHidden, inControl } = place;
    if (inHidden || isConcealed(node)) continue;
    if (isButton(node)) {
      const isNamed = isLabelled(place) || (node.tagName === 'input' ? isNamedInput(node) : summaries.get(node)!.hasName);
      if (!isNamed) found.unnamed.push(describe(node));
    } else if (isField(node) && !isLabelled(place)) {
      const placeholder = has(node, 'placeholder') ? `, only a placeholder: "${short(attr(node, 'placeholder')!)}"` : '';
      found.unlabelled.push(describe(node) + placeholder);
    }
    if (NO_ACTION.test(attr(node, 'onclick') ?? '') || inControl || isFocusable(node)) continue;
    // A clickable card that holds a real link can be used through this link.
    if ((!REAL.has(node.tagName) || (node.tagName === 'a' && !isLink(node))) && !summaries.get(node)!.hasControl) found.fakeButtons.push(describe(node));
  }
  return found;
}
