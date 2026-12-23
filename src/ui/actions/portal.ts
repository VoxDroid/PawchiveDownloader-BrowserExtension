/**
 * Shows an element somewhere else on the page (an open list, above all else)
 * while it stays part of its component.
 */
export function portal(node: HTMLElement, target: HTMLElement) {
  target.append(node);
  return { destroy: () => node.remove() };
}
