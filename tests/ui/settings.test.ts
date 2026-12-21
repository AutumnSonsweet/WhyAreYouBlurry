import { beforeEach, describe, expect, it } from 'vitest';
import {
  backgroundRole,
  followRow,
  restoreSettings,
  roleNow,
  settings,
} from '../../src/ui/settings.ts';

describe('settings from storage', () => {
  const fresh = structuredClone(settings);
  beforeEach(() => Object.assign(settings, structuredClone(fresh)));

  it('take over covers from when they were a tool of their own', () => {
    restoreSettings({
      tool: 'cover',
      method: 'mosaic',
      fill: 'solid',
      color: [200, 0, 10],
      hardness: 0.25,
    });
    expect(settings.tool).toBe('background');
    expect(settings.method).toBe('cover');
    expect(roleNow()).toEqual({ kind: 'cover', fill: 'solid', color: [200, 0, 10] });
    expect('hardness' in settings).toBe(false);
  });

  it('keep what is usable and leave the rest as it is', () => {
    restoreSettings({ tool: 'eraser', method: 'cover', strengths: { blur: 0.5, mosaic: 7 } });
    expect([settings.tool, settings.method]).toEqual(['eraser', 'cover']);
    expect(settings.strengths).toEqual({ blur: 0.5, smooth: 1, coarse: 1, mosaic: 1 });
    restoreSettings({ tool: 'spray', method: 'sepia', advanced: 'yes', size: -1 });
    expect([settings.tool, settings.method]).toEqual(['eraser', 'cover']);
    expect([settings.advanced, settings.size]).toEqual([false, fresh.size]);
  });
});

describe('the 背景 tool and the rows of the table', () => {
  const fresh = structuredClone(settings);
  beforeEach(() => Object.assign(settings, structuredClone(fresh)));
  const mosaic = { kind: 'background', method: 'mosaic', strength: 0.4 } as const;

  it('goes on painting into a row that takes another method or colour', () => {
    settings.method = 'blur';
    followRow('background-blur', mosaic);
    expect(settings.method).toBe('mosaic');
    expect(settings.strengths.mosaic).toBe(0.4);
    Object.assign(settings, { method: 'cover', fill: 'solid', color: [0, 0, 0] });
    followRow('cover-000000', { kind: 'cover', fill: 'solid', color: [255, 0, 0] });
    expect(backgroundRole()).toEqual({ kind: 'cover', fill: 'solid', color: [255, 0, 0] });
    followRow('cover-ff0000', { kind: 'cover', fill: 'inpaint' });
    expect(settings.fill).toBe('inpaint');
  });

  it('keeps what it paints when another row changes, and takes the strength of new rows', () => {
    settings.method = 'smooth';
    followRow('background-blur', mosaic);
    expect(settings.method).toBe('smooth');
    // A new region of mosaic starts as the last one did.
    expect(settings.strengths.mosaic).toBe(0.4);
    settings.method = 'cover';
    followRow('cover-ffffff', { kind: 'cover', fill: 'inpaint' });
    expect(backgroundRole()).toEqual({ kind: 'cover', fill: 'solid', color: [0, 0, 0] });
  });
});
