#!/usr/bin/env node
/**
 * ChatGPT /backend-api/f/conversation SSE 全保真解析器
 * 完整实现 delta_encoding v1：省略 o/p 表示复用上一次的 o/p
 * 输出：每个 node 的 role / recipient / channel / content_type / 正文 / 关键 metadata
 *       + 所有 typed 事件（意图分类、审核、beacon）
 * 用法: node work/nodes_full.js work/live_turns_v2.sse [--json out.json]
 */
const fs = require('fs');

// ---------- JSON-Pointer 工具 ----------
function ptrGet(obj, ptr) {
  if (!ptr) return obj;
  const segs = ptr.split('/').slice(1).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (const s of segs) {
    if (cur === null || cur === undefined) return undefined;
    cur = Array.isArray(cur) ? cur[Number(s)] : cur[s];
  }
  return cur;
}
function ptrSet(obj, ptr, val) {
  if (!ptr) return val;                       // 根赋值
  const segs = ptr.split('/').slice(1).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (cur[s] === undefined || cur[s] === null) cur[s] = /^\d+$/.test(segs[i + 1]) ? [] : {};
    cur = cur[s];
  }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur)) cur[Number(last)] = val; else cur[last] = val;
  return obj;
}

// ---------- 解析一个 SSE 文本块 ----------
function parseSSE(text) {
  const nodes = [];
  const typed = [];
  const events = [];
  let cur = null;                 // 当前 node 文档
  let lastOp = 'add', lastPath = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('event:')) { events.push(line.slice(6).trim()); continue; }
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j;
    try { j = JSON.parse(payload); } catch (e) { continue; }
    if (typeof j === 'string') continue;   // "v1"

    // —— typed 事件（无 o/v/p，用 type 标识）——
    if (j && j.type && j.o === undefined && j.v === undefined && j.p === undefined) {
      typed.push(j);
      continue;
    }

    // —— delta_encoding：省略 o / p 表示复用 ——
    const hasO = Object.prototype.hasOwnProperty.call(j, 'o');
    const hasP = Object.prototype.hasOwnProperty.call(j, 'p');
    const hasV = Object.prototype.hasOwnProperty.call(j, 'v');
    if (hasO) lastOp = j.o;
    if (hasP) lastPath = j.p;
    // add + p:"" 或 (无 o 无 p 且 v 是对象且没有 o/p) → 新节点
    if (!hasO && !hasP && hasV && j.v && typeof j.v === 'object' && !Array.isArray(j.v) && j.v.message) {
      // 新节点（隐式 add 到根）
      lastOp = 'add'; lastPath = '';
    }
    const op = hasO ? j.o : lastOp;
    const path = hasP ? j.p : lastPath;

    if (op === 'add' && path === '') {
      cur = JSON.parse(JSON.stringify(j.v));
      if (cur && cur.message) nodes.push(cur);
      continue;
    }
    if (cur === null) continue;
    try {
      if (op === 'append') {
        const prev = ptrGet(cur, path);
        ptrSet(cur, path, (typeof prev === 'string' ? prev : (prev == null ? '' : String(prev))) + j.v);
      } else if (op === 'add' || op === 'replace') {
        ptrSet(cur, path, j.v);
      } else if (op === 'patch' || op === 'batch') {
        const list = Array.isArray(j.v) ? j.v : [j.v];
        for (const sub of list) {
          if (!sub || typeof sub !== 'object') continue;
          const sop = sub.o || 'replace';
          const sp = sub.p !== undefined ? sub.p : (sub.o ? path : path);
          if (sop === 'append') {
            const prev = ptrGet(cur, sp);
            ptrSet(cur, sp, (typeof prev === 'string' ? prev : (prev == null ? '' : String(prev))) + sub.v);
          } else if (sop === 'remove') {
            /* 忽略删除（我们要保留"最丰富快照"） */
          } else {
            ptrSet(cur, sp, sub.v);
          }
        }
      }
    } catch (e) { /* 容错 */ }
  }
  return { nodes, typed, events };
}

// ---------- 摘要 ----------
const KEEP_META = ['search_model_queries','search_result_groups','citations','content_references','image_gen_title',
  'inline_cot_expandable_content','reasoning_recap_type','reasoning_titles','reasoning_title','reasoning_status',
  'tool_icons','tool_summary_type','finished_duration_sec','permissions','story_events','message_type','cot_version',
  'debug_sonic_thread_id','can_save'];

function summarizeNode(n) {
  const m = n.message || {};
  const md = m.metadata || {};
  const c = m.content || {};
  const text = (c.parts || []).filter(p => typeof p === 'string').join('');
  const out = {
    id: m.id,
    role: m.author && m.author.role,
    recipient: m.recipient,
    channel: m.channel,
    content_type: c.content_type,
    text_len: text.length,
    text: text.length > 400 ? text.slice(0, 400) + '…' : text,
    meta: {},
  };
  for (const k of KEEP_META) {
    if (md[k] === undefined) continue;
    let v = md[k];
    if (Array.isArray(v)) out.meta[k] = { type: 'array', len: v.length };
    else if (v && typeof v === 'object') out.meta[k] = { type: 'object', keys: Object.keys(v).slice(0, 12) };
    else out.meta[k] = v;
  }
  // 非文本 content（图片/代码/多模态）
  if (c.content_type !== 'text' && c.content_type !== 'model_editable_context') {
    out.content_raw = JSON.stringify(c).slice(0, 800);
  }
  return out;
}

// ---------- main ----------
const file = process.argv[2] || 'samples/sample_quantum.sse';
const raw = fs.readFileSync(file, 'utf8');
const blocks = raw.split(/@@@TURN /).filter(b => b.trim());
const report = [];

blocks.forEach((b, idx) => {
  const head = b.slice(0, b.indexOf('@@@'));
  const body = b.slice(b.indexOf('@@@') + 3);
  const { nodes, typed, events } = parseSSE(body);
  const ste = (typed.find(t => t.type === 'server_ste_metadata') || {}).metadata || {};
  const entry = {
    turn: idx,
    head: head.trim().slice(0, 400),
    events,
    typed_types: typed.map(t => t.type),
    markers: typed.filter(t => t.type === 'message_marker').map(t => `${t.marker}/${t.event}`),
    url_moderation: typed.filter(t => t.type === 'url_moderation').map(t => ({ url: t.url_moderation_result && t.url_moderation_result.full_url, safe: t.url_moderation_result && t.url_moderation_result.is_safe, blocked: t.url_moderation_result && t.url_moderation_result.is_blocked })),
    beacon: typed.filter(t => t.type === 'beacon_ui_response').map(t => ({ id: t.beacon_id, name: t.beacon_name, ctx: t.action_items && t.action_items[0] && t.action_items[0].action_v2 && t.action_items[0].action_v2.upsell_context_id, title: t.ui_info && t.ui_info.title })),
    intent: {
      turn_use_case: ste.turn_use_case, turn_mode: ste.turn_mode, tool_name: ste.tool_name,
      tool_invoked: ste.tool_invoked, is_search: ste.is_search, did_auto_switch_to_reasoning: ste.did_auto_switch_to_reasoning,
      auto_switcher_race_winner: ste.auto_switcher_race_winner, is_autoswitcher_enabled: ste.is_autoswitcher_enabled,
      search_tool_call_count: ste.search_tool_call_count, search_tool_query_types: ste.search_tool_query_types,
      model_slug: ste.model_slug, requested_model_experience: ste.requested_model_experience, plan_type: ste.plan_type,
      is_multimodal: ste.is_multimodal, did_prompt_contain_image: ste.did_prompt_contain_image, is_first_turn: ste.is_first_turn,
      service: ste.service, server_ttfvt_ms: ste.server_ttfvt_ms,
    },
    n_nodes: nodes.length,
    nodes: nodes.map(summarizeNode),
  };
  report.push(entry);
});

const outPath = (process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : 'out/nodes_report.json');
fs.mkdirSync(require('path').dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 1));
console.log('turns:', report.length, '→', outPath);
report.forEach(e => {
  console.log(`\n=== TURN ${e.turn} === ${e.head.slice(0, 120)}`);
  console.log('  intent:', JSON.stringify(e.intent));
  console.log('  markers:', e.markers.join(' '));
  console.log('  typed:', e.typed_types.join(' '));
  if (e.url_moderation.length) console.log('  urlMod:', e.url_moderation.length, '条');
  if (e.beacon.length) console.log('  beacon:', JSON.stringify(e.beacon));
  console.log('  nodes:');
  e.nodes.forEach(n => {
    console.log(`   - ${n.role} | rec=${n.recipient} | ch=${n.channel} | ct=${n.content_type} | len=${n.text_len} | meta=${Object.keys(n.meta).join(',')}`);
  });
});
