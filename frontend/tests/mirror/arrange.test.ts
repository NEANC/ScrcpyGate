import { describe, expect, it } from 'vitest';
import { arrange, type Arrangement } from '../../src/mirror/arrange';

describe('automatic preview layout', () => {
  const fit = (w: number, h: number, count: number, preset: Arrangement = 'auto') =>
    arrange(w, h, Array(count).fill(16 / 9), preset, 12, 43, 10);
  it('responds to the pane, including incomplete rows', () => {
    for (const n of [2, 3, 4]) expect(fit(300, 1200, n).columns).toBe(1);
    expect(fit(1000, 300, 2).columns).toBe(2);
    expect(fit(1000, 700, 3).columns).toBe(2);
    expect(fit(1000, 700, 4).columns).toBe(2);
    expect(fit(1600, 900, 16, 4).rows).toBe(4);
  });
  it('packs both wide and tall panes without stretching the cards', () => {
    expect(fit(616, 847, 2).columns).toBe(1);
    expect(fit(1691, 847, 4).columns).toBe(2);
    expect(fit(1691, 300, 4).columns).toBe(4);
    expect(fit(330, 1200, 4).columns).toBe(1);
    expect(fit(1000, 780, 4).boxes[0]).toEqual({ width: 494, height: 315.25 });
  });
  it('accounts for custom gaps, borders and the space above the stream', () => {
    const grid = arrange(420, 250, [1, 1], 'auto', 20, 60, 10);
    expect(grid.boxes).toEqual(Array(2).fill({ width: 200, height: 250 }));
    expect(grid.trackWidth * 2 + grid.gap).toBe(420);
  });
  it('fits mixed portrait and landscape cards regardless of order', () => {
    for (const ratios of [[0.5, 1.5, 0.6, 2], [2, 0.6, 1.5, 0.5]]) {
      const grid = arrange(580, 700, ratios, 'auto', 12, 43, 10);
      expect(grid.trackWidth * grid.columns + (grid.columns - 1) * grid.gap).toBeLessThanOrEqual(580);
      expect(grid.trackHeight * grid.rows + (grid.rows - 1) * grid.gap).toBeLessThanOrEqual(700);
      expect(grid.boxes.every(b => b.width > 0 && b.height > 0)).toBe(true);
    }
  });
  it('handles short panes and an empty list without scrolling', () => {
    expect(fit(0, 0, 0).boxes).toEqual([]);
    for (const h of [370, 450]) {
      const grid = arrange(302, h, Array(6).fill(9 / 16), 'auto', 12, 43, 10);
      expect(grid.trackHeight * grid.rows + (grid.rows - 1) * grid.gap).toBeLessThanOrEqual(h);
    }
  });
  it('leaves unused pane space outside a single aligned featured grid', () => {
    for (const [w, h] of [[619, 794], [822, 847], [1126, 818], [1500, 570]]) {
      for (const [chrome, inset] of [[43, 10], [2, 2]]) {
        for (const count of [3, 4, 6]) {
          const a = arrange(w, h, Array(count).fill(16 / 9), 'focus', 12, chrome, inset);
          const [main, first, ...others] = a.boxes;
          expect(main.width).toBeCloseTo(first.width * a.columns + a.gap * (a.columns - 1), 6);
          expect(a.trackWidth).toBeCloseTo(first.width, 6);
          expect(main.height + (a.rows - 1) * (first.height + a.gap)).toBeLessThanOrEqual(h + 1e-6);
          expect(main.width).toBeLessThanOrEqual(w + 1e-6);
          for (const other of others) expect(other.width).toBeCloseTo(first.width, 6);
          for (const box of a.boxes) expect((box.width - inset) / (box.height - chrome)).toBeCloseTo(16 / 9, 6);
        }
      }
    }
  });
  it('keeps the fourth thumbnail in the first column when only two fit below', () => {
    for (const width of [619, 822]) {
      const grid = arrange(width, 796, Array(4).fill(16 / 9), 'focus', 12, 2, 2);
      expect(grid.columns).toBe(2);
      expect(grid.rows).toBe(3);
      expect(grid.boxes[0].width).toBeCloseTo(2 * grid.boxes[3].width + 12);
    }
  });
  it('tiles two screens at the same width even if the pane is stretched', () => {
    for (const width of [420, 822, 1400]) {
      const grid = fit(width, 796, 2, 'focus');
      expect(grid.columns).toBe(1);
      expect(grid.boxes[0]).toEqual(grid.boxes[1]);
      expect(grid.boxes[0].height * 2 + grid.gap).toBeLessThanOrEqual(796);
    }
  });
  it('fits one full row of three under a single large preview without overhang', () => {
    const grid = fit(948, 820, 4, 'focus');
    expect(grid.columns).toBe(3);
    expect(grid.boxes[0].width).toBeCloseTo(grid.boxes[1].width * 3 + 24);
  });
  it('does not let an infeasible header layout outrank aligned rows in a short pane', () => {
    const a = fit(1111, 195, 10, 'focus');
    expect(a.boxes[0].width).toBeCloseTo(a.boxes[1].width * a.columns + (a.columns - 1) * a.gap);
    expect(a.boxes[0].height + (a.rows - 1) * (a.trackHeight + a.gap)).toBeLessThanOrEqual(195.001);
  });
  it('keeps one large top row across the selected columns', () => {
    for (const n of [3, 4, 6]) {
      const result = fit(1000, 780, n, 'focus');
      expect(result.top).toBeGreaterThan(result.row);
      expect(result.rows).toBe(1 + Math.ceil((n - 1) / result.columns));
    }
  });
  it('fits each window tightly to its device after allowing for the chosen header', () => {
    for (const [chrome, inset] of [[43, 10], [2, 2]]) {
      for (const mode of ['auto', 'focus', 1, 2, 3, 4] as const) {
        const ratios = [16 / 9, 9 / 16, 4 / 3, 20 / 9];
        const layout = arrange(1080, 860, ratios, mode, 12, chrome, inset);
        expect(layout.compact).toBe(false);
        layout.boxes.forEach(({ width, height }, i) => {
          const large = !!layout.top && i === 0;
          expect((width - inset) / (height - chrome)).toBeCloseTo(ratios[i], 6);
          expect(width).toBeLessThanOrEqual((large ? 1080 : layout.cell) + 1e-6);
          expect(height).toBeLessThanOrEqual((large ? layout.top : layout.row) + 1e-6);
        });
      }
    }
  });
  it('never reserves more than the visible box, even with a collapsed divider', () => {
    for (const [w, h] of [[170, 112], [322, 176], [600, 812], [1460, 447]]) {
      for (const mode of ['auto', 'focus', 1, 2, 3, 4] as const) {
        for (let n = 1; n <= 16; n++) {
          const a = arrange(w, h, Array.from({length:n}, (_,i) => i%2 ? 9/16 : 16/9), mode, 12, 51, 10);
          expect(a.top + a.row * (a.rows - Number(a.top > 0)) + a.gap * (a.rows - 1)).toBeLessThanOrEqual(h + 1e-6);
          expect(a.row).toBeGreaterThan(0);
          expect(a.gap * (a.columns - 1)).toBeLessThan(w);
        }
      }
    }
  });
});
