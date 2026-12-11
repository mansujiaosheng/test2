/* 离线验证 chatgpt_hook_v5.js（hook 内联解析器 vs 独立离线解析器 sse_lib/chatgpt_parse）
 * 用法: node work/verify_hook_v5.js <sse文件> [请求体json]
 */
const fs = require('fs');

const ssePath = process.argv[2] || 'samples/sample_quantum.sse';
const reqPath = process.argv[3] || null;
const sseRaw = fs.readFileSync(ssePath, 'utf8');
let reqBody = null;
try { if (reqPath) reqBody = JSON.parse(fs.readFileSync(reqPath, 'utf8')); } catch (e) {}

globalThis.window = globalThis;
window.fetch = async function () {
  return new Response(sseRaw, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
(0, eval)(fs.readFileSync(require('path').join(__dirname, 'chatgpt_hook_v5.js'), 'utf8'));
console.log('hook 加载 __ai_chat.__v5 =', window.__ai_chat && window.__ai_chat.__v5);

// 独立离线解析器对 content_references 归一化出的图片（与 hook 同口径）
const offImages = off => {
  const out = [];
  for (const r of off.content_references || []) {
    if (r.type !== 'image_group') continue;
    for (const im of (r.images || [])) {
      const ir = im.image_result || null;
      out.push({
        slot_query: im.image_search_query || null,
        image_url: ir ? (ir.content_url || ir.thumbnail_url) : null,
        thumb_url: ir ? ir.thumbnail_url : null,
        source_page: ir ? ir.url : null,
        original_content_url: ir ? ir.original_content_url : null,
        title: ir ? ir.title : null
      });
    }
  }
  return out;
};

(async () => {
  await window.fetch('/backend-api/f/conversation', { method: 'POST', body: JSON.stringify(reqBody || {}) });
  for (let i = 0; i < 100 && window.__ai_chat.length === 0; i++) await new Promise(r => setTimeout(r, 50));
  const turn = window.__ai_chat[0];
  if (!turn) { console.log('!! hook 未产出'); process.exit(1); }

  const { extractTurn } = require('./chatgpt_parse.js');
  const off = extractTurn(sseRaw, '', reqBody);

  const hookImgs = turn.images.filter(i => i.kind === 'searched');
  const offImgs = offImages(off);

  const checks = [];
  const eq = (name, a, b) => checks.push([name, JSON.stringify(a) === JSON.stringify(b), a, b]);
  eq('userText', off.userText, turn.userText);
  eq('userTextSource', 'sse:input_message', turn.userTextSource);
  eq('assistantText 逐字节', off.assistantText, turn.assistantText);
  eq('assistantTextClean', off.assistantTextClean, turn.assistantTextClean);
  eq('intent.turn_use_case', off.intent.turn_use_case, turn.intent.turn_use_case);
  eq('intent.tool_name', off.intent.tool_name, turn.intent.tool_name);
  eq('intent.tool_invoked', off.intent.tool_invoked, turn.intent.tool_invoked);
  eq('intent.model_slug', off.intent.model_slug, turn.intent.model_slug);
  eq('search_queries', off.tools.search_queries, turn.search_queries);
  eq('search_results.url 列表', off.tools.search_results.map(r => r.url), turn.search_results.map(r => r.url));
  eq('search_results.title 列表', off.tools.search_results.map(r => r.title), turn.search_results.map(r => r.title));
  eq('图片(searched) 关键字段', offImgs, hookImgs.map(i => ({
    slot_query: i.slot_query, image_url: i.image_url, thumb_url: i.thumb_url,
    source_page: i.source_page, original_content_url: i.original_content_url, title: i.title
  })));
  eq('entities (name/category/disambiguation)', off.content_references.filter(r => r.type === 'entity').map(e => [e.name, e.category, (e.extra_params || {}).disambiguation]),
    turn.entities.map(e => [e.name, e.category, e.disambiguation]));
  eq('content_references 数', off.content_references.length, turn.content_references_count);
  eq('safe_urls', off.safe_urls, turn.safe_urls);
  eq('moderation', off.moderation, turn.moderation);
  eq('markers', off.markers, turn.markers);
  eq('inline_markers', off.inline_markers, turn.inline_markers);
  eq('cot', off.tools.cot, turn.cot);
  eq('reasoning_recap.content', off.tools.reasoning_recap && off.tools.reasoning_recap.content, turn.reasoning_recap && turn.reasoning_recap.content);
  eq('routing', off.routing, turn.routing.map(r => ({ role: r.role, recipient: r.recipient, channel: r.channel, content_type: r.content_type, message_type: r.message_type })));

  let bad = 0;
  for (const [name, ok, a, b] of checks) {
    if (!ok) { bad++; console.log('❌', name, '\n   offline=', JSON.stringify(a).slice(0, 200), '\n   hook   =', JSON.stringify(b).slice(0, 200)); }
    else console.log('✅', name);
  }
  console.log(bad ? `\n!! ${bad} 项不一致` : '\n✅ 全部一致（hook 内联解析器 == 独立离线解析器）');
  fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/_hook_v5_offline_turn.json', JSON.stringify(turn, null, 1));
})();
