import { describe, expect, it } from 'vitest';
import { placeTip } from '../../src/lib/tips';

describe('tips', () => {
  const view = { width: 400, height: 300, top: 48 };
  const tip = { width: 100, height: 30 };
  const at = (left: number, top: number) => ({ left, top, width: 20, height: 20 });

  it('sits on the side asked for and points at the middle', () => {
    expect(placeTip(at(190, 150), tip, view)).toEqual({ x: 150, y: 111, side: 'top', arrow: 50 });
    expect(placeTip(at(190, 150), tip, view, 'bottom').y).toBe(179);
    expect(placeTip(at(190, 150), tip, view, 'left')).toMatchObject({ x: 81, y: 145, arrow: 15 });
    expect(placeTip(at(190, 150), tip, view, 'right').x).toBe(219);
  });

  it('changes sides without room, and stays inside the window', () => {
    expect(placeTip(at(190, 60), tip, view).side).toBe('bottom');
    expect(placeTip(at(10, 150), tip, view, 'left').side).toBe('right');
    const corner = placeTip(at(378, 150), tip, view);
    expect(corner.x + tip.width).toBeLessThanOrEqual(view.width - 8);
    expect(corner.arrow).toBe(90);
    expect(placeTip(at(0, 150), tip, view)).toMatchObject({ x: 8, arrow: 10 });
    expect(placeTip(at(190, 280), tip, view, 'right').y).toBe(262);
  });
});
