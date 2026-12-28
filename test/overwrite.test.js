'use strict';
// 运行：node --test test/overwrite.test.js（Node 18+，无需安装依赖）
// 用内存里的“磁盘”模拟文件句柄，检查写回时有没有写错文件。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = 'file:///C:/accountA/2026-12/hw.pdf';
const HERE = 'C:/accountA/2026-12/hw.pdf';
const bytes = (s) => new Uint8Array(Buffer.from(s));

function setup(files) {
  const disk = new Map(Object.entries(files));
  const store = new Map();
  const els = {};
  const fileHandle = (p) => ({
    kind: 'file', name: p.split('/').pop(), path: p,
    queryPermission: async () => 'granted',
    getFile: async () => ({ arrayBuffer: async () => bytes(disk.get(p) || '').buffer }),
    createWritable: async () => { let d = ''; return { write: async (x) => { d = Buffer.from(x).toString(); }, close: async () => { disk.set(p, d); } }; },
  });
  const dirHandle = (p) => ({
    kind: 'directory', name: p.split('/').pop(),
    queryPermission: async () => 'granted',
    getDirectoryHandle: async (n) => dirHandle(p + '/' + n),
    getFileHandle: async (n) => { if (!disk.has(p + '/' + n)) throw new Error('NotFound'); return fileHandle(p + '/' + n); },
  });
  const ctx = {
    console, URL, URLSearchParams, setTimeout, Uint8Array, addEventListener() {},
    document: { getElementById: (id) => (els[id] = els[id] || { textContent: '', checked: false }) },
    fetch: async (u) => ({ ok: true, arrayBuffer: async () => bytes(disk.get(decodeURIComponent(new URL(u).pathname).slice(1))).buffer }),
    PdfRepair: { repair: async (b) => ({ fixed: true, bytes: bytes('FIXED ' + Buffer.from(b)), actions: [] }) },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../repair.js'), 'utf8'), ctx);
  ctx.idbGet = async (k) => store.get(k);
  ctx.idbSet = async (k, v) => { store.set(k, v); };
  const pick = (p) => { ctx.picks = 0; ctx.showSaveFilePicker = async () => { ctx.picks++; return fileHandle(p); }; };
  pick(HERE);
  vm.runInContext(`state.src = ${JSON.stringify(SRC)}; state.isFileUrl = true; state.name = 'hw.pdf';`, ctx);
  ctx.__b = bytes(files[HERE]);
  vm.runInContext('state.bytes = __b;', ctx);
  return { ctx, disk, store, pick, dirHandle, status: () => els.status.textContent };
}

test('授权了别处的同名文件夹时，不覆盖里面的同名文件', async () => {
  const other = 'C:/accountB/2026-12/hw.pdf';
  const t = setup({ [HERE]: 'mine', [other]: 'someone else' });
  t.store.set('dirs', [t.dirHandle('C:/accountB/2026-12')]);
  await t.ctx.onRepairClick();
  assert.strictEqual(t.disk.get(other), 'someone else');
  assert.strictEqual(t.disk.get(HERE), 'FIXED mine');
  assert.strictEqual(t.ctx.picks, 1, '应退回到保存框');
});

test('授权了正确的文件夹时直接覆盖，不弹框，可重复点击', async () => {
  const t = setup({ [HERE]: 'mine' });
  t.store.set('dirs', [t.dirHandle('C:/accountA/2026-12')]);
  await t.ctx.onRepairClick();
  await t.ctx.onRepairClick();
  assert.strictEqual(t.disk.get(HERE), 'FIXED mine');
  assert.strictEqual(t.ctx.picks, 0);
  assert.match(t.status(), /原文件已更新/);
});

test('另存为副本之后，“修复原文件”仍然修复原文件', async () => {
  const t = setup({ [HERE]: 'mine' });
  t.pick('C:/elsewhere/copy.pdf');
  await t.ctx.onSaveAsClick();
  assert.strictEqual(t.disk.get('C:/elsewhere/copy.pdf'), 'FIXED mine');
  t.pick(HERE);
  await t.ctx.onRepairClick();
  assert.strictEqual(t.disk.get(HERE), 'FIXED mine');
});

test('在保存框里选了别的文件时，不谎报原文件已更新，也不记住它', async () => {
  const t = setup({ [HERE]: 'mine' });
  t.pick('C:/elsewhere/hw.pdf');
  await t.ctx.onRepairClick();
  assert.strictEqual(t.disk.get(HERE), 'mine');
  assert.doesNotMatch(t.status(), /原文件已更新/);
  assert.strictEqual(t.store.has('file:' + SRC), false);
});
