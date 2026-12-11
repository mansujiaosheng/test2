// 穷举 SSE 里所有"内部信号"：typed 事件、metadata 键、私有区标记、author/role 组合
const fs = require('fs');

const file = process.argv[2] || 'samples/sample_quantum.sse';
const raw = fs.readFileSync(file, 'utf8');

const lines = raw.split(/\r?\n/);

const typeCount = {};        // typed 事件 type
const metaKeyCount = {};     // metadata 顶层键
const metaPathCount = {};    // 所有 patch 的 p 路径前缀
const puaMarkers = {};       // \ue200xxx\ue201 私有标记
const nodeTypes = {};        // node.message.author.role + content_type
const msgMetaKeys = {};      // message.metadata 键
const stealth = [];          // 疑似系统/内部字段
let ndata = 0, nnode = 0, npatch = 0;

function tally(obj, name) {
  for (const k of Object.keys(obj)) {
    const p = name ? name + '.' + k : k;
    metaPathCount[p] = (metaPathCount[p] || 0) + 1;
  }
}
function walkMeta(m, prefix) {
  for (const k of Object.keys(m)) {
    const p = prefix + k;
    metaKeyCount[p] = (metaKeyCount[p] || 0) + 1;
    const v = m[k];
    if (p === 'message.metadata') { /* skip */ }
    if (k === 'metadata' && v && typeof v === 'object') walkMeta(v, p + '.');
  }
}

const nodes = [];
for (const line of lines) {
  if (line.startsWith('event:')) {
    const t = line.slice(6).trim();
    typeCount['event:' + t] = (typeCount['event:' + t] || 0) + 1;
    continue;
  }
  if (!line.startsWith('data:')) continue;
  const payload = line.slice(5).trim();
  if (!payload) continue;
  if (payload === '[DONE]') continue;
  let j;
  try { j = JSON.parse(payload); } catch (e) { continue; }
  if (j === 'v1') continue;
  ndata++;
  if (typeof j.type === 'string' && !j.o && !j.v && !j.p) {
    // typed 事件（不带 v）
    typeCount['data-type:' + j.type] = (typeCount['data-type:' + j.type] || 0) + 1;
    // 记录该 typed 事件的键
    for (const k of Object.keys(j)) metaPathCount['typed.' + j.type + '.' + k] = (metaPathCount['typed.' + j.type + '.' + k] || 0) + 1;
    // 深挖 typed 事件的内容
    const keys = Object.keys(j).filter(k => !['type'].includes(k));
    for (const k of keys) {
      const v = j[k];
      if (v && typeof v === 'object') {
        for (const k2 of Object.keys(v)) metaPathCount['typed.' + j.type + '.' + k + '.' + k2] = (metaPathCount['typed.' + j.type + '.' + k + '.' + k2] || 0) + 1;
      }
    }
    continue;
  }
  if (j.o && j.p !== undefined) {
    npatch++;
    const p = j.p || '(root)';
    metaPathCount['patch:' + p] = (metaPathCount['patch:' + p] || 0) + 1;
    if (j.v && typeof j.v === 'object' && !Array.isArray(j.v)) {
      for (const k of Object.keys(j.v)) metaPathCount['patchval@' + p + '.' + k] = (metaPathCount['patchval@' + p + '.' + k] || 0) + 1;
      if (j.v.metadata) walkMeta({ metadata: j.v.metadata }, '');
      if (j.v.message && j.v.message.metadata) {
        for (const k of Object.keys(j.v.message.metadata)) msgMetaKeys[k] = (msgMetaKeys[k] || 0) + 1;
      }
      const a = j.v.author && j.v.author.role;
      const ct = j.v.content && j.v.content.content_type;
      if (a || ct) {
        const key = `${a || '?'} / ${ct || '?'}`;
        nodeTypes[key] = (nodeTypes[key] || 0) + 1;
        nnode++;
      }
      if (j.v.recipient) metaPathCount['recipient:' + j.v.recipient] = (metaPathCount['recipient:' + j.v.recipient] || 0) + 1;
    }
  }
}

// 私有区标记扫描（全文）
const pua = raw.match(/\\ue[0-9a-f]{3}[a-z_]*/gi) || [];
for (const p of pua) puaMarkers[p] = (puaMarkers[p] || 0) + 1;
// 文中裸的 PUA 字符
const bare = raw.match(/[\ue000-\uf8ff]/g) || [];
for (const p of bare) puaMarkers['U+' + p.codePointAt(0).toString(16)] = (puaMarkers['U+' + p.codePointAt(0).toString(16)] || 0) + 1;

const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));

console.log('=== 文件 ===', file, (raw.length/1024).toFixed(1) + 'KB');
console.log('data 行:', ndata, '| node patch:', npatch, '| 识别出节点:', nnode);
console.log('\n=== 事件/类型统计 ===');
console.log(JSON.stringify(sortObj(typeCount), null, 1));
console.log('\n=== metadata / patch 路径统计 ===');
console.log(JSON.stringify(sortObj(metaPathCount), null, 1));
console.log('\n=== message.metadata 键 ===');
console.log(JSON.stringify(sortObj(msgMetaKeys), null, 1));
console.log('\n=== node author/content 组合 ===');
console.log(JSON.stringify(sortObj(nodeTypes), null, 1));
console.log('\n=== 私有区/标记 ===');
console.log(JSON.stringify(sortObj(puaMarkers), null, 1));
