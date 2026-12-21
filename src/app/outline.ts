// The outlines of a label raster (app/labels.ts) as lines, so that they can be drawn one screen
// pixel wide and dashed at any zoom.

/** Takes the lines; a Path2D does. */
export interface LineSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
}

/** Per corner of the raster's grid: whether an edge leaves it to the right, or down. */
const RIGHT = 1;
const DOWN = 2;
/** Kept between calls; tracing clears what it set. */
let flags = new Uint8Array(0);

/**
 * Draws every border between pixels of different value, in raster pixels, as chained lines. The
 * lines go through the middles of the pixel edges, which makes slopes of the stairs they are, and
 * straight runs are one line each. The edge of the raster itself is no border.
 */
export function traceOutlines(
  owner: Uint8Array,
  width: number,
  height: number,
  sink: LineSink,
): void {
  const w = width + 1;
  if (flags.length < w * (height + 1)) flags = new Uint8Array(w * (height + 1));
  const starts: number[] = [];
  for (let y = 0; y < height; y++) {
    // The last row has nothing below it: compared with itself.
    const below = y === height - 1 ? 0 : width;
    const end = (y + 1) * width;
    // From a pixel of this row to the corner at its upper left.
    const corner = y;
    let o = owner[y * width];
    for (let p = y * width; p < end; p++) {
      const next = p + 1 < end ? owner[p + 1] : o;
      // Nearly every pixel is like its neighbours.
      if (((o ^ next) | (o ^ owner[p + below])) !== 0) {
        if (o !== next) {
          flags[p + corner + 1] |= DOWN;
          starts.push(p + corner + 1);
        }
        if (o !== owner[p + below]) {
          flags[p + corner + w] |= RIGHT;
          starts.push(p + corner + w);
        }
      }
      o = next;
    }
  }

  // One step along an edge from a corner not walked yet; the corner it leads to, -1 for none.
  let dx = 0;
  let dy = 0;
  const step = (at: number): number => {
    const x = at % w;
    if (flags[at] & RIGHT) {
      flags[at] &= ~RIGHT;
      [dx, dy] = [1, 0];
      return at + 1;
    }
    if (flags[at] & DOWN) {
      flags[at] &= ~DOWN;
      [dx, dy] = [0, 1];
      return at + w;
    }
    if (x > 0 && flags[at - 1] & RIGHT) {
      flags[at - 1] &= ~RIGHT;
      [dx, dy] = [-1, 0];
      return at - 1;
    }
    if (at >= w && flags[at - w] & DOWN) {
      flags[at - w] &= ~DOWN;
      [dx, dy] = [0, -1];
      return at - w;
    }
    return -1;
  };

  for (const start of starts) {
    while (flags[start] !== 0) {
      // Middles of the edges, merged while they go the same way.
      let at = step(start);
      let x = (start % w) + dx / 2;
      let y = Math.floor(start / w) + dy / 2;
      sink.moveTo(x, y);
      let wayX = 0;
      let wayY = 0;
      for (;;) {
        const [fromX, fromY] = [dx, dy];
        const next = step(at);
        if (next < 0) break;
        const nextX = (fromX + dx) / 2;
        const nextY = (fromY + dy) / 2;
        if ((nextX !== wayX || nextY !== wayY) && (wayX !== 0 || wayY !== 0)) sink.lineTo(x, y);
        wayX = nextX;
        wayY = nextY;
        x += nextX;
        y += nextY;
        at = next;
      }
      // An open line ends at the raster's edge or where regions meet.
      if (at === start) {
        sink.lineTo(x, y);
        sink.closePath();
      } else sink.lineTo(x + dx / 2, y + dy / 2);
    }
  }
}
