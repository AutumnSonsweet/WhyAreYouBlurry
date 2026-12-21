import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { openPage, regionIds, watchConsole } from './helpers.ts';

/**
 * Window sizes checked. From 1000 px wide the page has its desktop layout, which must stay as it
 * is; below that, the phone layout: a tablet held upright, four phones, and a phone on its side.
 */
const SIZES = [
  [1440, 900],
  [1280, 720],
  [1280, 560],
  [1152, 640],
  [1000, 700],
  [820, 1180],
  [390, 844],
  [375, 667],
  [360, 640],
  [320, 568],
  [844, 390],
] as const;

const OUT = 'out/e2e/layout';

type Box = { x: number; y: number; w: number; h: number };

/** Everything measured in one pass, in CSS pixels. */
function measure() {
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0;
  };
  const name = (el: Element) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).join('.')}` : ''} "${(el.textContent ?? '').trim().slice(0, 16)}"`;
  const W = document.documentElement.clientWidth;
  const H = document.documentElement.clientHeight;
  const bar = document.getElementById('mbar');
  const phone = bar !== null && getComputedStyle(bar).display !== 'none';

  // Parts that must be whole on screen at every size.
  const must = phone
    ? ['#mbar', '#m-menu', '#undo', '#redo', '#export', '#m-sum', '#m-meter', '#stage', '#m-tools']
    : [
        '.titlebar',
        '.titlebar .menu-button',
        '#undo',
        '#redo',
        '#export',
        '#stage',
        '#target',
        '#size',
        '.size-picks',
        '#source-size',
        '#zoom',
        '#now',
        '#meter',
      ];
  if (phone) must.push('#m-tools > button', '.orig', '#zoom-now', '#m-hint');
  const offscreen: string[] = [];
  for (const sel of must)
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.left < -0.5 || r.top < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5 || !visible(el))
        offscreen.push(
          `${name(el)} at ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`,
        );
    }

  // Text cut off inside its box.
  const clipped: string[] = [];
  const texts = document.querySelectorAll(
    '.tb, .sb, .seg2 span, #export, .menu-button, .lab, output, .rr > *, .big, .left, .status > span, .grp > small, #info-text, label, .sub, .brand, .pick-now, .dd-now, .size-picks button, #size-px, .source > *, .zoom button, .list button, .facts td, .msum > *, .mtip, .sheet-h > *, .menu-pop button > span, .views .sb, .orig',
  );
  for (const el of texts) {
    if (!visible(el)) continue;
    const h = el as HTMLElement;
    if (h.scrollWidth > h.clientWidth + 1 || h.scrollHeight > h.clientHeight + 1)
      clipped.push(
        `${name(el)} ${h.scrollWidth}×${h.scrollHeight} in ${h.clientWidth}×${h.clientHeight}`,
      );
  }

  // Controls of one group that overlap each other.
  const overlaps: string[] = [];
  const hit = (a: DOMRect, b: DOMRect) =>
    a.left < b.right - 0.5 &&
    b.left < a.right - 0.5 &&
    a.top < b.bottom - 0.5 &&
    b.top < a.bottom - 0.5;
  for (const group of document.querySelectorAll(
    '.grp > .in, .rr, .mrow, .msum, .mtools, .sheet-h, .sheet .seg2, .sheet .list, .options > .row, .titlebar, .corner, .size-field, .source, .views, .mnote',
  )) {
    const kids = [...group.children].filter((k) => visible(k) && !k.classList.contains('away'));
    for (let i = 0; i < kids.length; i++)
      for (let j = i + 1; j < kids.length; j++)
        if (hit(kids[i].getBoundingClientRect(), kids[j].getBoundingClientRect()))
          overlaps.push(`${name(kids[i])} / ${name(kids[j])}`);
  }
  const stage = document.getElementById('stage')?.getBoundingClientRect();
  const side = document.getElementById('side');
  const sideBox = side && visible(side) ? side.getBoundingClientRect() : null;
  if (stage && sideBox && hit(stage, sideBox)) overlaps.push('stage / side');
  // What floats over the canvas must not cover each other.
  const floating = ['#m-note', '.corner', '#legend', '#toast']
    .map((s) => document.querySelector(s))
    .filter((e): e is Element => e !== null && visible(e));
  for (let i = 0; i < floating.length; i++)
    for (let j = i + 1; j < floating.length; j++)
      if (hit(floating[i].getBoundingClientRect(), floating[j].getBoundingClientRect()))
        overlaps.push(`${name(floating[i])} / ${name(floating[j])}`);
  // The bars of the phone layout sit beside the canvas, not over it.
  const bars: string[] = [];
  if (phone && stage) {
    const top = (document.getElementById('mbar') as HTMLElement).getBoundingClientRect();
    const tools = (document.getElementById('m-tools') as HTMLElement).getBoundingClientRect();
    if (top.bottom > stage.top + 0.5)
      bars.push(`top bar ends at ${top.bottom}, canvas at ${stage.top}`);
    if (tools.top < stage.bottom - 0.5)
      bars.push(`tool bar starts at ${tools.top}, canvas ends at ${stage.bottom}`);
  }

  // Places to tap: at least 44 × 44 in the phone layout. Counted at every size, for comparison.
  const small: string[] = [];
  let smallest = Number.POSITIVE_INFINITY;
  for (const el of document.querySelectorAll(
    'button, select, input:not([type="radio"]):not([type="file"]), .seg2 label, summary',
  )) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const edge = Math.min(r.width, r.height);
    smallest = Math.min(smallest, edge);
    if (edge < 44 - 0.5) small.push(`${name(el)} ${r.width.toFixed(0)}×${r.height.toFixed(0)}`);
  }

  // Contrast of text against what is behind it (WCAG 2: 4.5, or 3 for large text).
  const rgba = (c: string) => {
    const m = c.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    // color-mix() comes back as color(srgb r g b / a), from 0 to 1.
    const k = c.startsWith('color(srgb') ? 255 : 1;
    return [m[0] * k, m[1] * k, m[2] * k, m[3] ?? 1];
  };
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const backdrop = (el: Element | null): number[] => {
    const layers: number[][] = [];
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let out = rgba(getComputedStyle(document.body).backgroundColor);
    for (const c of layers.reverse())
      out = [0, 1, 2].map((i) => c[i] * c[3] + out[i] * (1 - c[3])).concat(1);
    return out;
  };
  const contrast: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!el || !(n.textContent ?? '').trim() || !visible(el)) continue;
    if (el.closest('[disabled], canvas, #stage .empty')) continue;
    const s = getComputedStyle(el);
    const fg = rgba(s.color);
    const bg = backdrop(el);
    const fgOn = [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
    const [a, b] = [lum(fgOn), lum(bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    const size = parseFloat(s.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) contrast.push(`${name(el)} ${ratio.toFixed(2)}`);
  }

  // The picture sits in the middle of the canvas after "fit".
  const v = window.wayb.view;
  const p = window.wayb.picture;
  const centre =
    stage && p
      ? {
          left: v.ox,
          right: stage.width - v.ox - p.width * v.scale,
          top: v.oy,
          bottom: stage.height - v.oy - p.height * v.scale,
        }
      : null;
  const picture = p
    ? {
        w: Math.round(p.width * v.scale),
        h: Math.round(p.height * v.scale),
        share: Math.round(((p.width * v.scale * p.height * v.scale) / (W * H)) * 1000) / 1000,
      }
    : null;

  // Marked hidden, and shown all the same: a rule of the style sheet that outweighs [hidden].
  const shownHidden = [...document.querySelectorAll('[hidden]')]
    .filter((el) => el.getClientRects().length > 0)
    .map(name);

  const ribbon = document.getElementById('ribbon') as HTMLElement;
  return {
    phone,
    page: {
      x: document.documentElement.scrollWidth - W,
      y: document.documentElement.scrollHeight - H,
    },
    ribbon: visible(ribbon) ? { scroll: ribbon.scrollWidth, width: ribbon.clientWidth } : null,
    stage: stage && { w: Math.round(stage.width), h: Math.round(stage.height) },
    side: sideBox && { w: Math.round(sideBox.width), h: Math.round(sideBox.height) },
    picture,
    view: { ...v },
    targets: { smallest: Math.round(smallest * 10) / 10, below44: small.length },
    small: phone ? small : [],
    offscreen,
    clipped,
    overlaps,
    bars,
    contrast,
    shownHidden,
    centre,
  };
}

/**
 * Every element that has a box, in document order, with its own text: to compare a layout with
 * the one before a change, element by element.
 */
function everything(): [string, string, number, number, number, number][] {
  const out: [string, string, number, number, number, number][] = [];
  const round = (v: number) => Math.round(v * 100) / 100;
  for (const el of document.body.querySelectorAll('*')) {
    if (el.getClientRects().length === 0) continue;
    const r = el.getBoundingClientRect();
    let text = '';
    for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) text += n.textContent;
    out.push([
      el.tagName.toLowerCase(),
      text.trim().replace(/\s+/g, ' '),
      round(r.x),
      round(r.y),
      round(r.width),
      round(r.height),
    ]);
  }
  return out;
}

/**
 * Where the controls matching `selector` are, to see that nothing moves when something changes;
 * keyed by what each one is, so that two lists can be compared where they overlap.
 */
function boxes(selector: string): Record<string, Box> {
  const out: Record<string, Box> = {};
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    const d = el.dataset;
    const data = d.tool ?? d.view ?? d.command ?? d.shape ?? d.method ?? d.size ?? '';
    const first = typeof el.className === 'string' ? el.className.split(' ')[0] : '';
    const base = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${first ? `.${first}` : ''}${data ? `[${data}]` : ''}`;
    let key = base;
    for (let n = 2; key in out; n++) key = `${base} ${n}`;
    const r = el.getBoundingClientRect();
    out[key] = { x: r.x, y: r.y, w: r.width, h: r.height };
  }
  return out;
}

const DESKTOP_PLACES =
  '.titlebar, .titlebar > *, .ribbon, .grp, .grp > .in > *, .tb, .sb, .pick, .dd, .row > *, #export, .stage, .corner, .zoom > *, .side, .side-scroll, .side-scroll > *, .tgt > *, .tgt > * > :not(#custom, .field-error), .size-picks > *, .rr, .status';
/** The bars of the phone layout and what is in them. */
const PHONE_BARS = '.mbar, .mrow > *, .msum, .msum > *, .mmeter, .mtools, .mtools > *';

/** What moved between two lists of places; `skip`: keys that are meant to change. */
function moved(
  before: Record<string, Box>,
  after: Record<string, Box>,
  skip: string[] = [],
): string[] {
  const out: string[] = [];
  for (const [key, a] of Object.entries(before)) {
    if (skip.includes(key)) continue;
    const b = after[key];
    if (!b) {
      out.push(`${key} gone`);
      continue;
    }
    const d = Math.max(
      Math.abs(a.x - b.x),
      Math.abs(a.y - b.y),
      Math.abs(a.w - b.w),
      Math.abs(a.h - b.h),
    );
    // Elements that are hidden (width 0) before or after do not count as moving.
    if (d > 0.5 && a.w > 0 && b.w > 0) out.push(`${key} by ${d.toFixed(1)}`);
  }
  return out;
}

async function inside(page: Page, selector: string): Promise<string | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return `${sel} missing`;
    const r = el.getBoundingClientRect();
    const W = document.documentElement.clientWidth;
    const H = document.documentElement.clientHeight;
    return r.left >= -0.5 && r.top >= -0.5 && r.right <= W + 0.5 && r.bottom <= H + 0.5
      ? null
      : `${sel} at ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)} in ${W}×${H}`;
  }, selector);
}

for (const scheme of ['light', 'dark'] as const) {
  for (const [width, height] of SIZES) {
    test.describe(`${width}×${height} ${scheme}`, () => {
      test.use({ viewport: { width, height }, colorScheme: scheme });

      test('layout', async ({ page }, info) => {
        const problems = watchConsole(page);
        await openPage(page);
        await page.waitForTimeout(300);
        const tag = `${info.project.name}-${width}x${height}-${scheme}`;
        mkdirSync(OUT, { recursive: true });
        // Hiding the caret would add a style element, which the content policy refuses.
        await page.screenshot({ path: `${OUT}/${tag}.png`, caret: 'initial' });

        const m = await page.evaluate(measure);
        const layout = await page.evaluate(everything);
        const places = await page.evaluate(boxes, DESKTOP_PLACES);
        const changes: Record<string, string[]> = {};
        const popups: (string | null)[] = [];
        const views: Record<string, unknown> = {};
        const pause = () => page.waitForTimeout(150);

        if (!m.phone) {
          const after = async (label: string, act: () => Promise<unknown>) => {
            await act();
            await pause();
            // The pixel size gives its place to the error.
            changes[label] = moved(places, await page.evaluate(boxes, DESKTOP_PLACES), [
              'output#size-px',
            ]);
          };
          for (const [label, sel] of [
            ['tool eraser', '[data-tool="eraser"]'],
            ['tool background', '[data-tool="background"]'],
            ['method menu', '#method-more'],
            ['method options', '#advanced summary'],
            ['method cover', '[data-method="cover"]'],
            ['method menu, of cover', '#method-more'],
            ['method mosaic', '[data-method="mosaic"]'],
            ['shape menu', '#shape-more'],
            ['shape rect', '[data-shape="rect"]'],
            ['limit by hand', null],
            ['size by hand, wrong', null],
            ['view rate', '[data-view="rate"]'],
            ['view regions off', '[data-view="regions"]'],
          ] as const)
            await after(label, async () => {
              if (label.startsWith('limit')) {
                await page.selectOption('#target', 'custom');
                await page.fill('#target-custom', 'many');
                await page.press('#target-custom', 'Enter');
                await expect(page.locator('#target-error')).toBeVisible();
                popups.push(await inside(page, '#target-error'));
              } else if (label.startsWith('size')) {
                await page.fill('#size', '300');
                await page.press('#size', 'Enter');
                await expect(page.locator('#size-error')).toHaveText('填 1 到 100');
              } else await page.click(sel as string);
              const open = page.locator('.pull:visible');
              if (await open.count()) {
                popups.push(await inside(page, '.pull:not([hidden])'));
                await page.screenshot({
                  path: `${OUT}/${tag}-${sel?.replace(/\W+/g, '')}.png`,
                  caret: 'initial',
                });
                views[label] = await page.evaluate(measure);
              }
            });

          await page.click('#subject-more');
          await expect(page.locator('#subject-pop')).toBeVisible();
          popups.push(await inside(page, '#subject-pop'));
          await page.screenshot({ path: `${OUT}/${tag}-subject.png`, caret: 'initial' });
          await page.keyboard.press('Escape');
          for (const menu of await page.locator('.menu-button:visible').all()) {
            await menu.click();
            popups.push(await inside(page, '.menu-pop:not([hidden])'));
            await page.keyboard.press('Escape');
          }
          for (const command of ['info', 'keys', 'about']) {
            await page.click(`.menu:has([data-command="${command}"]):visible .menu-button`);
            await page.click(`.menubar [data-command="${command}"]`);
            await expect(page.locator('.dialog:visible')).toHaveCount(1);
            popups.push(await inside(page, '.dialog:not([hidden])'));
            views[command] = await page.evaluate(measure);
            await page.keyboard.press('Escape');
          }
        } else {
          const where = (sel: string) => page.evaluate(boxes, sel);
          // A tap in a part that scrolls: scrolled to first, since scrolling moves things on
          // purpose; then nothing in `scope` may move.
          const tap = async (label: string, sel: string, scope: string) => {
            await page.locator(sel).scrollIntoViewIfNeeded();
            const before = await where(scope);
            await page.click(sel);
            await pause();
            // The colour goes when nothing is filled with it.
            changes[label] = moved(before, await where(scope), ['input#color']);
          };
          const ALL = `${PHONE_BARS}, .stage, .corner > *`;
          const SHEET = `${PHONE_BARS}, .sheet, .sheet *`;
          const TABLE = `${PHONE_BARS}, .side, .side *`;
          // Switching tools moves nothing; the sub-labels change in place.
          const bars = await where(ALL);
          for (const tool of ['eraser', 'background', 'focus', 'background']) {
            await page.click(`#m-tools [data-tool="${tool}"]`);
            await pause();
            changes[`tool ${tool}`] = moved(bars, await where(ALL));
          }
          // The tool in use, tapped again, shows its settings over the canvas; the bars and the
          // picture stay where they are.
          await page.click('#m-tools [data-tool="background"]');
          await expect(page.locator('#m-sheet')).toBeVisible();
          await pause();
          // The original goes while the settings are up, as in the design.
          changes['settings open'] = moved(bars, await where(ALL));
          popups.push(await inside(page, '#m-sheet'));
          await page.screenshot({ path: `${OUT}/${tag}-sheet.png`, caret: 'initial' });
          views.sheet = await page.evaluate(measure);
          for (const [label, sel] of [
            ['method mosaic', '#m-sheet [data-method="mosaic"]'],
            ['method cover', '#m-sheet [data-method="cover"]'],
            ['fill smooth', '#m-sheet input[name="fill"][value="inpaint"] + span'],
            ['method blur', '#m-sheet [data-method="blur"]'],
            ['shape rect', '#m-sheet [data-shape="rect"]'],
            ['shape brush', '#m-sheet [data-shape="brush"]'],
          ] as const)
            await tap(label, sel, SHEET);
          // Tapping the canvas closes the settings, and paints nothing.
          const regions = await regionIds(page);
          const stage = await page.locator('#stage').boundingBox();
          if (!stage) throw new Error('no stage');
          // Above the settings, right of the hint.
          await page.mouse.click(stage.x + stage.width - 30, stage.y + 28);
          await expect(page.locator('#m-sheet')).toBeHidden();
          expect.soft(await regionIds(page), 'the tap that closed the settings').toEqual(regions);
          changes['settings closed'] = moved(bars, await where(ALL));

          // The size against the limit, tapped, pulls the region table down from the top; the
          // picture moves down into the other half, and the bars stay.
          await page.click('#m-sum');
          await expect(page.locator('#side')).toBeVisible();
          await pause();
          changes['table open'] = moved(bars, await where(ALL), ['div#stage.stage']);
          popups.push(await inside(page, '#side'));
          await page.screenshot({ path: `${OUT}/${tag}-table.png`, caret: 'initial' });
          views.table = await page.evaluate(measure);
          await tap('size by half', '#side [data-size="50"]', TABLE);
          await tap('row picked', '#side .rr >> nth=0', TABLE);
          await tap('view rate', '#side [data-view="rate"]', TABLE);
          await page.click('#side [data-view="rate"]');
          await page.click('#m-sum');
          await expect(page.locator('#side')).toBeHidden();
          await pause();
          changes['table closed'] = moved(bars, await where(ALL));

          await page.click('#m-menu');
          await expect(page.locator('#m-menu + .menu-pop')).toBeVisible();
          popups.push(await inside(page, '#m-menu + .menu-pop'));
          views.menu = await page.evaluate(measure);
          await page.click('#m-menu + .menu-pop [data-command="subject-settings"]');
          await expect(page.locator('#subject-pop')).toBeVisible();
          popups.push(await inside(page, '#subject-pop'));
          await page.screenshot({ path: `${OUT}/${tag}-subject.png`, caret: 'initial' });
          views.subject = await page.evaluate(measure);
          await page.keyboard.press('Escape');
        }

        writeFileSync(
          `${OUT}/${tag}.json`,
          JSON.stringify({ ...m, changes, popups, views, places, layout }, null, 1),
        );
        expect.soft(m.page, 'the page itself scrolls').toEqual({ x: 0, y: 0 });
        expect.soft(m.offscreen, 'cut off by the window').toEqual([]);
        expect.soft(m.clipped, 'text cut off').toEqual([]);
        expect.soft(m.overlaps, 'overlapping controls').toEqual([]);
        expect.soft(m.bars, 'bars over the canvas').toEqual([]);
        expect.soft(m.small, 'places to tap under 44 × 44').toEqual([]);
        expect.soft(m.contrast, 'low contrast').toEqual([]);
        expect.soft(m.shownHidden, 'hidden, and shown').toEqual([]);
        for (const [label, v] of Object.entries(views) as [string, ReturnType<typeof measure>][]) {
          expect.soft(v.page, `${label}: the page itself scrolls`).toEqual({ x: 0, y: 0 });
          expect.soft(v.clipped, `${label}: text cut off`).toEqual([]);
          expect.soft(v.overlaps, `${label}: overlapping controls`).toEqual([]);
          expect.soft(v.small, `${label}: places to tap under 44 × 44`).toEqual([]);
          expect.soft(v.contrast, `${label}: low contrast`).toEqual([]);
          expect.soft(v.shownHidden, `${label}: hidden, and shown`).toEqual([]);
        }
        if (m.centre) {
          expect
            .soft(Math.abs(m.centre.left - m.centre.right), 'picture centred')
            .toBeLessThanOrEqual(1);
          expect
            .soft(Math.abs(m.centre.top - m.centre.bottom), 'picture centred')
            .toBeLessThanOrEqual(1);
        }
        for (const [label, list] of Object.entries(changes))
          expect.soft(list, `moved by "${label}"`).toEqual([]);
        expect.soft(popups.filter(Boolean), 'popups cut off').toEqual([]);
        // Playwright's WebKit adds a style element for each screenshot, which the content policy
        // refuses; the page itself adds none (checked without screenshots).
        const own = problems.filter(
          (p) => !(info.project.name === 'webkit' && /Refused to apply a stylesheet/.test(p)),
        );
        expect(own).toEqual([]);
      });
    });
  }
}

test.describe('1280×600', () => {
  test.use({ viewport: { width: 1280, height: 600 } });

  test('the note at the foot of the panel covers nothing, and the panel is padded evenly', async ({
    page,
  }) => {
    await openPage(page);
    await page.click('#subject');
    await expect(page.locator('#info')).toBeVisible({ timeout: 120_000 });
    const m = await page.evaluate(() => {
      const box = (selector: string) =>
        (document.querySelector(selector) as HTMLElement).getBoundingClientRect();
      const scroller = document.getElementById('side-scroll') as HTMLElement;
      const [side, content, scroll, note] = ['#side', '.tgt', '#side-scroll', '#info'].map(box);
      return {
        scrolls: scroller.scrollHeight > scroller.clientHeight,
        gap: note.top - scroll.bottom,
        left:
          content.left - side.left - (document.getElementById('side') as HTMLElement).clientLeft,
        right: side.right - content.right,
      };
    });
    // The table is longer than the panel here, so the note sits under what scrolls.
    expect(m.scrolls).toBe(true);
    expect(m.gap).toBeGreaterThanOrEqual(-0.5);
    expect(Math.abs(m.left - m.right)).toBeLessThanOrEqual(0.5);
  });
});
