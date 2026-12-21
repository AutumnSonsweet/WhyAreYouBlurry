// Command line entry for tests and manual checks; not a product feature.
//
//   node src/cli/main.ts photo.jpg --max 100KB
//
// Reads an image, a byte limit and optionally a focus mask or an edit document; writes the JPEG
// and a report of numbers. Exit status: 0 everything written, 1 not possible, 2 usage. When
// only the preview or the report cannot be written, the JPEG is there: status 1, and the message
// says so.

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type EditDoc,
  EMPTY_DOC,
  History,
  MAX_PARTS,
  MAX_REGIONS,
  parseDoc,
  type Region,
} from '../edit/document.ts';
import { MAX_MASK_PIXELS, MAX_SHAPE_POINTS, maskShape } from '../edit/shape.ts';
import { createImage, type RgbaImage } from '../image.ts';
import { type LoadFailure, loadImage } from '../input/load.ts';
import { DEFAULT_TUNING, MAX_SIDE } from '../jpeg/codec.ts';
import { blockiness, colourShift, psnr, psnrRgb, ssim, toLuma } from '../metrics.ts';
import { MAX_OUTPUT_PIXELS, openSession, type RateMap, type Size, sizeLadder } from '../session.ts';
import { finish } from '../steps.ts';
import { decodePng, encodePng, nodeDecoders } from './decode.ts';

const USAGE = `用法: node src/cli/main.ts <图片> --max <大小> [选项]

  --max <大小>             文件大小上限：100KB、100K、1.5MB，或字节数。1 KB = 1000 字节，KiB = 1024
  --out <文件>             输出的 JPEG（默认：<图片>.out.jpg）
  --report <文件>          把报告写成 JSON
  --mask <图片>            主体的蒙版（PNG 或 JPEG）：白的是主体，黑的和透明的不算；任意尺寸，铺满整张图
  --size <宽x高|auto>      输出尺寸（默认 auto：按上限自动选）
  --subsampling <420|444>  色度抽样（默认 420）：444 不把颜色减半，彩色细节更清楚，但更占字节
  --preview <PNG>          把解码后的画面另存一份
  --ratemap <PNG>          把码率分布图另存一份：每个 8×8 块一个像素，黑 = 0，白 = 3 bit/像素以上`;

class UsageError extends Error {}
/** Reported as one line, exit status 1. */
class Failure extends Error {}

const errorCode = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

function readInput(path: string): Uint8Array {
  try {
    return readFileSync(path);
  } catch (error) {
    const code = errorCode(error);
    const why =
      code === 'ENOENT' || code === 'ENOTDIR'
        ? '没有这个文件'
        : code === 'EISDIR'
          ? '是目录，不是文件'
          : code === 'EACCES' || code === 'EPERM'
            ? '没有读取权限'
            : '无法读取';
    throw new Failure(`${path}: ${why}`);
  }
}

const writeFailure = (path: string, code: string | undefined): Failure =>
  new Failure(
    `${path}: 无法写入${
      code === 'ENOENT' || code === 'ENOTDIR'
        ? '：所在目录不存在'
        : code === 'EISDIR'
          ? '：这是一个目录'
          : code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
            ? '：没有写入权限'
            : code === 'ENOSPC'
              ? '：磁盘已满'
              : ''
    }`,
  );

/** Refuse an output path that cannot be written before the work starts. */
function checkWritable(path: string): void {
  try {
    if (statSync(path).isDirectory()) throw writeFailure(path, 'EISDIR');
    return;
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (errorCode(error) !== 'ENOENT') return; // let the write itself say what is wrong
  }
  let parent: ReturnType<typeof statSync> | undefined;
  try {
    parent = statSync(dirname(path));
  } catch {}
  if (!parent?.isDirectory()) throw writeFailure(path, 'ENOENT');
}

function writeOutput(path: string, data: Uint8Array | string): void {
  try {
    writeFileSync(path, data);
  } catch (error) {
    throw writeFailure(path, errorCode(error));
  }
}

/** Id of the region --mask makes. */
const MASK_REGION = 'mask';

/**
 * A focus region from a mask image: luma times opacity, so that black and transparent both mean
 * "not in it". Any image the loader reads will do.
 */
async function readMask(path: string): Promise<Region> {
  let stored: RgbaImage | null = null; // a PNG's pixels before the loader puts them on white
  const loaded = await loadImage(readInput(path), {
    ...nodeDecoders,
    png: async (bytes) => {
      stored = decodePng(bytes);
      return { ...stored, data: stored.data.slice() };
    },
  });
  if (!loaded.ok) throw new Failure(`${path}: ${describe(loaded)}`);
  const { width, height } = loaded.image;
  const rgba = (stored as RgbaImage | null)?.data ?? loaded.image.data;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) {
    const p = i * 4;
    const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    data[i] = Math.round((luma * rgba[p + 3]) / 255);
  }
  if (width * height > MAX_MASK_PIXELS)
    throw new Failure(`${path}: 蒙版太大：${width}×${height}，上限 ${MAX_MASK_PIXELS / 1e4}万像素`);
  return {
    id: MASK_REGION,
    treatment: { kind: 'focus', strength: 1 },
    parts: [{ shape: maskShape(width, height, data), mode: 'add' }],
  };
}

const UNITS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1000,
  kb: 1000,
  m: 1e6,
  mb: 1e6,
  g: 1e9,
  gb: 1e9,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
};

/** 100KB, 100K, 1.5MB, .5MB, 64KiB, 1,000 or 1000 (bytes). */
function parseSize(text: string): number {
  const match = /^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)\s*([a-z]*)$/i.exec(text.trim());
  const unit = match ? UNITS[match[2].toLowerCase()] : undefined;
  if (!match || unit === undefined) throw new UsageError(`--max: 无效的大小 "${text}"`);
  const bytes = Math.floor(Number(match[1].replaceAll(',', '')) * unit);
  if (!(bytes >= 1)) throw new UsageError(`--max: 上限要至少 1 字节，收到 "${text}"`);
  return bytes;
}

function parseOutputSize(text: string): 'auto' | Size {
  if (text.toLowerCase() === 'auto') return 'auto';
  const match = /^([0-9]+)x([0-9]+)$/i.exec(text);
  if (!match) throw new UsageError(`--size: 要写成 宽x高 或 auto，收到 "${text}"`);
  const size = { width: Number(match[1]), height: Number(match[2]) };
  const fits = (side: number) => side >= 1 && side <= MAX_SIDE;
  if (!fits(size.width) || !fits(size.height) || size.width * size.height > MAX_OUTPUT_PIXELS)
    throw new UsageError(`--size: 宽高要在 1 到 ${MAX_SIDE} 之间，总像素不超过 1600 万`);
  return size;
}

const OPTIONS = {
  max: { type: 'string' },
  out: { type: 'string' },
  report: { type: 'string' },
  mask: { type: 'string' },
  // Not in the help: the regions as JSON ({regions}, or {edits, applied}), for the tests.
  edits: { type: 'string' },
  size: { type: 'string' },
  subsampling: { type: 'string' },
  preview: { type: 'string' },
  ratemap: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = {
  [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]['type'] extends 'string' ? string : boolean;
};

/** Options and positionals, with every mistake reported in our words rather than Node's. */
function parseCommandLine(argv: string[]): { values: Values; positionals: string[] } {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const option = (OPTIONS as Record<string, { type: string }>)[token.name];
    if (!option) throw new UsageError(`不认识的选项 ${token.rawName}`);
    if (seen.has(token.name)) throw new UsageError(`${token.rawName} 给了不止一次`);
    seen.add(token.name);
    if (option.type === 'string' && token.value === undefined)
      throw new UsageError(`${token.rawName} 缺少值`);
    if (option.type === 'boolean' && token.value !== undefined)
      throw new UsageError(`${token.rawName} 不带值`);
  }
  return { values: values as Values, positionals };
}

/** parseDoc() and History.fromJSON() explain in English for developers; this says it in Chinese. */
const DOC_REASONS: Record<string, string> = {
  'document: regions must be an array': '要有 regions 数组，或 edits 和 applied',
  'document: too many regions': `最多 ${MAX_REGIONS} 个区域`,
  'document: region ids must be unique': '区域的 id 有重复',
  'region: id must be a string': '区域的 id 要是字符串',
  'region: parts must be an array': '区域的 parts 要是数组',
  'region: too many parts': `一个区域最多 ${MAX_PARTS} 个 part`,
  'part: unknown mode': 'part 的 mode 只能是 add 或 subtract',
  'treatment: unknown kind': 'treatment 的 kind 只能是 focus、background 或 cover',
  'treatment: unknown method': 'background 的 method 只能是 blur、smooth、coarse 或 mosaic',
  'treatment: unknown fill': 'cover 的 fill 只能是 solid 或 inpaint',
  'treatment: strength must be within 0..1': 'strength 要在 0 到 1 之间',
  'treatment: color must be three numbers within 0..255': 'color 要是 0 到 255 之间的三个数',
  'shape: unknown type': 'shape 的 type 只能是 brush、rect、ellipse、lasso 或 mask',
  'shape: points must be x, y pairs': 'points 要是成对的 x, y 数字',
  'shape: an outline needs three points': 'lasso 的 points 至少要三个点',
  'shape: too many points': `一个 shape 最多 ${MAX_SHAPE_POINTS} 个点`,
  'shape: radius must be positive': 'brush 的 radius 要大于 0',
  'shape: softness must be within 0..1': 'brush 的 softness 要在 0 到 1 之间',
  'shape: position must be numbers': 'x、y 要是数字',
  'shape: size must be positive': 'width、height 要大于 0',
  'shape: mask size is out of range': `mask 的宽高要是正整数，总像素不超过 ${MAX_MASK_PIXELS / 1e4}万`,
  'shape: mask data does not match its size': 'mask 的 data 要是 base64，长度等于 宽 × 高',
  'edit: unknown type':
    '编辑的 type 只能是 put-region、remove-region、set-treatment、add-part 或 erase',
  'edit: id must be a string': '编辑的 id 要是字符串',
  'history: edits must be an array': 'edits 要是数组',
  'history: applied is out of range': 'applied 超出了 edits 的条数',
};

/** An edit document, or a whole history as History.toJSON() wrote it (its current state). */
function readEdits(path: string): EditDoc {
  // TextDecoder drops a byte order mark, which JSON.parse would choke on.
  const text = new TextDecoder().decode(readInput(path));
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Failure(`${path}: 不是有效的 JSON`);
  }
  try {
    const isHistory = typeof json === 'object' && json !== null && 'edits' in json;
    return isHistory ? History.fromJSON(json).current : parseDoc(json);
  } catch (error) {
    const reason = DOC_REASONS[(error as Error).message] ?? '格式不对';
    throw new Failure(`${path}: 编辑记录有误：${reason}`);
  }
}

/** "（缩小到 13%）": how the output size relates to the source's, when it differs. */
function scaleNote(output: Size, source: Size): string {
  if (output.width === source.width && output.height === source.height) return '';
  const ratio = output.width / source.width;
  // Sizes are whole pixels: a proportional size matches the source's ratio to within a pixel.
  if (Math.abs(source.height * ratio - output.height) > 1)
    return `（原图 ${source.width}×${source.height}）`;
  const percent = ratio * 100;
  const shown = percent >= 10 ? Math.round(percent) : Number(percent.toPrecision(2));
  return `（${ratio < 1 ? '缩小' : '放大'}到 ${shown}%）`;
}

function describe(failure: LoadFailure): string {
  switch (failure.reason) {
    case 'empty':
      return '空文件';
    case 'not-an-image':
      return '不是图片';
    case 'unsupported-format':
      return `不支持 ${failure.format.toUpperCase()}，只读 PNG 和 JPEG`;
    case 'bad-header':
      return `${failure.format.toUpperCase()} 文件头不完整`;
    case 'no-pixels':
      return `${failure.format.toUpperCase()} 的宽或高是 0`;
    case 'truncated':
      return `${failure.format.toUpperCase()} 文件不完整`;
    case 'too-large':
      return `图太大：${failure.width}×${failure.height}，上限 ${failure.maxPixels / 1e4}万像素、单边 ${MAX_SIDE}`;
    case 'cmyk':
      return '不支持 CMYK 的 JPEG';
    case 'decode-failed':
      return `${failure.format.toUpperCase()} 数据损坏，无法解码`;
  }
}

/** A measurement for display: "-" where there is nothing to measure, "∞" for no difference. */
const number = (value: number, digits: number): string =>
  Number.isNaN(value) ? '-' : Number.isFinite(value) ? value.toFixed(digits) : '∞';

const count = (n: number): string => Math.round(n).toLocaleString('en-US');

/** For JSON, which has no NaN or Infinity. */
const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);

const METHOD_NAMES = { blur: '模糊', smooth: '保边平滑', coarse: '粗量化', mosaic: '马赛克' };

function treatmentName({ treatment }: Region): string {
  if (treatment.kind === 'focus') return '主体';
  if (treatment.kind === 'background') return `背景（${METHOD_NAMES[treatment.method]}）`;
  return treatment.fill === 'solid' ? '遮挡（纯色）' : '遮挡（平滑填充）';
}

/** Bits per pixel that the rate map shows as white. */
const RATE_MAP_WHITE = 3;

/** One grey pixel per cell: black for no bits, white from RATE_MAP_WHITE bits per pixel up. */
function rateImage(map: RateMap): RgbaImage {
  const image = createImage(map.cellsX, map.cellsY);
  for (let c = 0; c < map.bitsPerPixel.length; c++) {
    const grey = Math.round((255 * Math.min(RATE_MAP_WHITE, map.bitsPerPixel[c])) / RATE_MAP_WHITE);
    image.data.set([grey, grey, grey, 255], c * 4);
  }
  return image;
}

async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseCommandLine(argv);
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length === 0) throw new UsageError('缺少图片');
  if (positionals.length > 1) throw new UsageError(`只能给一张图片，收到 ${positionals.length} 个`);
  if (values.max === undefined) throw new UsageError('缺少 --max');
  const subsampling = values.subsampling ?? '420';
  if (subsampling !== '420' && subsampling !== '444') {
    throw new UsageError('--subsampling: 只能是 420 或 444');
  }
  const input = positionals[0];
  const budgetBytes = parseSize(values.max);
  const size = parseOutputSize(values.size ?? 'auto');
  const output = values.out ?? `${input}.out.jpg`;
  for (const path of [output, values.report, values.preview, values.ratemap])
    if (path) checkWritable(path);

  let started = performance.now();
  const fileBytes = readInput(input);
  const loaded = await loadImage(fileBytes, nodeDecoders);
  if (!loaded.ok) {
    console.error(`wayb: ${input}: ${describe(loaded)}`);
    return 1;
  }
  const source = loaded.image;
  const loadMs = performance.now() - started;
  const notes = [
    loaded.orientation !== 1 ? `已按 EXIF 方向 ${loaded.orientation} 转正` : '',
    loaded.hadAlpha ? '透明处已铺白底' : '',
  ].filter(Boolean);
  console.log(
    `输入  ${input}  ${loaded.format.toUpperCase()} ${source.width}×${source.height}  ${count(fileBytes.length)} 字节${notes.map((n) => `  ${n}`).join('')}`,
  );

  let doc = values.edits ? readEdits(values.edits) : EMPTY_DOC;
  if (values.mask) {
    if (doc.regions.some((r) => r.id === MASK_REGION))
      throw new Failure(
        `${values.edits}: 编辑记录里已有 id 为 ${MASK_REGION} 的区域，不能再给 --mask`,
      );
    doc = { regions: [await readMask(values.mask), ...doc.regions] };
  }

  started = performance.now();
  const opened = openSession(source, {
    budgetBytes,
    size,
    subsampling,
  });
  if (!opened.ok) {
    if (opened.reason === 'invalid-budget') throw new UsageError('--max: 上限要大于 0');
    if (opened.reason === 'invalid-size')
      throw new UsageError(`--size: 宽高要在 1 到 ${MAX_SIDE} 之间，总像素不超过 1600 万`);
    console.error(
      `wayb: 装不下：${opened.width}×${opened.height} 最少要 ${count(opened.minBytes)} 字节，上限 ${count(budgetBytes)}`,
    );
    return 1;
  }
  const { session } = opened;
  const openMs = performance.now() - started;
  started = performance.now();
  const result = doc.regions.length === 0 ? opened.first : finish(session.exportSteps(doc)).result;
  const encodeMs = performance.now() - started;
  if (!result.ok) {
    console.error(
      `wayb: 装不下：这样编辑后 ${session.width}×${session.height} 最少要 ${count(result.minBytes)} 字节，上限 ${count(budgetBytes)}`,
    );
    for (const tile of result.costliest) {
      console.error(
        `      最贵的一块：(${Math.round(tile.x0)}, ${Math.round(tile.y0)}) 起 ${Math.round(tile.x1 - tile.x0)}×${Math.round(tile.y1 - tile.y0)}，约 ${count(tile.bytes)} 字节`,
      );
    }
    return 1;
  }
  writeOutput(output, result.bytes);

  const shrunk = session.width !== source.width || session.height !== source.height;
  const edited = session.edited();
  const shown = session.preview();
  const editedLuma = toLuma(edited);
  const shownLuma = toLuma(shown);
  const shift = colourShift(edited, shown);
  const quality = {
    psnrY: psnr(editedLuma, shownLuma),
    psnrRgb: psnrRgb(edited, shown),
    ssim: ssim(editedLuma, shownLuma, session.width, session.height),
    blockiness: blockiness(shownLuma, session.width, session.height),
    colourShiftMean: shift.mean,
    colourShiftP95: shift.p95,
  };
  const unused = budgetBytes - result.bytes.length;
  console.log(
    `输出  ${output}  ${session.width}×${session.height}${scaleNote(session, source)}  ${count(result.bytes.length)} 字节  上限 ${count(budgetBytes)}  剩余 ${count(unused)}`,
  );
  console.log(
    `画质  PSNR-Y ${number(quality.psnrY, 2)} dB  SSIM ${number(quality.ssim, 4)}  块效应 ${number(quality.blockiness, 2)}  色块色差 ${number(quality.colourShiftMean, 2)}`,
  );
  if (result.saturated) {
    console.log(
      result.tableScale === DEFAULT_TUNING.scales.at(-1) || quality.psnrY === Infinity
        ? '说明  上限用不完：这个尺寸下已是最高画质'
        : '说明  上限没用满：剩下的字节换不来更好的画质',
    );
  }
  if (result.strained) {
    const last = sizeLadder(source).at(-1);
    const smallest =
      size === 'auto' && last?.width === session.width && last.height === session.height;
    console.log(
      smallest
        ? '说明  上限对这个尺寸偏紧，已是自动尺寸的最小一档'
        : '说明  上限对这个尺寸偏紧，缩小尺寸会更好看',
    );
  }
  if (result.weightEffect < 1) {
    console.log(
      result.weightEffect === 0
        ? '说明  其余部分已到块效应上限，主体的权重没有生效（weightEffect 0）'
        : `说明  其余部分已到块效应上限，主体的权重只生效了一部分（weightEffect ${result.weightEffect}）`,
    );
  }
  if (result.noRoom) console.log('说明  这个上限下主体没有余量');
  const table = session.regionTable();
  const total = session.width * session.height;
  for (const row of table.rows) {
    if (row.id === null && table.rows.length === 1) break;
    const region = doc.regions.find((r) => r.id === row.id);
    console.log(
      `区域  ${row.id ?? '-'}  ${region ? treatmentName(region) : '未标记'}  面积 ${number((100 * row.pixels) / total, 1)}%  ${number(row.bitsPerPixel, 2)} bit/像素  ${count(row.bytes)} 字节`,
    );
  }
  const report = {
    input: {
      file: input,
      format: loaded.format,
      bytes: fileBytes.length,
      width: source.width,
      height: source.height,
      orientation: loaded.orientation,
      hadAlpha: loaded.hadAlpha,
    },
    limitBytes: budgetBytes,
    output: {
      file: output,
      bytes: result.bytes.length,
      unusedBytes: unused,
      width: session.width,
      height: session.height,
      shrunk,
      subsampling,
      tableScale: result.tableScale,
      saturated: result.saturated,
      strained: result.strained,
      yielded: result.yielded,
      weightEffect: result.weightEffect,
      noRoom: result.noRoom,
      encodes: result.encodes,
      headerBytes: table.headerBytes,
    },
    regions: table.rows.map((row) => ({ ...row, psnr: finite(row.psnr) })),
    // Against the image at output size with the edits applied: what the encoder was asked for.
    quality,
    milliseconds: { load: loadMs, open: openMs, encode: encodeMs },
  };
  // The JPEG is written; a later failure must not hide that.
  try {
    if (values.preview) writeOutput(values.preview, encodePng(shown));
    if (values.ratemap) writeOutput(values.ratemap, encodePng(rateImage(session.rateMap())));
    if (values.report) writeOutput(values.report, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    if (error instanceof Failure) throw new Failure(`${error.message}；JPEG 已写到 ${output}`);
    throw error;
  }
  return 0;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`wayb: ${error.message}\n${USAGE}`);
    process.exitCode = 2;
  } else if (error instanceof Failure) {
    console.error(`wayb: ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
