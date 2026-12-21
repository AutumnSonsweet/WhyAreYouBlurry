import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';

export const SAMPLE = readFileSync(new URL('../../public/sample/group.jpg', import.meta.url));

/** Problems the page reports by itself: uncaught errors, failed loads, content policy refusals. */
export function watchConsole(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // A browser without a WebGPU adapter says so; the page then uses WebAssembly.
    if (/No available adapters/.test(text)) return;
    problems.push(`console: ${text}`);
  });
  return problems;
}

/** Waits until the result for the current marks is on screen. */
export async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() => window.wayb?.done === true, null, { timeout: 120_000 });
}

/** What the page keeps is written, as it is a moment after each change. */
export async function saved(page: Page): Promise<void> {
  await page.evaluate(() => window.wayb.saved());
}

export async function openPage(page: Page): Promise<void> {
  await page.goto('./');
  await settled(page);
}

export async function openFile(
  page: Page,
  name: string,
  buffer: Buffer,
  mimeType = 'application/octet-stream',
): Promise<void> {
  await page.setInputFiles('#file', { name, mimeType, buffer });
}

/** Screen point of a point of the picture, in picture pixels. */
export async function screenPoint(page: Page, x: number, y: number) {
  const box = await page.locator('#stage').boundingBox();
  if (!box) throw new Error('no stage');
  const v = await page.evaluate(() => window.wayb.view);
  return { x: box.x + v.ox + x * v.scale, y: box.y + v.oy + y * v.scale };
}

/** Drags from one picture point to another with the mouse. */
export async function drag(
  page: Page,
  from: [number, number],
  to: [number, number],
  steps = 8,
): Promise<void> {
  const a = await screenPoint(page, ...from);
  const b = await screenPoint(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up();
}

/** Picks what 背景 does, in the layout there is. */
export async function pickMethod(
  page: Page,
  method: 'blur' | 'smooth' | 'coarse' | 'mosaic' | 'cover',
): Promise<void> {
  if (await page.locator('#method-more').isVisible()) await page.click('#method-more');
  await page.click(`[data-method="${method}"]`);
}

/** Picks the shape the tools draw, in the layout there is. */
export async function pickShape(
  page: Page,
  shape: 'brush' | 'lasso' | 'rect' | 'ellipse',
): Promise<void> {
  if (await page.locator('#shape-more').isVisible()) await page.click('#shape-more');
  await page.click(`[data-shape="${shape}"]`);
}

export async function regionIds(page: Page): Promise<string[]> {
  return page.evaluate(() => window.wayb.doc.regions.map((r) => r.id));
}

/** How many shapes the marks on the page are made of. */
export const parts = (page: Page): Promise<number> =>
  page.evaluate(() => window.wayb.doc.regions.reduce((n, r) => n + r.parts.length, 0));

export async function exported(page: Page): Promise<{ name: string; bytes: Buffer }> {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const path = await download.path();
  return { name: download.suggestedFilename(), bytes: readFileSync(path) };
}

/** A PNG with some detail everywhere; with `alpha`, its left half is half see-through. */
export function png(width: number, height: number, options: { alpha?: boolean } = {}): Buffer {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const v = 128 + 60 * Math.sin(x / 9) * Math.cos(y / 7) + ((x * 7 + y * 13) % 17);
      image.data[i] = v;
      image.data[i + 1] = (v + x / 8) & 255;
      image.data[i + 2] = 255 - v;
      image.data[i + 3] = options.alpha && x < width / 2 ? 128 : 255;
    }
  }
  return PNG.sync.write(image);
}

/**
 * Lets a test hold back requests of the page to its workers, by type, so that a computation lasts
 * as long as the test wants. Call before the page is opened.
 */
export async function holdRequests(page: Page) {
  await page.addInitScript(() => {
    const held: { type: string; send: () => void }[] = [];
    const types = new Set<string>();
    const Native = window.Worker;
    window.Worker = class extends Native {
      override postMessage(message: { type: string }, transfer?: unknown) {
        const send = () => super.postMessage(message, transfer as Transferable[]);
        if (types.has(message.type)) held.push({ type: message.type, send });
        else send();
      }
    } as typeof Worker;
    Object.assign(window, { held, heldTypes: types });
  });
  type Held = { held: { type: string; send: () => void }[]; heldTypes: Set<string> };
  return {
    hold: (types: string[]) =>
      page.evaluate((t) => {
        for (const type of t) (window as unknown as Held).heldTypes.add(type);
      }, types),
    waitHeld: (type: string) =>
      page.waitForFunction(
        (t) => (window as unknown as Held).held.some((h) => h.type === t),
        type,
        { timeout: 60_000 },
      ),
    release: () =>
      page.evaluate(() => {
        const { held, heldTypes } = window as unknown as Held;
        heldTypes.clear();
        for (const h of held.splice(0)) h.send();
      }),
  };
}
