import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeJpeg, decodePng, encodePng } from '../src/cli/decode.ts';
import { createImage } from '../src/image.ts';
import { psnr, toLuma } from '../src/metrics.ts';
import { background, box, brush, cover, flatJpeg, syntheticPhoto } from './helpers.ts';

const main = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
let dir = '';
const at = (name: string) => join(dir, name);
const run = (...args: string[]) => {
  const done = spawnSync(process.execPath, [main, ...args], { encoding: 'utf8' });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
};

const photo = syntheticPhoto(320, 240, 61);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'wayb-'));
  writeFileSync(at('photo.png'), encodePng(photo));
  writeFileSync(at('photo.jpg'), encodePng(photo)); // a PNG under the wrong name
  writeFileSync(at('notes.png'), 'this is not a picture');
  writeFileSync(at('empty.png'), '');
  const map = createImage(32, 24);
  for (let y = 8; y < 16; y++) {
    for (let x = 10; x < 20; x++) map.data.set([255, 255, 255, 255], (y * 32 + x) * 4);
  }
  for (let p = 3; p < map.data.length; p += 4) map.data[p] = 255;
  writeFileSync(at('map.png'), encodePng(map));
  const doc = {
    regions: [
      background('ground', 'blur', brush([0, 200, 320, 200], 30, 0.3)),
      cover('a', box(10, 10, 60, 40), [255, 0, 0]),
    ],
  };
  writeFileSync(at('edits.json'), JSON.stringify(doc));
  writeFileSync(at('bad.json'), '{"regions": 3}');
  writeFileSync(at('bom.json'), `\ufeff${JSON.stringify(doc)}`);
  const history = {
    edits: [
      ...doc.regions.map((region) => ({ type: 'put-region', region })),
      { type: 'remove-region', id: 'a' },
    ],
    applied: 2, // the removal is undone
  };
  writeFileSync(at('history.json'), JSON.stringify(history));
  writeFileSync(at('cmyk.jpg'), flatJpeg(4));
  const png = encodePng(photo);
  png.fill(7, 60, 90);
  writeFileSync(at('damaged.png'), png);
  writeFileSync(at('half.png'), encodePng(photo).subarray(0, 3000));
  mkdirSync(at('folder'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('command line', () => {
  it('writes a file within the limit and a report', async () => {
    const done = run(
      at('photo.png'),
      '--max',
      '6KB',
      '--out',
      at('out.jpg'),
      '--report',
      at('out.json'),
      '--preview',
      at('out.png'),
    );
    expect(done.stderr).toBe('');
    expect(done.status).toBe(0);
    expect(done.stdout).toMatch(/^输入 .*PNG 320×240/);
    const bytes = readFileSync(at('out.jpg'));
    expect(bytes.length).toBeLessThanOrEqual(6000);
    const report = JSON.parse(readFileSync(at('out.json'), 'utf8'));
    expect(report.limitBytes).toBe(6000);
    expect(report.output.bytes).toBe(bytes.length);
    expect(report.output.unusedBytes).toBe(6000 - bytes.length);
    expect(report.input).toMatchObject({
      format: 'png',
      width: 320,
      height: 240,
      orientation: 1,
      hadAlpha: false,
    });
    // The preview is what a decoder shows for the file.
    const decoded = await decodeJpeg(bytes);
    const preview = decodePng(readFileSync(at('out.png')));
    expect([preview.width, preview.height]).toEqual([decoded.width, decoded.height]);
    expect(psnr(toLuma(decoded), toLuma(preview))).toBeGreaterThan(45);
  });

  it('goes by content, not by the file name', () => {
    const done = run(at('photo.jpg'), '--max', '6000', '--out', at('renamed.jpg'));
    expect(done.status).toBe(0);
    expect(done.stdout).toMatch(/PNG 320×240/);
  });

  it('takes a focus mask and an edit document', () => {
    const plain = run(
      at('photo.png'),
      '--max',
      '5KB',
      '--size',
      '320x240',
      '--out',
      at('a.jpg'),
      '--preview',
      at('a.png'),
    );
    const mapped = run(
      at('photo.png'),
      '--max',
      '5KB',
      '--size',
      '320x240',
      '--mask',
      at('map.png'),
      '--out',
      at('b.jpg'),
      '--preview',
      at('b.png'),
    );
    expect([plain.status, mapped.status]).toEqual([0, 0]);
    const mask = new Uint8Array(320 * 240);
    for (let y = 80; y < 160; y++) mask.fill(1, y * 320 + 100, y * 320 + 200);
    const source = toLuma(photo);
    const quality = (name: string) => psnr(source, toLuma(decodePng(readFileSync(at(name)))), mask);
    expect(quality('b.png')).toBeGreaterThan(quality('a.png') + 1.5);

    const edited = run(
      at('photo.png'),
      '--max',
      '5KB',
      '--edits',
      at('edits.json'),
      '--out',
      at('c.jpg'),
      '--preview',
      at('c.png'),
    );
    expect(edited.status).toBe(0);
    const shown = decodePng(readFileSync(at('c.png')));
    const scale = shown.width / 320;
    const p = (Math.round(30 * scale) * shown.width + Math.round(40 * scale)) * 4;
    expect(shown.data[p]).toBeGreaterThan(200);
    expect(shown.data[p + 1]).toBeLessThan(60);
  });

  it('says what is wrong and writes nothing when it cannot be done', () => {
    const tiny = run(at('photo.png'), '--max', '200', '--out', at('never.jpg'));
    expect(tiny.status).toBe(1);
    expect(tiny.stderr).toMatch(/^wayb: 装不下：\d+×\d+ 最少要 [\d,]+ 字节，上限 200\n$/);
    expect(() => readFileSync(at('never.jpg'))).toThrow();

    expect(run(at('notes.png'), '--max', '5KB')).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/不是图片/),
    });
    expect(run(at('empty.png'), '--max', '5KB')).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/空文件/),
    });
    expect(run(at('missing.png'), '--max', '5KB')).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/没有这个文件/),
    });
    expect(run(at('photo.png'), '--max', '5KB', '--edits', at('bad.json'))).toMatchObject({
      status: 1,
    });
  });

  it("names what it cannot read in one line, without the decoder's own words", () => {
    expect(run(at('cmyk.jpg'), '--max', '5KB')).toMatchObject({
      status: 1,
      stdout: '',
      stderr: `wayb: ${at('cmyk.jpg')}: 不支持 CMYK 的 JPEG\n`,
    });
    expect(run(at('damaged.png'), '--max', '5KB')).toMatchObject({
      status: 1,
      stdout: '',
      stderr: `wayb: ${at('damaged.png')}: PNG 数据损坏，无法解码\n`,
    });
  });

  it('reports unreadable inputs and unwritable outputs in one line, before encoding', () => {
    const cases: [string[], string][] = [
      [[at('folder')], `${at('folder')}: 是目录，不是文件`],
      [[at('photo.png'), '--mask', at('notes.png')], `${at('notes.png')}: 不是图片`],
      [[at('photo.png'), '--mask', at('empty.png')], `${at('empty.png')}: 空文件`],
      [[at('photo.png'), '--mask', at('half.png')], `${at('half.png')}: PNG 文件不完整`],
      [[at('photo.png'), '--mask', at('missing.png')], `${at('missing.png')}: 没有这个文件`],
      [[at('photo.png'), '--out', at('folder')], `${at('folder')}: 无法写入：这是一个目录`],
      [
        [at('photo.png'), '--out', at('no/such/x.jpg')],
        `${at('no/such/x.jpg')}: 无法写入：所在目录不存在`,
      ],
      [
        [at('photo.png'), '--out', at('d.jpg'), '--report', at('no/r.json')],
        `${at('no/r.json')}: 无法写入：所在目录不存在`,
      ],
    ];
    for (const [args, message] of cases) {
      const done = run(...args, '--max', '5KB');
      expect(done.stderr, args.join(' ')).toBe(`wayb: ${message}\n`);
      expect(done.status).toBe(1);
    }
    expect(existsSync(at('d.jpg'))).toBe(false);
  });

  it('reads a transparent part of the mask as outside it', () => {
    const clear = createImage(32, 24).data.fill(255);
    for (let p = 3; p < clear.length; p += 4) clear[p] = 0;
    writeFileSync(at('see-through.png'), encodePng({ width: 32, height: 24, data: clear }));
    const args = ['--max', '5KB', '--size', '320x240'];
    expect(run(at('photo.png'), ...args, '--out', at('e.jpg')).status).toBe(0);
    const weighted = ['--mask', at('see-through.png'), '--out', at('f.jpg')];
    expect(run(at('photo.png'), ...args, ...weighted).status).toBe(0);
    expect(readFileSync(at('f.jpg'))).toEqual(readFileSync(at('e.jpg')));
  });

  it('reads an edit document with a byte order mark, and a saved history', () => {
    const args = [at('photo.png'), '--max', '5KB', '--size', '320x240'];
    expect(run(...args, '--edits', at('edits.json'), '--out', at('g1.jpg')).status).toBe(0);
    expect(run(...args, '--edits', at('bom.json'), '--out', at('g2.jpg')).status).toBe(0);
    expect(run(...args, '--edits', at('history.json'), '--out', at('g3.jpg')).status).toBe(0);
    expect(readFileSync(at('g2.jpg'))).toEqual(readFileSync(at('g1.jpg')));
    expect(readFileSync(at('g3.jpg'))).toEqual(readFileSync(at('g1.jpg')));
  });

  it('says what is wrong with an edit document in one line', () => {
    const cases: [string, string][] = [
      ['{"regions": [}', '不是有效的 JSON'],
      ['{"regions": 3}', '编辑记录有误：要有 regions 数组，或 edits 和 applied'],
      [
        '{"regions": [{"id": "a", "treatment": {"kind": "focus", "strength": 1}, "parts": [{"mode": "add", "shape": {"type": "brush", "points": [1, 2], "radius": 0, "softness": 0}}]}]}',
        '编辑记录有误：brush 的 radius 要大于 0',
      ],
      [
        '{"regions": [{"id": "a", "treatment": {"kind": "background", "method": "sharpen", "strength": 1}, "parts": []}]}',
        '编辑记录有误：background 的 method 只能是 blur、smooth、coarse 或 mosaic',
      ],
      ['{"edits": [], "applied": 3}', '编辑记录有误：applied 超出了 edits 的条数'],
    ];
    for (const [text, message] of cases) {
      writeFileSync(at('wrong.json'), text);
      const done = run(at('photo.png'), '--max', '5KB', '--edits', at('wrong.json'));
      expect(done).toMatchObject({ status: 1, stderr: `wayb: ${at('wrong.json')}: ${message}\n` });
    }
  });

  it('says the JPEG is there when the report cannot be written', () => {
    if (process.getuid?.() === 0) return; // root writes to read-only files
    writeFileSync(at('locked.json'), '');
    chmodSync(at('locked.json'), 0o444);
    const done = run(
      at('photo.png'),
      '--max',
      '5KB',
      '--out',
      at('h.jpg'),
      '--report',
      at('locked.json'),
    );
    chmodSync(at('locked.json'), 0o644);
    expect(done.status).toBe(1);
    expect(done.stderr).toBe(
      `wayb: ${at('locked.json')}: 无法写入：没有写入权限；JPEG 已写到 ${at('h.jpg')}\n`,
    );
    expect(readFileSync(at('h.jpg')).length).toBeLessThanOrEqual(5000);
  });

  it('takes sizes the way people write them, and says how the output compares', () => {
    for (const max of ['5000', '5KB', '5K', '5 kb', '5,000', '.005MB']) {
      const done = run(at('photo.png'), '--max', max, '--size', 'AUTO', '--out', at('i.jpg'));
      expect(done.stdout, max).toMatch(/上限 5,000 /);
    }
    const larger = run(at('photo.png'), '--max', '40KB', '--size', '640x480', '--out', at('j.jpg'));
    expect(larger.stdout).toMatch(/640×480（放大到 200%）/);
    const squeezed = run(
      at('photo.png'),
      '--max',
      '40KB',
      '--size',
      '320x120',
      '--out',
      at('k.jpg'),
    );
    expect(squeezed.stdout).toMatch(/320×120（原图 320×240）/);
  });

  it('calls a picture it reproduces exactly as good as it gets', () => {
    const flat = createImage(320, 240);
    flat.data.fill(255);
    writeFileSync(at('flat.png'), encodePng(flat));
    const done = run(at('flat.png'), '--max', '100KB', '--out', at('n.jpg'));
    expect(done.stdout).toMatch(/PSNR-Y ∞ dB/);
    expect(done.stdout).toMatch(/^说明 {2}上限用不完：这个尺寸下已是最高画质$/m);
  });

  it('names its limits on picture size in Chinese units', () => {
    const header = Uint8Array.from(encodePng(createImage(1, 1)));
    new DataView(header.buffer).setUint32(16, 30000);
    new DataView(header.buffer).setUint32(20, 30000);
    writeFileSync(at('huge.png'), header);
    const done = run(at('huge.png'), '--max', '100KB', '--out', at('o.jpg'));
    expect(done.status).toBe(1);
    expect(done.stderr).toBe(
      `wayb: ${at('huge.png')}: 图太大：30000×30000，上限 6400万像素、单边 65500\n`,
    );
  });

  it('suggests a smaller size only when there is one to choose', () => {
    // 320 * 2^(-7/4) is under 96: the smallest automatic size is 113x85.
    const tight = run(at('photo.png'), '--max', '600', '--out', at('l.jpg'));
    expect(tight.stdout).toMatch(/^输出 .* 113×85（缩小到 35%）/m);
    expect(tight.stdout).toMatch(/^说明 {2}上限对这个尺寸偏紧，已是自动尺寸的最小一档$/m);
    expect(tight.stdout).not.toMatch(/缩小尺寸会更好看/);
    const fixed = run(at('photo.png'), '--max', '600', '--size', '113x85', '--out', at('m.jpg'));
    expect(fixed.stdout).toMatch(/^说明 {2}上限对这个尺寸偏紧，缩小尺寸会更好看$/m);
  });

  it('exits with 2 on bad usage, in its own words', () => {
    const cases: [string[], string][] = [
      [[], '缺少图片'],
      [[at('photo.png')], '缺少 --max'],
      [[at('photo.png'), '--max', 'lots'], '--max: 无效的大小 "lots"'],
      [[at('photo.png'), '--max', '-5'], '--max: 无效的大小 "-5"'],
      [[at('photo.png'), '--max'], '--max 缺少值'],
      [[at('photo.png'), '--max', '5KB', '--max', '6KB'], '--max 给了不止一次'],
      [[at('photo.png'), '--max', '5KB', '--quality', '9'], '不认识的选项 --quality'],
      [
        [at('photo.png'), '--max', '5KB', '--size', '65501x1'],
        '--size: 宽高要在 1 到 65500 之间，总像素不超过 1600 万',
      ],
    ];
    for (const [args, message] of cases) {
      const done = run(...args);
      expect(done.status, args.join(' ')).toBe(2);
      expect(done.stderr.split('\n')[0]).toBe(`wayb: ${message}`);
    }
  });

  it('exits with 2 on bad usage', () => {
    for (const args of [
      [],
      [at('photo.png')],
      [at('photo.png'), '--max', 'lots'],
      [at('photo.png'), '--max', '0'],
      [at('photo.png'), '--max', '5KB', '--size', 'big'],
      [at('photo.png'), '--max', '5KB', '--size', '0x10'],
      [at('photo.png'), '--max', '5KB', '--subsampling', '422'],
      [at('photo.png'), '--max', '5KB', '--nope'],
    ]) {
      const done = run(...args);
      expect(done.status, args.join(' ')).toBe(2);
      expect(done.stderr).toMatch(/^wayb: .+\n用法: /);
    }
  });
});
