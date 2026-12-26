<script lang="ts">
  /**
   * One tooltip for a whole page (popup, dashboard, or the panel on the
   * site). Any element with `data-tip="..."` gets it (and `data-tip-side` for
   * a side other than above), and so do words that are cut off. It floats above every container, points at its
   * element and stays inside the window. The first one waits a moment; after
   * that the next ones come at once, and glide over from the one before. On
   * the site it lives in the extension's shadow root, so it listens there:
   * events inside a shadow root do not reach the page's document.
   */
  import { onMount, tick } from 'svelte';
  import { placeTip, type TipSide } from '../../lib/tips';

  const DELAY_MS = 400;
  /** For so long after a tip the next one needs no wait. */
  const WARM_MS = 500;

  let text = $state('');
  let visible = $state(false);
  let x = $state(0);
  let y = $state(0);
  let side = $state<TipSide>('top');
  let arrow = $state(0);
  let glide = $state(false);
  let tip = $state<HTMLDivElement>();
  let target: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = -Infinity;

  /** Words that are cut off, with dots. */
  const isCut = (el: HTMLElement) =>
    getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth;

  function anchorOf(node: EventTarget | null): HTMLElement | null {
    if (!(node instanceof Element)) return null;
    const told = node.closest<HTMLElement>('[data-tip]:not([data-tip=""])');
    // (What has a `title` is told by the browser, which would make it two.)
    if (told || node.closest('[title]')) return told;
    // What is cut off says itself in full.
    const near = [node, node.parentElement].filter((el) => el instanceof HTMLElement);
    return near.find(isCut) ?? null;
  }

  function place(target: HTMLElement, tip: HTMLElement) {
    // The size before any scaling: the tip is still small when it is placed.
    ({ x, y, side, arrow } = placeTip(
      target.getBoundingClientRect(),
      { width: tip.offsetWidth, height: tip.offsetHeight },
      { width: innerWidth, height: innerHeight, top: 0 },
      target.dataset.tipSide as TipSide | undefined,
    ));
  }

  function show(el: HTMLElement) {
    const label = el.dataset.tip || el.innerText.trim();
    target = el;
    clearTimeout(timer);
    const warm = visible || performance.now() - last < WARM_MS;
    timer = setTimeout(
      () => {
        text = label;
        glide = visible;
        // Measure with the new text in place, then show it.
        void tick().then(() => {
          if (target !== el || !tip) return;
          place(el, tip);
          visible = true;
        });
      },
      warm ? 0 : DELAY_MS,
    );
  }

  function hide() {
    clearTimeout(timer);
    target = null;
    if (!visible) return;
    visible = false;
    last = performance.now();
  }

  onMount(() => {
    const root = tip!.getRootNode() as Document | ShadowRoot;
    const over = (e: Event) => {
      const el = anchorOf(e.target);
      if (el && el !== target) show(el);
      else if (!el) hide();
    };
    const out = (e: Event) => {
      // To another one with a tip, that one takes over.
      if (!anchorOf((e as PointerEvent).relatedTarget)) hide();
    };
    const focus = (e: Event) => {
      const el = anchorOf(e.target);
      if (el && (e.target as HTMLElement).matches(':focus-visible')) show(el);
    };
    const away = () => hide();
    // Removing a focused element fires focusout while Svelte is still taking
    // the page apart, where state must not change: hide right after instead.
    const blurred = () => queueMicrotask(hide);
    root.addEventListener('pointerover', over);
    root.addEventListener('pointerout', out);
    root.addEventListener('focusin', focus);
    root.addEventListener('focusout', blurred);
    root.addEventListener('pointerdown', away, true);
    root.addEventListener('scroll', away, true);
    window.addEventListener('scroll', away, true);
    window.addEventListener('blur', away);
    window.addEventListener('resize', away);
    return () => {
      clearTimeout(timer);
      root.removeEventListener('pointerover', over);
      root.removeEventListener('pointerout', out);
      root.removeEventListener('focusin', focus);
      root.removeEventListener('focusout', blurred);
      root.removeEventListener('pointerdown', away, true);
      root.removeEventListener('scroll', away, true);
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('blur', away);
      window.removeEventListener('resize', away);
    };
  });
</script>

<div
  bind:this={tip}
  class={`tooltip ${side}`}
  class:visible
  class:glide
  role="tooltip"
  aria-hidden={!visible}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:--at={`${arrow}px`}
>
  {text}
</div>

<style>
  .tooltip {
    --from: translateY(5px);
    position: fixed;
    z-index: 2147483647;
    width: max-content;
    max-width: min(320px, calc(100vw - 16px));
    padding: 6px 10px;
    border-radius: 8px 6px 9px 6px;
    background: var(--text);
    color: var(--bg);
    font-size: var(--fs-xs);
    font-weight: 600;
    line-height: 1.4;
    overflow-wrap: anywhere;
    box-shadow: var(--shadow-md);
    pointer-events: none;
    opacity: 0;
    transform: var(--from) scale(0.9);
    transform-origin: var(--at) 100%;
    transition:
      opacity var(--dur-fast) var(--ease),
      transform var(--dur-fast) var(--ease);
  }
  .bottom {
    --from: translateY(-5px);
    transform-origin: var(--at) 0;
  }
  .left {
    --from: translateX(5px);
    transform-origin: 100% var(--at);
  }
  .right {
    --from: translateX(-5px);
    transform-origin: 0 var(--at);
  }
  .visible {
    opacity: 1;
    transform: none;
    transition:
      opacity var(--dur-fast) var(--ease),
      transform var(--dur-slow) var(--spring);
  }
  /* From one element to the next without going away in between. */
  .visible.glide {
    transition:
      left var(--dur-slow) var(--spring),
      top var(--dur-slow) var(--spring);
  }
  .tooltip::after {
    content: '';
    position: absolute;
    width: 9px;
    height: 9px;
    background: inherit;
    border-radius: 2px;
    rotate: 45deg;
  }
  .top::after,
  .bottom::after {
    left: calc(var(--at) - 4.5px);
  }
  .top::after {
    bottom: -3.5px;
  }
  .bottom::after {
    top: -3.5px;
  }
  .left::after,
  .right::after {
    top: calc(var(--at) - 4.5px);
  }
  .left::after {
    right: -3.5px;
  }
  .right::after {
    left: -3.5px;
  }
  @media (forced-colors: active) {
    .tooltip {
      border: 1px solid;
    }
    .tooltip::after {
      display: none;
    }
  }
</style>
