'use strict';
// 运行：node --test test/repair-core.test.js（Node 18+，无需安装依赖）
// 字体和 PDF 都在测试里现场合成，不附带任何字体文件。
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
require('../repair-core.js');
const { analyze, repair } = globalThis.PdfRepair;

const u16 = (...v) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeUInt16BE(x & 0xFFFF, i * 2)); return b; };
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; };

function nameTable(full) {
  const s = Buffer.from(full, 'utf16le').swap16();
  return Buffer.concat([u16(0, 1, 18, 3, 1, 0x409, 4, s.length, 0), s]);
}
function cmapTable(map) { // [[unicode, gid], ...]，格式 12
  const groups = map.map(([u, g]) => u32(u, u, g));
  return Buffer.concat([u16(0, 1, 3, 10), u32(12), u16(12, 0), u32(16 + 12 * map.length, 0, map.length), ...groups]);
}
// 每个 face 用一张内容不同的 glyf 表来区分
function makeTTC(faces) {
  const dirSize = 12 + 16 * 4;
  let off = 12 + 4 * faces.length;
  const starts = faces.map((_, i) => off + dirSize * i);
  off += dirSize * faces.length;
  const dirs = [];
  const datas = [];
  for (const f of faces) {
    const tables = { cmap: cmapTable(f.cmap), glyf: Buffer.from(f.glyf.padEnd(8)), head: Buffer.alloc(56), name: nameTable(f.name) };
    const recs = [u32(0x00010000), u16(4, 64, 2, 0)];
    for (const [tag, data] of Object.entries(tables)) {
      recs.push(Buffer.from(tag), u32(0, off, data.length));
      const padded = Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4)]);
      datas.push(padded);
      off += padded.length;
    }
    dirs.push(Buffer.concat(recs));
  }
  return Buffer.concat([Buffer.from('ttcf'), u32(0x00010000, faces.length, ...starts), ...dirs, ...datas]);
}

const stream = (data, extra = '') => {
  const z = zlib.deflateSync(data);
  return Buffer.concat([Buffer.from(`<< ${extra} /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, Buffer.from('\nendstream')]);
};
const bfchar = (pairs) => `${pairs.length} beginbfchar\n${pairs.map(([g, d]) => `<${g}> <${d}>`).join('\n')}\nendbfchar\n`;

// fonts: [{ base, toUnicode }]，全部共用 6 号对象里的 TTC
function makePdf(ttc, fonts, trailerExtra = '') {
  const objs = { 1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [] /Count 0 >>', 5: '<< /Title (Homework) >>', 6: stream(ttc) };
  fonts.forEach((f, i) => {
    const n = 10 + 4 * i;
    objs[n] = `<< /Type /Font /Subtype /Type0 /BaseFont /${f.base} /Encoding /Identity-H /DescendantFonts [${n + 1} 0 R] /ToUnicode ${n + 3} 0 R >>`;
    objs[n + 1] = `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${f.base} /CIDToGIDMap /Identity /FontDescriptor ${n + 2} 0 R >>`;
    objs[n + 2] = `<< /Type /FontDescriptor /FontName /${f.base} /FontFile2 6 0 R >>`;
    objs[n + 3] = stream(Buffer.from(f.toUnicode));
  });
  const parts = [Buffer.from('%PDF-1.7\n')];
  for (const [n, o] of Object.entries(objs)) parts.push(Buffer.from(`${n} 0 obj\n`), Buffer.from(o), Buffer.from('\nendobj\n'));
  parts.push(Buffer.from(`trailer\n<< /Size 40 /Root 1 0 R /Info 5 0 R ${trailerExtra} >>\nstartxref\n0\n%%EOF\n`, 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

// 按最后一个交叉引用表读对象，等于阅读器看到的内容
function readUpdated(bytes) {
  const buf = Buffer.from(bytes);
  const s = buf.toString('latin1');
  const xref = +/startxref\s+(\d+)\s+%%EOF\s*$/.exec(s)[1];
  const body = s.slice(xref, s.indexOf('trailer', xref));
  const objs = new Map();
  for (const sec of body.matchAll(/(\d+) (\d+)\n((?:\d{10} \d{5} n\r\n)+)/g)) {
    sec[3].trim().split('\r\n').forEach((line, i) => {
      const num = +sec[1] + i;
      const off = +line.slice(0, 10);
      assert.ok(!objs.has(num), `对象 ${num} 在交叉引用表里重复`);
      assert.ok(s.startsWith(`${num} 0 obj`, off), `对象 ${num} 的偏移不对`);
      const at = s.indexOf('stream\n', off);
      const end = s.indexOf('endobj', off);
      const text = s.slice(off, end);
      const len = /\/Length (\d+)/.exec(text);
      objs.set(num, len ? zlib.inflateSync(buf.subarray(at + 7, at + 7 + +len[1])).toString('latin1') : text);
    });
  }
  return { objs, trailer: s.slice(s.indexOf('trailer', xref)) };
}

const TTC = makeTTC([
  { name: 'Demo', glyf: 'TEXTFACE', cmap: [[0x48, 1]] },
  { name: 'Demo Math', glyf: 'MATHFACE', cmap: [[0x2F00, 5], [0x4E00, 5], [0x1D482, 3], [0x1D483, 4]] },
]);
const math = (toUnicode) => ({ base: 'ABCDEF+DemoMath', toUnicode });
const text = { base: 'ABCDEF+Demo', toUnicode: bfchar([['0001', '0048']]) };
const BROKEN = bfchar([['0003', 'D835'], ['0004', '0000']]);

test('提取匹配的 face，并补全被拆开的代理对', async () => {
  const pdf = makePdf(TTC, [math(BROKEN)]);
  const a = await analyze(pdf);
  assert.deepStrictEqual([a.problems[0].toUnicode.bad, a.problems[0].toUnicode.zero], [1, 1]);
  const { bytes } = await repair(pdf);
  const { objs } = readUpdated(bytes);
  assert.ok(objs.get(6).includes('MATHFACE') && !objs.get(6).includes('TEXTFACE'));
  assert.match(objs.get(13), /<0003> <D835DC82>/);
  assert.match(objs.get(13), /<0004> <D835DC83>/);
  assert.strictEqual((await analyze(bytes)).fixable, false, '修复后再次检测应无问题');
});

test('保留原 ToUnicode 中合法的条目', async () => {
  // 0x20 是没有码位的伸缩括号；字形 5 同时对应部首 U+2F00 和汉字 U+4E00
  const range = '2 beginbfrange\n<0030> <0032> <0061>\n<0040> <0041> [<0028> <0029>]\nendbfrange\n';
  const pdf = makePdf(TTC, [math(BROKEN + bfchar([['0020', '005B'], ['0005', '4E00']]) + range)]);
  const { objs } = readUpdated((await repair(pdf)).bytes);
  const cmap = objs.get(13);
  for (const line of ['<0020> <005B>', '<0005> <4E00>', '<0032> <0063>', '<0041> <0029>', '<0003> <D835DC82>']) {
    assert.ok(cmap.includes(line), `缺少 ${line}`);
  }
});

for (const [label, fonts] of [['正文在前', [text, math(BROKEN)]], ['数学在前', [math(BROKEN), text]]]) {
  test(`两个字体共用一份 TTC 时各得其所（${label}）`, async () => {
    const { bytes } = await repair(makePdf(TTC, fonts));
    const { objs } = readUpdated(bytes);
    fonts.forEach((f, i) => {
      const desc = objs.get(12 + 4 * i);
      const ff = desc ? +/\/FontFile2 (\d+) 0 R/.exec(desc)[1] : 6;
      assert.ok(objs.get(ff).includes(f === text ? 'TEXTFACE' : 'MATHFACE'), `${f.base} 指向了错误的字体`);
    });
    assert.strictEqual((await analyze(bytes)).fixable, false);
  });
}

test('两个字体用同一个 face 时只嵌入一份', async () => {
  const { objs } = readUpdated((await repair(makePdf(TTC, [math(BROKEN), math(BROKEN)]))).bytes);
  assert.strictEqual([...objs.values()].filter((o) => o.includes('MATHFACE')).length, 1);
});

for (const id of ['[<00AA> <00BB>]', '[(a\\)\xE9) (b)]']) {
  test(`trailer 保留 /Info 与 /ID ${JSON.stringify(id)}`, async () => {
    const { trailer } = readUpdated((await repair(makePdf(TTC, [math(BROKEN)], `/ID ${id}`))).bytes);
    assert.match(trailer, /\/Info 5 0 R/);
    assert.ok(trailer.includes(`/ID ${id}`));
  });
}
