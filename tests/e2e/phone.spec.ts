import { readFileSync } from 'node:fs';
import { type CDPSession, expect, test } from '@playwright/test';
import { openPage, regionIds, SAMPLE, screenPoint, settled, watchConsole } from './helpers.ts';

// The page on a phone, 390 × 844: the layout below 1000 px wide (src/ui/phone.ts). Taps, not
// clicks, where the test is about what a finger does.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('open from the menu, pick the subject, blur the rest, read the table, export', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const problems = watchConsole(page);
  await openPage(page);

  await page.tap('#m-menu');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.tap('#m-menu + .menu-pop [data-command="open"]'),
  ]);
  await chooser.setFiles({ name: '照片.jpg', mimeType: 'image/jpeg', buffer: SAMPLE });
  await page.waitForFunction(() => window.wayb.picture?.name === '照片.jpg');
  await settled(page);
  await expect(page.locator('#m-doc')).toHaveText('照片.jpg');

  // 选择主体 in the bottom bar: the subject becomes the focus region.
  await page.tap('#m-tools #subject');
  await page.waitForFunction(() => window.wayb.doc.regions.some((r) => r.id === 'focus'), null, {
    timeout: 180_000,
  });
  await settled(page);

  // 背景, then tapped again for its settings: blur, and the rest as background.
  await page.tap('#m-tools [data-tool="background"]');
  await expect(page.locator('#m-sheet')).toBeHidden();
  await page.tap('#m-tools [data-tool="background"]');
  await expect(page.locator('#m-sheet')).toBeVisible();
  await expect(page.locator('#m-sheet-name')).toHaveText('背景');
  await page.tap('#m-sheet [data-method="blur"]');
  await page.tap('#m-sheet #rest');
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus', 'background-blur']);
  await expect(page.locator('#m-tools [data-tool="background"] .sub')).toHaveText('模糊');
  await page.keyboard.press('Escape');
  await expect(page.locator('#m-sheet')).toBeHidden();

  // The size against the limit pulls the region table down; the picture stays in view below it.
  const result = await page.evaluate(() => window.wayb.result);
  if (!result) throw new Error('no result');
  // The same numbers as the desktop's panel.
  for (const [phone, desk] of [
    ['m-now', 'now'],
    ['m-limit', 'limit'],
    ['m-left', 'left'],
  ])
    await expect(page.locator(`#${phone}`)).toHaveText(
      (await page.locator(`#${desk}`).textContent()) ?? '',
    );
  await expect(page.locator('#m-now')).not.toHaveText('—');
  await page.tap('#m-sum');
  await expect(page.locator('#side')).toBeVisible();
  await expect(page.locator('#m-sum')).toHaveAttribute('aria-expanded', 'true');
  const rows = page.locator('#table button.rr');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('主体');
  await expect(rows.nth(1)).toContainText('背景模糊');
  await rows.nth(1).tap();
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const side = await page.locator('#side').boundingBox();
  const stage = await page.locator('#stage').boundingBox();
  const picture = await page.evaluate(() => ({
    ...window.wayb.view,
    ...(window.wayb.picture ?? { width: 0, height: 0 }),
  }));
  if (!side || !stage) throw new Error('no table or canvas');
  expect(stage.y).toBeGreaterThanOrEqual(side.y + side.height - 1);
  // The whole picture fits in the canvas below the table.
  expect(picture.oy).toBeGreaterThanOrEqual(0);
  expect(picture.oy + picture.height * picture.scale).toBeLessThanOrEqual(stage.height + 0.5);

  // Export from the top bar.
  const [download] = await Promise.all([page.waitForEvent('download'), page.tap('#export')]);
  expect(download.suggestedFilename()).toBe('照片-100KB.jpg');
  const bytes = readFileSync(await download.path());
  expect(bytes.length).toBe(result.bytes);
  expect(bytes.length).toBeLessThanOrEqual(100_000);
  await expect(page.locator('#toast')).toContainText('已导出 照片-100KB.jpg');
  expect(problems).toEqual([]);
});

test('one finger paints, two fingers zoom and pan', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'touch events through the DevTools protocol');
  const problems = watchConsole(page);
  await openPage(page);
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const touch = (type: string, points: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', {
      type: type as 'touchStart',
      touchPoints: points.map((p, id) => ({ ...p, id })),
    });

  // One finger: a stroke of the tool in use.
  const a = await screenPoint(page, 300, 300);
  const b = await screenPoint(page, 900, 600);
  await touch('touchStart', [a]);
  for (let k = 1; k <= 10; k++)
    await touch('touchMove', [
      { x: a.x + ((b.x - a.x) * k) / 10, y: a.y + ((b.y - a.y) * k) / 10 },
    ]);
  // Held a moment: Chromium gives no click for the first tap after a simulated flick, on any page.
  await page.waitForTimeout(300);
  await touch('touchEnd', []);
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus']);

  // With the settings open: a tap above them closes them, and a stroke goes on being one.
  await page.tap('#m-tools [data-tool="background"]');
  await page.tap('#m-tools [data-tool="background"]');
  await page.tap('#m-sheet [data-method="cover"]');
  await page.tap('#stage', { position: { x: 300, y: 20 } });
  await expect(page.locator('#m-sheet')).toBeHidden();
  expect(await regionIds(page)).toEqual(['focus']);
  await page.tap('#m-tools [data-tool="background"]');
  await expect(page.locator('#m-sheet')).toBeVisible();
  const c = await screenPoint(page, 200, 100);
  const d = await screenPoint(page, 700, 100);
  await touch('touchStart', [c]);
  for (let k = 1; k <= 10; k++)
    await touch('touchMove', [{ x: c.x + ((d.x - c.x) * k) / 10, y: c.y }]);
  await page.waitForTimeout(300);
  await touch('touchEnd', []);
  await settled(page);
  await expect(page.locator('#m-sheet')).toBeHidden();
  expect(await regionIds(page)).toEqual(['focus', 'cover-000000']);
  await page.tap('#undo');

  // Two fingers apart: zoom about their middle; moved together: pan. Nothing is painted.
  const before = await page.evaluate(() => window.wayb.view);
  const box = await page.locator('#stage').boundingBox();
  if (!box) throw new Error('no stage');
  const mid = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch('touchStart', [
    { x: mid.x - 30, y: mid.y },
    { x: mid.x + 30, y: mid.y },
  ]);
  for (let k = 1; k <= 8; k++)
    await touch('touchMove', [
      { x: mid.x - 30 - 12 * k, y: mid.y },
      { x: mid.x + 30 + 12 * k, y: mid.y },
    ]);
  for (let k = 1; k <= 5; k++)
    await touch('touchMove', [
      { x: mid.x - 126 + 8 * k, y: mid.y + 6 * k },
      { x: mid.x + 126 + 8 * k, y: mid.y + 6 * k },
    ]);
  await touch('touchEnd', []);
  const after = await page.evaluate(() => window.wayb.view);
  expect(after.scale / before.scale).toBeCloseTo(252 / 60, 2);
  expect(await page.evaluate(() => window.wayb.doc.regions[0].parts.length)).toBe(1);
  // The page itself neither scrolls nor zooms.
  expect(
    await page.evaluate(() => [window.scrollX, window.scrollY, window.visualViewport?.scale]),
  ).toEqual([0, 0, 1]);
  expect(problems).toEqual([]);
});

test('with no picture: one button to open, nothing about tools over the canvas', async ({
  page,
}) => {
  const problems = watchConsole(page);
  await page.route('**/sample/**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('./');
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#m-hint')).toBeHidden();
  await expect(page.locator('#stage .orig')).toBeHidden();
  const open = page.locator('#empty .mempty .btn');
  await expect(open).toHaveText('打开图片');
  for (const el of [open, page.locator('#empty [data-command="sample"]')]) {
    const box = await el.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  await page.unroute('**/sample/**');
  await page.click('#empty [data-command="sample"]');
  await page.waitForFunction(() => window.wayb.picture !== null);
  await expect(page.locator('#m-hint')).toBeVisible();
  expect(problems.filter((p) => !p.includes('404'))).toEqual([]);
});
