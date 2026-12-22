// What belongs to one picture stays with it: opening another, undoing, cancelling and failing
// leave nothing of one picture on the next.

import { expect, type Page, test } from '@playwright/test';
import {
  drag,
  exported,
  holdRequests,
  openFile,
  openPage,
  parts,
  pickShape,
  png,
  regionIds,
  SAMPLE,
  saved,
  settled,
  watchConsole,
} from './helpers.ts';

const COMPUTE = ['open', 'open-loaded', 'encode', 'inspect'];

const named = (page: Page, name: string) =>
  page.waitForFunction((n) => window.wayb?.picture?.name === n, name);

/** A focus rectangle over part of the sample picture, or of any picture that large. */
async function mark(page: Page, at: number): Promise<void> {
  await pickShape(page, 'rect');
  await drag(page, [at, 100], [at + 150, 300]);
}

async function choose(page: Page, menu: string, item: string): Promise<void> {
  await page.click(`.titlebar .menu-button:text-is("${menu}")`);
  await page.click(`.titlebar [role^="menuitem"]:has-text("${item}")`, { timeout: 5000 });
}

test('a limit too small for the size says so, with marks and without', async ({ page }) => {
  const problems = watchConsole(page);
  await openPage(page);
  await mark(page, 600);
  await settled(page);
  await page.click('[data-size="100"]');
  await settled(page);
  await page.selectOption('#target', '20000');
  const says = async () => {
    await settled(page);
    await page.waitForTimeout(300);
    expect(await page.locator('#info-text').textContent()).toMatch(
      /^装不下：1600 × 1280 最少要 [\d.]+ KB，上限 20 KB。/,
    );
  };
  await says();
  await mark(page, 200);
  await says();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  expect(await regionIds(page)).toEqual([]);
  await says();
  // Nothing of the result before stays in the table.
  await expect(page.locator('#table .rr')).toHaveCount(0);
  await page.selectOption('#target', '100000');
  await settled(page);
  await expect(page.locator('#info')).not.toContainText('装不下');
  expect((await page.evaluate(() => window.wayb.result))?.width).toBe(1600);
  expect(problems).toEqual([]);
});

test('a size the limit is too small for leaves the region table empty', async ({ page }) => {
  await openPage(page);
  await page.selectOption('#target', '20000');
  await settled(page);
  await expect(page.locator('#table .rr')).not.toHaveCount(0);
  await page.click('[data-size="100"]');
  await settled(page);
  await page.waitForTimeout(300);
  expect(await page.locator('#table').textContent()).not.toMatch(/\d{4,}%/);
  await expect(page.locator('#table .rr')).toHaveCount(0);
});

test('a subject found on the picture before does not mark the next one', async ({ page }) => {
  test.setTimeout(300_000);
  const problems = watchConsole(page);
  const requests = await holdRequests(page);
  await openPage(page);
  const idle = () => expect(page.locator('#subject')).not.toHaveClass(/working/);

  // Switched while the model runs.
  await requests.hold(['run']);
  await page.click('#subject');
  await requests.waitHeld('run');
  await openFile(page, 'b.jpg', SAMPLE);
  await named(page, 'b.jpg');
  await requests.release();
  await idle();
  await settled(page);
  await page.waitForTimeout(300);
  expect(await regionIds(page)).toEqual([]);

  // It works on the new picture, also when asked for while the old one is still being looked at.
  await requests.hold(['run']);
  await page.click('#subject');
  await requests.waitHeld('run');
  await openFile(page, 'c.jpg', SAMPLE);
  await named(page, 'c.jpg');
  await page.click('#subject');
  await requests.release();
  await page.waitForFunction(() => window.wayb.doc.regions.length > 0, null, { timeout: 60_000 });
  await idle();
  expect(await regionIds(page)).toEqual(['focus']);
  expect(await parts(page)).toBe(1);
  expect(problems).toEqual([]);
});

test('a picture changed while the subject model loads', async ({ page }) => {
  const problems = watchConsole(page);
  let go = () => {};
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route('**/models/eraser/*.onnx', async (route) => {
    await gate;
    await route.continue();
  });
  await openPage(page);
  const asked = page.waitForRequest('**/models/eraser/*.onnx');
  await page.click('#subject');
  await asked;
  await openFile(page, 'b.jpg', SAMPLE);
  await named(page, 'b.jpg');
  go();
  await expect(page.locator('#subject')).not.toHaveClass(/working/);
  await settled(page);
  await page.waitForTimeout(300);
  expect(await regionIds(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test('an export asked for on one picture does not export the next', async ({ page }) => {
  const requests = await holdRequests(page);
  await openPage(page);
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await requests.hold(COMPUTE);
  await page.selectOption('#target', '50000');
  await page.click('#export');
  await openFile(page, 'b.jpg', SAMPLE);
  await named(page, 'b.jpg');
  await requests.release();
  await settled(page);
  await page.waitForTimeout(1000);
  expect(downloads).toEqual([]);
});

test('the sample picture, coming late, does not take the place of one opened', async ({ page }) => {
  const problems = watchConsole(page);
  let go = () => {};
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route('**/sample/**', async (route) => {
    await gate;
    await route.continue();
  });
  const asked = page.waitForRequest('**/sample/**');
  await page.goto('./');
  await asked;
  await openFile(page, 'mine.png', png(800, 600), 'image/png');
  await named(page, 'mine.png');
  await settled(page);
  await mark(page, 200);
  await settled(page);
  const answered = page.waitForResponse('**/sample/**');
  go();
  await answered;
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('mine.png');
  expect(await regionIds(page)).toEqual(['focus']);
  expect(problems).toEqual([]);
});

test('a sample picture that does not come at first is asked for again', async ({ page }) => {
  let asked = 0;
  await page.route('**/sample/**', (route) => (++asked < 3 ? route.abort() : route.continue()));
  await page.goto('./');
  await named(page, '合照.jpg');
  expect(asked).toBe(3);
});

test('a slow or failing sample picture says so', async ({ page }) => {
  let go = () => {};
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route('**/sample/**', async (route) => {
    await gate;
    await route.fulfill({ status: 404, body: '' });
  });
  await page.goto('./');
  await expect(page.locator('#busy-text')).toHaveText('正在打开', { timeout: 5000 });
  go();
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#busy')).not.toHaveClass(/\bon\b/);
  // With a picture open, asking for the sample in vain leaves it alone.
  await openFile(page, 'mine.png', png(800, 600), 'image/png');
  await named(page, 'mine.png');
  await settled(page);
  await choose(page, '文件', '打开示例图');
  await expect(page.locator('#toast')).toHaveText('合照.jpg：下载失败');
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('mine.png');
  await expect(page.locator('#busy')).not.toHaveClass(/\bon\b/);
});

test('a file that cannot be opened leaves the picture before as it is, and says why', async ({
  page,
}) => {
  await openPage(page);
  await openFile(page, 'clear.png', png(800, 600, { alpha: true }), 'image/png');
  await expect(page.locator('#toast')).toHaveText('透明的地方按白色处理');
  await settled(page);
  await mark(page, 200);
  await settled(page);
  const results = () => page.evaluate(() => window.wayb.shownLog.length);
  const before = await results();
  await openFile(page, 'half.jpg', SAMPLE.subarray(0, SAMPLE.length >> 1));
  await expect(page.locator('#toast')).toHaveText('half.jpg：JPEG 文件不完整');
  await page.waitForTimeout(1500);
  await settled(page);
  await expect(page.locator('#toast')).toHaveText('half.jpg：JPEG 文件不完整');
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('clear.png');
  expect(await regionIds(page)).toEqual(['focus']);
  // Nothing is computed again.
  expect(await results()).toBe(before);
  await mark(page, 400);
  await settled(page);
  expect(await parts(page)).toBe(2);
});

test('a file that cannot be opened, while the picture before is being computed', async ({
  page,
}) => {
  const requests = await holdRequests(page);
  await openPage(page);
  await requests.hold(COMPUTE);
  await page.selectOption('#target', '50000');
  await openFile(page, 'notes.jpg', Buffer.from('not a picture at all'));
  await expect(page.locator('#toast')).toHaveText('notes.jpg：不是图片');
  await requests.release();
  await settled(page);
  const result = await page.evaluate(() => window.wayb.result);
  expect(result?.bytes).toBeLessThanOrEqual(50_000);
  expect((await exported(page)).name).toBe('合照-50KB.jpg');
});

test('cancel after an undo goes forward again, or stops', async ({ page }) => {
  const requests = await holdRequests(page);
  await openPage(page);
  await mark(page, 200);
  await settled(page);
  await mark(page, 600);
  await settled(page);
  await page.selectOption('#target', '50000');
  await settled(page);
  const before = await page.evaluate(() => window.wayb.result);
  expect(await parts(page)).toBe(2);

  await requests.hold(COMPUTE);
  await page.keyboard.press('Control+z');
  expect(await parts(page)).toBe(1);
  await page.click('#cancel');
  expect(await parts(page)).toBe(2);
  await requests.release();
  await settled(page);
  expect(await page.evaluate(() => window.wayb.result)).toEqual(before);

  // Undone, then something new drawn: there is no way back, so it stops where it is.
  await requests.hold(COMPUTE);
  await page.keyboard.press('Control+z');
  await mark(page, 900);
  await page.click('#cancel');
  await expect(page.locator('#busy')).not.toHaveClass(/\bon\b/);
  await expect(page.locator('#cancel')).toBeHidden();
  expect(await parts(page)).toBe(2);
  await requests.release();
  await page.waitForTimeout(500);
  await expect(page.locator('#busy')).not.toHaveClass(/\bon\b/);
  // Export computes what is marked now.
  const file = await exported(page);
  expect(file.bytes.length).toBeLessThanOrEqual(50_000);
  await settled(page);
  expect((await page.evaluate(() => window.wayb.result))?.bytes).toBe(file.bytes.length);
});

test('two tabs: the one drawn in last is the one kept', async ({ page, context }) => {
  await openPage(page);
  await openFile(page, 'a.png', png(800, 600), 'image/png');
  await named(page, 'a.png');
  await settled(page);
  await mark(page, 200);
  await saved(page);
  const other = await context.newPage();
  await openPage(other);
  await openFile(other, 'b.png', png(640, 480), 'image/png');
  await named(other, 'b.png');
  await settled(other);
  await saved(other);
  await mark(page, 500);
  await saved(page);
  await page.reload();
  await settled(page);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('a.png');
  expect(await parts(page)).toBe(2);
});

test('a picture closed right before the page is left stays closed', async ({ page }) => {
  await openPage(page);
  await openFile(page, 'a.png', png(800, 600), 'image/png');
  await named(page, 'a.png');
  await settled(page);
  await mark(page, 200);
  await saved(page);
  // From here on the page is left before the database answers.
  await page.evaluate(() => {
    IDBFactory.prototype.open = () => ({}) as IDBOpenDBRequest;
  });
  await choose(page, '文件', '关闭图片');
  await expect(page.locator('#empty')).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await settled(page);
    expect(await page.evaluate(() => window.wayb.picture?.name)).not.toBe('a.png');
  }
  // The next one is kept as ever.
  await openFile(page, 'b.png', png(640, 480), 'image/png');
  await named(page, 'b.png');
  await settled(page);
  await saved(page);
  await page.reload();
  await settled(page);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('b.png');
});

test('drawing on the original goes back to the result', async ({ page }) => {
  await openPage(page);
  const original = page.locator('.ribbon [data-view="source"]');
  for (const view of ['source', 'plain']) {
    const button = page.locator(`.ribbon [data-view="${view}"]`);
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await mark(page, view === 'source' ? 200 : 600);
    await expect(button).toHaveAttribute('aria-pressed', 'false', { timeout: 5000 });
  }
  await expect(original).toHaveAttribute('aria-pressed', 'false');
});

test('the rate map of one picture is not laid over the next', async ({ page }) => {
  const requests = await holdRequests(page);
  await openPage(page);
  await page.click('[data-view="rate"]');
  await expect(page.locator('#legend')).toBeVisible();
  await requests.hold(COMPUTE);
  await openFile(page, 'b.jpg', SAMPLE);
  await named(page, 'b.jpg');
  await page.waitForTimeout(300);
  await expect(page.locator('#legend')).toBeHidden({ timeout: 2000 });
  await requests.release();
  await settled(page);
  await expect(page.locator('#legend')).toBeVisible();
});

test('the original and the standard JPEG from the menu, in a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await openPage(page);
  for (const [item, view] of [
    ['查看原图', 'source'],
    ['对比标准 JPEG', 'plain'],
  ]) {
    const button = page.locator(`.ribbon [data-view="${view}"]`);
    await choose(page, '查看', item);
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.locator(`.titlebar [role="menuitemcheckbox"]:has-text("${item}")`),
    ).toHaveAttribute('aria-checked', 'true');
    await choose(page, '查看', item);
    await expect(button).toHaveAttribute('aria-pressed', 'false');
  }
});

test('closing the picture also removes what the browser kept', async ({ page }) => {
  const problems = watchConsole(page);
  const requests = await holdRequests(page);
  await openPage(page);
  await openFile(page, 'a.png', png(800, 600), 'image/png');
  await named(page, 'a.png');
  await mark(page, 200);
  await settled(page);
  await page.waitForTimeout(800);
  const kept = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve, reject) => {
          const request = indexedDB.open('why-are-you-blurry', 1);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const count = request.result.transaction('state').objectStore('state').count();
            count.onsuccess = () => {
              request.result.close();
              resolve(count.result);
            };
          };
        }),
    );
  expect(await kept()).toBe(2);
  // With a computation and a save still to come.
  await requests.hold(COMPUTE);
  await mark(page, 500);
  await choose(page, '文件', '关闭图片');
  await requests.release();
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#busy')).not.toHaveClass(/\bon\b/);
  expect(await page.evaluate(() => window.wayb.picture)).toBeNull();
  await page.waitForTimeout(800);
  expect(await kept()).toBe(0);
  await expect(page.locator('#table .rr')).toHaveCount(0);
  await expect(page.locator('#now')).toHaveText('—');
  // Another one opens as ever.
  await openFile(page, 'b.png', png(640, 480), 'image/png');
  await named(page, 'b.png');
  await settled(page);
  expect(await regionIds(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test('the automatic size says what it came to', async ({ page }) => {
  await openPage(page);
  await page.selectOption('#target', '20000');
  await settled(page);
  const said = async () => {
    const r = await page.evaluate(() => window.wayb.result);
    await expect(page.locator('#size-px')).toHaveText(`${r?.width} × ${r?.height}`, {
      timeout: 5000,
    });
    await expect(page.locator('[data-size="auto"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#size')).toHaveValue(
      String(Math.round(((r?.width ?? 0) / 1600) * 1000) / 10),
    );
    return r?.width;
  };
  expect(await said()).toBeLessThan(1600);
  await page.selectOption('#target', '500000');
  await settled(page);
  expect(await said()).toBe(1600);
  // On a phone it is in the panel under the size.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#m-sum');
  await expect(page.locator('#size')).toBeVisible();
  await expect(page.locator('#size-px')).toHaveText('1600 × 1280');
});
