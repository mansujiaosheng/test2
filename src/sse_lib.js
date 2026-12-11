// ChatGPT /backend-api/f/conversation SSE 解析库 v2
// 完整实现 delta_encoding v1（含 ChatGPT 私有扩展）：
//  - 省略 o / p 表示复用上一次的 o / p
//  - {"o":"add","p":""} = 新节点
//  - append 语义按目标类型分派：string→拼接, array→push, object→Object.assign(merge), undefined→赋值
//    ★ 这是 ChatGPT 私有扩展：服务端会用 append 往 /message/metadata 上 merge 对象
//  - remove 正常支持；同时保留"最丰富快照"（服务端流末会清空 content_references）

const RICH_KEYS = ['content_references', 'search_result_groups', 'safe_urls', 'citations', 'tool_icons', 'images', 'results'];

function ptrGet(obj, ptr) {
  if (!ptr) return obj;
  const segs = ptr.split('/').slice(1).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (const s of segs) { if (cur == null) return undefined; cur = Array.isArray(cur) ? cur[Number(s)] : cur[s]; }
  return cur;
}
function ptrSet(obj, ptr, val) {
  if (!ptr) return val;
  const segs = ptr.split('/').slice(1).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (cur[s] == null) cur[s] = /^\d+$/.test(segs[i + 1]) ? [] : {};
    cur = cur[s];
  }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur)) cur[Number(last)] = val; else cur[last] = val;
  return obj;
}
function ptrDel(obj, ptr) {
  if (!ptr) return obj;
  const segs = ptr.split('/').slice(1).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) { if (cur == null) return obj; cur = cur[segs[i]]; }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur)) cur.splice(Number(last), 1); else if (cur && typeof cur === 'object') delete cur[last];
  return obj;
}
// 统一 append 语义
function doAppend(target, path, v) {
  const prev = ptrGet(target, path);
  let next;
  if (Array.isArray(prev)) {
    if (Array.isArray(v)) { for (const x of v) prev.push(x); }   // 数组 append 数组 = concat 扩展
    else prev.push(v);
    return;
  }
  if (typeof prev === 'string') next = prev + (typeof v === 'string' ? v : JSON.stringify(v));
  else if (prev && typeof prev === 'object' && v && typeof v === 'object' && !Array.isArray(v)) { Object.assign(prev, v); return; }
  else next = prev == null ? v : v;
  ptrSet(target, path, next);
}
// 捕获"最丰富快照"
function snapshotRich(node) {
  if (!node || !node.message) return;
  const md = node.message.metadata;
  if (!md || typeof md !== 'object') return;
  if (!node.__rich) node.__rich = {};
  node.__richAt = (node.__richAt || 0) + 1;
  for (const k of RICH_KEYS) {
    const v = md[k];
    if (v === undefined || v === null) continue;
    const len = Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 0);
    const best = node.__rich[k];
    const bestLen = best ? (Array.isArray(best.value) ? best.value.length : Object.keys(best.value).length) : -1;
    if (len > bestLen) { let snap = null; try { snap = JSON.parse(JSON.stringify(v)); } catch (e) { snap = v; }
      node.__rich[k] = { value: snap, len, atPatch: node.__richAt }; }
  }
}

function parseSSE(text) {
  const nodes = [], typed = [], events = [];
  let cur = null, lastOp = 'add', lastPath = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('event:')) { events.push(line.slice(6).trim()); continue; }
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j; try { j = JSON.parse(payload); } catch (e) { continue; }
    if (typeof j === 'string') continue;          // "v1"
    if (j && j.type && j.o === undefined && j.v === undefined && j.p === undefined) { typed.push(j); continue; }

    const hasO = Object.prototype.hasOwnProperty.call(j, 'o');
    const hasP = Object.prototype.hasOwnProperty.call(j, 'p');
    const hasV = Object.prototype.hasOwnProperty.call(j, 'v');
    if (hasO) lastOp = j.o;
    if (hasP) lastPath = j.p;
    if (!hasO && !hasP && hasV && j.v && typeof j.v === 'object' && !Array.isArray(j.v) && j.v.message) { lastOp = 'add'; lastPath = ''; }
    const op = hasO ? j.o : lastOp;
    const path = hasP ? j.p : lastPath;

    if (op === 'add' && path === '') {
      cur = JSON.parse(JSON.stringify(j.v));
      nodes.push(cur);
      snapshotRich(cur);
      continue;
    }
    if (cur === null) continue;
    try {
      if (op === 'append') doAppend(cur, path, j.v);
      else if (op === 'add' || op === 'replace') ptrSet(cur, path, j.v);
      else if (op === 'remove') ptrDel(cur, path);
      else if (op === 'patch' || op === 'batch') {
        for (const sub of (Array.isArray(j.v) ? j.v : [j.v])) {
          if (!sub || typeof sub !== 'object') continue;
          const sop = sub.o || 'replace';
          const sp = sub.p !== undefined ? sub.p : path;
          if (sop === 'append') doAppend(cur, sp, sub.v);
          else if (sop === 'remove') ptrDel(cur, sp);
          else ptrSet(cur, sp, sub.v);
        }
      }
      snapshotRich(cur);
    } catch (e) {}
  }
  return { nodes, typed, events };
}

function splitTurns(raw) {
  return raw.split(/@@@TURN /).filter(b => b.trim()).map(b => {
    const i = b.indexOf('@@@');
    return { head: b.slice(0, i).trim(), body: b.slice(i + 3) };
  });
}
module.exports = { parseSSE, splitTurns, ptrGet };
