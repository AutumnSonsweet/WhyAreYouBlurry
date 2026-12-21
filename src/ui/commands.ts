// Commands by name, and the three ways to them: the menus, the buttons and the keys.

import { paintEdits } from '../app/roles.ts';
import { maskShape } from '../edit/shape.ts';
import { canCopy, canPaste, copyResult, pasteImage } from './clipboard.ts';
import { closeDialogs, openDialog, showInfo } from './dialogs.ts';
import { $, all } from './dom.ts';
import { closeDrop, Drop } from './drops.ts';
import {
  act,
  canDelete,
  clearAll,
  deletePicked,
  markRest,
  redo,
  setSize,
  swap,
  undo,
} from './edits.ts';
import { closePicture, openingDone, openSample, pickFile } from './opening.ts';
import { engine, page, phone, stage } from './page.ts';
import { cancelWork, exportJpeg } from './results.ts';
import { set, setShape, stepBrush } from './ribbon.ts';
import { settings } from './settings.ts';
import { SubjectPicker } from './subject.ts';
import { toast, toastWhile } from './toast.ts';
import { setViewing, toggleRate, toggleRegions, toggleViewing } from './view.ts';

/** The address of 即兴超分. The line about it shows once there is one. */
const UPSCALER_URL: string = '';

export const subject = new SubjectPicker({
  picture: () => page.picture,
  opening: openingDone,
  found: (width, height, data) => {
    if (!page.picture) return;
    // Where the marks do not show, finding it would seem to have done nothing.
    if (!settings.regions) toggleRegions();
    setViewing('result');
    const shape = maskShape(width, height, data);
    const edits = paintEdits(page.picture.log.doc, { kind: 'focus' }, shape, 1);
    act(edits, { kind: 'spotlight' });
  },
  toast,
  stillWorking: toastWhile,
});

interface Command {
  run(): void;
  /** Whether it would do anything now; a menu shows it grey if not. Always, if left out. */
  can?(): boolean;
}

const hasPicture = (): boolean => page.picture !== null;
/** Phones have no full screen for pages, or not for all of them. */
const fullscreen = (): boolean => document.fullscreenElement !== null;

const COMMANDS: Record<string, Command> = {
  open: { run: pickFile },
  paste: { run: () => void pasteImage(), can: canPaste },
  sample: { run: () => void openSample() },
  export: { run: () => void exportJpeg(), can: hasPicture },
  copy: { run: () => void copyResult(), can: () => canCopy() && engine.status.at === 'done' },
  info: { run: () => void showInfo(), can: hasPicture },
  close: { run: closePicture, can: hasPicture },
  undo: { run: undo, can: () => page.picture?.log.canUndo ?? false },
  redo: { run: redo, can: () => page.picture?.log.canRedo ?? false },
  subject: { run: () => void subject.run(), can: () => hasPicture() || page.opening },
  'subject-settings': { run: () => subject.openPanel() },
  rest: {
    run: markRest,
    can: () => (page.picture?.labels.unmarkedShare() ?? 0) > 0,
  },
  swap: {
    run: swap,
    can: () => page.picture?.log.doc.regions.some((r) => r.treatment.kind !== 'cover') ?? false,
  },
  delete: { run: deletePicked, can: canDelete },
  clear: { run: clearAll, can: () => (page.picture?.log.doc.regions.length ?? 0) > 0 },
  'zoom-in': { run: () => stage.zoomStep(true), can: hasPicture },
  'zoom-out': { run: () => stage.zoomStep(false), can: hasPicture },
  fit: { run: () => stage.fit(), can: hasPicture },
  actual: { run: () => stage.zoomTo(stage.unit), can: hasPicture },
  'zoom-toggle': {
    run: () => (Math.abs(stage.zoom - 1) < 0.005 ? stage.fit() : stage.zoomTo(stage.unit)),
    can: hasPicture,
  },
  fullscreen: {
    run: () =>
      void (
        fullscreen() ? document.exitFullscreen() : document.documentElement.requestFullscreen()
      ).catch(() => toast('无法全屏', true)),
    can: () => document.fullscreenEnabled === true,
  },
  'view-source': { run: () => toggleViewing('original'), can: hasPicture },
  'view-plain': { run: () => toggleViewing('plain'), can: hasPicture },
  'view-regions': { run: toggleRegions },
  'view-rate': { run: toggleRate },
  keys: { run: () => openDialog('keys') },
  notices: { run: () => void window.open('./third-party-notices.txt', '_blank', 'noopener') },
  about: { run: () => openDialog('about') },
  cancel: { run: cancelWork },
  'auto-size': { run: () => setSize('auto') },
};

function run(name: string): void {
  const command = COMMANDS[name];
  if (command && command.can?.() !== false) command.run();
}

for (const b of all('[data-command]'))
  b.addEventListener('click', () => {
    closeDrop();
    run(b.dataset.command as string);
  });

if (UPSCALER_URL) {
  $<HTMLAnchorElement>('sr-link').href = UPSCALER_URL;
  $('sr').hidden = false;
}

// ---- Menus ----

for (const button of all('.menu-button')) {
  const pop = button.nextElementSibling as HTMLElement;
  const menu = new Drop(button, pop, () => {
    for (const item of pop.querySelectorAll<HTMLButtonElement>('[data-command]'))
      item.disabled = COMMANDS[item.dataset.command as string].can?.() === false;
  });
  button.addEventListener('pointerenter', () => {
    // Moving across the menu bar with one menu open opens the next, as in desktop programs.
    if (!menu.isOpen && all('.menubar .menu-pop').some((p) => !p.hidden)) menu.open();
  });
}
document.addEventListener('fullscreenchange', () => {
  for (const b of all('[data-command="fullscreen"]'))
    b.setAttribute('aria-checked', String(fullscreen()));
});

// ---- Keys ----

/** With Ctrl, or Cmd. */
const CTRL_KEYS: Record<string, string> = {
  z: 'undo',
  y: 'redo',
  o: 'open',
  s: 'export',
  '0': 'fit',
  '1': 'actual',
  '=': 'zoom-in',
  '+': 'zoom-in',
  '-': 'zoom-out',
  c: 'copy',
};
const KEYS: Record<string, string> = { delete: 'delete', f11: 'fullscreen' };

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeDrop();
    closeDialogs();
    phone.closeAll();
    return;
  }
  const target = e.target as HTMLElement | null;
  if (target?.closest('input:not([type="range"]):not([type="radio"]), select, textarea')) return;
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    const command = key === 'z' && e.shiftKey ? 'redo' : CTRL_KEYS[key];
    // Text marked on the page is copied as ever.
    if (!command || (command === 'copy' && !getSelection()?.isCollapsed)) return;
    e.preventDefault();
    run(command);
    return;
  }
  if (e.altKey) return;
  if (KEYS[key]) {
    e.preventDefault();
    run(KEYS[key]);
    return;
  }
  switch (key) {
    case 'b':
      // As in paint programs, B goes back to painting.
      if (settings.tool === 'eraser') set({ tool: 'focus' });
      return setShape('brush');
    case 'e':
      return set({ tool: 'eraser' });
    case 'l':
      return setShape('lasso');
    case 'm': {
      const other = { rect: 'ellipse', ellipse: 'rect' } as const;
      const { shape, marquee } = settings;
      return setShape(
        e.shiftKey && (shape === 'rect' || shape === 'ellipse') ? other[shape] : marquee,
      );
    }
    case '[':
    case ']':
      e.preventDefault();
      return stepBrush(key === ']');
  }
});
