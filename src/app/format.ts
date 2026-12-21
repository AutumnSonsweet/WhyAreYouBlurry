// Numbers and words on the page. 1 KB = 1000 bytes, as in the command line tool: a file under
// "200 KB" this way is also under 200 KiB.

/** The unit sizes are shown in for a given limit. */
export function unitFor(limit: number): { name: 'KB' | 'MB'; bytes: number } {
  return limit >= 1e6 ? { name: 'MB', bytes: 1e6 } : { name: 'KB', bytes: 1e3 };
}

/** A size in the unit of `limit`: 97.6 (KB), 1.95 (MB). Never rounds a size over the limit down
 *  to it, or one under it up to it. */
export function amount(bytes: number, limit: number): string {
  const unit = unitFor(limit);
  const digits = unit.name === 'MB' ? 2 : 1;
  const step = 10 ** digits;
  let value = bytes / unit.bytes;
  const rounded = Math.round(value * step) / step;
  const cap = limit / unit.bytes;
  if (bytes < limit && rounded >= cap) value = Math.floor(value * step) / step;
  else if (bytes > limit && rounded <= cap) value = Math.ceil(value * step) / step;
  else value = rounded;
  return value.toFixed(digits);
}

/** The limit in its unit, without trailing zeros: 100, 1.5. */
export function limitAmount(limit: number): string {
  const unit = unitFor(limit);
  return String(Math.round((limit / unit.bytes) * 1000) / 1000);
}

/** 100 KB, 1.5 MB, 512 字节. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1000) return `${bytes} 字节`;
  const unit = unitFor(bytes);
  return `${String(Math.round((bytes / unit.bytes) * 100) / 100)} ${unit.name}`;
}

/** A file as the system lists it, roughly: 420 KB, 3.2 MB. */
export function roughSize(bytes: number): string {
  if (bytes < 999_500) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

/** 97,612 */
export const grouped = (n: number): string => Math.round(n).toLocaleString('en-US');

/** Name of the exported file: the picture's name with the limit after it. */
export function exportName(source: string, limit: number): string {
  const base = source.replace(/\.[a-z0-9]{1,5}$/i, '').trim() || '图片';
  const unit = unitFor(limit);
  return `${base}-${limitAmount(limit)}${unit.name}.jpg`;
}

/**
 * A limit typed by hand, in KB unless it says MB: "150", "150 KB", "1.5MB", "80k". Null for
 * anything else, and for less than 1 KB.
 */
export function parseLimit(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*(k|kb|m|mb)?\s*$/i.exec(text);
  if (!m) return null;
  const mb = m[2]?.toLowerCase().startsWith('m');
  const bytes = Math.round(Number(m[1]) * (mb ? 1e6 : 1e3));
  return bytes >= 1000 && bytes <= 1e9 ? bytes : null;
}

/** Share of the picture: 9%, <1%. */
export function share(part: number, whole: number): string {
  if (part <= 0) return '0%';
  const percent = (part / whole) * 100;
  return percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** dB to one decimal; ∞ for a perfect match, – for none. */
export const decibels = (value: number): string =>
  Number.isNaN(value) ? '–' : Number.isFinite(value) ? value.toFixed(1) : '∞';

/** 3000 × 2000 */
export const dimensions = (width: number, height: number): string => `${width} × ${height}`;
