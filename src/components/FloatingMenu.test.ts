import { describe, expect, it } from 'vitest';
import { computeFloatingMenuLayout } from './FloatingMenu';

describe('computeFloatingMenuLayout', () => {
  it('clamps upward menu height in centered empty workbench so the top toolbar never clips it', () => {
    const layout = computeFloatingMenuLayout(
      { top: 385, bottom: 419, left: 640, right: 860, width: 220, height: 34 },
      { width: 1337, height: 659 },
      { preferredPlacement: 'top-start', desiredMaxHeight: 420, menuWidth: 268, topSafe: 56 },
    );

    expect(layout.side).toBe('top');
    expect(layout.bottom).toBe(659 - 385 + 8);
    expect(layout.top).toBeNull();
    expect(layout.maxHeight).toBe(321);
    expect(659 - (layout.bottom ?? 0) - layout.maxHeight).toBeGreaterThanOrEqual(56);
  });

  it('flips downward when the trigger is near the top of the viewport with more room below', () => {
    const layout = computeFloatingMenuLayout(
      { top: 170, bottom: 204, left: 420, right: 620, width: 200, height: 34 },
      { width: 1080, height: 640 },
      { preferredPlacement: 'top-start', desiredMaxHeight: 420, menuWidth: 268, topSafe: 56 },
    );

    expect(layout.side).toBe('bottom');
    expect(layout.top).toBe(212);
    expect(layout.bottom).toBeNull();
    expect(layout.maxHeight).toBe(Math.min(420, 640 - 212 - 12));
  });

  it('opens upward with full desired maxHeight when docked at the bottom of a conversation', () => {
    const layout = computeFloatingMenuLayout(
      { top: 610, bottom: 644, left: 380, right: 590, width: 210, height: 34 },
      { width: 1200, height: 720 },
      { preferredPlacement: 'top-start', desiredMaxHeight: 420, menuWidth: 268, topSafe: 56 },
    );

    expect(layout.side).toBe('top');
    expect(layout.maxHeight).toBe(420);
  });

  it('clamps horizontal position inside narrow viewports and right-edge split panes', () => {
    const rightEdge = computeFloatingMenuLayout(
      { top: 500, bottom: 534, left: 890, right: 1040, width: 150, height: 34 },
      { width: 1080, height: 720 },
      { preferredPlacement: 'top-start', menuWidth: 268, sideSafe: 12 },
    );
    expect(rightEdge.left).toBe(1080 - 268 - 12);

    const leftEdge = computeFloatingMenuLayout(
      { top: 500, bottom: 534, left: 2, right: 152, width: 150, height: 34 },
      { width: 1080, height: 720 },
      { preferredPlacement: 'top-start', menuWidth: 268, sideSafe: 12 },
    );
    expect(leftEdge.left).toBe(12);
  });

  it('keeps toolbar bottom-start menus clear of the full toolbar bottom border (L-02)', () => {
    // Toolbar bottom is y=49 (or y=52 with UpdateButton), so topSafe = toolbarBottom + 6 = 55.
    const toolbarBottom = 49;
    const layout = computeFloatingMenuLayout(
      { top: 9, bottom: 39, left: 232, right: 372, width: 140, height: 30 },
      { width: 1080, height: 720 },
      { preferredPlacement: 'bottom-start', desiredMaxHeight: 320, menuWidth: 256, topSafe: toolbarBottom + 6 },
    );
    expect(layout.side).toBe('bottom');
    expect(layout.top).toBeGreaterThanOrEqual(toolbarBottom + 6);
    expect(layout.top).toBe(55);
    expect(layout.maxHeight).toBe(320);
  });
});
