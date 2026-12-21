// The brush marks everything its outline sweeps: strokes side by side, quick ones, back and forth.

import { expect, test } from '@playwright/test';
import { Labels } from '../../src/app/labels.ts';
import { openPage, screenPoint, settled, watchConsole } from './helpers.ts';

/** Distance from (x, y) to a path of points. */
function distanceTo(path: number[][], x: number, y: number): number {
  let best = Math.hypot(x - path[0][0], y - path[0][1]);
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = path[i - 1];
    const dx = path[i][0] - ax;
    const dy = path[i][1] - ay;
    const l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

test('a brush marks all its outline sweeps, with no seam between strokes', async ({ page }) => {
  const problems = watchConsole(page);
  // Where the pointer went while pressed, as the page saw it: one list per stroke.
  await page.addInitScript(() => {
    const seen: number[][][] = [];
    Object.assign(window, { seen });
    let down = false;
    const stage = (e: Event) => (e.target as Element).closest?.('#stage');
    addEventListener('pointerdown', (e) => {
      down = Boolean(stage(e));
      if (down) seen.push([[e.clientX, e.clientY]]);
    });
    addEventListener('pointermove', (e) => {
      if (!down) return;
      const events = e.getCoalescedEvents?.() ?? [];
      for (const c of events.length ? events : [e]) seen.at(-1)?.push([c.clientX, c.clientY]);
    });
    addEventListener('pointerup', (e) => {
      if (down) seen.at(-1)?.push([e.clientX, e.clientY]);
      down = false;
    });
  });
  await openPage(page);
  const size = Number((await page.textContent('#size-out'))?.replace(/\D/g, ''));
  expect(size).toBe(64);

  // Picture pixels, x0, y0, x1, y1, ...: three strokes whose outlines touch, a quick one, one
  // back and forth.
  const strokes = [
    { steps: 20, points: [200, 300, 700, 300] },
    { steps: 20, points: [200, 364, 700, 364] },
    { steps: 20, points: [200, 428, 700, 428] },
    { steps: 2, points: [900, 300, 1400, 600] },
    { steps: 10, points: [900, 800, 1400, 850, 900, 900, 1400, 950] },
  ];
  for (const { points, steps } of strokes) {
    const at = [];
    for (let i = 0; i < points.length; i += 2)
      at.push(await screenPoint(page, points[i], points[i + 1]));
    await page.mouse.move(at[0].x, at[0].y);
    await page.mouse.down();
    for (const p of at.slice(1)) await page.mouse.move(p.x, p.y, { steps });
    await page.mouse.up();
  }
  await settled(page);

  const doc = await page.evaluate(() => window.wayb.doc);
  const view = await page.evaluate(() => window.wayb.view);
  const box = await page.locator('#stage').boundingBox();
  if (!box) throw new Error('no stage');
  const seen = (await page.evaluate(() => (window as unknown as { seen: number[][][] }).seen)).map(
    (path) =>
      path.map(([x, y]) => [
        (x - box.x - view.ox) / view.scale,
        (y - box.y - view.oy) / view.scale,
      ]),
  );
  expect(seen).toHaveLength(strokes.length);
  // The outline the page shows: max(4, size * scale) screen pixels across.
  const radius = Math.max(4, size * view.scale) / 2 / view.scale;
  // Outside the outline only soft edges reach, half the radius wide across it; where two meet,
  // as between two round ends side by side, they add up to half at most 0.15 of that out.
  const near = radius + 0.15 * (size / 4) + 1;
  const labels = new Labels({ width: 1600, height: 1280 });
  labels.update(doc);
  expect([labels.width, labels.height]).toEqual([1600, 1280]);
  let unmarked = 0;
  let beyond = 0;
  for (let y = 200; y < 1050; y++) {
    for (let x = 100; x < 1500; x++) {
      let d = Infinity;
      for (const path of seen) d = Math.min(d, distanceTo(path, x + 0.5, y + 0.5));
      const marked = labels.regionAt(x, y) >= 0;
      if (d <= radius - 0.05 && !marked) unmarked++;
      if (d >= near && marked) beyond++;
    }
  }
  expect({ unmarked, beyond }).toEqual({ unmarked: 0, beyond: 0 });
  expect(problems).toEqual([]);
});
