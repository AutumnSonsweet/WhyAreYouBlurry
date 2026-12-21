// "选择主体" answers every click: while a picture opens, twice, with another tool picked meanwhile,
// and where the browser lacks what it would use.

import { expect, type Page, test } from '@playwright/test';
import {
  holdRequests,
  openFile,
  openPage,
  parts,
  regionIds,
  SAMPLE,
  settled,
  watchConsole,
} from './helpers.ts';

const named = (page: Page, name: string) =>
  page.waitForFunction((n) => window.wayb?.picture?.name === n, name);

const found = (page: Page, timeout = 60_000) =>
  page.waitForFunction(() => window.wayb.doc.regions.some((r) => r.id === 'focus'), null, {
    timeout,
  });

const idle = (page: Page) => expect(page.locator('#subject')).not.toHaveClass(/working/);

/** A WebGPU whose parts answer, or never do. */
const fakeGpu = (page: Page, adapter: 'never' | 'there') =>
  page.addInitScript((kind) => {
    const gpu = {
      requestAdapter: () => (kind === 'never' ? new Promise(() => {}) : Promise.resolve({})),
    };
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu });
  }, adapter);

test('clicked while a picture opens, it marks that picture', async ({ page }) => {
  const problems = watchConsole(page);
  await openPage(page);
  // Reading the file waits: the same in every browser, whether it decodes in a worker or not.
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    const gate = new Promise<void>((go) => Object.assign(window, { go }));
    Blob.prototype.arrayBuffer = async function () {
      if (this instanceof File && this.name === 'b.jpg') await gate;
      return read.call(this);
    };
  });
  await openFile(page, 'b.jpg', SAMPLE);
  await expect(page.locator('#busy')).toContainText('正在打开');
  await page.click('#subject');
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.wayb.picture?.name)).not.toBe('b.jpg');
  await page.evaluate(() => (window as unknown as { go(): void }).go());
  await named(page, 'b.jpg');
  await found(page);
  await idle(page);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('b.jpg');
  expect(problems).toEqual([]);
});

test('finds the same subject in every browser', async ({ page }) => {
  // On the CPU every browser runs the same model file, and resize.ts gives them all the same
  // picture to look at; a canvas did not, and the subject of the sample took 59% to 63% of it.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined }),
  );
  await openPage(page);
  await page.click('#subject');
  await found(page);
  await idle(page);
  const percent = await page.evaluate(() => {
    const shape = window.wayb.doc.regions.find((r) => r.id === 'focus')?.parts[0]?.shape;
    if (shape?.type !== 'mask') return null;
    const bytes = atob(shape.data);
    let sum = 0;
    for (let i = 0; i < bytes.length; i++) sum += bytes.charCodeAt(i);
    return (100 * sum) / (255 * bytes.length);
  });
  expect(percent).not.toBeNull();
  expect(Math.abs((percent ?? 0) - 62.48)).toBeLessThan(0.25);
});

test('clicked before the first picture is there', async ({ page }) => {
  const problems = watchConsole(page);
  let go = () => {};
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route('**/sample/**', async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto('./');
  await page.waitForFunction(() => window.wayb !== undefined);
  await page.click('#subject', { timeout: 5000 });
  go();
  await found(page);
  expect(problems).toEqual([]);
});

test('clicked twice, and another tool picked meanwhile', async ({ page }) => {
  const problems = watchConsole(page);
  const requests = await holdRequests(page);
  await openPage(page);
  await requests.hold(['run']);
  await page.click('#subject');
  await page.click('#subject');
  await requests.waitHeld('run');
  await page.click('#subject');
  await page.click('[data-tool="eraser"]');
  await requests.release();
  await found(page);
  await idle(page);
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus']);
  expect(await parts(page)).toBe(1);
  expect(problems).toEqual([]);
});

test('without Cache Storage, or with one that fails', async ({ page, context }) => {
  for (const kind of ['missing', 'refused', 'broken'] as const) {
    const tab = kind === 'missing' ? page : await context.newPage();
    await tab.addInitScript((how) => {
      if (how === 'missing') {
        Reflect.deleteProperty(window, 'caches');
        Reflect.deleteProperty(Window.prototype, 'caches');
        return;
      }
      const no = () => Promise.reject(new DOMException('no', 'SecurityError'));
      const broken = { match: no, put: no, delete: no };
      Object.defineProperty(window, 'caches', {
        configurable: true,
        value: { open: how === 'refused' ? no : async () => broken },
      });
    }, kind);
    await openPage(tab);
    await tab.click('#subject');
    await found(tab);
    await idle(tab);
    await tab.close();
  }
});

test('without localStorage', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('no', 'SecurityError');
      },
    });
  });
  await openPage(page);
  await page.click('#subject');
  await found(page);
});

test('a WebGPU that never answers gives way to the CPU', async ({ page, context }) => {
  // No adapter comes.
  await fakeGpu(page, 'never');
  await openPage(page);
  await page.click('#subject');
  await found(page);
  await idle(page);
  expect(await page.evaluate(() => window.wayb.subject?.backend)).toBe('wasm');
  await page.close();

  // There is one, but the model never finishes on it.
  const other = await context.newPage();
  await fakeGpu(other, 'there');
  await other.addInitScript(() => {
    const Native = window.Worker;
    window.Worker = class extends Native {
      override postMessage(message: { backend?: string }, transfer?: unknown) {
        if (message.backend !== 'webgpu') super.postMessage(message, transfer as Transferable[]);
      }
    } as typeof Worker;
  });
  await openPage(other);
  await other.click('#subject');
  await found(other, 90_000);
  await idle(other);
  expect(await other.evaluate(() => window.wayb.subject?.backend)).toBe('wasm');
});

test('what it found shows, also with the regions turned off or the original in view', async ({
  page,
}) => {
  await openPage(page);
  await page.click('[data-view="regions"]');
  await page.click('[data-view="source"]');
  await page.click('#subject');
  await found(page);
  await expect(page.locator('[data-view="regions"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.ribbon [data-view="source"]')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});
