import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/messages', () => ({ call: vi.fn() }));

import { call } from '../../src/lib/messages';
import { createCardController } from '../../src/entrypoints/content/cards';
import { cardKey, page } from '../../src/entrypoints/content/page.svelte';

const mocked = vi.mocked(call) as unknown as ReturnType<typeof vi.fn>;

function addCards(ids: string[]) {
  const grid = document.createElement('div');
  grid.className = 'card-list__items';
  for (const id of ids) {
    const card = document.createElement('article');
    card.className = 'post-card';
    card.dataset.id = id;
    card.dataset.service = 'patreon';
    card.dataset.user = '42';
    card.innerHTML = `<a href="#"><header class="post-card__header">Post ${id}</header></a>`;
    grid.append(card);
  }
  document.body.append(grid);
}

const cardsEl = () => [...document.querySelectorAll<HTMLElement>('article.post-card')];
const marks = (card: HTMLElement) => card.querySelectorAll(':scope > .pdl-card-mark');
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** Answers `history:known-posts` with every key; others with none. */
function knowAll() {
  mocked.mockImplementation(async (type: string, req: { keys: string[] }) =>
    type === 'history:known-posts' ? req.keys : [],
  );
}

describe('card marks', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.getElementById('pdl-card-style')?.remove();
    page.selecting = false;
    page.selected = {};
    knowAll();
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('adds one box per card and lists the cards', () => {
    addCards(['1', '2', '3']);
    const cards = createCardController('Select');
    cards.scan();
    cards.scan();
    expect(page.cards.map((c) => c.postId)).toEqual(['1', '2', '3']);
    for (const card of cardsEl())
      expect(card.querySelectorAll(':scope > .pdl-card-check')).toHaveLength(1);
    expect(document.getElementById('pdl-card-style')).not.toBeNull();
    cards.destroy();
  });

  it('replaces the card list only when the cards changed', () => {
    addCards(['1', '2']);
    const cards = createCardController('Select');
    cards.scan();
    const list = page.cards;
    const rev = page.cardsRev;
    cards.scan();
    expect(page.cards).toBe(list);
    expect(page.cardsRev).toBe(rev);
    addCards(['3']);
    cards.scan();
    expect(page.cards).not.toBe(list);
    expect(page.cardsRev).toBe(rev + 1);
    cards.destroy();
  });

  it('never doubles a mark when runs overlap', async () => {
    addCards(['1', '2']);
    const cards = createCardController('Select');
    cards.scan();
    const answers: Array<() => void> = [];
    mocked.mockImplementation(
      (_type: string, req: { keys: string[] }) =>
        new Promise((resolve) => answers.push(() => resolve(req.keys))),
    );
    const runs = [
      cards.markDownloaded(true, 'Saved'),
      cards.markDownloaded(true, 'Saved'),
      cards.markDownloaded(true, 'Saved'),
    ];
    // Answered out of order: the oldest last.
    answers[2]!();
    answers[1]!();
    answers[0]!();
    await Promise.all(runs);
    for (const card of cardsEl()) expect(marks(card)).toHaveLength(1);
    cards.destroy();
  });

  it('keeps the same mark node when nothing changed', async () => {
    addCards(['1']);
    const cards = createCardController('Select');
    cards.scan();
    await cards.markDownloaded(true, 'Saved');
    const first = marks(cardsEl()[0]!)[0];
    await cards.markDownloaded(true, 'Saved');
    expect(marks(cardsEl()[0]!)[0]).toBe(first);
    await cards.markDownloaded(true, 'Downloaded');
    expect(marks(cardsEl()[0]!)[0]).toBe(first);
    expect(first?.textContent).toBe('Downloaded');
    await cards.markDownloaded(false, 'Downloaded');
    expect(marks(cardsEl()[0]!)).toHaveLength(0);
    cards.destroy();
  });

  it('puts the read mark only on the posts read', async () => {
    addCards(['1', '2']);
    const cards = createCardController('Select');
    cards.scan();
    const read = cardKey(page.cards[1]!);
    mocked.mockImplementation(async (type: string) => (type === 'reads:known' ? [read] : []));
    await cards.markRead(true, 'Seen');
    const [one, two] = cardsEl();
    expect(one!.querySelectorAll('.pdl-card-read')).toHaveLength(0);
    expect(two!.querySelectorAll('.pdl-card-read')).toHaveLength(1);
    cards.destroy();
  });

  it('does not rescan on its own marks and boxes', async () => {
    addCards(['1', '2']);
    const cards = createCardController('Select');
    cards.scan();
    const stop = cards.observe();
    const rev = page.cardsRev;
    const list = page.cards;
    await cards.markDownloaded(true, 'Saved');
    await cards.markDownloaded(false, 'Saved');
    await cards.markDownloaded(true, 'Saved');
    await settle();
    expect(page.cardsRev).toBe(rev);
    expect(page.cards).toBe(list);
    stop();
    cards.destroy();
  });

  it('picks up cards the site adds', async () => {
    addCards(['1']);
    const cards = createCardController('Select');
    cards.scan();
    const stop = cards.observe();
    addCards(['2']);
    await vi.waitFor(() => expect(page.cards.map((c) => c.postId)).toEqual(['1', '2']));
    expect(cardsEl()[1]!.querySelectorAll('.pdl-card-check')).toHaveLength(1);
    stop();
    cards.destroy();
  });

  it('puts its style back when it is taken away', async () => {
    addCards(['1']);
    const cards = createCardController('Select');
    cards.scan();
    const stop = cards.observe();
    document.getElementById('pdl-card-style')!.remove();
    await settle();
    expect(document.getElementById('pdl-card-style')).not.toBeNull();
    stop();
    cards.destroy();
  });

  it('leaves a newer instance alone when an old one goes', async () => {
    addCards(['1', '2']);
    const old = createCardController('Select');
    old.scan();
    await old.markDownloaded(true, 'Saved');
    // The extension updated: a new content script takes over the same page.
    const fresh = createCardController('Select');
    fresh.scan();
    const stop = fresh.observe();
    const rev = page.cardsRev;
    old.destroy();
    // The old marks went with the old instance; the new one is told to mark.
    await vi.waitFor(() => expect(page.cardsRev).toBe(rev + 1));
    expect(document.getElementById('pdl-card-style')).not.toBeNull();
    for (const card of cardsEl()) {
      expect(card.classList.contains('pdl-card')).toBe(true);
      expect(card.querySelectorAll(':scope > .pdl-card-check')).toHaveLength(1);
    }
    await fresh.markDownloaded(true, 'Saved');
    for (const card of cardsEl()) expect(marks(card)).toHaveLength(1);
    stop();
    fresh.destroy();
    expect(document.getElementById('pdl-card-style')).toBeNull();
    for (const card of cardsEl()) {
      expect(card.classList.contains('pdl-card')).toBe(false);
      expect(card.querySelectorAll('.pdl-card-check, .pdl-card-mark')).toHaveLength(0);
    }
  });

  it('drops the answer of a run that was overtaken by destroy', async () => {
    addCards(['1']);
    const cards = createCardController('Select');
    cards.scan();
    let answer: (keys: string[]) => void = () => {};
    mocked.mockImplementation(
      (_type: string, req: { keys: string[] }) =>
        new Promise<string[]>((resolve) => (answer = () => resolve(req.keys))),
    );
    const run = cards.markDownloaded(true, 'Saved');
    cards.destroy();
    answer([]);
    await run;
    expect(marks(cardsEl()[0]!)).toHaveLength(0);
  });
});
