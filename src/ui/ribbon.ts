// What the controls do: tools, shapes, the options of the tools, the row picked in the region
// table, the views, the limit and the size.

import { dimensions, parseLimit } from '../app/format.ts';
import { parseHexColor } from '../app/roles.ts';
import { maxPercent, parsePercent, sizeAt } from '../app/size.ts';
import type { BackgroundMethod } from '../edit/document.ts';
import { $, all } from './dom.ts';
import { clearSizeError, renderHint } from './draw.ts';
import { brushPixels, maxBrush, renderTools } from './draw-tools.ts';
import { closeDrop, Drop } from './drops.ts';
import { persist, setBudget, setSize, setStrength, treatPicked } from './edits.ts';
import { page, phone } from './page.ts';
import { PHONE_QUERY } from './phone.ts';
import { type Fill, type Method, settings, type ToolName } from './settings.ts';
import type { ShapeTool } from './stage.ts';
import { setViewing, toggleRate, toggleRegions, toggleViewing } from './view.ts';

/** Changes settings, shows that and keeps it. */
export function set(change: Partial<typeof settings>): void {
  Object.assign(settings, change);
  renderTools();
  persist();
}

export function setShape(shape: ShapeTool): void {
  set(shape === 'rect' || shape === 'ellipse' ? { shape, marquee: shape } : { shape });
}

export function setBrushPixels(px: number): void {
  const { picture } = page;
  if (!picture) return;
  const clamped = Math.min(maxBrush(), Math.max(1, Math.round(px)));
  set({ size: clamped / Math.max(picture.width, picture.height) });
}

/** One notch larger or smaller, at least a pixel. */
export function stepBrush(up: boolean): void {
  const px = brushPixels();
  setBrushPixels(up ? Math.max(px + 1, px * 1.2) : Math.min(px - 1, px / 1.2));
}

// ---- Tools ----

for (const b of all('[data-tool]'))
  b.addEventListener('click', () => {
    const tool = b.dataset.tool as ToolName;
    // On a phone, the tool in use tapped again shows its settings, as in iOS Markup.
    if (phone.active && tool === settings.tool) return phone.toggleSettings();
    phone.setSettings(false);
    set({ tool });
  });
new Drop($('method-more'), $('method-pop'));
new Drop($('shape-more'), $('shape-pop'));
for (const b of all('[data-shape]'))
  b.addEventListener('click', () => {
    closeDrop();
    setShape(b.dataset.shape as ShapeTool);
  });
// Picking what 背景 does also picks that tool.
for (const b of all('[data-method]'))
  b.addEventListener('click', () => {
    closeDrop();
    set({ method: b.dataset.method as Method, tool: 'background' });
    renderHint();
  });
$('advanced').addEventListener('toggle', () => {
  const { open } = $<HTMLDetailsElement>('advanced');
  if (!phone.active && open !== settings.advanced) set({ advanced: open });
});
matchMedia(PHONE_QUERY).addEventListener('change', renderTools);
for (const b of all<HTMLInputElement>('input[name="fill"]'))
  b.addEventListener('change', () => set({ fill: b.value as Fill, tool: 'background' }));

const strength = $<HTMLInputElement>('strength');
strength.addEventListener('input', () => {
  $('strength-out').textContent = `${strength.value}%`;
});
strength.addEventListener('change', () => setStrength(Number(strength.value) / 100));
$<HTMLInputElement>('color').addEventListener('input', () => {
  const color = parseHexColor($<HTMLInputElement>('color').value);
  if (color) set({ color, tool: 'background', fill: 'solid' });
});
$<HTMLInputElement>('size-range').addEventListener('input', () => {
  const v = Number($<HTMLInputElement>('size-range').value) / 1000;
  setBrushPixels(Math.exp(v * Math.log(maxBrush())));
});
// ---- The row picked in the region table ----

new Drop($('row-method'), $('row-method-pop'));
for (const b of all('[data-row-method]'))
  b.addEventListener('click', () => {
    closeDrop();
    treatPicked({ method: b.dataset.rowMethod as BackgroundMethod });
  });
const rowStrength = $<HTMLInputElement>('row-strength');
rowStrength.addEventListener('input', () => {
  $('row-strength-out').textContent = `${rowStrength.value}%`;
});
rowStrength.addEventListener('change', () =>
  treatPicked({ strength: Number(rowStrength.value) / 100 }),
);
const rowColor = $<HTMLInputElement>('row-color');
const solid = () => {
  const color = parseHexColor(rowColor.value);
  if (color) treatPicked({ fill: 'solid', color });
};
for (const b of all<HTMLInputElement>('input[name="row-fill"]'))
  b.addEventListener('change', () =>
    b.value === 'solid' ? solid() : treatPicked({ fill: 'inpaint' }),
  );
// Each colour passed on the way would be a step to undo: the one the picker closes on counts.
rowColor.addEventListener('change', solid);

// ---- Views ----

// "查看原图" also works held down: released, it goes back.
for (const b of all('[data-view="source"]')) {
  let downAt = 0;
  let wasOn = false;
  b.addEventListener('pointerdown', () => {
    downAt = performance.now();
    wasOn = page.picture?.viewing === 'original';
    setViewing('original');
  });
  b.addEventListener('pointerup', () => {
    if (performance.now() - downAt > 400 || wasOn) setViewing('result');
  });
  b.addEventListener('pointerleave', () => {
    if (downAt && performance.now() - downAt > 400) setViewing('result');
    downAt = 0;
  });
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    toggleViewing('original');
  });
}
const onView = (view: string, run: () => void) => {
  for (const b of all(`[data-view="${view}"]`)) b.addEventListener('click', run);
};
onView('plain', () => toggleViewing('plain'));
onView('regions', toggleRegions);
onView('rate', toggleRate);

// ---- Limit and size ----

const target = $<HTMLSelectElement>('target');
const custom = $<HTMLInputElement>('target-custom');
target.addEventListener('change', () => {
  const byHand = target.value === 'custom';
  $('custom').hidden = !byHand;
  if (!byHand) return setBudget(Number(target.value));
  custom.value = String(page.budget / 1000);
  custom.focus();
  custom.select();
});

function readCustom(): void {
  const bytes = parseLimit(custom.value);
  $('target-error').hidden = bytes !== null;
  custom.setAttribute('aria-invalid', String(bytes === null));
  if (bytes !== null) setBudget(bytes);
}
custom.addEventListener('change', readCustom);
custom.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') readCustom();
});

const size = $<HTMLInputElement>('size');

/** Says what is wrong with the number typed, in the place of the pixels it would give. */
function sizeError(text: string): void {
  $('size-error').textContent = text;
  $('size-error').hidden = false;
  $('size-px').classList.add('away');
  size.setAttribute('aria-invalid', 'true');
}

function readSize(): void {
  const { picture } = page;
  if (!picture) return;
  const percent = parsePercent(size.value);
  const next = percent === null ? null : sizeAt(picture, percent);
  if (next) {
    clearSizeError();
    setSize(next);
  } else sizeError(percent === null ? '填 1 到 100' : `最多 ${maxPercent(picture)}%`);
}
size.addEventListener('change', readSize);
size.addEventListener('input', () => {
  // The pixels follow the typing; what is wrong is said once it is done.
  const { picture } = page;
  const percent = parsePercent(size.value);
  const next = picture && percent !== null ? sizeAt(picture, percent) : null;
  if (next) {
    clearSizeError();
    $('size-px').textContent = dimensions(next.width, next.height);
  }
});
size.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') readSize();
});
size.addEventListener('focus', () => size.select());
for (const b of all('[data-size]'))
  b.addEventListener('click', () => {
    if (!page.picture) return;
    clearSizeError();
    const preset = b.dataset.size as string;
    setSize(preset === 'auto' ? 'auto' : (sizeAt(page.picture, Number(preset)) ?? 'auto'));
  });
