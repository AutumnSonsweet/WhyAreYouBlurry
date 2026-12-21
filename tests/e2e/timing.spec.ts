// Timings on the built page, for the notes: not a test of anything, and skipped unless
// WAYB_TIMING names what to time:
//
//   WAYB_TIMING=2mp WAYB_SAMPLES=... npx playwright test timing --project=chromium
//
// 2mp: street_1600.png (1600×1200) at 100 KB; 12mp: street_12mp.png (4000×3000) at 100 KB;
// 12mp-2mb: the same at 2 MB. Opens the picture, then draws five brush strokes across it. Per
// stroke: the time from letting go to the result on the canvas (and to the preview first, for large
// pictures), the long tasks from letting go on, the frame times while drawing, and when each reply
// of the workers came. Written to out/timing/<what>-<device>-<engine>-<time>.json; WAYB_TIMING_RUNS=n
// repeats the whole run n times in fresh pages; WAYB_PROFILE=n also writes a CPU profile of the
// page's main thread over stroke n (1 to 5) of the first run, in Chromium.
//
// WAYB_DEVICE=phone: a 390 × 844 phone at 3 device pixels per CSS pixel, with strokes drawn by one
// finger (touch events through the DevTools protocol, so Chromium only); WAYB_THROTTLE=n slows the
// page's CPU down n times, as DevTools does.

import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Page, test } from '@playwright/test';
import { settled, watchConsole } from './helpers.ts';

const WHAT = process.env.WAYB_TIMING ?? '';
const RUNS = Number(process.env.WAYB_TIMING_RUNS ?? 1);
const SAMPLES = process.env.WAYB_SAMPLES ?? '';
const CASES: Record<string, { file: string; budget: string }> = {
  '2mp': { file: 'street_1600.png', budget: '100000' },
  '12mp': { file: 'street_12mp.png', budget: '100000' },
  '12mp-2mb': { file: 'street_12mp.png', budget: '2000000' },
};
const STROKES = 5;
const PROFILE = Number(process.env.WAYB_PROFILE ?? 0) - 1;
const PHONE = process.env.WAYB_DEVICE === 'phone';
const THROTTLE = Number(process.env.WAYB_THROTTLE ?? 1);
const DEVICE = PHONE
  ? {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    }
  : { viewport: { width: 1440, height: 900 } };

// WAYB_CHANNEL=chrome: the installed Google Chrome instead of Playwright's Chromium.
test.use({ ...DEVICE, channel: process.env.WAYB_CHANNEL || undefined });

/** What the page records for us: set up before any of its scripts run. */
function instrument() {
  const perf = {
    longtasks: [] as { start: number; duration: number }[],
    frames: [] as number[],
    drawing: false,
    downs: [] as number[],
    ups: [] as number[],
    picked: 0,
    messages: [] as { at: number; type: string; step?: string; id?: number }[],
  };
  (window as unknown as { perf: typeof perf }).perf = perf;
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      perf.longtasks.push({ start: e.startTime, duration: e.duration });
  }).observe({ type: 'longtask', buffered: true });
  addEventListener(
    'pointerdown',
    () => {
      perf.downs.push(performance.now());
      perf.drawing = true;
    },
    true,
  );
  addEventListener(
    'pointerup',
    () => {
      perf.ups.push(performance.now());
      perf.drawing = false;
    },
    true,
  );
  addEventListener(
    'change',
    (e) => {
      if ((e.target as HTMLElement).id === 'file') perf.picked = performance.now();
    },
    true,
  );
  const tick = (t: number) => {
    if (perf.drawing) perf.frames.push(t);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // Every reply of every worker, as it arrives.
  const Native = Worker;
  window.Worker = class extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener('message', (event: MessageEvent) => {
        const d = event.data as { type?: string; step?: string; id?: number } | null;
        if (d?.type && d.type !== 'progress')
          perf.messages.push({ at: performance.now(), type: d.type, id: d.id });
        else if (d?.type === 'progress')
          perf.messages.push({ at: performance.now(), type: 'progress', step: d.step, id: d.id });
      });
    }
  };
}

type Perf = {
  longtasks: { start: number; duration: number }[];
  frames: number[];
  downs: number[];
  ups: number[];
  picked: number;
  messages: { at: number; type: string; step?: string; id?: number }[];
};

const perfOf = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { perf: Perf; wayb: Window['wayb'] };
    return {
      ...w.perf,
      shown: w.wayb.shownLog.map((s) => ({ ...s })),
      pictureAt: (w as unknown as { pictureAt?: number }).pictureAt ?? null,
    };
  });

/** Share of the machine's CPU in use over `ms`, 0..1. */
async function machineBusy(ms: number): Promise<number> {
  const sum = () =>
    os.cpus().reduce(
      (a, c) => {
        const t = c.times;
        return { idle: a.idle + t.idle, all: a.all + t.idle + t.user + t.sys + t.irq + t.nice };
      },
      { idle: 0, all: 0 },
    );
  const a = sum();
  await new Promise((r) => setTimeout(r, ms));
  const b = sum();
  return 1 - (b.idle - a.idle) / (b.all - a.all);
}

const median = (v: number[]) => {
  if (!v.length) return Number.NaN;
  const s = [...v].sort((x, y) => x - y);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

async function screen(page: Page, fx: number, fy: number) {
  const box = await page.locator('#stage').boundingBox();
  const info = await page.evaluate(() => ({
    view: window.wayb.view,
    picture: window.wayb.picture,
  }));
  if (!box || !info.picture) throw new Error('no picture');
  return {
    x: box.x + info.view.ox + fx * info.picture.width * info.view.scale,
    y: box.y + info.view.oy + fy * info.picture.height * info.view.scale,
  };
}

test('timing', async ({ page, browserName }) => {
  test.skip(!CASES[WHAT], 'set WAYB_TIMING to 2mp, 12mp or 12mp-2mb');
  test.skip(!SAMPLES, 'set WAYB_SAMPLES');
  test.skip(PHONE && browserName !== 'chromium', 'touch strokes need the DevTools protocol');
  test.setTimeout(900_000);
  const which = CASES[WHAT];
  const runs: unknown[] = [];
  for (let run = 0; run < RUNS; run++) {
    const context = await page.context().browser()?.newContext(DEVICE);
    if (!context) throw new Error('no browser');
    const p = await context.newPage();
    const problems = watchConsole(p);
    await p.addInitScript(instrument);
    await p.goto('./');
    const touch = PHONE || THROTTLE > 1 ? await context.newCDPSession(p) : null;
    if (touch && THROTTLE > 1)
      await touch.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
    await settled(p);
    if (which.budget !== '100000') {
      await p.selectOption('#target', which.budget);
      await settled(p);
    }
    const busy = await machineBusy(2000);
    await p.evaluate(() => {
      const w = window as unknown as { pictureAt?: number; wayb: Window['wayb'] };
      const before = w.wayb.picture?.name;
      const watch = () => {
        if (w.wayb.picture && w.wayb.picture.name !== before) w.pictureAt = performance.now();
        else requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });
    await p.setInputFiles('#file', path.join(SAMPLES, 'wayb', which.file));
    await p.waitForFunction((name) => window.wayb.picture?.name === name, which.file);
    await settled(p);
    const opened = await perfOf(p);
    const strokes = [];
    for (let i = 0; i < STROKES; i++) {
      const fy = 0.3 + 0.1 * i;
      const a = await screen(p, 0.2, fy);
      const b = await screen(p, 0.8, fy);
      const before = await perfOf(p);
      const profiling = run === 0 && i === PROFILE && browserName === 'chromium';
      const cdp = profiling ? await context.newCDPSession(p) : null;
      if (cdp) {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
        await cdp.send('Profiler.start');
      }
      const moves = 40;
      const at = (k: number) => ({
        x: a.x + ((b.x - a.x) * k) / moves,
        y: a.y + ((b.y - a.y) * k) / moves,
      });
      if (PHONE && touch) {
        const finger = (type: string, k: number) =>
          touch.send('Input.dispatchTouchEvent', {
            type: type as 'touchStart',
            touchPoints: type === 'touchEnd' ? [] : [{ ...at(k), id: 1 }],
          });
        await finger('touchStart', 0);
        for (let k = 1; k <= moves; k++) {
          await finger('touchMove', k);
          await p.waitForTimeout(8);
        }
        await finger('touchEnd', moves);
      } else {
        await p.mouse.move(a.x, a.y);
        await p.mouse.down();
        for (let k = 1; k <= moves; k++) {
          await p.mouse.move(at(k).x, at(k).y);
          await p.waitForTimeout(8);
        }
        await p.mouse.up();
      }
      await settled(p);
      await p.waitForTimeout(600);
      if (cdp) {
        const { profile } = await cdp.send('Profiler.stop');
        mkdirSync('out/timing', { recursive: true });
        writeFileSync(`out/timing/${WHAT}-stroke.cpuprofile`, JSON.stringify(profile));
        await cdp.detach();
      }
      const after = await perfOf(p);
      const down = after.downs[after.downs.length - 1];
      const up = after.ups[after.ups.length - 1];
      const shown = after.shown.filter((s) => s.at > up);
      const preview = shown.find((s) => s.preview);
      const full = shown.find((s) => !s.preview);
      const frames = after.frames.filter((t) => t >= down && t <= up);
      const gaps = frames.slice(1).map((t, j) => t - frames[j]);
      const tasks = after.longtasks.filter((t) => t.start >= up - 1 && t.start < up + 3000);
      const during = after.longtasks.filter((t) => t.start >= down && t.start < up - 1);
      strokes.push({
        toPreview: preview ? preview.at - up : null,
        toResult: full ? full.at - up : null,
        releaseTask: tasks.length ? tasks[0].duration : 0,
        longestTaskAfter: Math.max(0, ...tasks.map((t) => t.duration)),
        longTasksAfter: tasks.map((t) => [Math.round(t.start - up), Math.round(t.duration)]),
        longTasksWhileDrawing: during.length,
        frameMedian: median(gaps),
        frameP95: gaps.length
          ? [...gaps].sort((x, y) => x - y)[Math.floor(gaps.length * 0.95)]
          : null,
        frameMax: Math.max(0, ...gaps),
        frames: gaps.length,
        messages: after.messages
          .slice(before.messages.length)
          .map((m) => [Math.round(m.at - up), m.type, m.step ?? '', m.id]),
      });
    }
    const shownOpen = opened.shown.filter((s) => s.at > opened.picked);
    runs.push({
      run,
      machineBusyBefore: Math.round(busy * 100) / 100,
      open: {
        toPicture: opened.pictureAt !== null ? opened.pictureAt - opened.picked : null,
        toFirst: shownOpen.length ? shownOpen[0].at - opened.picked : null,
        toFull: shownOpen.find((s) => !s.preview)
          ? (shownOpen.find((s) => !s.preview) as { at: number }).at - opened.picked
          : null,
        firstWidth: shownOpen[0]?.width ?? null,
      },
      result: await p.evaluate(() => window.wayb.result),
      strokes,
      problems,
    });
    await context.close();
  }
  const dir = 'out/timing';
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const device = `${PHONE ? 'phone' : 'desktop'}${THROTTLE > 1 ? `-x${THROTTLE}` : ''}`;
  const file = `${dir}/${WHAT}-${device}-${browserName}-${stamp}.json`;
  writeFileSync(
    file,
    `${JSON.stringify({ what: WHAT, device, file: which.file, budget: which.budget, runs }, null, 1)}\n`,
  );
  console.log(file);
});
