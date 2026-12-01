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
.post-card.pdl-card { position: relative; transition: transform 160ms cubic-bezier(.2,.8,.2,1), box-shadow 160ms cubic-bezier(.2,.8,.2,1); }
.pdl-selecting .post-card.pdl-card { cursor: pointer; }
.pdl-selecting .post-card.pdl-card:hover { transform: translateY(-2px); }
.post-card.pdl-card.pdl-selected { box-shadow: 0 0 0 3px var(--pdl-accent, #8b7cf6), 0 10px 28px -10px var(--pdl-accent, #8b7cf6); border-radius: 10px; }
.${CHECK} { position: absolute; top: 8px; left: 8px; z-index: 5; width: 26px; height: 26px; border-radius: 8px; border: 2px solid rgba(255,255,255,.85); background: rgba(10,12,18,.55); backdrop-filter: blur(4px); display: none; place-items: center; padding: 0; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.4); transition: background-color 140ms ease, border-color 140ms ease, transform 160ms cubic-bezier(.34,1.56,.64,1); }
.${CHECK}:hover { transform: scale(1.08); }
.${CHECK} svg { width: 15px; height: 15px; fill: none; stroke: #fff; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 16; stroke-dashoffset: 16; transition: stroke-dashoffset 200ms cubic-bezier(.16,1,.3,1); }
.pdl-selecting .${CHECK} { display: grid; }
.pdl-selected .${CHECK} { background: var(--pdl-accent, #8b7cf6); border-color: var(--pdl-accent, #8b7cf6); }
.pdl-selected .${CHECK} svg { stroke-dashoffset: 0; }
.${MARK} { position: absolute; top: 8px; right: 8px; z-index: 5; padding: 2px 8px; border-radius: 99px; font: 600 11px/18px 'PDL JetBrains Mono', ui-monospace, monospace; letter-spacing: .02em; color: #fff; background: rgba(18,164,107,.92); box-shadow: 0 2px 8px rgba(0,0,0,.35); pointer-events: none; }
.${READ} { position: absolute; bottom: 8px; right: 8px; z-index: 5; padding: 2px 8px; border-radius: 99px; font: 600 11px/18px 'PDL JetBrains Mono', ui-monospace, monospace; letter-spacing: .02em; color: #fff; background: rgba(70,76,104,.9); box-shadow: 0 2px 8px rgba(0,0,0,.35); pointer-events: none; }
`;

function cardRef(card: HTMLElement): (PostRef & { title: string }) | null {
  const { id, service, user } = card.dataset;
  if (!id || !service || !user) return null;
  const title = card.querySelector('.post-card__header')?.textContent?.trim() ?? '';
  // Kemono and Coomer cards name the bare service; keys carry the site.
  const site = siteFromHost(location.hostname) ?? 'pawchive';
  return { service: qualify(site, service), creatorId: user, postId: id, title };
}

function checkSvg(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M3.5 8.5l3 3 6-7');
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
      button.setAttribute('aria-label', selectLabel);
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
    for (const [key, card] of elements)
      card.classList.toggle('pdl-selected', Boolean(page.selected[key]));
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
