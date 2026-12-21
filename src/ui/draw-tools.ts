// Draws the state of the tools: the ribbon and its drop-downs, the menus' check marks, the status
// line about the tool in use, and the phone's copies of them.

import { COLORS, rowKey, treatmentOfRow } from '../app/roles.ts';
import type { BackgroundMethod } from '../edit/document.ts';
import { $, all, isHeld } from './dom.ts';
import { page, phone, stage } from './page.ts';
import { inkColor, type Method, methodName, restLabel, settings, toolText } from './settings.ts';

/** Brush diameter in picture pixels. */
export function brushPixels(): number {
  const { picture } = page;
  if (!picture) return 40;
  return Math.max(1, Math.round(settings.size * Math.max(picture.width, picture.height)));
}

export function maxBrush(): number {
  const { picture } = page;
  return picture ? Math.max(16, picture.width, picture.height) : 1000;
}

const press = (selector: string, on: (b: HTMLElement) => boolean, what = 'aria-pressed') => {
  for (const b of all(selector)) b.setAttribute(what, String(on(b)));
};

for (const b of all('[data-method]'))
  (b.querySelector('i') as HTMLElement).style.background = COLORS[b.dataset.method as Method];
for (const b of all('[data-row-method]'))
  (b.querySelector('i') as HTMLElement).style.background = COLORS[b.dataset.rowMethod as Method];

/** The strength of the row of `method`, or that new rows of it will have. */
function strengthOf(method: BackgroundMethod): number {
  const doc = page.picture?.log.doc;
  const treatment = doc && treatmentOfRow(doc, rowKey({ kind: 'background', method }));
  return treatment?.kind === 'background' ? treatment.strength : settings.strengths[method];
}

export function renderTools(): void {
  const { picture } = page;
  const { method, fill } = settings;
  press('[data-tool]', (b) => b.dataset.tool === settings.tool);
  $('background').classList.toggle('on', settings.tool === 'background');
  press('[data-method]', (b) => b.dataset.method === method, 'aria-checked');
  press('[data-shape]', (b) => b.dataset.shape === settings.shape, 'aria-checked');

  const cover = method === 'cover';
  $('method-now').textContent = methodName(method);
  ($('method-more').querySelector('i') as HTMLElement).style.background = COLORS[method];
  $('method-more').setAttribute('aria-label', `背景的方式：${methodName(method)}`);
  for (const b of all('[data-command="rest"] .name')) b.textContent = restLabel();
  $('strength-row').classList.toggle('away', cover);
  $('fill-row').classList.toggle('away', !cover);
  // The phone's sheet is where the options are: nothing to unfold there.
  $<HTMLDetailsElement>('advanced').open = settings.advanced || phone.active;
  const strength = $<HTMLInputElement>('strength');
  if (!cover && !isHeld(strength)) {
    strength.value = String(Math.round(strengthOf(method) * 100));
    $('strength-out').textContent = `${strength.value}%`;
  }
  for (const b of all<HTMLInputElement>('input[name="fill"]')) b.checked = b.value === fill;
  const color = $<HTMLInputElement>('color');
  color.value = `#${settings.color.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  color.classList.toggle('away', fill !== 'solid');

  const shape = document.querySelector(`[data-shape="${settings.shape}"]`) as HTMLElement;
  const [icon, name] = shape.children;
  $('shape-now').replaceChildren(icon.cloneNode(true), name.cloneNode(true));
  $('shape-more').setAttribute('aria-label', `形状：${name.textContent}`);
  const px = brushPixels();
  $('size-out').textContent = `${px} px`;
  const range = $<HTMLInputElement>('size-range');
  range.value = String(Math.round((Math.log(px) / Math.log(maxBrush())) * 1000));
  // Only the brush has a size.
  range.disabled = settings.shape !== 'brush';
  $('size-row').classList.toggle('off', range.disabled);

  const views: Record<string, boolean> = {
    source: picture?.viewing === 'original',
    plain: picture?.viewing === 'plain',
    regions: settings.regions,
    rate: settings.rate,
  };
  press('[data-view]', (b) => views[b.dataset.view as string]);
  for (const [view, on] of Object.entries(views))
    press(`[data-command="view-${view}"]`, () => on, 'aria-checked');
  const erase = settings.tool === 'eraser';
  stage.setTool({
    paint: picture ? { color: inkColor(), erase } : null,
    shape: settings.shape,
    size: px,
  });
  for (const id of ['rest', 'export']) $<HTMLButtonElement>(id).disabled = !picture;
  const { title, how } = toolText();
  $('st-hint').textContent = picture ? `${title}：${how}` : '拖入、粘贴或打开一张图片';
  phone.render({
    name: picture?.name ?? '你怎么糊了',
    tool: settings.tool,
    method: { name: methodName(method), color: COLORS[method] },
    brush: px,
    title,
    how,
  });
}
