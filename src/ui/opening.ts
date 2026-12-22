// Opening pictures: files picked, dropped or pasted, the sample, the picture from before a reload;
// and closing. Whatever was asked for last wins, however long the ones before it take.

import { EditLog } from '../app/edit-log.ts';
import type { SessionOptions } from '../session.ts';
import { again } from './again.ts';
import { $ } from './dom.ts';
import { renderAll, renderBusy } from './draw.ts';
import { drawAnew, exportedLine, refresh } from './edits.ts';
import { DEFAULT_BUDGET, engine, page } from './page.ts';
import { OpenPicture } from './picture.ts';
import { restoreSettings } from './settings.ts';
import { clearSaved, loadSaved, type Saved } from './store.ts';
import { toast } from './toast.ts';

const SAMPLE = { url: './sample/group.jpg', name: '合照.jpg' };

interface Restore {
  log: EditLog;
  budget: number;
  size: SessionOptions['size'];
}

/** Counts what was asked for, openings and closings. */
let asked = 0;
/** `asked` when the picture was closed last: what was asked for before that is not wanted. */
let closed = 0;
/** The opening under way; the next one waits for it. */
let underWay: Promise<unknown> = Promise.resolve();

/** Begins an opening; the function it returns says whether it is still the last one. */
function begin(): () => boolean {
  const turn = ++asked;
  page.opening = true;
  renderBusy();
  return () => turn === asked;
}

/** Called once no picture is being opened. */
let afterwards: (() => void)[] = [];

/** Resolves once no picture is being opened; null if none is. */
export function openingDone(): Promise<void> | null {
  return page.opening ? new Promise((resolve) => afterwards.push(resolve)) : null;
}

/** Ends the opening that is the last one. */
function end(): void {
  page.opening = false;
  for (const then of afterwards) then();
  afterwards = [];
  renderAll();
  renderBusy();
}

export function openFile(file: Blob, name: string, restore?: Restore): Promise<boolean> {
  return open(begin(), file, name, restore);
}

/** Opens a file once the openings before it are through; false if it did not come to that. */
async function open(
  isLast: () => boolean,
  file: Blob,
  name: string,
  restore?: Restore,
): Promise<boolean> {
  const turn = asked;
  const before = underWay;
  const work = (async () => {
    await before;
    return isLast() && (await decode(turn, file, name, restore));
  })();
  underWay = work.catch(() => {});
  try {
    return await work;
  } finally {
    if (isLast()) end();
  }
}

async function decode(turn: number, file: Blob, name: string, restore?: Restore): Promise<boolean> {
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    toast(`${name}：读取失败`, true);
    return false;
  }
  // The picture open now stays, with its result, unless this works.
  const result = await engine.load(bytes, name);
  if (!result.ok) {
    if (turn > closed) toast(`${name}：${result.message}`, true);
    return false;
  }
  const { loaded } = result;
  if (turn <= closed) {
    loaded.display.close();
    engine.clear();
    return false;
  }
  page.picture?.dispose();
  page.picture = new OpenPicture(file, name, loaded, restore);
  if (restore) page.budget = restore.budget;
  exportedLine('');
  if (loaded.notes.length) toast(loaded.notes.join('；'));
  drawAnew();
  refresh();
  return true;
}

/** Opens the sample picture; `aloud`: says so if that fails. */
export async function openSample(aloud = true): Promise<void> {
  const isLast = begin();
  const file = await again(async () => {
    const response = await fetch(SAMPLE.url);
    if (!response.ok) throw new Error(`${response.status}`);
    return response.blob();
  }).catch(() => null);
  if (!isLast()) return;
  if (file) await open(isLast, file, SAMPLE.name);
  else {
    end();
    if (aloud) toast(`${SAMPLE.name}：下载失败`, true);
  }
}

/** Closes the picture, and removes what is kept of it in the browser. */
export function closePicture(): void {
  closed = ++asked;
  page.picture?.dispose();
  page.picture = null;
  engine.clear();
  void clearSaved();
  exportedLine('');
  drawAnew();
  end();
}

/** At the start: the picture from before a reload, else the sample. */
export async function openFirst(): Promise<void> {
  const isLast = begin();
  renderAll();
  const saved = await loadSaved();
  if (!isLast()) return;
  if (saved) {
    restoreSettings(saved.settings ?? {});
    if (await open(isLast, saved.file, saved.name, restoreOf(saved))) return;
    if (!isLast()) return;
  }
  await openSample(false);
}

function restoreOf(saved: Saved): Restore {
  let log: EditLog;
  try {
    log = EditLog.fromJSON(saved.log);
  } catch {
    log = new EditLog();
  }
  const m = /^(\d+)x(\d+)$/.exec(saved.size);
  return {
    log,
    budget: Number.isFinite(saved.budget) && saved.budget >= 1000 ? saved.budget : DEFAULT_BUDGET,
    size: m ? { width: Number(m[1]), height: Number(m[2]) } : 'auto',
  };
}

// ---- Files from the person ----

export function pickFile(): void {
  const input = $<HTMLInputElement>('file');
  input.value = '';
  input.click();
}

$<HTMLInputElement>('file').addEventListener('change', () => {
  const file = $<HTMLInputElement>('file').files?.[0];
  if (file) void openFile(file, file.name);
});

// Drag and drop anywhere, paste from the clipboard.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  $('dropmark').hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('dropmark').hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropmark').hidden = true;
  const file = e.dataTransfer?.files[0];
  if (file) void openFile(file, file.name);
});
window.addEventListener('paste', (e) => {
  const target = e.target as HTMLElement | null;
  if (target?.closest('input, textarea')) return;
  const item = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === 'file');
  const file = item?.getAsFile();
  if (!file) return;
  e.preventDefault();
  void openFile(file, file.name && file.name !== 'image.png' ? file.name : '粘贴的图片.png');
});
