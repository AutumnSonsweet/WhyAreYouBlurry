// The dialogs: what the picture and the result are, the keys, and about the page.

import { dimensions, grouped, sizeLabel } from '../app/format.ts';
import { formatName } from '../app/intake.ts';
import { sniff } from '../input/sniff.ts';
import { $, all } from './dom.ts';
import { page } from './page.ts';

type Fact = readonly [string, string];

function fill(id: string, groups: readonly (readonly Fact[])[]): void {
  $(id).replaceChildren(
    ...groups.map((group) => {
      const body = document.createElement('tbody');
      for (const [name, value] of group) {
        const row = document.createElement('tr');
        const th = document.createElement('th');
        th.textContent = name;
        const td = document.createElement('td');
        td.textContent = value;
        row.append(th, td);
        body.append(row);
      }
      return body;
    }),
  );
}

const fileSize = (bytes: number) => `${sizeLabel(bytes)}（${grouped(bytes)} 字节）`;

export async function showInfo(): Promise<void> {
  const { picture } = page;
  if (!picture) return;
  const { file, name, width, height } = picture;
  const format = sniff(new Uint8Array(await file.slice(0, 4096).arrayBuffer()));
  const groups: Fact[][] = [
    [
      ['文件名', name],
      ['格式', format ? formatName(format) : '—'],
      ['尺寸', `${dimensions(width, height)} 像素`],
      ['文件大小', fileSize(file.size)],
    ],
  ];
  const out = picture.done?.result;
  if (out)
    groups.push([
      ['输出格式', 'JPEG（基线，4:2:0）'],
      ['输出尺寸', `${dimensions(out.width, out.height)} 像素`],
      ['输出大小', fileSize(out.bytes.length)],
    ]);
  fill('facts', groups);
  openDialog('info-dialog');
}

fill('key-list', [
  [
    ['画笔', 'B'],
    ['套索', 'L'],
    ['矩形、椭圆', 'M、Shift+M'],
    ['橡皮擦', 'E'],
    ['画笔大小', '[ ]'],
  ],
  [
    ['撤销、重做', 'Ctrl+Z、Ctrl+Y'],
    ['删除选中的区域', 'Delete'],
    ['正方形、正圆', '按住 Shift 拖动'],
    ['从中心画起', '按住 Alt 拖动'],
  ],
  [
    ['缩放', '滚轮'],
    ['平移', '按住空格拖动'],
    ['适应窗口、实际大小', 'Ctrl+0、Ctrl+1'],
    ['全屏', 'F11'],
  ],
  [
    ['打开、导出', 'Ctrl+O、Ctrl+S'],
    ['粘贴、复制', 'Ctrl+V、Ctrl+C'],
  ],
]);

export function openDialog(id: string): void {
  closeDialogs();
  const dialog = $(id);
  dialog.hidden = false;
  (dialog.querySelector('[data-close]') as HTMLButtonElement | null)?.focus();
}

export function closeDialogs(): void {
  for (const dialog of all('.dialog')) dialog.hidden = true;
}

for (const b of all('[data-close]')) b.addEventListener('click', closeDialogs);
