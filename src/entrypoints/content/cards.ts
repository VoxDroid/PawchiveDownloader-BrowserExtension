import { call } from '../../lib/messages';
import type { PostRef } from '../../lib/jobs/types';
import { qualify, siteFromHost } from '../../lib/pawchive/sites';
import { cardKey, page, toggleCard } from './page.svelte';

/**
 * Adds selection boxes and "downloaded" and "seen" marks to the site's post
 * cards (`article.post-card[data-id][data-service][data-user]`). These live in
 * the page's own DOM, so their styles are prefixed and injected.
 *
 * Every node this adds, and the style, carries the id of the content script
 * that owns it: when the extension updates or reloads, the old content script
 * is torn down while the new one already runs on the same page, and it must
 * only take away what is its own.
 */

const STYLE_ID = 'pdl-card-style';
const CHECK = 'pdl-card-check';
const MARK = 'pdl-card-mark';
const READ = 'pdl-card-read';
const OWN = [CHECK, MARK, READ];
const CARD = 'article.post-card[data-id]';

const CSS = `
.post-card.pdl-card { position: relative; }
.pdl-selecting .post-card.pdl-card { cursor: pointer; }
.pdl-selecting .post-card.pdl-card:hover { box-shadow: 0 0 0 3px #fff; }
.post-card.pdl-card.pdl-selected { box-shadow: 0 0 0 5px var(--pdl-act, #ff6b35); }
.${CHECK} { position: absolute; top: 0; left: 0; z-index: 5; width: 38px; height: 38px; border: 0; border-radius: 0; background: rgba(14,12,19,.78); display: none; place-items: center; padding: 0; cursor: pointer; transition: background-color 140ms linear; }
.${CHECK}::before { content: ''; grid-area: 1 / 1; width: 16px; height: 16px; border: 2px solid #fff; }
.${CHECK}:hover { background: #0e0c13; }
.${CHECK} svg { grid-area: 1 / 1; width: 26px; height: 26px; fill: none; stroke: var(--pdl-act-text, #1b0a02); stroke-width: 2.6; stroke-dasharray: 17; stroke-dashoffset: 17; transition: stroke-dashoffset 200ms cubic-bezier(.16,1,.3,1); }
.pdl-selecting .${CHECK} { display: grid; }
.pdl-selected .${CHECK} { background: var(--pdl-act, #ff6b35); }
.pdl-selected .${CHECK}::before { display: none; }
.pdl-selected .${CHECK} svg { stroke-dashoffset: 0; }
.${MARK}, .${READ} { position: absolute; right: 0; z-index: 5; padding: 0 10px; border-radius: 0; font: 700 13px/26px 'PDL JetBrains Mono', ui-monospace, monospace; color: #fff; pointer-events: none; }
.${MARK} { top: 0; background: #0b6b41; }
.${READ} { bottom: 0; background: #3a3550; }
`;

function cardRef(card: HTMLElement): (PostRef & { title: string }) | null {
  const { id, service, user } = card.dataset;
  if (!id || !service || !user) return null;
  const title = card.querySelector('.post-card__header')?.textContent?.trim() ?? '';
  // Kemono and Coomer cards name the bare service; keys carry the site.
  const site = siteFromHost(location.hostname)!;
  return { service: qualify(site, service), creatorId: user, postId: id, title };
}

const nameOf = (card: HTMLElement) =>
  card.querySelector('.post-card__header')?.textContent?.trim() || card.dataset.id;

function checkSvg(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M3 8.500l3.500 3.500L13 4.500');
  svg.append(path);
  return svg;
}

/** One of the nodes this adds to cards (a box or a mark). */
function isOwnNode(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && OWN.some((c) => node.classList.contains(c));
}

/** A card, or something holding cards, came or went. */
function holdsCards(node: Node): boolean {
  return node instanceof Element && (node.matches(CARD) || node.querySelector(CARD) !== null);
}

export interface CardController {
  scan(): void;
  setSelecting(on: boolean): void;
  sync(): void;
  /** What the selection boxes are called, in the language chosen now. */
  relabel(label: string): void;
  markDownloaded(enabled: boolean, label: string): Promise<void>;
  /** Marks the posts opened before (read markers). */
  markRead(enabled: boolean, label: string): Promise<void>;
  /** Follows the page: cards that come and go, and nodes taken away. */
  observe(): () => void;
  destroy(): void;
}

export function createCardController(selectLabel: string): CardController {
  const owner = `pdl-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const elements = new Map<string, HTMLElement>();
  const listening = new WeakSet<HTMLElement>();
  /** Nodes this controller removed itself: not a reason to look again. */
  const removedByUs = new WeakSet<Node>();
  /** The latest marking run of each kind; an older one keeps its hands off. */
  const runs = { [MARK]: 0, [READ]: 0 };
  let lastKeys = '';
  let lastClicked: number | null = null;

  function own<T extends HTMLElement>(el: T): T {
    el.dataset.pdlOwner = owner;
    return el;
  }

  function remove(el: Element) {
    removedByUs.add(el);
    el.remove();
  }

  /** The style, put back when it went missing (taken by another instance). */
  function ensureStyle() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.append(style);
    }
    own(style as HTMLStyleElement);
  }

  function onCardClick(event: MouseEvent) {
    if (!page.selecting) return;
    const card = (event.currentTarget as HTMLElement).closest<HTMLElement>('.post-card');
    if (!card) return;
    event.preventDefault();
    event.stopPropagation();
    const ref = cardRef(card);
    if (!ref) return;
    const index = page.cards.findIndex((c) => cardKey(c) === cardKey(ref));
    // Shift-click selects the whole range since the last click.
    if (event.shiftKey && lastClicked !== null && index >= 0) {
      const [from, to] = lastClicked < index ? [lastClicked, index] : [index, lastClicked];
      for (const c of page.cards.slice(from, to + 1)) toggleCard(c, true);
    } else {
      toggleCard(ref);
    }
    lastClicked = index;
    sync();
  }

  /** Exactly one selection box per card, owned by this controller. */
  function prepare(card: HTMLElement) {
    own(card).classList.add('pdl-card');
    const boxes = card.querySelectorAll<HTMLElement>(`:scope > .${CHECK}`);
    if (boxes.length === 0) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = CHECK;
      button.append(checkSvg());
      card.prepend(own(button));
    } else {
      own(boxes[0] as HTMLElement);
      for (const extra of [...boxes].slice(1)) remove(extra);
    }
    if (!listening.has(card)) {
      listening.add(card);
      card.addEventListener('click', onCardClick, true);
    }
  }

  function scan() {
    ensureStyle();
    const found: Array<PostRef & { title: string }> = [];
    elements.clear();
    for (const card of document.querySelectorAll<HTMLElement>(CARD)) {
      const ref = cardRef(card);
      if (!ref) continue;
      found.push(ref);
      elements.set(cardKey(ref), card);
      prepare(card);
    }
    // The list is only replaced when it changed: everything that follows
    // it (the marks, the selection bar) runs again only then.
    const keys = found.map(cardKey).join('\n');
    if (keys !== lastKeys) {
      lastKeys = keys;
      page.cards = found;
      page.cardsRev += 1;
    }
    sync();
  }

  function sync() {
    document.documentElement.classList.toggle('pdl-selecting', page.selecting);
    for (const [key, card] of elements) {
      const on = Boolean(page.selected[key]);
      card.classList.toggle('pdl-selected', on);
      for (const box of card.querySelectorAll(`:scope > .${CHECK}`)) {
        box.setAttribute('aria-pressed', String(on));
        box.setAttribute('aria-label', `${selectLabel}: ${nameOf(card)}`);
      }
    }
  }

  function relabel(label: string) {
    selectLabel = label;
    sync();
  }

  /**
   * Puts mark `cls` on the cards `known` names, changing only what differs:
   * one mark per card, never removed and added again, so the page stays
   * still. Only the latest run applies its answer.
   */
  async function mark(
    cls: typeof MARK | typeof READ,
    enabled: boolean,
    label: string,
    known: (keys: string[]) => Promise<string[]>,
  ): Promise<void> {
    const run = ++runs[cls];
    const keys = [...elements.keys()];
    const wanted = new Set(
      enabled && keys.length ? await known(keys).catch(() => [] as string[]) : [],
    );
    if (run !== runs[cls]) return;
    for (const [key, card] of elements) {
      const marks = [...card.querySelectorAll<HTMLElement>(`:scope > .${cls}`)];
      if (!wanted.has(key)) {
        for (const m of marks) remove(m);
        continue;
      }
      const [first, ...extra] = marks;
      for (const m of extra) remove(m);
      if (first) {
        if (first.textContent !== label) first.textContent = label;
        own(first);
      } else {
        const span = document.createElement('span');
        span.className = cls;
        span.textContent = label;
        card.append(own(span));
      }
    }
  }

  function observe() {
    let pending = 0;
    let forceMarks = false;
    const later = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        scan();
        // Marks taken away from outside (another instance going): put back.
        if (forceMarks) page.cardsRev += 1;
        forceMarks = false;
      });
    };
    const body = new MutationObserver((records) => {
      let relevant = false;
      for (const record of records) {
        for (const node of record.addedNodes) {
          // The marks and boxes this adds are no news.
          if (!isOwnNode(node) && holdsCards(node)) relevant = true;
        }
        for (const node of record.removedNodes) {
          if (isOwnNode(node)) {
            if (!removedByUs.has(node)) relevant = forceMarks = true;
          } else if (holdsCards(node)) relevant = true;
        }
      }
      if (relevant) later();
    });
    body.observe(document.body, { childList: true, subtree: true });
    // The style taken out of the head (by another instance): put it back.
    const head = new MutationObserver(() => {
      if (!document.getElementById(STYLE_ID)) ensureStyle();
    });
    head.observe(document.head, { childList: true });
    return () => {
      cancelAnimationFrame(pending);
      body.disconnect();
      head.disconnect();
    };
  }

  return {
    scan,
    sync,
    relabel,
    observe,
    setSelecting(on: boolean) {
      page.selecting = on;
      if (!on) lastClicked = null;
      sync();
    },
    markDownloaded: (enabled, label) =>
      mark(MARK, enabled, label, (keys) => call('history:known-posts', { keys })),
    markRead: (enabled, label) =>
      mark(READ, enabled, label, (keys) => call('reads:known', { keys })),
    destroy() {
      runs[MARK] += 1;
      runs[READ] += 1;
      const mine = (el: Element | null) =>
        el instanceof HTMLElement && el.dataset.pdlOwner === owner;
      for (const card of document.querySelectorAll<HTMLElement>(CARD)) {
        card.removeEventListener('click', onCardClick, true);
        for (const node of card.querySelectorAll(OWN.map((c) => `:scope > .${c}`).join(',')))
          if (mine(node)) remove(node);
        if (mine(card)) {
          card.classList.remove('pdl-card', 'pdl-selected');
          delete card.dataset.pdlOwner;
        }
      }
      elements.clear();
      const style = document.getElementById(STYLE_ID);
      if (mine(style)) {
        document.documentElement.classList.remove('pdl-selecting');
        style?.remove();
      }
    },
  };
}
