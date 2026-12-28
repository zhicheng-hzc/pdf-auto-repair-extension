'use strict';

/*
 * PDF 乱码修复核心逻辑（无依赖，浏览器内运行）
 * 问题：WPS 文字导出 PDF 时把整个 TrueType Collection (ttcf, 例如 cambria.ttc)
 *       塞进 FontFile2；Edge/PDFium 无法加载，回退系统字体时又依赖损坏的
 *       ToUnicode（孤立代理项/0000），导致数学字母显示为方框。
 * 修复：提取单一字体重嵌为 TTF + 按字体 cmap 重建 ToUnicode，
 *       用 PDF 增量更新写回，不改动原有内容流。
 */
(function (global) {
  // ---------------- 基础工具 ----------------
  function binStr(u8) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return s;
  }

  async function streamThrough(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  function inflate(bytes) { return streamThrough(bytes, new DecompressionStream('deflate')); }
  function deflate(bytes) { return streamThrough(bytes, new CompressionStream('deflate')); }

  // binStr 的逆操作：每个字符对应一个字节，用来原样写回从 PDF 里切出来的文本
  function latin1Bytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
    return out;
  }

  function dvOf(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

  // ---------------- PDF 扫描 ----------------
  function findStreamKeyword(s, from) {
    let i = from;
    while (true) {
      i = s.indexOf('stream', i);
      if (i === -1) return -1;
      const prev = s[i - 1];
      const next = s[i + 6];
      const prevOk = prev === '\n' || prev === '\r' || prev === ' ' || prev === '\t' || prev === '>';
      const nextOk = next === '\r' || next === '\n';
      if (prevOk && nextOk) return i;
      i += 6;
    }
  }

  function scanPdf(bytes, s) {
    const objs = new Map(); // objNum -> { gen, dictText, range:[start,end]|null }
    let maxObj = 0;
    let pos = 0;
    const headRe = /(\d+)\s+(\d+)\s+obj\b/g;
    while (pos < s.length) {
      headRe.lastIndex = pos;
      const m = headRe.exec(s);
      if (!m) break;
      const num = +m[1];
      const gen = +m[2];
      const start = m.index + m[0].length;
      const iEndobj = s.indexOf('endobj', start);
      const iStream = findStreamKeyword(s, start);
      if (iStream !== -1 && (iEndobj === -1 || iStream < iEndobj)) {
        const dictText = s.slice(start, iStream);
        let ds = iStream + 6;
        if (s[ds] === '\r') ds++;
        if (s[ds] === '\n') ds++;
        let de = -1;
        const lm = /\/Length\s+(\d+)(\s+\d+\s+R)?/.exec(dictText);
        if (lm && !lm[2]) de = ds + (+lm[1]);
        if (de < 0 || s.slice(de, de + 12).indexOf('endstream') === -1) {
          const ies = s.indexOf('endstream', ds);
          if (ies === -1) { pos = start; continue; }
          de = ies;
          if (s[de - 1] === '\n') de--;
          if (s[de - 1] === '\r') de--;
        }
        objs.set(num, { gen, dictText, range: [ds, de] });
        maxObj = Math.max(maxObj, num);
        const ies2 = s.indexOf('endstream', de);
        const ie2 = ies2 === -1 ? -1 : s.indexOf('endobj', ies2);
        pos = ie2 === -1 ? (ies2 === -1 ? de : ies2 + 9) : ie2 + 6;
      } else {
        if (iEndobj === -1) break;
        objs.set(num, { gen, dictText: s.slice(start, iEndobj), range: null });
        maxObj = Math.max(maxObj, num);
        pos = iEndobj + 6;
      }
    }
    return { objs, maxObj };
  }

  function parseFilters(dict) {
    const list = [];
    const arr = /\/Filter\s*\[([^\]]*)\]/.exec(dict);
    if (arr) {
      for (const m of arr[1].matchAll(/\/([A-Za-z0-9]+)/g)) list.push(m[1]);
    } else {
      const one = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dict);
      if (one) list.push(one[1]);
    }
    return list;
  }

  async function getStreamData(bytes, obj) {
    const raw = bytes.subarray(obj.range[0], obj.range[1]);
    const filters = parseFilters(obj.dictText);
    if (!filters.length) return raw;
    let data = raw;
    for (const f of filters) {
      if (f === 'FlateDecode') {
        const pred = /\/Predictor\s+(\d+)/.exec(obj.dictText);
        if (pred && +pred[1] > 1) throw new Error('不支持的流预测器');
        data = await inflate(data);
      } else {
        throw new Error('不支持的流过滤: ' + f);
      }
    }
    return data;
  }

  async function expandObjStm(bytes, scanned) {
    const { objs } = scanned;
    for (const [num, o] of Array.from(objs.entries())) {
      if (!o.range || !/\/Type\s*\/ObjStm\b/.test(o.dictText)) continue;
      let data;
      try { data = await getStreamData(bytes, o); } catch (e) { continue; }
      const ds = binStr(data);
      const n = +((/\/N\s+(\d+)/.exec(o.dictText) || [])[1] || 0);
      const first = +((/\/First\s+(\d+)/.exec(o.dictText) || [])[1] || 0);
      if (!n || !first) continue;
      const hdr = ds.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < n; i++) {
        const onum = hdr[2 * i];
        const off = hdr[2 * i + 1];
        if (!Number.isFinite(onum) || !Number.isFinite(off)) continue;
        const from = first + off;
        const to = i + 1 < n ? first + hdr[2 * (i + 1) + 1] : ds.length;
        if (!objs.has(onum)) objs.set(onum, { gen: 0, dictText: ds.slice(from, to), range: null, inObjStm: true });
        scanned.maxObj = Math.max(scanned.maxObj, onum);
      }
    }
  }

  function refFromDict(dict, key) {
    const re = new RegExp('/' + key + '\\s+(\\d+)\\s+(\\d+)\\s+R');
    const m = re.exec(dict);
    return m ? { num: +m[1], gen: +m[2] } : null;
  }

  async function findFonts(bytes, s) {
    const scanned = scanPdf(bytes, s);
    await expandObjStm(bytes, scanned);
    const fonts = [];
    for (const [num, o] of scanned.objs) {
      const d = o.dictText;
      if (!/\/Type\s*\/Font\b/.test(d) || !/\/Subtype\s*\/Type0\b/.test(d)) continue;
      const bm = /\/BaseFont\s*\/([^\s\/\[\]<>()]+)/.exec(d);
      const baseFont = bm ? bm[1] : ('obj' + num);
      const toUni = refFromDict(d, 'ToUnicode');
      let descNum = null;
      const dm = /\/DescendantFonts\s*\[\s*(\d+)\s+\d+\s+R/.exec(d);
      if (dm) {
        descNum = +dm[1];
      } else {
        const dr = refFromDict(d, 'DescendantFonts');
        if (dr) {
          const ao = scanned.objs.get(dr.num);
          if (ao) {
            const am = /(\d+)\s+\d+\s+R/.exec(ao.dictText);
            if (am) descNum = +am[1];
          }
        }
      }
      if (descNum == null) continue;
      const dd = scanned.objs.get(descNum);
      if (!dd) continue;
      const fdRef = refFromDict(dd.dictText, 'FontDescriptor');
      if (!fdRef) continue;
      const fd = scanned.objs.get(fdRef.num);
      if (!fd) continue;
      const ffRef = refFromDict(fd.dictText, 'FontFile2');
      if (!ffRef) continue;
      const ff = scanned.objs.get(ffRef.num);
      if (!ff || !ff.range) continue;
      fonts.push({
        fontObjNum: num,
        baseFont,
        fdObjNum: fdRef.num,
        ffObjNum: ffRef.num,
        ffGen: ff.gen,
        toUniObjNum: toUni ? toUni.num : null,
        toUniGen: toUni ? toUni.gen : 0,
        cidToGidIdentity: /\/CIDToGIDMap\s*\/Identity/.test(dd.dictText),
      });
    }
    return { scanned, fonts };
  }

  // ---------------- TTC / TTF 处理 ----------------
  function parseTTC(bytes) {
    if (bytes.length < 16) return null;
    const dv = dvOf(bytes);
    if (dv.getUint32(0) !== 0x74746366) return null; // 'ttcf'
    const numFonts = dv.getUint32(8);
    if (!numFonts || numFonts > 64) return null;
    const faces = [];
    for (let i = 0; i < numFonts; i++) {
      const foff = dv.getUint32(12 + 4 * i);
      if (foff + 12 > bytes.length) return null;
      const sfntVersion = dv.getUint32(foff);
      const numTables = dv.getUint16(foff + 4);
      const tables = new Map();
      for (let t = 0; t < numTables; t++) {
        const rec = foff + 12 + 16 * t;
        if (rec + 16 > bytes.length) return null;
        const tag = String.fromCharCode(bytes[rec], bytes[rec + 1], bytes[rec + 2], bytes[rec + 3]);
        const off = dv.getUint32(rec + 8);
        const len = dv.getUint32(rec + 12);
        if (off + len <= bytes.length) tables.set(tag, { off, len });
      }
      faces.push({ index: i, sfntVersion, tables });
    }
    return faces;
  }

  function faceName(bytes, face) {
    const t = face.tables.get('name');
    if (!t) return { full: '', ps: '' };
    const dv = dvOf(bytes);
    const count = dv.getUint16(t.off + 2);
    const strBase = t.off + dv.getUint16(t.off + 4);
    let full = '';
    let ps = '';
    for (let i = 0; i < count; i++) {
      const r = t.off + 6 + 12 * i;
      const platform = dv.getUint16(r);
      const nameId = dv.getUint16(r + 6);
      const len = dv.getUint16(r + 8);
      const off = strBase + dv.getUint16(r + 10);
      if (nameId !== 4 && nameId !== 6) continue;
      if (off + len > bytes.length) continue;
      if (platform === 3 || platform === 0) {
        let str = '';
        for (let k = 0; k + 1 < len; k += 2) str += String.fromCharCode(dv.getUint16(off + k));
        if (nameId === 4 && !full) full = str;
        if (nameId === 6 && !ps) ps = str;
      }
    }
    return { full, ps };
  }

  function chooseFace(bytes, faces, baseFont) {
    const want = baseFont.replace(/^[A-Z]{6}\+/, '');
    const norm = (x) => (x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const target = norm(want);
    let best = 0;
    let bestScore = -1;
    faces.forEach((f, idx) => {
      const n = faceName(bytes, f);
      let score = 0;
      const nf = norm(n.full);
      const np = norm(n.ps);
      if (nf && (nf === target || np === target)) score = 3;
      else if (target && ((nf && (nf.includes(target) || target.includes(nf))) ||
                          (np && (np.includes(target) || target.includes(np))))) score = 2;
      else if (/math/i.test(n.full + ' ' + n.ps)) score = 1;
      if (score > bestScore) { bestScore = score; best = idx; }
    });
    return best;
  }

  function tableChecksum(data, len) {
    const n = len == null ? data.length : len;
    let sum = 0;
    for (let i = 0; i < n; i += 4) {
      const b0 = (data[i] || 0) << 24;
      const b1 = (i + 1 < n ? data[i + 1] : 0) << 16;
      const b2 = (i + 2 < n ? data[i + 2] : 0) << 8;
      const b3 = i + 3 < n ? data[i + 3] : 0;
      sum = (sum + ((b0 | b1 | b2 | b3) >>> 0)) >>> 0;
    }
    return sum >>> 0;
  }

  function buildTTF(bytes, face) {
    const entries = [];
    for (const [tag, t] of face.tables) {
      if (tag === 'DSIG') continue;
      let data = bytes.subarray(t.off, t.off + t.len);
      if (tag === 'head') {
        data = data.slice(); // 复制后清零 checkSumAdjustment 再算校验和
        data[8] = data[9] = data[10] = data[11] = 0;
      }
      entries.push({ tag, data, sum: tableChecksum(data) });
    }
    entries.sort((a, b) => (a.tag < b.tag ? -1 : 1));
    const n = entries.length;
    const headerSize = 12 + 16 * n;
    let total = headerSize;
    for (const e of entries) {
      e.off = total;
      total += (e.data.length + 3) & ~3;
    }
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, face.sfntVersion || 0x00010000);
    dv.setUint16(4, n);
    const entrySelector = Math.floor(Math.log2(n));
    const searchRange = (1 << entrySelector) * 16;
    dv.setUint16(6, searchRange);
    dv.setUint16(8, entrySelector);
    dv.setUint16(10, n * 16 - searchRange);
    let rec = 12;
    for (const e of entries) {
      for (let k = 0; k < 4; k++) out[rec + k] = e.tag.charCodeAt(k);
      dv.setUint32(rec + 4, e.sum);
      dv.setUint32(rec + 8, e.off);
      dv.setUint32(rec + 12, e.data.length);
      out.set(e.data, e.off);
      rec += 16;
    }
    const head = entries.find((e) => e.tag === 'head');
    if (head) {
      const whole = tableChecksum(out);
      dv.setUint32(head.off + 8, (0xB1B0AFBA - whole) >>> 0);
    }
    return out;
  }

  function parseCmap(bytes, face) {
    const t = face.tables.get('cmap');
    if (!t) return new Map();
    const dv = dvOf(bytes);
    const base = t.off;
    const numTables = dv.getUint16(base + 2);
    let sub12 = null;
    let sub4 = null;
    for (let i = 0; i < numTables; i++) {
      const r = base + 4 + 8 * i;
      const pid = dv.getUint16(r);
      const eid = dv.getUint16(r + 2);
      const off = base + dv.getUint32(r + 4);
      if (off + 4 > bytes.length) continue;
      const fmt = dv.getUint16(off);
      if (fmt === 12) {
        if (pid === 3 && eid === 10) sub12 = off;
        else if (sub12 == null && (pid === 0 || pid === 3)) sub12 = off;
      } else if (fmt === 4) {
        if (pid === 3 && eid === 1) sub4 = sub4 == null ? off : sub4;
        else if (sub4 == null && pid === 0) sub4 = off;
      }
    }
    const map = new Map(); // unicode -> gid
    if (sub12 != null) {
      const nGroups = dv.getUint32(sub12 + 12);
      for (let g = 0; g < nGroups; g++) {
        const r = sub12 + 16 + 12 * g;
        if (r + 12 > bytes.length) break;
        const start = dv.getUint32(r);
        const end = dv.getUint32(r + 4);
        const startGid = dv.getUint32(r + 8);
        if (end < start || end - start > 0x20000) continue;
        for (let u = start, gid = startGid; u <= end; u++, gid++) map.set(u, gid);
      }
    } else if (sub4 != null) {
      const segCount = dv.getUint16(sub4 + 6) / 2;
      const endCodes = sub4 + 14;
      const startCodes = endCodes + segCount * 2 + 2;
      const idDeltas = startCodes + segCount * 2;
      const idRangeOffsets = idDeltas + segCount * 2;
      for (let s = 0; s < segCount; s++) {
        const end = dv.getUint16(endCodes + 2 * s);
        const start = dv.getUint16(startCodes + 2 * s);
        const delta = dv.getInt16(idDeltas + 2 * s);
        const ro = dv.getUint16(idRangeOffsets + 2 * s);
        if (start === 0xFFFF) continue;
        for (let u = start; u <= end; u++) {
          let gid;
          if (ro === 0) {
            gid = (u + delta) & 0xFFFF;
          } else {
            const gi = idRangeOffsets + 2 * s + ro + 2 * (u - start);
            if (gi + 2 > bytes.length) continue;
            gid = dv.getUint16(gi);
            if (gid !== 0) gid = (gid + delta) & 0xFFFF;
          }
          if (gid) map.set(u, gid);
        }
      }
    }
    return map;
  }

  function reverseCmap(u2g) {
    const g2u = new Map();
    for (const [u, gid] of u2g) {
      if (gid === 0) continue;
      if (u >= 0xD800 && u <= 0xDFFF) continue;
      if (u > 0x10FFFF) continue;
      if (!g2u.has(gid)) g2u.set(gid, u);
    }
    return g2u;
  }

  function utf16Hex(u) {
    if (u <= 0xFFFF) return u.toString(16).toUpperCase().padStart(4, '0');
    u -= 0x10000;
    const hi = 0xD800 + (u >> 10);
    const lo = 0xDC00 + (u & 0x3FF);
    return hi.toString(16).toUpperCase().padStart(4, '0') + lo.toString(16).toUpperCase().padStart(4, '0');
  }

  // g2hex: gid -> UTF-16BE 十六进制串
  function buildToUnicode(g2hex) {
    const entries = [...g2hex.entries()].sort((a, b) => a[0] - b[0]);
    let out = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CIDSystemInfo <</Registry (Adobe) /Ordering (UCS) /Supplement 0>> def\n' +
      '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
      '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
    for (let i = 0; i < entries.length; i += 100) {
      const chunk = entries.slice(i, i + 100);
      out += chunk.length + ' beginbfchar\n';
      for (const [gid, hex] of chunk) {
        out += '<' + gid.toString(16).toUpperCase().padStart(4, '0') + '> <' + hex + '>\n';
      }
      out += 'endbfchar\n';
    }
    out += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
    return out;
  }

  // 检查一条映射的目标串：'ok' | 'bad'（长度不对或代理项不成对）| 'zero'（映射到 0000）
  function utf16Status(dst) {
    if (!dst || dst.length % 4 !== 0) return 'bad';
    const units = [];
    for (let k = 0; k < dst.length; k += 4) units.push(parseInt(dst.slice(k, k + 4), 16));
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u >= 0xD800 && u <= 0xDBFF) {
        const nx = units[i + 1];
        if (nx === undefined || nx < 0xDC00 || nx > 0xDFFF) return 'bad';
        i++;
      } else if (u >= 0xDC00 && u <= 0xDFFF) return 'bad';
    }
    return units.length === 1 && units[0] === 0 ? 'zero' : 'ok';
  }

  // 读出原 ToUnicode 中合法的条目（bfchar 与 bfrange），返回 gid -> UTF-16BE 十六进制串
  function parseValidToUnicode(text) {
    const map = new Map();
    const add = (gid, dst) => { if (utf16Status(dst) === 'ok') map.set(gid, dst.toUpperCase()); };
    for (const b of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const p of b[1].matchAll(/<([0-9A-Fa-f]{4})>\s*<([0-9A-Fa-f]*)>/g)) add(parseInt(p[1], 16), p[2]);
    }
    for (const b of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const re = /<([0-9A-Fa-f]{4})>\s*<([0-9A-Fa-f]{4})>\s*(?:<([0-9A-Fa-f]*)>|\[([^\]]*)\])/g;
      for (const p of b[1].matchAll(re)) {
        const lo = parseInt(p[1], 16);
        const hi = parseInt(p[2], 16);
        if (p[4] != null) {
          [...p[4].matchAll(/<([0-9A-Fa-f]*)>/g)].forEach((d, i) => { if (lo + i <= hi) add(lo + i, d[1]); });
        } else if (p[3].length >= 4) {
          const head = p[3].slice(0, -4);
          const last = parseInt(p[3].slice(-4), 16);
          for (let g = lo; g <= hi && last + g - lo <= 0xFFFF; g++) {
            add(g, head + (last + g - lo).toString(16).padStart(4, '0'));
          }
        }
      }
    }
    return map;
  }

  function checkToUnicode(text) {
    let total = 0;
    let bad = 0;
    let zero = 0;
    const blockRe = /beginbfchar([\s\S]*?)endbfchar/g;
    let m;
    while ((m = blockRe.exec(text))) {
      for (const p of m[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) {
        const dst = p[2].toUpperCase();
        total++;
        if (!dst) continue;
        const st = utf16Status(dst);
        if (st === 'bad') bad++;
        else if (st === 'zero') zero++;
      }
    }
    return { total, bad, zero, broken: bad > 0 || zero > 0 };
  }

  // ---------------- 增量更新 ----------------
  // 增量更新的 trailer 要带上原来的 /Info（标题、作者等）和 /ID，否则这些信息会丢。
  // 只在 trailer 与交叉引用流的字典里找，取文件中最靠后的一份。
  function inheritedTrailerEntries(origStr, scanned) {
    const dicts = [];
    for (const m of origStr.matchAll(/trailer\s*<<([\s\S]*?)startxref/g)) dicts.push({ pos: m.index, text: m[1] });
    for (const o of scanned.objs.values()) {
      if (o.range && /\/Type\s*\/XRef\b/.test(o.dictText)) dicts.push({ pos: o.range[0], text: o.dictText });
    }
    dicts.sort((a, b) => b.pos - a.pos);
    const str = '(?:<[0-9A-Fa-f\\s]*>|\\((?:\\\\[\\s\\S]|[^\\\\()])*\\))';
    const patterns = [/\/Info\s+\d+\s+\d+\s+R/, new RegExp('/ID\\s*\\[\\s*' + str + '\\s*' + str + '\\s*\\]')];
    let out = '';
    for (const re of patterns) {
      for (const d of dicts) {
        const m = re.exec(d.text);
        if (m) { out += ' ' + m[0]; break; }
      }
    }
    return out;
  }

  // replacements: { objNum, gen, data, length1 } 写成压缩流；{ objNum, gen, text } 原样写成普通对象
  async function appendIncremental(origBytes, origStr, scanned, replacements) {
    const enc = new TextEncoder();
    const chunks = [];
    let offset = origBytes.length;
    const push = (u8) => { chunks.push(u8); offset += u8.length; };
    if (!/\n$/.test(origStr)) push(enc.encode('\n'));
    const xref = [];
    for (const r of replacements) {
      if (r.text != null) {
        xref.push({ num: r.objNum, gen: r.gen || 0, off: offset });
        push(latin1Bytes(`${r.objNum} ${r.gen || 0} obj\n${r.text.trim()}\nendobj\n`));
        continue;
      }
      const comp = await deflate(r.data);
      let dict = '<< /Filter /FlateDecode';
      if (r.length1 != null) dict += ' /Length1 ' + r.length1;
      dict += ' /Length ' + comp.length + ' >>';
      xref.push({ num: r.objNum, gen: r.gen || 0, off: offset });
      push(enc.encode(`${r.objNum} ${r.gen || 0} obj\n${dict}\nstream\n`));
      push(comp);
      push(enc.encode('\nendstream\nendobj\n'));
    }
    const xrefOffset = offset;
    xref.sort((a, b) => a.num - b.num);
    let xrefStr = 'xref\n';
    let i = 0;
    while (i < xref.length) {
      let j = i;
      while (j + 1 < xref.length && xref[j + 1].num === xref[j].num + 1) j++;
      xrefStr += `${xref[i].num} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) {
        const e = xref[k];
        xrefStr += String(e.off).padStart(10, '0') + ' ' + String(e.gen).padStart(5, '0') + ' n\r\n';
      }
      i = j + 1;
    }
    const tail = origStr.slice(Math.max(0, origStr.length - 2048));
    const sx = [...tail.matchAll(/startxref\s+(\d+)/g)];
    const prev = sx.length ? +sx[sx.length - 1][1] : 0;
    const rm = [...origStr.matchAll(/\/Root\s+(\d+\s+\d+\s+R)/g)];
    const root = rm.length ? rm[rm.length - 1][1] : null;
    let maxN = scanned.maxObj;
    for (const e of xref) maxN = Math.max(maxN, e.num);
    let trailer = `trailer\n<< /Size ${maxN + 1}`;
    if (root) trailer += ` /Root ${root}`;
    trailer += inheritedTrailerEntries(origStr, scanned);
    if (prev) trailer += ` /Prev ${prev}`;
    trailer += ` >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    push(latin1Bytes(xrefStr + trailer));
    const out = new Uint8Array(offset);
    let p = 0;
    for (const c of [origBytes, ...chunks]) { out.set(c, p); p += c.length; }
    return out;
  }

  // ---------------- 对外接口 ----------------
  async function analyze(bytes) {
    const s = binStr(bytes);
    const { scanned, fonts } = await findFonts(bytes, s);
    const problems = [];
    for (const f of fonts) {
      const ffObj = scanned.objs.get(f.ffObjNum);
      if (!ffObj || !ffObj.range) continue;
      let raw;
      try { raw = await getStreamData(bytes, ffObj); } catch (e) { continue; }
      if (raw.length >= 4 && String.fromCharCode(raw[0], raw[1], raw[2], raw[3]) === 'ttcf') {
        const faces = parseTTC(raw);
        const faceNames = faces ? faces.map((fa) => {
          const n = faceName(raw, fa);
          return n.full || n.ps || ('face' + fa.index);
        }) : [];
        let toUnicode = null;
        if (f.toUniObjNum != null) {
          const tuObj = scanned.objs.get(f.toUniObjNum);
          if (tuObj && tuObj.range) {
            try { toUnicode = checkToUnicode(binStr(await getStreamData(bytes, tuObj))); } catch (e) { toUnicode = null; }
          }
        }
        problems.push({ type: 'ttc_fontfile2', baseFont: f.baseFont, faces: faceNames, toUnicode });
      }
    }
    return { problems, fixable: problems.length > 0 };
  }

  async function repair(bytes) {
    const s = binStr(bytes);
    const { scanned, fonts } = await findFonts(bytes, s);
    const replacements = [];
    const actions = [];
    const decoded = new Map();   // FontFile2 对象号 -> { raw, faces }，不是 TTC 则为 null
    const embedded = new Map();  // FontFile2 对象号 -> Map(face 序号 -> 写入的对象号)
    const descFace = new Map();  // FontDescriptor 对象号 -> 已选定的 face 序号
    const doneToUni = new Set();
    let nextObj = scanned.maxObj + 1;
    for (const f of fonts) {
      if (!decoded.has(f.ffObjNum)) {
        let entry = null;
        const ffObj = scanned.objs.get(f.ffObjNum);
        if (ffObj && ffObj.range) {
          try {
            const data = await getStreamData(bytes, ffObj);
            const parsed = parseTTC(data);
            if (parsed) entry = { raw: data, faces: parsed };
          } catch (e) { /* 解不开的流跳过 */ }
        }
        decoded.set(f.ffObjNum, entry);
      }
      const entry = decoded.get(f.ffObjNum);
      if (!entry) continue;
      const { raw, faces } = entry;
      // 共用同一个 FontDescriptor 的字体只能指向同一个字体程序
      const pick = descFace.has(f.fdObjNum) ? descFace.get(f.fdObjNum) : chooseFace(raw, faces, f.baseFont);
      const chosen = faces[pick];
      if (!embedded.has(f.ffObjNum)) embedded.set(f.ffObjNum, new Map());
      const written = embedded.get(f.ffObjNum);
      if (!written.has(pick)) {
        // 几个字体可能共用一份 TTC 却要用其中不同的 face：
        // 第一个 face 写回原对象，其余的各写一个新对象
        const first = written.size === 0;
        const objNum = first ? f.ffObjNum : nextObj++;
        written.set(pick, objNum);
        const nm = faceName(raw, chosen);
        const ttf = buildTTF(raw, chosen);
        replacements.push({ objNum, gen: first ? f.ffGen : 0, data: ttf, length1: ttf.length });
        actions.push(`字体 ${f.baseFont}: FontFile2 是 TTC 集合（含 ${faces.length} 个字体：${faces.map((fa) => faceName(raw, fa).full || '?').join('、')}），已提取单一字体 "${nm.full || nm.ps || ('face' + pick)}" 重嵌为 ${ttf.length} 字节 TTF`);
      }
      if (!descFace.has(f.fdObjNum)) {
        descFace.set(f.fdObjNum, pick);
        const target = written.get(pick);
        if (target !== f.ffObjNum) {
          const fd = scanned.objs.get(f.fdObjNum);
          const text = fd.dictText.replace(/\/FontFile2\s+\d+\s+\d+\s+R/, `/FontFile2 ${target} 0 R`);
          replacements.push({ objNum: f.fdObjNum, gen: fd.gen, text });
        }
      }
      if (f.toUniObjNum != null && f.cidToGidIdentity && !doneToUni.has(f.toUniObjNum)) {
        const u2g = parseCmap(raw, chosen);
        if (u2g.size) {
          doneToUni.add(f.toUniObjNum);
          const g2hex = new Map();
          for (const [gid, u] of reverseCmap(u2g)) g2hex.set(gid, utf16Hex(u));
          // 原表里合法的条目优先：伸缩括号等字形没有码位，cmap 里查不到；
          // 同一字形对应多个码位时（如“一”U+4E00 与部首 U+2F00），也只有原表知道是哪个
          let kept = 0;
          const tuObj = scanned.objs.get(f.toUniObjNum);
          if (tuObj && tuObj.range) {
            try {
              const old = parseValidToUnicode(binStr(await getStreamData(bytes, tuObj)));
              for (const [gid, hex] of old) g2hex.set(gid, hex);
              kept = old.size;
            } catch (e) { /* 原表读不出来就只用 cmap */ }
          }
          replacements.push({ objNum: f.toUniObjNum, gen: f.toUniGen, data: latin1Bytes(buildToUnicode(g2hex)), length1: null });
          actions.push(`字体 ${f.baseFont}: 按字体 cmap 重写 ToUnicode 映射（${g2hex.size} 个字形，其中保留原有合法映射 ${kept} 条）`);
        }
      }
    }
    if (!replacements.length) return { fixed: false, bytes: null, actions: [] };
    const out = await appendIncremental(bytes, s, scanned, replacements);
    return { fixed: true, bytes: out, actions };
  }

  global.PdfRepair = { analyze, repair };
})(typeof window !== 'undefined' ? window : globalThis);
