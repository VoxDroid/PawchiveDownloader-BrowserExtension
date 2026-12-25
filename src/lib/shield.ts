/**
 * The ads on the sites listen on the window for the first press on a page,
 * keep it from everything else and open a tab with it. A press on the paw
 * button or in the panel is not for the page: it is taken before the page's
 * own scripts can see it and handed on inside the extension's interface only.
 */

/** The element the extension's interface lives in (see entrypoints/content). */
export const HOST = 'pawchive-downloader';

export const PRESSES = [
  'pointerdown',
  'mousedown',
  'pointerup',
  'mouseup',
  'touchstart',
  'touchend',
  'click',
  'auxclick',
  'dblclick',
] as const;

/**
 * The copies made here. The extension's content scripts share a world that the
 * page's scripts cannot look into: none of theirs gets in.
 */
const world = globalThis as { pdlPresses?: WeakSet<Event> };
const copies = (world.pdlPresses ??= new WeakSet());

/** Whether a person did it, and no script of the page. */
export const byHand = (event: Event): boolean => event.isTrusted || copies.has(event);

/** The same press again, one that never leaves the shadow root it is sent in. */
function copyOf(event: MouseEvent): MouseEvent {
  const init: PointerEventInit = {
    bubbles: true,
    cancelable: true,
    composed: false,
    detail: event.detail,
    screenX: event.screenX,
    screenY: event.screenY,
    clientX: event.clientX,
    clientY: event.clientY,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    button: event.button,
    buttons: event.buttons,
  };
  if (!('pointerId' in event)) return new MouseEvent(event.type, init);
  const { pointerId, pointerType, isPrimary } = event as PointerEvent;
  return new PointerEvent(event.type, { ...init, pointerId, pointerType, isPrimary });
}

/** Listens on the window, which has to be before any script of the page. */
export function shieldPress(event: Event): void {
  // What is sent on from here, or made by a script, is left alone.
  if (!event.isTrusted) return;
  if ((event.target as Element | null)?.localName !== HOST) return;
  const inner = event.composedPath()[0]!;
  event.stopImmediatePropagation();
  // Nothing in the interface listens for touches; clicks follow them.
  if (event.type.startsWith('touch')) return;
  const copy = copyOf(event as MouseEvent);
  copies.add(copy);
  if (event.type === 'click') {
    // A copied click also does what the browser does for one (follow a link,
    // tick a box), so the real one must not do it, too. The browser takes back
    // what the real one did when it is over: the copy comes after that.
    event.preventDefault();
    setTimeout(() => inner.dispatchEvent(copy));
  } else if (!inner.dispatchEvent(copy)) event.preventDefault();
}
