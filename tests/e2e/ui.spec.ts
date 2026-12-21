// The first things a person does, and what the menus, the zoom, the size and the colours say.

import { expect, type Page, test } from '@playwright/test';
import {
  drag,
  exported,
  openFile,
  openPage,
  pickMethod,
  pickShape,
  png,
  regionIds,
  SAMPLE,
  screenPoint,
  settled,
  watchConsole,
} from './helpers.ts';

const named = (page: Page, name: string) =>
  page.waitForFunction((n) => window.wayb?.picture?.name === n, name);

async function menu(page: Page, name: string): Promise<void> {
  await page.click(`.titlebar .menu-button:text-is("${name}")`);
}

/** How strongly the colours over the picture show, 0 to 1. */
const tint = (page: Page) =>
  page.evaluate(() => Number(getComputedStyle(document.getElementById('tint') as Element).opacity));

/** The colours come to full strength, or go. A busy page paints late, as WebKit without a GPU
 *  does after a stroke: the test looks on every frame rather than once after a set time. */
const tintIs = (page: Page, opacity: '0' | '1') =>
  page.waitForFunction(
    (want) => getComputedStyle(document.getElementById('tint') as Element).opacity === want,
    opacity,
    { timeout: 6000 },
  );
const shows = (page: Page) => tintIs(page, '1');
const goes = (page: Page) => tintIs(page, '0');

/** A pixel of one of the canvases at a point of the picture. */
const pixelAt = async (page: Page, canvas: string, x: number, y: number) =>
  page.evaluate(
    ([id, px, py]) => {
      const el = document.getElementById(id as string) as HTMLCanvasElement;
      const v = window.wayb.view;
      const k = el.width / el.clientWidth;
      const g = el.getContext('2d') as CanvasRenderingContext2D;
      return [
        ...g.getImageData(
          Math.round((v.ox + (px as number) * v.scale) * k),
          Math.round((v.oy + (py as number) * v.scale) * k),
          1,
          1,
        ).data,
      ];
    },
    [canvas, x, y],
  );

test('five things a first visitor does, and the clicks they take', async ({ page }) => {
  const problems = watchConsole(page);
  await page.addInitScript(() => {
    let clicks = 0;
    window.addEventListener('click', (e) => {
      // A drag over the picture ends in a click on it, which is no click of its own.
      const drawn = (e.target as Element).closest('[data-float], #stage')?.id === 'stage';
      if (e.isTrusted && !drawn) clicks++;
    });
    Object.assign(window, { clicks: () => clicks });
  });
  await openPage(page);
  const taken = async () =>
    page.evaluate(() => (window as unknown as { clicks(): number }).clicks());
  const steps: Record<string, number> = {};
  let before = await taken();
  const step = async (name: string, work: () => Promise<unknown>) => {
    await work();
    const now = await taken();
    steps[name] = now - before;
    before = now;
  };
  await step('focus', () => drag(page, [640, 300], [860, 300]));
  await step('blur', async () => {
    await page.click('[data-tool="background"]');
    await drag(page, [100, 100], [500, 100]);
  });
  await step('cover', async () => {
    await page.click('#method-more');
    await page.click('[data-method="cover"]');
    await drag(page, [400, 1100], [700, 1100]);
  });
  await step('export', async () => {
    await settled(page);
    await exported(page);
  });
  expect(steps).toEqual({ focus: 0, blur: 1, cover: 2, export: 1 });
  expect(await regionIds(page)).toEqual(['focus', 'background-blur', 'cover-000000']);
  expect(problems).toEqual([]);
});

test('colours show for what happens and go; outlines stay', async ({ page }) => {
  await openPage(page);
  await pickShape(page, 'rect');
  expect(await tint(page)).toBe(0);
  await drag(page, [200, 200], [600, 600]);
  await shows(page);
  expect((await pixelAt(page, 'tint', 400, 400))[3]).toBeGreaterThan(50);
  // Gone, though the pointer is still over it; the outline is there, black and white by turns.
  await goes(page);
  const edge: number[] = [];
  // A line of 1.5 px can lie across two rows of pixels: the fuller one counts.
  const row = await page.evaluate(() => 1 / window.wayb.view.scale);
  for (let x = 220; x < 580; x += 4) {
    const near = [];
    for (const y of [200 - row, 200, 200 + row]) near.push(await pixelAt(page, 'over', x, y));
    const px = near.reduce((a, b) => (b[3] > a[3] ? b : a));
    if (px[3] > 150) edge.push(px[0]);
  }
  expect(edge.length).toBeGreaterThan(40);
  expect(Math.min(...edge)).toBeLessThan(60);
  expect(Math.max(...edge)).toBeGreaterThan(200);
  expect((await pixelAt(page, 'over', 400, 400))[3]).toBe(0);

  // The pointer comes back to the region: its colour does too, for a while.
  const outside = await screenPoint(page, 900, 900);
  await page.mouse.move(outside.x, outside.y);
  const inside = await screenPoint(page, 400, 400);
  await page.mouse.move(inside.x, inside.y, { steps: 3 });
  await shows(page);
  await page.mouse.move(outside.x, outside.y);
  await goes(page);

  // Picked in the table, it stays until it is let go.
  await settled(page);
  await page.click('#table .rr >> nth=0');
  await page.waitForTimeout(3000);
  expect(await tint(page)).toBe(1);
  await page.click('#table .rr >> nth=0');
  await goes(page);

  // With the regions hidden there are no outlines either, and no colour under the pointer.
  await page.click('[data-view="regions"]');
  await page.mouse.move(inside.x, inside.y, { steps: 3 });
  await page.waitForTimeout(300);
  expect(await tint(page)).toBe(0);
  expect((await pixelAt(page, 'over', 400, 200))[3]).toBe(0);
});

test('a subject found shows by the rest going dark', async ({ page }) => {
  await openPage(page);
  await page.click('#subject');
  await expect(page.locator('#subject')).toHaveAttribute('aria-busy', 'true');
  await page.waitForFunction(() => window.wayb.doc.regions.length > 0, null, { timeout: 60_000 });
  // The regions and their areas are listed at once, before what they take is known.
  await expect(page.locator('#table button.rr').nth(0)).toContainText(/主体\d+%/);
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById('tint') as Element).opacity === '1',
  );
  const [corner, face] = [
    await pixelAt(page, 'tint', 40, 40),
    await pixelAt(page, 'tint', 420, 1000),
  ];
  expect(corner[3]).toBeGreaterThan(130);
  expect(face[3]).toBe(0);
  await goes(page);

  // Nothing left for the subject: these two sentences are fixed, to the letter.
  await settled(page);
  const hint = page.locator('#info-text');
  await expect(hint).toHaveText('这个上限下没有余量，把其余部分标成背景，或者调大上限。');
  await expect(page.locator('#info-action')).toHaveText('其余设为背景');
  // With 遮挡 picked that would hide the rest of the picture, so it is not offered.
  await pickMethod(page, 'cover');
  await expect(page.locator('#info-action')).toBeHidden();
  await pickMethod(page, 'blur');
  await page.click('#info-action');
  await settled(page);
  await expect(hint).toHaveText('这个上限下没有余量，调大上限，或者缩小主体。');
});

test('the menus: what cannot be done now is grey', async ({ page }) => {
  const problems = watchConsole(page);
  await page.route('**/sample/**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('./');
  await expect(page.locator('#empty')).toBeVisible();
  const able = async (name: string) => {
    await menu(page, name);
    const items = await page
      .locator('.titlebar .menu-pop:visible button:enabled')
      .evaluateAll((all) => all.map((b) => (b as HTMLElement).dataset.command));
    await page.keyboard.press('Escape');
    return items;
  };
  // Without a picture only what needs none.
  const none = { files: await able('文件'), edit: await able('编辑'), view: await able('查看') };
  expect(none.files.filter((c) => c !== 'paste')).toEqual(['open', 'sample']);
  expect(none.edit).toEqual([]);
  expect(none.view.filter((c) => c !== 'fullscreen')).toEqual(['view-regions', 'view-rate']);
  await page.unroute('**/sample/**');

  await openFile(page, 'a.jpg', SAMPLE);
  await named(page, 'a.jpg');
  await settled(page);
  expect(await able('编辑')).toEqual(['subject', 'rest']);
  await pickShape(page, 'rect');
  await drag(page, [200, 200], [600, 600]);
  await settled(page);
  expect(await able('编辑')).toEqual(['undo', 'subject', 'rest', 'swap', 'clear']);

  // Deleting takes the region picked in the table; a cover is not taken away this way.
  await pickMethod(page, 'cover');
  await drag(page, [900, 200], [1100, 400]);
  await settled(page);
  await page.click('#table .rr:has-text("遮挡")');
  expect(await able('编辑')).not.toContain('delete');
  await page.keyboard.press('Delete');
  expect(await regionIds(page)).toEqual(['focus', 'cover-000000']);
  await page.click('#table .rr:has-text("主体")');
  expect(await able('编辑')).toContain('delete');
  await page.keyboard.press('Delete');
  expect(await regionIds(page)).toEqual(['cover-000000']);
  await page.keyboard.press('Control+z');

  // Swapped: focus becomes background, with covers left alone.
  await menu(page, '编辑');
  await page.click('.titlebar [data-command="swap"]');
  await settled(page);
  expect(await regionIds(page)).toEqual(['cover-000000', 'background-blur']);

  await menu(page, '文件');
  await page.click('.titlebar [data-command="info"]');
  await expect(page.locator('#facts')).toContainText('a.jpg');
  await expect(page.locator('#facts')).toContainText('1600 × 1280 像素');
  await page.keyboard.press('Escape');
  await menu(page, '帮助');
  await page.click('.titlebar [data-command="about"]');
  await expect(page.locator('#about')).toContainText(/你怎么糊了 \d+\.\d+\.\d+/);
  await expect(
    page.locator('#about a[href="https://github.com/AutumnSonsweet/WhyAreYouBlurry"]'),
  ).toHaveText('源代码');
  // The arrow keys go through a menu.
  await page.keyboard.press('Escape');
  await menu(page, '文件');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => window.wayb.picture)).toBeNull();
  expect(problems.filter((p) => !p.includes('404'))).toEqual([]);
});

test('the rest, covered', async ({ page }) => {
  await openPage(page);
  await pickShape(page, 'rect');
  await drag(page, [400, 400], [1000, 900]);
  await pickMethod(page, 'cover');
  await expect(page.locator('#rest')).toHaveText('其余全部遮挡');
  await page.click('#rest');
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus', 'cover-000000']);
  await page.waitForTimeout(300);
  await expect(page.locator('#table button.rr')).toHaveCount(2);
  const [out, kept] = [
    await pixelAt(page, 'canvas', 100, 100),
    await pixelAt(page, 'canvas', 700, 420),
  ];
  expect(Math.max(...out.slice(0, 3))).toBeLessThan(12);
  expect(Math.max(...kept.slice(0, 3))).toBeGreaterThan(12);
});

test('copied and pasted through the menus', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium lets a test use the clipboard');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openPage(page);
  await page.click('[data-size="25"]');
  await settled(page);
  await menu(page, '文件');
  await page.click('.titlebar [data-command="copy"]');
  await expect(page.locator('#toast')).toHaveText('已复制到剪贴板');
  await menu(page, '文件');
  await page.click('.titlebar [data-command="paste"]');
  await named(page, '粘贴的图片.png');
  expect(await page.evaluate(() => window.wayb.picture?.width)).toBe(400);
  await page.evaluate(() => navigator.clipboard.writeText('text'));
  await menu(page, '文件');
  await page.click('.titlebar [data-command="paste"]');
  await expect(page.locator('#toast')).toHaveText('剪贴板中没有图片');
});

test('pictures open at 100%, or fitted if they are larger than the window', async ({ browser }) => {
  for (const ratio of [1, 1.5, 2]) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: ratio,
    });
    const page = await context.newPage();
    const base = test.info().project.use.baseURL as string;
    await page.goto(base);
    await settled(page);
    const scale = () => page.evaluate(() => window.wayb.view.scale);
    const says = page.locator('#zoom-now');
    const fitted = await scale();
    expect(fitted).toBeLessThan(1 / ratio);
    await expect(says).toHaveText(`${Math.round(fitted * ratio * 100)}%`);
    // A pixel of the picture on a pixel of the screen.
    await page.click('#zoom [data-command="actual"]');
    expect(await scale()).toBeCloseTo(1 / ratio, 6);
    await expect(says).toHaveText('100%');
    await page.click('#zoom [data-command="zoom-in"]');
    await expect(says).toHaveText('200%');
    await page.click('#zoom [data-command="fit"]');
    expect(await scale()).toBeCloseTo(fitted, 6);
    await openFile(page, 'small.png', png(120, 80), 'image/png');
    await named(page, 'small.png');
    expect(await scale()).toBeCloseTo(1 / ratio, 6);
    await page.click('#zoom [data-command="fit"]');
    expect(await scale()).toBeGreaterThan(2);
    // A press on the controls is none on the picture.
    expect(await regionIds(page)).toEqual([]);
    await context.close();
  }
});

test('the size in percent', async ({ page }) => {
  await openPage(page);
  const size = page.locator('#size');
  const pixels = page.locator('#size-px');
  await page.click('[data-size="50"]');
  await settled(page);
  expect(await page.evaluate(() => window.wayb.result?.width)).toBe(800);
  await expect(size).toHaveValue('50');
  await expect(pixels).toHaveText('800 × 640');
  // What the file opened takes, and how much less the result does.
  await expect(page.locator('#source-size')).toHaveText('原图 420 KB，1600 × 1280');
  await expect(page.locator('#saved')).toHaveText(/^−\d+%$/);
  await size.fill('33');
  await expect(pixels).toHaveText('528 × 422');
  await size.press('Enter');
  await settled(page);
  expect(await page.evaluate(() => window.wayb.result?.width)).toBe(528);
  for (const bad of ['0', '101', 'abc', '']) {
    await size.fill(bad);
    await size.press('Enter');
    await expect(page.locator('#size-error')).toHaveText('填 1 到 100');
  }
  // It stays at what it was, also over a reload.
  expect(await page.evaluate(() => window.wayb.result?.width)).toBe(528);
  await page.click('[data-size="75"]');
  await expect(page.locator('#size-error')).toBeHidden();
  await settled(page);
  await page.waitForTimeout(700);
  await page.reload();
  await settled(page);
  expect(await page.evaluate(() => window.wayb.result?.width)).toBe(1200);
  await expect(page.locator('[data-size="75"]')).toHaveAttribute('aria-pressed', 'true');
});

test('the rate map says what the block under the pointer takes', async ({ page }) => {
  await openPage(page);
  await page.click('[data-view="rate"]');
  await expect(page.locator('#legend-top')).toHaveText(/^≥ [\d.]+ bit\/像素$/);
  const at = await screenPoint(page, 800, 700);
  await page.mouse.move(at.x, at.y);
  await expect(page.locator('#probe')).toHaveText(/^\d+\.\d\d bit\/像素，\d+\.\d 字节$/);
  const [bpp, bytes] = ((await page.locator('#probe').textContent()) ?? '').match(/[\d.]+/g) ?? [];
  expect(Math.abs((Number(bpp) * 256) / 8 - Number(bytes))).toBeLessThan(0.25);
  const out = await screenPoint(page, -30, 700);
  await page.mouse.move(out.x, out.y);
  await expect(page.locator('#probe')).toBeHidden();
});

test('a click that closes a drop-down leaves no dot; a drag is a stroke', async ({ page }) => {
  await openPage(page);
  const at = await screenPoint(page, 800, 900);
  await page.click('#method-more');
  await page.mouse.click(at.x, at.y);
  await expect(page.locator('#method-pop')).toBeHidden();
  expect(await regionIds(page)).toEqual([]);
  await page.click('#method-more');
  await drag(page, [600, 900], [1000, 900]);
  await expect(page.locator('#method-pop')).toBeHidden();
  expect(await regionIds(page)).toEqual(['focus']);
  // The one after that is a dot again.
  await page.mouse.click(at.x, at.y - 200);
  expect(await page.evaluate(() => window.wayb.doc.regions[0].parts.length)).toBe(2);
});
