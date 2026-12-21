import { expect, type Page, test } from '@playwright/test';
import { openFile, openPage, png, settled } from './helpers.ts';

// A picture 600 × 400 whose EXIF block says to turn it a quarter, in the formats where browsers do
// not agree on doing so: it must come out 400 × 600, turned once, with nothing said about its size.

const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const le = (n: number, size: number) =>
  Array.from({ length: size }, (_, i) => (n >>> (8 * i)) & 255);

/** A TIFF block with one tag: orientation 6. */
const EXIF = [
  ...text('II'),
  42,
  0,
  8,
  0,
  0,
  0,
  1,
  0,
  0x12,
  1,
  3,
  0,
  1,
  0,
  0,
  0,
  6,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
];

function crc32(bytes: number[]): number {
  let crc = ~0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function turnedPng(): Buffer {
  const plain = png(600, 400);
  const body = [...text('eXIf'), ...EXIF];
  const chunk = [...le(EXIF.length, 4).reverse(), ...body, ...le(crc32(body), 4).reverse()];
  // After the header.
  return Buffer.concat([plain.subarray(0, 33), Buffer.from(chunk), plain.subarray(33)]);
}

/** Null where the browser cannot write WebP. */
async function turnedWebp(page: Page): Promise<Buffer | null> {
  const plain = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 400;
    const g = canvas.getContext('2d') as CanvasRenderingContext2D;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, 600, 400);
    g.fillStyle = '#258';
    g.fillRect(0, 0, 600, 200);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/webp', 0.8));
    return blob?.type === 'image/webp' ? [...new Uint8Array(await blob.arrayBuffer())] : null;
  });
  if (!plain) return null;
  let at = 12;
  if (String.fromCharCode(...plain.slice(12, 16)) === 'VP8X') at += 18;
  const flags = 0x08; // has EXIF
  const body = [
    ...[...text('WEBPVP8X'), ...le(10, 4), flags, 0, 0, 0, ...le(599, 3), ...le(399, 3)],
    ...plain.slice(at),
    ...[...text('EXIF'), ...le(EXIF.length, 4), ...EXIF],
  ];
  return Buffer.from([...text('RIFF'), ...le(body.length, 4), ...body]);
}

async function opensTurned(page: Page, name: string, file: Buffer, type: string) {
  await openFile(page, name, file, type);
  await page.waitForFunction((n) => window.wayb.picture?.name === n, name);
  await settled(page);
  expect(await page.evaluate(() => window.wayb.picture)).toEqual({ name, width: 400, height: 600 });
  // Now, not in a while: it goes away by itself.
  expect(await page.locator('#toast').isVisible()).toBe(false);
}

test('a PNG and a WebP turned by EXIF', async ({ page }) => {
  await openPage(page);
  await opensTurned(page, 'a.png', turnedPng(), 'image/png');
  const webp = await turnedWebp(page);
  if (webp) await opensTurned(page, 'b.webp', webp, 'image/webp');
});
