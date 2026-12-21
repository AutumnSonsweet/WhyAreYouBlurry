import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  drag,
  exported,
  openFile,
  openPage,
  pickMethod,
  pickShape,
  regionIds,
  SAMPLE,
  saved,
  settled,
  watchConsole,
} from './helpers.ts';

test('mark, cover, export, undo, and the same file after a reload', async ({ page }) => {
  const problems = watchConsole(page);
  await openPage(page);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('合照.jpg');
  expect((await page.evaluate(() => window.wayb.result))?.bytes).toBeLessThanOrEqual(100_000);

  await page.selectOption('#target', '50000');
  await settled(page);
  expect(await page.evaluate(() => window.wayb.budget)).toBe(50_000);

  // A face as focus, a badge covered, the rest as mosaic.
  await page.click('[data-tool="focus"]');
  await pickShape(page, 'ellipse');
  await drag(page, [640, 220], [860, 520]);
  await pickMethod(page, 'cover');
  await pickShape(page, 'rect');
  await drag(page, [380, 960], [700, 1180]);
  await pickMethod(page, 'mosaic');
  await page.click('#rest');
  await settled(page);
  const marked = await regionIds(page);
  expect(marked).toEqual(
    expect.arrayContaining(['focus', 'cover-000000', expect.stringMatching(/^background-/)]),
  );

  const first = await exported(page);
  expect(first.name).toBe('合照-50KB.jpg');
  expect(first.bytes.length).toBeLessThanOrEqual(50_000);
  await expect(page.locator('#exported')).toContainText(
    `${first.bytes.length.toLocaleString('en-US')} 字节`,
  );

  // Undo takes back the whole "rest as background" step, redo brings it back.
  await page.keyboard.press('Control+z');
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus', 'cover-000000']);
  await page.keyboard.press('Control+Shift+z');
  await settled(page);
  expect(await regionIds(page)).toEqual(marked);

  // The state is kept; after a reload the export is the same file, byte for byte.
  await saved(page);
  await page.reload();
  await settled(page);
  expect(await regionIds(page)).toEqual(marked);
  expect(await page.evaluate(() => window.wayb.budget)).toBe(50_000);
  const again = await exported(page);
  expect(again.bytes.equals(first.bytes)).toBe(true);
  // Undo still works after the reload.
  await page.keyboard.press('Control+z');
  await settled(page);
  expect(await regionIds(page)).toEqual(['focus', 'cover-000000']);
  expect(problems).toEqual([]);
});

test('cancel: the first computation on a picture, and a change of limit', async ({ page }) => {
  const problems = watchConsole(page);
  await openPage(page);
  const busy = page.locator('#busy');
  const cancel = page.locator('#cancel');

  // The first computation on a new picture: the picture stays, with no result.
  await openFile(page, 'again.jpg', SAMPLE);
  await page.waitForFunction(() => window.wayb.picture?.name === 'again.jpg');
  await cancel.click();
  await expect(busy).not.toHaveClass(/\bon\b/);
  await expect(cancel).toBeHidden();
  expect(await page.evaluate(() => window.wayb.result)).toBeNull();
  await expect(page.locator('#now')).toHaveText('—');
  // Export computes first.
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  expect(download.suggestedFilename()).toBe('again-100KB.jpg');
  await settled(page);

  // A change of limit, cancelled: back to the result before.
  await page.selectOption('#target', '50000');
  await settled(page);
  const before = await page.evaluate(() => window.wayb.result);
  // Both in one task: small limits can be done before a second click gets there.
  await page.evaluate(() => {
    const target = document.getElementById('target') as HTMLSelectElement;
    target.value = '20000';
    target.dispatchEvent(new Event('change'));
    document.getElementById('cancel')?.click();
  });
  await settled(page);
  expect(await page.evaluate(() => window.wayb.budget)).toBe(50_000);
  expect(await page.evaluate(() => window.wayb.result)).toEqual(before);
  await expect(page.locator('#target')).toHaveValue('50000');
  expect(problems).toEqual([]);
});

test('files that cannot be opened, or open with a note', async ({ page }) => {
  const problems = watchConsole(page);
  await openPage(page);

  await openFile(page, '空.jpg', Buffer.alloc(0));
  await expect(page.locator('#toast')).toHaveText('空.jpg：空文件');

  await openFile(page, 'notes.jpg', Buffer.from('not a picture at all'));
  await expect(page.locator('#toast')).toHaveText('notes.jpg：不是图片');

  await openFile(page, 'half.jpg', SAMPLE.subarray(0, SAMPLE.length >> 1));
  await expect(page.locator('#toast')).toHaveText('half.jpg：JPEG 文件不完整');

  // PNGs with a header and an end but no picture data: one claims 70000 × 70000 and is refused
  // before anything is decoded; the other is small, and the browser fails to decode it.
  const png = (side: string) =>
    Buffer.from(
      `89504e470d0a1a0a0000000d49484452${side}${side}080200000000000000${'0000000049454e44ae426082'}`,
      'hex',
    );
  await openFile(page, 'huge.png', png('00011170'));
  await expect(page.locator('#toast')).toContainText('huge.png：图太大：70000×70000');
  await openFile(page, 'broken.png', png('00000064'));
  await expect(page.locator('#toast')).toHaveText('broken.png：PNG 数据损坏，无法解码');
  // The picture before is still open and works.
  await settled(page);
  expect(await page.evaluate(() => window.wayb.picture?.name)).toBe('合照.jpg');

  await openFile(page, 'photo.png', SAMPLE);
  await page.waitForFunction(() => window.wayb.picture?.name === 'photo.png');
  await expect(page.locator('#toast')).toHaveText('扩展名是 .png，内容是 JPEG，按 JPEG 打开');
  await settled(page);

  const gif = readFileSync(new URL('./fixtures/two-frames.gif', import.meta.url));
  await openFile(page, 'two-frames.gif', gif, 'image/gif');
  await page.waitForFunction(() => window.wayb.picture?.name === 'two-frames.gif');
  await expect(page.locator('#toast')).toContainText('动图只取第一帧');
  await settled(page);
  expect(problems).toEqual([]);
});
