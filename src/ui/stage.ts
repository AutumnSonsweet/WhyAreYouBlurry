// The canvas: the picture with zoom and pan, what lies over it (the colours of the regions, the
// rate map, the outlines) and the marking tools. Coordinates of shapes are source pixels; the view
// maps them to the screen as screen = source * scale + offset (CSS pixels). At 100% a source pixel
// is one pixel of the screen.
//
// Input follows paint programs: drag to paint, space-drag or middle-drag to pan, the wheel zooms
// at the pointer, two fingers pinch and pan (a second finger cancels the stroke the first one
// began), Shift keeps a rectangle square, Alt draws it from its centre.

import type { Shape } from '../edit/shape.ts';
import { MAX_SHAPE_POINTS } from '../edit/shape.ts';

export type ShapeTool = 'brush' | 'lasso' | 'rect' | 'ellipse';

export interface Tool {
  /** null: the pointer only pans. */
  paint: { color: string; erase: boolean } | null;
  shape: ShapeTool;
  /** Brush diameter in source pixels. */
  size: number;
}

/** How far a brush stroke fades at its edge, of its radius. */
const SOFTNESS = 0.5;

export interface Layers {
  /** The picture shown, stretched over the source's area. */
  image: CanvasImageSource | null;
  /** Shown pixelated when one of its pixels is this many screen pixels or more. */
  imageWidth: number;
  /** Colours over the picture, stretched over it; style.css fades them in and out. */
  tint: CanvasImageSource | null;
  /** Outlines, in a raster of `width` x `height` stretched over the picture. */
  outlines: { path: Path2D; width: number; height: number } | null;
  /** The rate map: `width` x `height` of it in the picture's area, the rest beyond its edge. */
  rate: { image: CanvasImageSource; width: number; height: number } | null;
}

/** Where the pointer is, in CSS pixels of the canvas and in source pixels. */
export interface Hover {
  at: { x: number; y: number };
  source: { x: number; y: number };
}

export interface StageHost {
  /** A stroke has begun to show. */
  drawing(): void;
  /** Whether the shape changed the regions: its ink then stays until releaseInk(). */
  commit(shape: Shape): boolean;
  viewChanged(): void;
  /** A pointer that could point without pressing moves over the canvas, or leaves it (null). */
  hover(point: Hover | null): void;
}

const MIN_SCALE = 1 / 64;
const MAX_SCALE = 64;
const MARGIN = 24;

type Gesture =
  | { kind: 'none' }
  | { kind: 'pan'; pointer: number; x: number; y: number }
  | {
      kind: 'pinch';
      ids: [number, number];
      distance: number;
      mid: { x: number; y: number };
      scale: number;
      ox: number;
      oy: number;
    }
  | {
      kind: 'stroke';
      pointer: number;
      points: number[];
      start: { x: number; y: number };
      last: { x: number; y: number };
      moved: boolean;
      /** A press that closed a menu: a stroke if it is dragged, nothing if not. */
      closing: boolean;
    };

export class Stage {
  scale = 1;
  ox = 0;
  oy = 0;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private source = { width: 0, height: 0 };
  private layers: Layers = { image: null, imageWidth: 1, tint: null, outlines: null, rate: null };
  private dirty = false;
  private gesture: Gesture = { kind: 'none' };
  /** The ink of the last stroke stays until the regions are drawn with it, and goes with that. */
  private inkHeld = false;
  private inkDue = false;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private spaceHeld = false;
  private pointer: { x: number; y: number } | null = null;
  private modifiers = { shift: false, alt: false };
  /** How the picture was placed last; kept when the window changes. 'home': as it opens, at 100%
   *  or fitted to the window if it is larger. */
  private placed: 'home' | 'fit' | 'free' = 'home';
  private closing = false;
  /** Room around the picture when it is fitted to the canvas, in CSS pixels. */
  private margin = MARGIN;
  tool: Tool = { paint: null, shape: 'brush', size: 40 };
  private readonly box: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly tint: HTMLCanvasElement;
  private readonly over: HTMLCanvasElement;
  private readonly ink: HTMLCanvasElement;
  private readonly cursor: HTMLElement;
  /** Set by the page at the start. */
  host: StageHost | null = null;

  /** `box` holds the canvases, from the bottom up: #canvas, #tint, #over, #ink; and #cursor. */
  constructor(box: HTMLElement) {
    const part = <T extends HTMLElement>(id: string) => box.querySelector<T>(`#${id}`) as T;
    this.box = box;
    this.canvas = part('canvas');
    this.tint = part('tint');
    this.over = part('over');
    this.ink = part('ink');
    this.cursor = part('cursor');
    new ResizeObserver(() => this.resize()).observe(box);
    this.resize();
    box.addEventListener('pointerdown', (e) => this.down(e));
    box.addEventListener('pointermove', (e) => this.move(e));
    box.addEventListener('pointerup', (e) => this.up(e));
    box.addEventListener('pointercancel', (e) => this.up(e, true));
    box.addEventListener('pointerleave', () => {
      this.pointer = null;
      this.placeCursor();
      this.host?.hover(null);
    });
    box.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    box.addEventListener('contextmenu', (e) => e.preventDefault());
    box.addEventListener('auxclick', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => this.key(e, true));
    window.addEventListener('keyup', (e) => this.key(e, false));
    window.addEventListener('blur', () => {
      this.spaceHeld = false;
      this.cancelStroke();
      this.placeCursor();
    });
  }

  // ---- What is shown ----

  setSource(width: number, height: number): void {
    this.source = { width, height };
    this.cancelStroke();
    this.home();
  }

  get hasSource(): boolean {
    return this.source.width > 0;
  }

  setLayers(layers: Partial<Layers>): void {
    this.layers = { ...this.layers, ...layers };
    this.invalidate();
  }

  setTool(tool: Tool): void {
    this.tool = tool;
    this.placeCursor();
  }

  /** The scale of 100%: a source pixel is one pixel of the screen. */
  get unit(): number {
    return 1 / (window.devicePixelRatio || 1);
  }

  /** The zoom; 1 is 100%. */
  get zoom(): number {
    return this.scale / this.unit;
  }

  /** Sets the room around a fitted picture. */
  setMargin(margin: number): void {
    this.margin = margin;
    if (this.placed !== 'free') this.place(this.placed);
  }

  /** The whole picture, as large as the window allows. */
  fit(): void {
    this.place('fit');
  }

  /** As a picture opens: at 100%, or fitted to the window if it is larger than that. */
  home(): void {
    this.place('home');
  }

  private place(how: 'home' | 'fit'): void {
    this.placed = how;
    const { width: w, height: h } = this.source;
    if (!w || !this.width) return;
    const margin = Math.min(this.margin, this.width / 20, this.height / 20);
    const fitted = Math.min((this.width - 2 * margin) / w, (this.height - 2 * margin) / h);
    this.scale = how === 'home' ? Math.min(this.unit, fitted) : fitted;
    this.ox = (this.width - w * this.scale) / 2;
    this.oy = (this.height - h * this.scale) / 2;
    this.changed();
  }

  /** Sets the zoom to `scale` (screen px per source px) about a screen point, the centre by default. */
  zoomTo(scale: number, at = { x: this.width / 2, y: this.height / 2 }): void {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    this.ox = at.x - ((at.x - this.ox) * next) / this.scale;
    this.oy = at.y - ((at.y - this.oy) * next) / this.scale;
    this.scale = next;
    this.placed = 'free';
    this.clampPan();
    this.changed();
  }

  zoomBy(factor: number, at?: { x: number; y: number }): void {
    this.zoomTo(this.scale * factor, at);
  }

  /** Steps the zoom to the next of 1/8, 1/4, ... 1, 2, ... */
  zoomStep(up: boolean): void {
    const level = Math.log2(this.zoom);
    const next = up ? Math.floor(level + 1e-6) + 1 : Math.ceil(level - 1e-6) - 1;
    this.zoomTo(this.unit * 2 ** next);
  }

  private changed(): void {
    this.invalidate();
    this.placeCursor();
    this.host?.viewChanged();
  }

  /** Keeps at least part of the picture on screen. */
  private clampPan(): void {
    const w = this.source.width * this.scale;
    const h = this.source.height * this.scale;
    const keep = 48;
    this.ox = Math.min(this.width - keep, Math.max(keep - w, this.ox));
    this.oy = Math.min(this.height - keep, Math.max(keep - h, this.oy));
  }

  private resize(): void {
    const rect = this.box.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    const before = { w: this.width, h: this.height };
    this.width = rect.width;
    this.height = rect.height;
    for (const c of [this.canvas, this.tint, this.over, this.ink]) {
      c.width = Math.max(1, Math.round(rect.width * this.dpr));
      c.height = Math.max(1, Math.round(rect.height * this.dpr));
    }
    if (this.placed !== 'free') this.place(this.placed);
    else {
      this.ox += (this.width - before.w) / 2;
      this.oy += (this.height - before.h) / 2;
      this.changed();
    }
    this.draw();
  }

  /** The regions are drawn with the last stroke: its ink goes with the next frame. */
  releaseInk(): void {
    if (!this.inkHeld) return;
    this.inkHeld = false;
    this.inkDue = true;
    this.invalidate();
  }

  invalidate(): void {
    if (this.dirty) return;
    this.dirty = true;
    requestAnimationFrame(() => {
      this.dirty = false;
      this.draw();
    });
  }

  private draw(): void {
    if (this.inkDue) {
      this.inkDue = false;
      if (this.gesture.kind !== 'stroke') this.clearInk();
    }
    const clear = (canvas: HTMLCanvasElement) => {
      const g = canvas.getContext('2d') as CanvasRenderingContext2D;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      return g;
    };
    const g = clear(this.canvas);
    const over = clear(this.over);
    const tinted = clear(this.tint);
    const { width: w, height: h } = this.source;
    if (!w) return;
    // On whole pixels of the screen, so that a picture at 100% is as sharp as it is.
    const x = Math.round(this.ox * this.dpr) / this.dpr;
    const y = Math.round(this.oy * this.dpr) / this.dpr;
    const pw = w * this.scale;
    const ph = h * this.scale;
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.22)';
    g.shadowBlur = 6;
    g.shadowOffsetY = 1;
    g.fillStyle = '#fff';
    g.fillRect(x, y, pw, ph);
    g.restore();
    const { image, imageWidth, tint, outlines, rate } = this.layers;
    if (image) {
      // Pixels show as squares from 200% on, as in other programs; an output smaller than the
      // source is stretched smoothly before that, as it would be anywhere else.
      g.imageSmoothingEnabled = this.zoom < 2 || (pw / imageWidth) * this.dpr < 2;
      g.imageSmoothingQuality = 'high';
      g.drawImage(image, x, y, pw, ph);
    }
    if (tint) tinted.drawImage(tint, x, y, pw, ph);
    if (rate) {
      over.save();
      over.beginPath();
      over.rect(x, y, pw, ph);
      over.clip();
      over.imageSmoothingEnabled = false;
      over.globalAlpha = 0.75;
      over.drawImage(
        rate.image,
        x,
        y,
        (pw * (rate.image as HTMLCanvasElement).width) / rate.width,
        (ph * (rate.image as HTMLCanvasElement).height) / rate.height,
      );
      over.restore();
    }
    if (outlines) {
      // Black and white by turns: seen on any ground.
      const unit = outlines.width / pw;
      over.translate(x, y);
      over.scale(pw / outlines.width, ph / outlines.height);
      over.lineJoin = 'round';
      over.lineWidth = 1.5 * unit;
      over.strokeStyle = '#fff';
      over.setLineDash([]);
      over.stroke(outlines.path);
      over.strokeStyle = '#000';
      over.setLineDash([4 * unit, 4 * unit]);
      over.stroke(outlines.path);
    }
  }

  // ---- Input ----

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = this.box.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private toSource(p: { x: number; y: number }): { x: number; y: number } {
    return { x: (p.x - this.ox) / this.scale, y: (p.y - this.oy) / this.scale };
  }

  /** On one of the controls that float over the canvas. */
  private onFloat(e: Event): boolean {
    return (e.target as Element).closest('[data-float]') !== null;
  }

  /** The press being handled closes a menu: unless it turns into a drag, it paints nothing. */
  pressCloses(): void {
    this.closing = true;
  }

  private down(e: PointerEvent): void {
    const { closing } = this;
    this.closing = false;
    if (!this.hasSource || this.onFloat(e)) return;
    const p = this.local(e);
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, p);
      if (this.touches.size === 2) {
        // A second finger: this is a pinch, not a stroke.
        this.cancelStroke();
        const [a, b] = [...this.touches.entries()];
        this.gesture = {
          kind: 'pinch',
          ids: [a[0], b[0]],
          distance: Math.hypot(a[1].x - b[1].x, a[1].y - b[1].y) || 1,
          mid: { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 },
          scale: this.scale,
          ox: this.ox,
          oy: this.oy,
        };
        this.box.setPointerCapture(e.pointerId);
        return;
      }
      if (this.touches.size > 2) return;
    }
    if (this.gesture.kind !== 'none') return;
    const pan = e.button === 1 || (e.button === 0 && (this.spaceHeld || !this.tool.paint));
    if (pan) {
      e.preventDefault();
      this.gesture = { kind: 'pan', pointer: e.pointerId, x: p.x, y: p.y };
      this.box.setPointerCapture(e.pointerId);
      this.box.classList.add('panning');
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    this.box.setPointerCapture(e.pointerId);
    const s = this.toSource(p);
    this.gesture = {
      kind: 'stroke',
      pointer: e.pointerId,
      points: [s.x, s.y],
      start: p,
      last: p,
      moved: false,
      closing,
    };
    this.modifiers = { shift: e.shiftKey, alt: e.altKey };
    this.drawInk();
  }

  private move(e: PointerEvent): void {
    const p = this.local(e);
    if (e.pointerType !== 'touch' || this.gesture.kind !== 'pinch') {
      this.pointer = this.gesture.kind === 'none' && this.onFloat(e) ? null : p;
      this.placeCursor();
    }
    if (e.pointerType !== 'touch' && this.gesture.kind === 'none' && this.hasSource)
      this.host?.hover(this.pointer && { at: p, source: this.toSource(p) });
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId))
      this.touches.set(e.pointerId, p);
    const g = this.gesture;
    if (g.kind === 'pan' && g.pointer === e.pointerId) {
      this.ox += p.x - g.x;
      this.oy += p.y - g.y;
      g.x = p.x;
      g.y = p.y;
      this.placed = 'free';
      this.clampPan();
      this.changed();
    } else if (g.kind === 'pinch' && g.ids.includes(e.pointerId)) {
      const a = this.touches.get(g.ids[0]);
      const b = this.touches.get(g.ids[1]);
      if (!a || !b) return;
      const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (g.scale * distance) / g.distance));
      this.ox = mid.x - ((g.mid.x - g.ox) * scale) / g.scale;
      this.oy = mid.y - ((g.mid.y - g.oy) * scale) / g.scale;
      this.scale = scale;
      this.placed = 'free';
      this.clampPan();
      this.changed();
    } else if (g.kind === 'stroke' && g.pointer === e.pointerId) {
      this.modifiers = { shift: e.shiftKey, alt: e.altKey };
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const c of events.length ? events : [e]) this.extend(g, this.local(c));
      g.last = p;
      this.drawInk();
    }
  }

  /** Takes a point of the stroke; one close to the last taken only if it is where the stroke ends. */
  private extend(
    g: Extract<Gesture, { kind: 'stroke' }>,
    p: { x: number; y: number },
    end = false,
  ): void {
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) > 3) {
      g.moved = true;
      this.host?.drawing();
    }
    const shape = this.tool.shape;
    if (shape !== 'brush' && shape !== 'lasso') return;
    const s = this.toSource(p);
    const n = g.points.length;
    const step = end
      ? 0.01
      : shape === 'brush'
        ? Math.max(1.5 / this.scale, this.tool.size * 0.05)
        : 2 / this.scale;
    if (Math.hypot(s.x - g.points[n - 2], s.y - g.points[n - 1]) < step) return;
    if (n / 2 >= MAX_SHAPE_POINTS) {
      if (shape === 'lasso') return;
      // A brush stroke this long goes on as a new one.
      const last = [g.points[n - 2], g.points[n - 1]];
      this.host?.commit(this.brushShape(g.points));
      g.points = last;
    }
    g.points.push(s.x, s.y);
  }

  private up(e: PointerEvent, cancelled = false): void {
    if (e.pointerType === 'touch') this.touches.delete(e.pointerId);
    const g = this.gesture;
    if (g.kind === 'pan' && g.pointer === e.pointerId) {
      this.gesture = { kind: 'none' };
      this.box.classList.remove('panning');
    } else if (g.kind === 'pinch' && g.ids.includes(e.pointerId)) {
      if (this.touches.size === 0) this.gesture = { kind: 'none' };
    } else if (g.kind === 'stroke' && g.pointer === e.pointerId) {
      this.gesture = { kind: 'none' };
      // The stroke ends where the pointer is, even if that is less than a step from its last point.
      if (!cancelled && g.moved) this.extend(g, g.last, true);
      const shape = cancelled || (g.closing && !g.moved) ? null : this.shapeOf(g);
      if (shape && this.host?.commit(shape)) this.inkHeld = true;
      else this.clearInk();
    }
    if (this.touches.size === 0 && this.gesture.kind === 'pinch') this.gesture = { kind: 'none' };
  }

  private cancelStroke(): void {
    if (this.gesture.kind !== 'stroke' && !this.inkHeld) return;
    if (this.gesture.kind === 'stroke') this.gesture = { kind: 'none' };
    this.inkHeld = this.inkDue = false;
    this.clearInk();
  }

  private brushShape(points: number[]): Shape {
    return {
      type: 'brush',
      points: points.map((v) => Math.round(v * 100) / 100),
      radius: this.tool.size / 2,
      softness: SOFTNESS,
    };
  }

  /** The box of a rectangle or ellipse drag, in screen pixels. */
  private box2(g: Extract<Gesture, { kind: 'stroke' }>) {
    let dx = g.last.x - g.start.x;
    let dy = g.last.y - g.start.y;
    if (this.modifiers.shift) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = Math.sign(dx || 1) * side;
      dy = Math.sign(dy || 1) * side;
    }
    const x0 = this.modifiers.alt ? g.start.x - dx : g.start.x;
    const y0 = this.modifiers.alt ? g.start.y - dy : g.start.y;
    const x1 = g.start.x + dx;
    const y1 = g.start.y + dy;
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
  }

  private shapeOf(g: Extract<Gesture, { kind: 'stroke' }>): Shape | null {
    const round = (v: number) => Math.round(v * 100) / 100;
    switch (this.tool.shape) {
      case 'brush':
        return this.brushShape(g.points);
      case 'lasso': {
        if (g.points.length < 6 || !g.moved) return null;
        return { type: 'lasso', points: g.points.map(round) };
      }
      case 'rect':
      case 'ellipse': {
        const b = this.box2(g);
        if (b.w < 2 || b.h < 2) return null;
        const s = this.toSource({ x: b.x, y: b.y });
        return {
          type: this.tool.shape,
          x: round(s.x),
          y: round(s.y),
          width: round(b.w / this.scale),
          height: round(b.h / this.scale),
        };
      }
    }
  }

  private clearInk(): void {
    const g = this.ink.getContext('2d');
    g?.clearRect(0, 0, this.ink.width, this.ink.height);
  }

  /** The stroke being drawn, on its own layer (made see-through by CSS). */
  private drawInk(): void {
    const g = this.gesture;
    const c = this.ink.getContext('2d');
    if (g.kind !== 'stroke' || !c || !this.tool.paint || (g.closing && !g.moved)) return;
    const color = this.tool.paint.erase ? '#ffffff' : this.tool.paint.color;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.width, this.height);
    c.fillStyle = color;
    c.strokeStyle = color;
    const toScreen = (i: number) => ({
      x: g.points[i] * this.scale + this.ox,
      y: g.points[i + 1] * this.scale + this.oy,
    });
    switch (this.tool.shape) {
      case 'brush': {
        c.lineCap = 'round';
        c.lineJoin = 'round';
        c.lineWidth = Math.max(1, this.tool.size * this.scale);
        c.beginPath();
        const first = toScreen(0);
        c.moveTo(first.x, first.y);
        for (let i = 2; i < g.points.length; i += 2) {
          const p = toScreen(i);
          c.lineTo(p.x, p.y);
        }
        if (g.points.length === 2) c.lineTo(first.x + 0.01, first.y);
        c.stroke();
        break;
      }
      case 'lasso': {
        c.beginPath();
        for (let i = 0; i < g.points.length; i += 2) {
          const p = toScreen(i);
          if (i === 0) c.moveTo(p.x, p.y);
          else c.lineTo(p.x, p.y);
        }
        c.closePath();
        c.globalAlpha = 0.5;
        c.fill('evenodd');
        c.globalAlpha = 1;
        c.lineWidth = 2;
        c.stroke();
        break;
      }
      case 'rect':
      case 'ellipse': {
        const b = this.box2(g);
        c.beginPath();
        if (this.tool.shape === 'rect') c.rect(b.x, b.y, b.w, b.h);
        else c.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
        c.globalAlpha = 0.5;
        c.fill();
        c.globalAlpha = 1;
        c.lineWidth = 2;
        c.stroke();
        break;
      }
    }
  }

  private wheel(e: WheelEvent): void {
    if (!this.hasSource) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const delta = e.deltaY * unit;
    this.zoomBy(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)), this.local(e));
  }

  private key(e: KeyboardEvent, down: boolean): void {
    if (e.code !== 'Space') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, select, textarea, button, [contenteditable]') && down) return;
    if (down) e.preventDefault();
    if (this.spaceHeld === down) return;
    this.spaceHeld = down;
    this.box.classList.toggle('space', down);
    this.placeCursor();
  }

  /** The brush outline that follows the pointer; none while panning or for other shapes. */
  private placeCursor(): void {
    const p = this.pointer;
    const show =
      p !== null &&
      this.hasSource &&
      this.tool.paint !== null &&
      this.tool.shape === 'brush' &&
      !this.spaceHeld &&
      this.gesture.kind !== 'pan' &&
      this.gesture.kind !== 'pinch';
    this.box.classList.toggle('brushing', show);
    this.box.classList.toggle(
      'marking',
      this.hasSource && this.tool.paint !== null && this.tool.shape !== 'brush' && !this.spaceHeld,
    );
    this.cursor.hidden = !show;
    if (!show || !p) return;
    const d = Math.max(4, this.tool.size * this.scale);
    this.cursor.style.width = `${d}px`;
    this.cursor.style.height = `${d}px`;
    this.cursor.style.transform = `translate(${p.x - d / 2}px, ${p.y - d / 2}px)`;
  }
}
