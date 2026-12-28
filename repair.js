'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  src: null, tabId: null, name: '', isFileUrl: false,
  bytes: null, analysis: null, repaired: null,
};

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function displaySrc() {
  try { return decodeURIComponent(state.src || ''); } catch (e) { return state.src || ''; }
}
function log(msg) {
  $('log').textContent += msg + '\n';
  $('log').scrollTop = $('log').scrollHeight;
}
function setStatus(msg, kind) {
  const el = $('status');
  el.textContent = msg;
  el.className = kind || 'info';
}
function fmtSize(n) {
  if (n > 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if (n > 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}
function setBusy(busy) {
  for (const id of ['btnRepair', 'btnDownload', 'btnSaveAs', 'btnPickDir', 'btnScanDir']) $(id).disabled = busy;
}

// ---------------- IndexedDB（存放已授权的文件/文件夹句柄） ----------------
function idbOpen() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('pdf-repair', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('kv');
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((res, rej) => {
      const rq = db.transaction('kv').objectStore('kv').get(key);
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  } catch (e) { return null; }
}
async function idbSet(key, val) {
  try {
    const db = await idbOpen();
    await new Promise((res, rej) => {
      const rq = db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
      rq.onsuccess = () => res();
      rq.onerror = () => rej(rq.error);
    });
  } catch (e) { /* ignore */ }
}

// ---------------- 初始化 ----------------
window.addEventListener('DOMContentLoaded', init);

async function init() {
  $('btnRepair').addEventListener('click', onRepairClick);
  $('btnDownload').addEventListener('click', onDownloadClick);
  $('btnSaveAs').addEventListener('click', onSaveAsClick);
  $('btnPickDir').addEventListener('click', onPickDirClick);
  $('btnScanDir').addEventListener('click', onScanDirClick);
  $('fileInput').addEventListener('change', onFilePicked);

  const params = new URLSearchParams(location.search);
  state.src = params.get('src');
  state.tabId = params.get('tabId') != null ? Number(params.get('tabId')) : null;

  if (!state.src) {
    $('src').textContent = '当前标签页没有可用的 PDF 地址。请先打开 PDF 再点击扩展图标，或在下方手动选择本地 PDF 文件。';
    setStatus('等待选择文件…', 'info');
    return;
  }

  let pathname = '';
  try {
    const u = new URL(state.src);
    pathname = decodeURIComponent(u.pathname);
    state.isFileUrl = u.protocol === 'file:';
  } catch (e) { /* ignore */ }
  if (!/\.pdf$/i.test(pathname)) {
    $('src').textContent = '当前标签页不是 PDF：' + displaySrc();
    setStatus('请先切到乱码的 PDF 页面再点击扩展图标；或在下方手动选择本地 PDF 文件。', 'info');
    return;
  }
  state.name = pathname.split('/').pop() || 'document.pdf';
  $('src').textContent = (state.isFileUrl ? '本地文件：' : '网页：') + displaySrc();
  await loadFromUrl();
}

async function loadFromUrl() {
  setStatus('正在读取 PDF 数据…', 'info');
  try {
    if (state.isFileUrl) {
      const allowed = await new Promise((r) => chrome.extension.isAllowedFileSchemeAccess((v) => r(v)));
      if (!allowed) {
        $('src').innerHTML = '本地文件：' + esc(displaySrc()) +
          ' <button id="btnRecheck" style="margin-left:6px">已开启权限，重新检测</button>';
        $('btnRecheck').addEventListener('click', loadFromUrl);
        setStatus('还没有“允许访问文件网址”权限：请打开 edge://extensions → 本扩展 → 详细信息 → 打开“允许访问文件网址”，然后点“已开启权限，重新检测”。', 'warn');
        return;
      }
    }
    const res = await fetch(state.src, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ab = await res.arrayBuffer();
    state.bytes = new Uint8Array(ab);
    state.repaired = null;
    log('已读取 ' + state.name + '（' + fmtSize(state.bytes.length) + '）');
    await runAnalyze();
  } catch (e) {
    setStatus('读取 PDF 失败：' + (e && e.message || e), 'err');
    log('读取失败: ' + (e && e.stack || e));
  }
}

// ---------------- 诊断 ----------------
async function runAnalyze() {
  setStatus('正在诊断…', 'info');
  $('diag').hidden = true;
  $('actions').hidden = true;
  try {
    const a = await PdfRepair.analyze(state.bytes);
    state.analysis = a;
    renderAnalysis(a);
    if (!a.fixable) {
      setStatus('没有发现 WPS 的 TTC 字体嵌入问题。', 'ok');
      return;
    }
    setStatus('检测到 WPS 字体嵌入问题，可以一键修复。', 'warn');
    $('actions').hidden = false;
    const canOverwrite = state.isFileUrl;
    $('btnRepair').hidden = !canOverwrite;
    $('btnPickDir').hidden = !canOverwrite;
    $('btnDownload').hidden = false;
    $('btnSaveAs').hidden = false;
    if (state.isFileUrl && state.tabId != null) {
      $('btnRepair').textContent = '修复原文件并刷新 PDF 标签页';
      $('actionHint').textContent = '点击后会直接覆盖原 PDF 并刷新标签页。首次对某位置的文件会弹一次保存框（路径已预填原文件名，浏览器会记住上次目录；也可先授权所在文件夹，之后不再弹框）。';
    } else if (state.isFileUrl) {
      $('btnRepair').textContent = '修复并覆盖原文件…';
      $('actionHint').textContent = '在保存框中选择原文件即可覆盖（路径已预填原文件名，且会记住上次目录）。';
    } else {
      $('actionHint').textContent = '手动选择的/网页的 PDF 无法自动定位原路径：可“另存为…”（默认与源文件同名，勾选复选框则加“_修复版”后缀）并选原文件覆盖，或下载到“下载”文件夹。';
    }
  } catch (e) {
    setStatus('诊断出错：' + (e && e.message || e), 'err');
    log(e && e.stack || String(e));
  }
}

function renderAnalysis(a) {
  const box = $('diag');
  let html = '';
  for (const p of a.problems) {
    html += '<div class="problem"><div class="p-title">字体 <code>' + esc(p.baseFont) + '</code>：FontFile2 内嵌了不合规的 TTC 字体集合</div><ul>';
    html += '<li>集合内包含 ' + p.faces.length + ' 个字体：<code>' + p.faces.map(esc).join('</code>、<code>') + '</code>（Edge/PDFium 无法加载 TTC → 回退系统字体）</li>';
    if (p.toUnicode) {
      if (p.toUnicode.broken) {
        html += '<li>ToUnicode 映射损坏：孤立代理项 ' + p.toUnicode.bad + ' 处、映射到 <code>&lt;0000&gt;</code> ' + p.toUnicode.zero +
          ' 处（共 ' + p.toUnicode.total + ' 条）→ 回退字体后显示为方框</li>';
      } else {
        html += '<li>ToUnicode 映射检查：' + p.toUnicode.total + ' 条，无异常</li>';
      }
    }
    html += '</ul></div>';
  }
  box.innerHTML = html;
  box.hidden = a.problems.length === 0;
}

// ---------------- 修复与写回 ----------------
async function doRepair() {
  if (!state.bytes) throw new Error('尚未读取 PDF');
  if (state.repaired) return state.repaired;
  setStatus('正在修复（提取单一字体 + 重建 ToUnicode + 写回）…', 'info');
  const r = await PdfRepair.repair(state.bytes);
  if (!r.fixed) throw new Error('没有可修复的内容');
  state.repaired = r;
  r.actions.forEach(log);
  return r;
}

async function ensurePerm(handle) {
  try {
    let p = await handle.queryPermission({ mode: 'readwrite' });
    if (p === 'granted') return true;
    p = await handle.requestPermission({ mode: 'readwrite' });
    return p === 'granted';
  } catch (e) { return false; }
}

async function writeViaHandle(handle, data) {
  const w = await handle.createWritable();
  await w.write(data);
  await w.close();
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function handleBytes(handle) {
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

// 写回后重新读一次原地址，确认改到的确实是标签页里那个文件
async function srcHasBytes(srcUrl, data) {
  try {
    const res = await fetch(srcUrl, { cache: 'no-store' });
    return sameBytes(new Uint8Array(await res.arrayBuffer()), data);
  } catch (e) { return false; }
}

// 不经用户确认的覆盖：目标现有内容必须就是当前 PDF（或已经是修复结果），否则不写。
// 目录句柄只有名字、没有完整路径，只靠名字会找到别处同名文件夹里的同名文件。
async function overwriteIfSame(handle, srcUrl, original, data) {
  const current = await handleBytes(handle);
  if (!sameBytes(current, original) && !sameBytes(current, data)) {
    log('跳过同名文件 ' + handle.name + '：内容与当前 PDF 不一致');
    return false;
  }
  await writeViaHandle(handle, data);
  return srcHasBytes(srcUrl, data);
}

async function getDirs() {
  const arr = await idbGet('dirs');
  if (Array.isArray(arr)) return arr;
  const old = await idbGet('dir');
  return old ? [old] : [];
}

function normDirName(s) { return String(s || '').replace(/[\\/]+$/, ''); }

// 依据 file:// 路径片段，在已授权目录句柄下定位同名文件；支持子目录与磁盘根（如 C:\）
async function resolveUnderDir(dir, segs, fileName) {
  const dn = normDirName(dir.name);
  const candidates = [];
  for (let i = segs.length - 2; i >= 0; i--) {
    if (dn && normDirName(segs[i]) === dn) candidates.push(i);
  }
  if (!candidates.length && (dn === '' || /^[A-Za-z]:$/.test(dn))) {
    // 磁盘根目录：handle.name 可能是空串、"C:" 或 "C:\"
    if (dn === '' || dn.toUpperCase() === normDirName(segs[0]).toUpperCase()) candidates.push(0);
  }
  for (const i of candidates) {
    try {
      let h = dir;
      for (let j = i + 1; j < segs.length - 1; j++) h = await h.getDirectoryHandle(segs[j]);
      return await h.getFileHandle(fileName);
    } catch (e) { /* 尝试下一个候选位置 */ }
  }
  return null;
}

async function tryAutoOverwrite(srcUrl, original, data) {
  // 1) 之前记住的同路径文件句柄
  const fh = await idbGet('file:' + srcUrl);
  if (fh && await ensurePerm(fh)) {
    try { if (await overwriteIfSame(fh, srcUrl, original, data)) return 'file-handle'; } catch (e) { /* fallthrough */ }
  }
  // 2) 已授权的文件夹（可多个，含磁盘根）
  let segs = [];
  try { segs = decodeURIComponent(new URL(srcUrl).pathname).split('/').filter(Boolean); } catch (e) { return null; }
  const fileName = segs[segs.length - 1];
  for (const dir of await getDirs()) {
    if (!await ensurePerm(dir)) continue;
    const f = await resolveUnderDir(dir, segs, fileName);
    if (!f) continue;
    try {
      if (await ensurePerm(f) && await overwriteIfSame(f, srcUrl, original, data)) {
        await idbSet('file:' + srcUrl, f);
        return 'dir';
      }
    } catch (e) { /* 尝试下一个目录 */ }
  }
  return null;
}

async function pickerOptions(suggestedName, pickerId) {
  const opts = {
    id: pickerId,
    suggestedName,
    types: [{ description: 'PDF 文件', accept: { 'application/pdf': ['.pdf'] } }],
  };
  // startIn 支持已授权句柄：优先最近授权的目录，让对话框直接停在那里
  const dirs = await getDirs();
  if (dirs.length) opts.startIn = dirs[dirs.length - 1];
  return opts;
}

async function overwriteOriginal(srcUrl, original, data) {
  const via = await tryAutoOverwrite(srcUrl, original, data);
  if (via) return via;
  const fileName = decodeURIComponent(new URL(srcUrl).pathname.split('/').pop() || 'document.pdf');
  const fh = await window.showSaveFilePicker(await pickerOptions(fileName, 'pdf-repair-overwrite'));
  await writeViaHandle(fh, data);
  if (!await srcHasBytes(srcUrl, data)) return 'other';
  await idbSet('file:' + srcUrl, fh);
  return 'picker';
}

async function onRepairClick() {
  try {
    setBusy(true);
    const r = await doRepair();
    if (state.isFileUrl) {
      const how = await overwriteOriginal(state.src, state.bytes, r.bytes);
      if (how === 'other') {
        log('已写入所选文件，但标签页里的 PDF 没有变化');
        setStatus('修复版已写入您选择的文件，但当前打开的 PDF 内容没有变化，可能选的不是原文件。要覆盖原文件，请再点一次并选中它。', 'warn');
        return;
      }
      log('已写回原文件（方式：' + ({ dir: '授权文件夹自动覆盖', 'file-handle': '已记住的文件句柄自动覆盖', picker: '保存对话框确认覆盖' }[how] || how) + '）');
      if (state.tabId != null) {
        try { await chrome.tabs.reload(state.tabId); log('已刷新 PDF 标签页'); }
        catch (e) { log('刷新标签页失败，请手动刷新 PDF 标签页'); }
      } else {
        log('请手动刷新/重新打开该 PDF 查看效果');
      }
      setStatus('✔ 修复完成，原文件已更新。回到 PDF 标签页查看（若未自动刷新请按 F5）。', 'ok');
    } else {
      const name = await downloadFixed(r.bytes);
      setStatus('✔ 修复完成，已保存到“下载”文件夹：' + name + '（网页/手动选择的 PDF 无法直接覆盖原文件）。', 'ok');
    }
  } catch (e) {
    if (e && e.name === 'AbortError') {
      setStatus('已取消。', 'info');
    } else if (e && e.name === 'NotAllowedError') {
      setStatus('浏览器要求点击手势才能弹出保存框：请再点一次按钮（修复结果已缓存，这次会立刻弹框）。', 'warn');
    } else {
      setStatus('修复失败：' + (e && e.message || e), 'err');
      log(e && e.stack || String(e));
    }
  } finally {
    setBusy(false);
  }
}

function outputFileName() {
  const base = (state.name || 'document').replace(/\.pdf$/i, '');
  return base + ($('chkSuffix').checked ? '_修复版' : '') + '.pdf';
}

// 注意：Edge 对 blob URL 调 chrome.downloads.download 时会忽略 filename 参数、
// 直接用 blob 的 UUID 当文件名；用 <a download> 才能保留中文文件名。
async function downloadFixed(data) {
  const blob = new Blob([data], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const name = outputFileName();
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  log('已开始下载：' + name);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return name;
}

async function onDownloadClick() {
  try {
    setBusy(true);
    const r = await doRepair();
    const name = await downloadFixed(r.bytes);
    setStatus('✔ 已保存到“下载”文件夹：' + name, 'ok');
  } catch (e) {
    setStatus('失败：' + (e && e.message || e), 'err');
    log(e && e.stack || String(e));
  } finally { setBusy(false); }
}

async function onSaveAsClick() {
  try {
    setBusy(true);
    const r = await doRepair();
    const fh = await window.showSaveFilePicker(await pickerOptions(outputFileName(), 'pdf-repair-saveas'));
    await writeViaHandle(fh, r.bytes);
    log('已另存为：' + fh.name);
    setStatus('✔ 已保存：' + fh.name, 'ok');
  } catch (e) {
    if (e && e.name === 'AbortError') setStatus('已取消。', 'info');
    else { setStatus('保存失败：' + (e && e.message || e), 'err'); log(e && e.stack || String(e)); }
  } finally { setBusy(false); }
}

async function addAuthorizedDir(dir) {
  const dirs = await getDirs();
  let exists = false;
  for (const d of dirs) {
    try { if (await d.isSameEntry(dir)) { exists = true; break; } } catch (e) { /* ignore */ }
  }
  if (!exists) {
    dirs.push(dir);
    await idbSet('dirs', dirs);
  }
  return dirs.length;
}

async function onPickDirClick() {
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite', id: 'pdf-repair-dir' });
    const count = await addAuthorizedDir(dir);
    const label = dir.name || '(目录)';
    log('已授权文件夹：' + label + '（已授权 ' + count + ' 个目录）');
    setStatus('✔ 已授权文件夹“' + label + '”：该文件夹及其所有子文件夹内的 PDF 修复时会直接自动覆盖原文件，不再弹框。', 'ok');
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (e && (e.name === 'SecurityError' || /not allowed|system file|系统文件/i.test(e.message || ''))) {
      setStatus('浏览器不允许授权该目录：磁盘根（如 C:\\）、用户主目录、以及“文档/桌面/下载”这三个目录本身和系统目录都被禁止。请改选其内部的子文件夹，例如 C:\\Users\\你的用户名\\Documents\\xwechat_files。', 'warn');
      return;
    }
    setStatus('授权失败：' + (e && e.message || e), 'err');
  }
}

// ---------------- 批量扫描文件夹 ----------------
const SCAN_LABEL = { fixed: '已自动修复', ok: '无需修复', ro: '只读无法修改', err: '失败' };

async function collectPdfs(dir, prefix, out) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file') {
      if (/\.pdf$/i.test(name)) out.push({ handle: h, rel: prefix + name });
    } else if (h.kind === 'directory') {
      await collectPdfs(h, prefix + name + '/', out);
    }
  }
}

async function scanDirectory(dir, onEvent) {
  const files = [];
  await collectPdfs(dir, '', files);
  files.sort((a, b) => a.rel.localeCompare(b.rel, 'zh-Hans-CN'));
  const res = { total: files.length, fixed: 0, ok: 0, ro: 0, err: 0, rows: [] };
  const canWrite = await ensurePerm(dir);
  for (let i = 0; i < files.length; i++) {
    const { handle, rel } = files[i];
    if (onEvent) onEvent({ phase: 'start', i: i + 1, total: files.length, rel });
    let row;
    try {
      const file = await handle.getFile();
      if (file.size > 200 * 1024 * 1024) {
        row = { rel, status: 'err', detail: '文件超过 200MB，已跳过' };
      } else {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.length < 5 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]) !== '%PDF-') {
          row = { rel, status: 'err', detail: '不是有效的 PDF 文件' };
        } else {
          const a = await PdfRepair.analyze(bytes);
          if (!a.fixable) {
            row = { rel, status: 'ok', detail: '未发现问题，无需修复' };
          } else {
            const r = await PdfRepair.repair(bytes);
            if (!r.fixed) {
              row = { rel, status: 'err', detail: '检测到问题，但暂不支持修复' };
            } else if (!canWrite) {
              row = { rel, status: 'ro', detail: '检测到问题，但文件夹权限为只读，无法修改' };
            } else {
              try {
                const w = await handle.createWritable();
                await w.write(r.bytes);
                await w.close();
                row = { rel, status: 'fixed', detail: r.actions.join('；') };
              } catch (we) {
                row = { rel, status: 'ro', detail: '只读无法修改（' + ((we && we.message) || we) + '）' };
              }
            }
          }
        }
      }
    } catch (e) {
      row = { rel, status: 'err', detail: '处理失败：' + ((e && e.message) || e) };
    }
    res[row.status]++;
    res.rows.push(row);
    if (onEvent) onEvent({ phase: 'row', i: i + 1, total: files.length, rel, row });
    await new Promise((r2) => setTimeout(r2, 0)); // 让出主线程，保持界面刷新
  }
  return res;
}

function appendScanRow(row) {
  const div = document.createElement('div');
  div.className = 'scan-row';
  const badge = document.createElement('span');
  badge.className = 'st st-' + row.status;
  badge.textContent = SCAN_LABEL[row.status] || row.status;
  const path = document.createElement('span');
  path.className = 'scan-path';
  path.textContent = row.rel;
  div.appendChild(badge);
  div.appendChild(path);
  if ((row.status === 'ro' || row.status === 'err') && row.detail) {
    const d = document.createElement('span');
    d.className = 'scan-detail';
    d.textContent = row.detail;
    div.appendChild(d);
  } else if (row.detail) {
    div.title = row.detail;
  }
  $('scanList').appendChild(div);
}

async function onScanDirClick() {
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: 'readwrite', id: 'pdf-repair-scan' });
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (e && (e.name === 'SecurityError' || /not allowed|system file|系统文件/i.test(e.message || ''))) {
      setStatus('浏览器不允许授权该目录：磁盘根、用户主目录、“文档/桌面/下载”本身及系统目录都被禁止，请改选其内部的子文件夹。', 'warn');
      return;
    }
    setStatus('选择文件夹失败：' + ((e && e.message) || e), 'err');
    return;
  }
  const label = dir.name || '(目录)';
  const count = await addAuthorizedDir(dir);
  log('批量扫描文件夹：' + label + '（已加入授权目录，共 ' + count + ' 个）');
  $('scanList').innerHTML = '';
  $('scanSummary').textContent = '';
  $('scanProgress').textContent = '正在枚举 PDF 文件…';
  setBusy(true);
  setStatus('正在批量扫描 ' + label + ' …', 'info');
  try {
    const res = await scanDirectory(dir, (ev) => {
      if (ev.phase === 'row') appendScanRow(ev.row);
      $('scanProgress').textContent = '处理进度 ' + ev.i + '/' + ev.total + '：' + ev.rel;
    });
    $('scanProgress').textContent = '';
    if (res.total === 0) {
      $('scanSummary').textContent = '该文件夹（含子文件夹）里没有找到 PDF 文件。';
      setStatus('扫描完成：没有找到 PDF 文件。', 'info');
    } else {
      $('scanSummary').textContent = '共扫描 ' + res.total + ' 个 PDF：已自动修复 ' + res.fixed + ' 个，无需修复 ' +
        res.ok + ' 个，只读无法修改 ' + res.ro + ' 个，失败 ' + res.err + ' 个。' +
        (res.fixed ? '若这些 PDF 正在 Edge 中打开，请刷新对应标签页查看。' : '');
      setStatus('✔ 批量扫描完成。', 'ok');
    }
    log('批量扫描完成：共 ' + res.total + ' 个 PDF，修复 ' + res.fixed + '，无需修复 ' + res.ok + '，只读 ' + res.ro + '，失败 ' + res.err);
  } catch (e) {
    $('scanProgress').textContent = '';
    setStatus('批量扫描出错：' + ((e && e.message) || e), 'err');
    log(e && e.stack || String(e));
  } finally {
    setBusy(false);
  }
}

async function onFilePicked(e) {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  state.bytes = new Uint8Array(await f.arrayBuffer());
  state.name = f.name;
  state.src = null;
  state.isFileUrl = false;
  state.tabId = null;
  state.repaired = null;
  $('src').textContent = '本地文件（手动选择）：' + f.name;
  log('已读取 ' + f.name + '（' + fmtSize(state.bytes.length) + '）');
  await runAnalyze();
}
