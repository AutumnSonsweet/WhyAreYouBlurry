// What comes back from the engine goes to the picture and onto the page; cancelling; exporting.

import { exportName, grouped } from '../app/format.ts';
import {
  renderAll,
  renderBusy,
  renderPanel,
  renderSizeField,
  renderStatus,
  renderTarget,
} from './draw.ts';
import { exportedLine, persist, refresh } from './edits.ts';
import type { Encoded, Status } from './engine.ts';
import { engine, page, phone } from './page.ts';
import { renderRate } from './rate.ts';
import { toast } from './toast.ts';
import { decodePlain } from './view.ts';

/** When results were put on the canvas, for the measurements in tests/e2e. */
export const shownLog: { at: number; preview: boolean; width: number }[] = [];
/** The result on the canvas now. */
let onCanvas: Encoded | null = null;
export const isShown = (result: Encoded): boolean => result === onCanvas;

engine.listener = {
  changed: (status) => {
    if (status.at === 'done' || status.at === 'failed') void answered(status);
    renderBusy();
  },
  detailed: (status) => {
    if (page.picture) page.picture.last = status;
    renderPanel();
    renderRate();
  },
  preview: (result) => void show(result, true),
  plain: (bytes, width) => {
    const { picture } = page;
    if (!picture) return;
    picture.setPlain(bytes, width);
    if (picture.viewing === 'plain') void decodePlain(picture);
    renderStatus();
  },
};

async function answered(status: Status & { at: 'done' | 'failed' }): Promise<void> {
  const { picture } = page;
  if (!picture) return;
  picture.last = status;
  if (status.at === 'done') await show(status.result, false);
  else renderAll();
  // Its detail may have come meanwhile, in a status of its own for the same wish.
  const still = page.picture === picture && picture.last?.want === status.want;
  if (still && picture.exportWhenDone) await exportJpeg();
}

/** Puts a result on the canvas, unless another one or another picture comes first. */
async function show(result: Encoded, preview: boolean): Promise<void> {
  const { picture } = page;
  if (!picture || !(await picture.show(result.bytes, result.width))) return;
  if (page.picture !== picture) return;
  onCanvas = result;
  shownLog.push({ at: performance.now(), preview, width: result.width });
  if (shownLog.length > 50) shownLog.shift();
  // Covers grow with the size of the output, which may be news.
  if (!preview) picture.updateLabels(page.budget);
  renderAll();
}

/** Stops computing and goes back to what the last answer is for. */
export function cancelWork(): void {
  const { picture } = page;
  if (!picture) return;
  picture.exportWhenDone = false;
  const { last } = picture;
  if (last) {
    page.budget = last.want.budget;
    picture.size = last.want.size;
    renderTarget();
    renderSizeField();
    if (picture.log.goTo(last.want.doc)) {
      refresh();
      return;
    }
  }
  // Nothing to go back to: the first answer on this picture, or marks undone and drawn over since.
  // The picture and its marks stay; the next change, or an export, computes again.
  engine.stop();
  persist();
  if (last?.at === 'done') void show(last.result, false);
  else picture.showNothing();
  renderAll();
  if (last) toast('已取消，画布上是上一个结果');
}

// ---- Export ----

/** Saves the file of the result there is; if there is none yet, once there is. */
export async function exportJpeg(): Promise<void> {
  const { picture, budget } = page;
  if (!picture) return;
  const { at } = engine.status;
  if (at === 'idle' || at === 'computing') {
    picture.exportWhenDone = true;
    if (at === 'idle') refresh();
    renderBusy();
    return;
  }
  picture.exportWhenDone = false;
  if (at === 'failed') {
    toast('现在没有可导出的结果：先按面板上的提示调整', true);
    return;
  }
  const checked = await engine.checked();
  if (!checked.ok) {
    toast('没有导出：文件没有通过检查，请刷新页面再试', true);
    return;
  }
  const { bytes } = checked.result;
  const name = exportName(picture.name, budget);
  download(bytes, name);
  const line = `已导出 ${name}：${grouped(bytes.length)} 字节，上限 ${grouped(budget)} 字节`;
  if (page.picture === picture) exportedLine(line);
  // On a phone the panel is folded away: say it where it can be seen.
  if (phone.active) toast(line);
}

function download(bytes: Uint8Array, name: string): void {
  const url = URL.createObjectURL(
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
