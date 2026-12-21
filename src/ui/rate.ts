// The rate map over the picture, its legend, and what the block under the pointer takes.

import { BLOCK, heat, type RateBlocks, rateBlocks } from '../app/rate-blocks.ts';
import type { RateMap } from '../session.ts';
import { $ } from './dom.ts';
import { rateImage } from './overlay.ts';
import { page, stage } from './page.ts';
import { settings } from './settings.ts';
import type { Hover } from './stage.ts';

/** The map drawn last, and what of. */
let drawn: { map: RateMap; blocks: RateBlocks; image: HTMLCanvasElement } | null = null;
let pointer: Hover | null = null;

$('legend-scale').style.background = `linear-gradient(90deg, ${Array.from(
  { length: 15 },
  (_, i) => `rgb(${heat(i / 14).join()})`,
).join()})`;

export function renderRate(): void {
  const { picture } = page;
  const done = picture?.done;
  const map = settings.rate && picture?.viewing === 'result' ? done?.detail?.map : undefined;
  $('legend').hidden = !map;
  // The picture turns grey and dark under it (style.css).
  $('stage').classList.toggle('rated', map !== undefined);
  if (!map || !done) {
    drawn = null;
    stage.setLayers({ rate: null });
  } else {
    const { width, height } = done.result;
    if (drawn?.map !== map) {
      const blocks = rateBlocks(map, width, height);
      drawn = { map, blocks, image: rateImage(blocks) };
      $('legend-top').textContent = `≥ ${blocks.top} bit/像素`;
    }
    stage.setLayers({
      rate: { image: drawn.image, width: width / BLOCK, height: height / BLOCK },
    });
  }
  renderProbe();
}

export function hoverRate(point: Hover | null): void {
  pointer = point;
  renderProbe();
}

/** What the block under the pointer takes, beside the pointer. */
function renderProbe(): void {
  const { picture } = page;
  const result = picture?.done?.result;
  const probe = $('probe');
  let block = -1;
  if (drawn && pointer && picture && result) {
    const x = Math.floor((pointer.source.x * result.width) / picture.width / BLOCK);
    const y = Math.floor((pointer.source.y * result.height) / picture.height / BLOCK);
    if (x >= 0 && y >= 0 && x < drawn.blocks.across && y < drawn.blocks.down)
      block = y * drawn.blocks.across + x;
  }
  probe.hidden = block < 0;
  if (block < 0 || !drawn || !pointer) return;
  const { bits, bitsPerPixel } = drawn.blocks;
  probe.textContent = `${bitsPerPixel[block].toFixed(2)} bit/像素，${(bits[block] / 8).toFixed(1)} 字节`;
  // Right below the pointer, or on the other side of it where the canvas ends.
  const { clientWidth, clientHeight } = $('stage');
  const { x, y } = pointer.at;
  const left = x + 16 + probe.offsetWidth > clientWidth ? x - 12 - probe.offsetWidth : x + 16;
  const top = y + 20 + probe.offsetHeight > clientHeight ? y - 12 - probe.offsetHeight : y + 20;
  probe.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}
