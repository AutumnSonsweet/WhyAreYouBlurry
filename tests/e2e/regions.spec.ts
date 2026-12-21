// The rows of the region table, changed as a person would: the subject found, the rest made
// background, the background row picked and given another method and strength, undone, reloaded.

import { expect, type Page, test } from '@playwright/test';
import { drag, openPage, pickMethod, pickShape, saved, settled, watchConsole } from './helpers.ts';

const treatments = (page: Page) =>
  page.evaluate(() => window.wayb.doc.regions.map((r) => [r.id, r.treatment]));

/** The colours of the result on the canvas at some points of the picture's edge, where the
 *  background is. */
const backgroundPixels = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.getElementById('canvas') as HTMLCanvasElement;
    const g = canvas.getContext('2d') as CanvasRenderingContext2D;
    const v = window.wayb.view;
    const k = canvas.width / canvas.clientWidth;
    const out: number[] = [];
    for (const [x, y] of [
      [60, 60],
      [1540, 60],
      [60, 700],
      [1540, 700],
      [800, 40],
    ]) {
      const d = g.getImageData(
        Math.round((v.ox + x * v.scale) * k),
        Math.round((v.oy + y * v.scale) * k),
        1,
        1,
      ).data;
      out.push(d[0], d[1], d[2]);
    }
    return out;
  });

/**
 * Drags the strength of the row picked from its full end to `share` of its track. With the mouse
 * on the phone too: a tap on the track moves nothing in WebKit, as on an iPhone, and Playwright
 * has no touch drag.
 */
async function dragStrength(page: Page, share: number): Promise<void> {
  const box = await page.locator('#row-strength').boundingBox();
  if (!box) throw new Error('no strength');
  const y = box.y + box.height / 2;
  const x = box.x + box.width * share;
  await page.mouse.move(box.x + box.width - 4, y);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 6 });
  await page.mouse.up();
}

test('the subject, the rest as background, and the background changed in the table', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const problems = watchConsole(page);
  await openPage(page);
  await page.click('#subject');
  await page.waitForFunction(
    () => window.wayb.doc.regions.some((r) => r.treatment.kind === 'focus'),
    null,
    { timeout: 180_000 },
  );
  await settled(page);
  await page.click('#rest');
  await settled(page);
  const rows = page.locator('#table button.rr');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(/^主体\d+%/);
  await expect(rows.nth(1)).toContainText(/^背景模糊\d+%/);
  await expect(page.locator('#row-edit')).toBeHidden();

  // A 主体 stroke in the background meets it at its outline: no pixel is left between the two.
  await page.click('[data-tool="focus"]');
  await drag(page, [150, 100], [360, 100]);
  await settled(page);
  await expect(page.locator('#table')).not.toContainText('未标记');
  await expect(rows).toHaveCount(2);

  // Picked: what it can be changed to shows under it.
  await rows.nth(1).click();
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const editor = page.locator('#row-edit');
  await expect(editor).toBeVisible();
  await expect(page.locator('#row-method')).toHaveText('模糊');
  await expect(page.locator('#row-strength-out')).toHaveText('100%');
  await expect(page.locator('#row-delete')).toBeEnabled();
  const blurred = await backgroundPixels(page);
  const blurredBytes = (await page.evaluate(() => window.wayb.result))?.bytes;

  // Mosaic: the whole row, at once, in the picture and the numbers; the ribbon goes along.
  await page.click('#row-method');
  await expect(page.locator('#row-method-pop')).toBeVisible();
  await page.click('#row-method-pop [data-row-method="mosaic"]');
  await expect(page.locator('#row-method-pop')).toBeHidden();
  await settled(page);
  expect(await treatments(page)).toEqual([
    ['focus', { kind: 'focus', strength: 1 }],
    ['background-blur', { kind: 'background', method: 'mosaic', strength: 1 }],
  ]);
  await expect(rows.nth(1)).toContainText(/^背景马赛克\d+%/);
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#row-method')).toHaveText('马赛克');
  await expect(page.locator('#method-now')).toHaveText('马赛克');
  await page.waitForTimeout(800);
  const mosaic = await backgroundPixels(page);
  expect(mosaic).not.toEqual(blurred);
  expect((await page.evaluate(() => window.wayb.result))?.bytes).not.toBe(blurredBytes);

  // Weaker, by dragging the strength.
  const size = await rows.nth(1).locator('b').textContent();
  await dragStrength(page, 0.3);
  await settled(page);
  const [, [, weaker]] = (await treatments(page)) as [unknown, [string, { strength: number }]];
  expect(weaker.strength).toBeGreaterThan(0.1);
  expect(weaker.strength).toBeLessThan(0.6);
  await expect(page.locator('#row-strength-out')).toHaveText(
    `${Math.round(weaker.strength * 100)}%`,
  );
  await expect(rows.nth(1).locator('b')).not.toHaveText(size ?? '');
  await page.waitForTimeout(800);
  expect(await backgroundPixels(page)).not.toEqual(mosaic);

  // Undone: back to full strength, still picked.
  await page.keyboard.press('Control+z');
  await settled(page);
  expect((await treatments(page))[1][1]).toEqual({
    kind: 'background',
    method: 'mosaic',
    strength: 1,
  });
  await expect(page.locator('#row-strength-out')).toHaveText('100%');
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');

  // Reloaded: the same marks, the same method in the ribbon, and the step undone can be redone.
  const before = await treatments(page);
  // Kept a moment after the last change, as the page does.
  await saved(page);
  await page.reload();
  await settled(page);
  expect(await treatments(page)).toEqual(before);
  await expect(rows.nth(1)).toContainText(/^背景马赛克\d+%/);
  await expect(page.locator('#method-now')).toHaveText('马赛克');
  await page.keyboard.press('Control+y');
  await settled(page);
  expect((await treatments(page))[1][1]).toEqual({
    kind: 'background',
    method: 'mosaic',
    strength: weaker.strength,
  });
  expect(problems).toEqual([]);
});

test('a method that has a row joins it; a cover takes another fill; 删除 takes a row', async ({
  page,
}) => {
  const problems = watchConsole(page);
  await openPage(page);
  await pickShape(page, 'rect');
  await drag(page, [500, 400], [1100, 1000]);
  await pickMethod(page, 'mosaic');
  await drag(page, [0, 0], [400, 300]);
  await settled(page);
  await page.click('#table button.rr:has-text("背景")');
  await dragStrength(page, 0.5);
  await settled(page);
  const mosaic = (await treatments(page))[1][1];
  await pickMethod(page, 'blur');
  await page.click('#rest');
  await settled(page);
  const rows = page.locator('#table button.rr');
  await expect(rows).toHaveCount(3);

  // Blur made mosaic: one row of mosaic, at the strength that row had.
  await rows.nth(1).click();
  await expect(page.locator('#row-method')).toHaveText('模糊');
  await page.click('#row-method');
  await page.click('#row-method-pop [data-row-method="mosaic"]');
  await settled(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText(/^背景马赛克/);
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const joined = await treatments(page);
  expect(joined.map(([id]) => id)).toEqual(['focus', 'background-mosaic', 'background-blur']);
  expect(joined[1][1]).toEqual(mosaic);
  expect(joined[2][1]).toEqual(mosaic);
  // The ribbon painted blur into that row: it paints mosaic now.
  await expect(page.locator('#method-now')).toHaveText('马赛克');
  await page.keyboard.press('Control+z');
  await settled(page);
  await expect(rows).toHaveCount(3);
  await page.keyboard.press('Control+y');
  await settled(page);
  await expect(rows).toHaveCount(2);

  // A cover: its fill, then its colour.
  await pickMethod(page, 'cover');
  await drag(page, [1200, 100], [1500, 300]);
  await settled(page);
  await page.click('#table button.rr:has-text("遮挡")');
  await expect(page.locator('#row-fill')).toBeVisible();
  await expect(page.locator('#row-method')).toBeHidden();
  await expect(page.locator('#row-delete')).toBeDisabled();
  await page.click('#row-fill label:has-text("平滑填充")');
  await settled(page);
  expect((await treatments(page)).at(-1)?.[1]).toEqual({ kind: 'cover', fill: 'inpaint' });
  await expect(page.locator('#table button.rr:has-text("遮挡")')).toContainText('平滑填充');
  await expect(page.locator('#row-color')).toBeHidden();
  await page.click('#row-fill label:has-text("纯色")');
  await settled(page);
  await page.locator('#row-color').evaluate((el: HTMLInputElement) => {
    el.value = '#ff0000';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settled(page);
  expect((await treatments(page)).at(-1)?.[1]).toEqual({
    kind: 'cover',
    fill: 'solid',
    color: [255, 0, 0],
  });

  // 删除 takes all of a row, here the two regions of mosaic; the key does the same.
  await page.click('#table button.rr:has-text("背景")');
  await page.click('#row-delete');
  await settled(page);
  expect((await treatments(page)).map(([id]) => id)).toEqual(['focus', 'cover-000000']);
  await expect(page.locator('#row-edit')).toBeHidden();
  await page.click('#table button.rr:has-text("主体")');
  await expect(page.locator('#row-method')).toBeHidden();
  await page.keyboard.press('Delete');
  await settled(page);
  expect((await treatments(page)).map(([id]) => id)).toEqual(['cover-000000']);
  expect(problems).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the background row, changed from the table pulled down', async ({ page }) => {
    const problems = watchConsole(page);
    await openPage(page);
    // A rectangle of focus, then the rest as background, from the settings of the tools.
    await page.tap('#m-tools [data-tool="focus"]');
    await expect(page.locator('#m-sheet')).toBeVisible();
    await page.tap('#m-sheet [data-shape="rect"]');
    await page.keyboard.press('Escape');
    await drag(page, [500, 400], [1100, 1000]);
    await settled(page);
    await page.tap('#m-tools [data-tool="background"]');
    await page.tap('#m-tools [data-tool="background"]');
    await page.tap('#m-sheet #rest');
    await settled(page);
    await page.keyboard.press('Escape');

    await page.tap('#m-sum');
    const rows = page.locator('#table button.rr');
    await rows.nth(1).tap();
    // The methods side by side, as in the settings of the tool.
    await expect(page.locator('#row-edit #row-methods')).toBeVisible();
    await expect(page.locator('#row-method')).toBeHidden();
    await page.tap('#row-edit [data-row-method="mosaic"]');
    await settled(page);
    await expect(rows.nth(1)).toContainText(/^背景马赛克/);
    await expect(page.locator('#m-tools [data-tool="background"] .sub')).toHaveText('马赛克');
    await dragStrength(page, 0.3);
    await settled(page);
    const strength = (await treatments(page))[1][1] as { strength: number };
    expect(strength.strength).toBeLessThan(0.6);
    await page.tap('#undo');
    await settled(page);
    expect((await treatments(page))[1][1]).toEqual({
      kind: 'background',
      method: 'mosaic',
      strength: 1,
    });
    await saved(page);
    await page.reload();
    await settled(page);
    await expect(page.locator('#m-tools [data-tool="background"] .sub')).toHaveText('马赛克');
    expect((await treatments(page))[1][1]).toEqual({
      kind: 'background',
      method: 'mosaic',
      strength: 1,
    });
    expect(problems).toEqual([]);
  });
});
