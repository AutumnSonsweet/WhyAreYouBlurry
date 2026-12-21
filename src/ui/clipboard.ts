// Pictures from and to the clipboard, for the menus. Ctrl+V comes in by itself (opening.ts).

import { openFile } from './opening.ts';
import { engine, page } from './page.ts';
import { decodeJpeg } from './picture.ts';
import { toast } from './toast.ts';

export const PASTED_NAME = '粘贴的图片.png';

export const canPaste = (): boolean => typeof navigator.clipboard?.read === 'function';

export const canCopy = (): boolean =>
  typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem === 'function';

export async function pasteImage(): Promise<void> {
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch {
    toast('无法读取剪贴板', true);
    return;
  }
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith('image/'));
    if (type) return void openFile(await item.getType(type), PASTED_NAME);
  }
  toast('剪贴板中没有图片', true);
}

/** The result as a picture: browsers take PNG, so it is what the file looks like, not the file. */
export async function copyResult(): Promise<void> {
  if (!page.picture) return;
  // The clipboard must be asked for while the click is being handled; the picture may follow.
  const png = resultAsPng();
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    toast('已复制到剪贴板');
  } catch {
    png.catch(() => {});
    toast('无法复制到剪贴板', true);
  }
}

async function resultAsPng(): Promise<Blob> {
  const checked = await engine.checked();
  const bitmap = checked.ok ? await decodeJpeg(checked.result.bytes) : null;
  if (!bitmap) throw new Error('no result');
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no blob')))),
  );
}
