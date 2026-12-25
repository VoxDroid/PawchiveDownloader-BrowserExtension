import { describe, expect, it, vi } from 'vitest';
import { byHand, HOST, shieldPress } from '../../src/lib/shield';

/** The interface with a button in it, and what reaches the page and the button. */
function setUp() {
  const host = document.createElement(HOST);
  const root = host.attachShadow({ mode: 'open' });
  const button = document.createElement('button');
  root.append(button);
  document.body.append(host);
  return { host, button };
}

/** A press as the browser would send it: scripts cannot make a trusted one. */
function press<T extends Event>(event: T, target: Element, inner: Element): T {
  const real: Record<PropertyKey, unknown> = {
    isTrusted: true,
    target,
    composedPath: () => [inner],
    stopImmediatePropagation: vi.fn(),
  };
  return new Proxy(event, {
    get(of, name) {
      if (name in real) return real[name];
      const value: unknown = Reflect.get(of, name, of);
      return typeof value === 'function' ? value.bind(of) : value;
    },
  });
}

describe('presses on the interface', () => {
  it('leaves those on the page, and made by scripts, alone', () => {
    const { host, button } = setUp();
    const other = press(new MouseEvent('click', { cancelable: true }), document.body, button);
    shieldPress(other);
    expect(other.stopImmediatePropagation).not.toHaveBeenCalled();
    const made = new MouseEvent('click', { cancelable: true });
    const stop = vi.spyOn(made, 'stopImmediatePropagation');
    Object.defineProperty(made, 'target', { value: host });
    shieldPress(made);
    expect(stop).not.toHaveBeenCalled();
  });

  it('hands a click on after the real one is over', async () => {
    const { host, button } = setUp();
    const got = vi.fn();
    button.addEventListener('click', got);
    const outside = vi.fn();
    document.addEventListener('click', outside);
    const click = press(
      new MouseEvent('click', { cancelable: true, shiftKey: true, clientX: 7 }),
      host,
      button,
    );
    shieldPress(click);
    expect(click.stopImmediatePropagation).toHaveBeenCalled();
    expect(click.defaultPrevented).toBe(true);
    expect(got).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(got).toHaveBeenCalledTimes(1));
    // The copy counts as the person's, a click made by a script does not.
    expect(byHand(got.mock.calls[0]![0] as Event)).toBe(true);
    expect(byHand(new MouseEvent('click'))).toBe(false);
    expect(got.mock.calls[0]![0]).toMatchObject({ shiftKey: true, clientX: 7, composed: false });
    expect(outside).not.toHaveBeenCalled();
  });

  it('hands other presses on at once, and what was decided about them back', () => {
    const { host, button } = setUp();
    const down = () => press(new MouseEvent('mousedown', { cancelable: true }), host, button);
    const free = down();
    shieldPress(free);
    expect(free.defaultPrevented).toBe(false);
    button.addEventListener('mousedown', (e) => e.preventDefault());
    const kept = down();
    shieldPress(kept);
    expect(kept.defaultPrevented).toBe(true);
  });

  it('copies what a pointer is, and keeps touches from the page', () => {
    const { host, button } = setUp();
    const got = vi.fn();
    for (const type of ['pointerdown', 'touchstart']) button.addEventListener(type, got);
    const pointer = new PointerEvent('pointerdown', { pointerId: 3, pointerType: 'pen' });
    shieldPress(press(pointer, host, button));
    expect(got.mock.calls[0]![0]).toMatchObject({ pointerId: 3, pointerType: 'pen' });
    const touch = press(new Event('touchstart'), host, button);
    shieldPress(touch);
    expect(touch.stopImmediatePropagation).toHaveBeenCalled();
    expect(got).toHaveBeenCalledTimes(1);
  });
});
