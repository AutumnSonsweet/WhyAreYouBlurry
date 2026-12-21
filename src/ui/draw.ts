// Draws the picture that is open and where its result stands: the canvas, the panel, the status
// bar. Everything is drawn from page, engine.status and settings, so drawing too often is never
// wrong.

import { amount, dimensions, roughSize, sizeLabel, unitFor } from '../app/format.ts';
import { rowOf } from '../app/roles.ts';
import { percentOf, sizeAt } from '../app/size.ts';
import { $, all } from './dom.ts';
import { renderTools } from './draw-tools.ts';
import type { Why } from './engine.ts';
import { pick, renderMarks } from './marks.ts';
import { engine, isStale, page, stage } from './page.ts';
import { renderSize, renderTable, rowsOf, setStale } from './panel.ts';
import { renderRate } from './rate.ts';
import { settings } from './settings.ts';

const TITLE = '你怎么糊了';

/** All but the options of the limit and the size, which only change by hand. */
export function renderAll(): void {
  const { picture } = page;
  renderImage();
  renderMarks();
  renderRate();
  renderTools();
  renderPanel();
  renderStatus();
  renderZoom();
  renderSizeField();
  $<HTMLButtonElement>('undo').disabled = !picture?.log.canUndo;
  $<HTMLButtonElement>('redo').disabled = !picture?.log.canRedo;
  const name = picture?.name ?? '';
  $('docname').textContent = $('docname').title = name;
  document.title = name ? `${name} - ${TITLE}` : TITLE;
  $('empty').hidden = picture !== null || page.opening;
}

// ---- Canvas ----

export function renderImage(): void {
  const { picture } = page;
  let image: CanvasImageSource | null = null;
  let imageWidth = 1;
  if (picture) {
    const { viewing, plain, shown } = picture;
    if (viewing === 'plain' && plain?.bitmap) [image, imageWidth] = [plain.bitmap, plain.width];
    else if (viewing !== 'original' && shown) [image, imageWidth] = [shown.bitmap, shown.width];
    else [image, imageWidth] = [picture.display, picture.width];
  }
  stage.setLayers({ image, imageWidth });
}

export function renderZoom(): void {
  const zoom = Math.round(stage.zoom * 1000) / 10;
  const text = page.picture ? `${zoom < 10 ? zoom : Math.round(zoom)}%` : '100%';
  $('zoom-now').textContent = text;
  $('zoom-now').setAttribute('aria-label', `缩放比例 ${text}`);
  $('zoom').classList.toggle('off', !page.picture);
}

// ---- Panel ----

export function renderPanel(): void {
  const { picture, budget } = page;
  const done = picture?.done ?? null;
  const stale = isStale();
  // A result comes a moment before its regions: until then those of the one before stay.
  if (picture && done?.detail) picture.detailed = done;
  const told = done && !done.detail ? (picture?.detailed ?? done) : done;
  // The regions there are now, at once; what they take as soon as it is known.
  const failed = picture?.last?.at === 'failed' && !stale;
  const rows = picture && !failed ? rowsOf(picture.labels, told, stale || told !== done) : [];
  // Everything got marked: nothing left to show for the unmarked row.
  if (picture?.highlight === '' && rows.length && !rows.some((r) => r.key === '')) pick(null);
  const highlight = picture?.highlight ?? null;
  const picked = highlight === '' ? '' : picture ? rowOf(picture.log.doc, highlight) : null;
  const state = {
    budget,
    bytes: done ? done.result.bytes.length : null,
    failed,
    stale,
    rows,
    headerBytes: told?.detail?.table.headerBytes ?? 0,
    picked,
  };
  renderSize(state);
  renderTable(state, (anchor) => {
    const row = rows.find((r) => r.anchor === anchor);
    pick(row && row.key === picked ? null : anchor);
    renderPanel();
  });
  renderSource();
  renderHint();
}

/** The file opened, and how much smaller the result is. */
function renderSource(): void {
  const { picture } = page;
  const from = picture?.file.size ?? 0;
  const to = picture?.done?.result.bytes.length;
  $('source-size').textContent = picture
    ? `原图 ${roughSize(from)}，${dimensions(picture.width, picture.height)}`
    : '';
  let saved = '';
  if (to !== undefined && from > 0) {
    const percent = Math.round((1 - to / from) * 100);
    if (percent !== 0) saved = percent > 0 ? `−${percent}%` : `+${-percent}%`;
  }
  $('saved').textContent = saved;
}

interface Hint {
  text: string;
  /** Nothing to worry about. */
  note?: boolean;
  /** A command (commands.ts) that helps. */
  action?: { label: string; command: string };
}

function failureHint(why: Why, budget: number): Hint {
  switch (why.kind) {
    case 'marks':
      return {
        text: `装不下：这些标记最少要 ${sizeLabel(why.minBytes)}，上限 ${sizeLabel(budget)}。调大上限，或把主体标小一些。`,
      };
    case 'error':
      return { text: `计算出错：${why.message}` };
    case 'size': {
      const f = why.failure;
      if (f.reason !== 'below-minimum') return { text: '这个输出尺寸不可用，换一个试试。' };
      return {
        text: `装不下：${dimensions(f.width, f.height)} 最少要 ${sizeLabel(f.minBytes)}，上限 ${sizeLabel(budget)}。调大上限，或把输出尺寸调小。`,
      };
    }
  }
}

function hintNow(): Hint | null {
  const { picture } = page;
  if (!picture?.last) return null;
  if (picture.last.at === 'failed') return failureHint(picture.last.why, picture.last.want.budget);
  const { noRoom, strained, saturated } = picture.last.result;
  if (noRoom) {
    if (picture.labels.unmarkedShare() <= 0.01)
      return { text: '这个上限下没有余量，调大上限，或者缩小主体。' };
    return {
      text: '这个上限下没有余量，把其余部分标成背景，或者调大上限。',
      // With 遮挡 picked the same command would hide the rest of the picture.
      action: settings.method === 'cover' ? undefined : { label: '其余设为背景', command: 'rest' },
    };
  }
  if (strained && picture.size !== 'auto')
    return {
      text: '上限对这个尺寸偏小，缩小尺寸会更清楚。',
      action: { label: '尺寸改为自动', command: 'auto-size' },
    };
  if (saturated) return { text: '已是这个尺寸下的最高画质。', note: true };
  return null;
}

/** What to do about the last result, if anything; what it offers depends on the method picked. */
export function renderHint(): void {
  const hint = hintNow();
  const box = $('info');
  box.hidden = hint === null;
  box.className = `info ${hint?.note ? 'note' : 'warn'}`;
  $('info-text').textContent = hint?.text ?? '';
  const action = $<HTMLButtonElement>('info-action');
  action.hidden = !hint?.action;
  action.textContent = hint?.action?.label ?? '';
  action.dataset.command = hint?.action?.command ?? '';
}

// ---- Computing ----

export function renderBusy(): void {
  const { picture, opening } = page;
  const computing = picture !== null && engine.status.at === 'computing';
  $('busy').classList.toggle('on', opening || computing);
  let text = '';
  if (opening) text = '正在打开';
  else if (computing && picture.exportWhenDone) text = '算完就导出';
  else if (computing) text = '正在计算';
  $('busy-text').textContent = text;
  $<HTMLButtonElement>('cancel').hidden = opening || !computing;
  // Asked for while a picture opens, it waits for that one.
  $<HTMLButtonElement>('subject').disabled = !opening && picture === null;
  setStale(isStale());
}

// ---- Status bar ----

export function renderStatus(): void {
  const { picture, budget } = page;
  const out = picture?.done?.result;
  $('st-src').textContent = picture ? `原图 ${dimensions(picture.width, picture.height)} 像素` : '';
  $('st-out').textContent = out ? `输出 ${dimensions(out.width, out.height)} 像素` : '';
  const plain = picture?.viewing === 'plain' ? picture.plain : null;
  $('st-size').textContent = plain
    ? `标准 JPEG ${amount(plain.bytes.length, budget)} ${unitFor(budget).name}`
    : '';
}

// ---- Limit and size ----

const PRESETS = [20_000, 50_000, 100_000, 200_000, 500_000, 1_000_000, 2_000_000];

export function renderTarget(): void {
  const { budget } = page;
  const custom = !PRESETS.includes(budget);
  $<HTMLSelectElement>('target').value = custom ? 'custom' : String(budget);
  $('custom').hidden = !custom;
  const input = $<HTMLInputElement>('target-custom');
  if (custom && document.activeElement !== input) input.value = String(budget / 1000);
  $('target-error').hidden = true;
}

/** The size of another picture, or one picked from the presets, is no error. */
export function clearSizeError(): void {
  $('size-error').hidden = true;
  $('size-px').classList.remove('away');
  $('size').setAttribute('aria-invalid', 'false');
}

export function renderSizeField(): void {
  const { picture, budget } = page;
  const input = $<HTMLInputElement>('size');
  const size = picture?.size ?? 'auto';
  for (const b of all<HTMLButtonElement>('[data-size]')) {
    const preset = b.dataset.size as string;
    const at = picture && preset !== 'auto' ? sizeAt(picture, Number(preset)) : null;
    b.disabled = !picture || (preset !== 'auto' && at === null);
    const chosen =
      size === 'auto' ? preset === 'auto' : at?.width === size.width && at.height === size.height;
    b.setAttribute('aria-pressed', String(chosen));
  }
  input.disabled = !picture;
  const now = picture?.outputSize(budget);
  $('size-px').textContent = now ? dimensions(now.width, now.height) : '';
  // A number being typed, or one that is no good and says so, is left alone.
  if (document.activeElement === input || !$('size-error').hidden) return;
  input.value = picture && now ? String(percentOf(picture, now)) : '';
}
