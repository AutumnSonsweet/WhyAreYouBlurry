// The tools and how they are set: the same for every picture, kept over a reload.

import { COLORS, METHOD_NAMES, METHOD_ORDER, type Rgb, type Role, rowKey } from '../app/roles.ts';
import type { BackgroundMethod, Treatment } from '../edit/document.ts';
import type { ShapeTool } from './stage.ts';

export type ToolName = 'focus' | 'background' | 'eraser';
export type Fill = 'solid' | 'inpaint';
/** What 背景 does: one of the background methods, or cover. */
export type Method = BackgroundMethod | 'cover';

export const METHODS: readonly Method[] = [...METHOD_ORDER, 'cover'];

export const methodName = (method: Method): string =>
  method === 'cover' ? '遮挡' : METHOD_NAMES[method];

export const settings = {
  tool: 'focus' as ToolName,
  shape: 'brush' as ShapeTool,
  /** Shape of the rectangle tool, for Shift+M. */
  marquee: 'rect' as 'rect' | 'ellipse',
  method: 'blur' as Method,
  strengths: { blur: 1, smooth: 1, coarse: 1, mosaic: 1 } as Record<BackgroundMethod, number>,
  fill: 'solid' as Fill,
  color: [0, 0, 0] as Rgb,
  /** The options under 高级 are unfolded. */
  advanced: false,
  /** Brush diameter as a share of the picture's longer side. */
  size: 0.04,
  regions: true,
  rate: false,
};

/** Takes over what is usable of settings from storage. */
export function restoreSettings(saved: Record<string, unknown>): void {
  const s = saved as Partial<typeof settings>;
  // Covers used to be a tool of their own.
  if (saved.tool === 'cover') Object.assign(settings, { tool: 'background', method: 'cover' });
  else if (METHODS.includes(s.method as Method)) settings.method = s.method as Method;
  if (['focus', 'background', 'eraser'].includes(s.tool as string))
    settings.tool = s.tool as ToolName;
  if (['brush', 'lasso', 'rect', 'ellipse'].includes(s.shape as string))
    settings.shape = s.shape as ShapeTool;
  if (s.marquee === 'rect' || s.marquee === 'ellipse') settings.marquee = s.marquee;
  if (s.strengths && typeof s.strengths === 'object')
    for (const m of METHOD_ORDER) {
      const v = (s.strengths as Record<string, unknown>)[m];
      if (typeof v === 'number' && v >= 0 && v <= 1) settings.strengths[m] = v;
    }
  if (s.fill === 'solid' || s.fill === 'inpaint') settings.fill = s.fill;
  if (
    Array.isArray(s.color) &&
    s.color.length === 3 &&
    s.color.every((c) => Number.isInteger(c) && c >= 0 && c <= 255)
  )
    settings.color = [s.color[0], s.color[1], s.color[2]];
  if (typeof s.size === 'number' && s.size > 0 && s.size <= 1) settings.size = s.size;
  for (const key of ['advanced', 'regions', 'rate'] as const)
    if (typeof s[key] === 'boolean') settings[key] = s[key];
}

/** What 背景 paints now. */
export function backgroundRole(): Role {
  const { method, fill, color } = settings;
  if (method !== 'cover') return { kind: 'background', method };
  return fill === 'solid' ? { kind: 'cover', fill, color } : { kind: 'cover', fill };
}

/**
 * A row of the region table took the treatment `to`. If 背景 painted into that row, it goes on
 * doing so, with the method or colour it has now; and new rows of the method start at its strength.
 */
export function followRow(key: string, to: Treatment): void {
  if (to.kind === 'background')
    settings.strengths = { ...settings.strengths, [to.method]: to.strength };
  if (rowKey(backgroundRole()) !== key) return;
  if (to.kind === 'background') settings.method = to.method;
  if (to.kind === 'cover') {
    settings.fill = to.fill;
    if (to.fill === 'solid') settings.color = [to.color[0], to.color[1], to.color[2]];
  }
}

/** What the tool in use paints; null for the eraser. */
export function roleNow(): Role | null {
  switch (settings.tool) {
    case 'focus':
      return { kind: 'focus' };
    case 'background':
      return backgroundRole();
    case 'eraser':
      return null;
  }
}

/** Strength of new background regions; covers have none. */
export function strengthNow(): number {
  return settings.method === 'cover' ? 1 : settings.strengths[settings.method];
}

/** What marking the rest comes to: with 遮挡 picked it is hidden, and the button says so. */
export const restLabel = (): string =>
  settings.method === 'cover' ? '其余全部遮挡' : '其余设为背景';

/** Colour of the ink of the tool in use. */
export function inkColor(): string {
  switch (settings.tool) {
    case 'focus':
      return COLORS.focus;
    case 'background':
      return COLORS[settings.method];
    case 'eraser':
      return '#ffffff';
  }
}

/** The tool in use and what it does with the shape in use. */
export function toolText(): { title: string; how: string } {
  const verb = { brush: '涂抹', lasso: '圈出', rect: '框出', ellipse: '框出' }[settings.shape];
  switch (settings.tool) {
    case 'focus':
      return { title: '主体', how: `${verb}要保持清晰的地方` };
    case 'background':
      return {
        title: '背景',
        how: `${verb}${settings.method === 'cover' ? '要盖住' : '可以糊一点'}的地方`,
      };
    case 'eraser':
      return { title: '橡皮擦', how: `${verb}要去掉标记的地方` };
  }
}
