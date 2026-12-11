/* 把若干 SSE 流构建成统一"带意图识别的对话数据集"
 * 用法: node work/build_intent_dataset.js work/live_beijing.sse work/live_hangzhou1.sse work/live_quantum.sse
 * 输出: work/ai_chats_intent_dataset.json
 */
const fs = require('fs');
const { extractTurn } = require('./chatgpt_parse.js');

const files = process.argv.slice(2);
const turns = [];

for (const f of files) {
  const raw = fs.readFileSync(f, 'utf8');
  const t = extractTurn(raw, '', null);

  // 会话/请求元信息（从 typed 事件里取）
  const { parseSSE } = require('./sse_lib.js');
  const { typed, nodes } = parseSSE(raw);
  const msc = typed.find(x => x.type === 'message_stream_complete') || {};
  const ste = (typed.find(x => x.type === 'server_ste_metadata') || {});

  // 图片归一化（content_references 里的 image_group = 联网搜来的图）
  const searched = [], entities = [], citeRefs = [];
  for (const r of t.content_references || []) {
    if (r.type === 'image_group') {
      for (const im of (r.images || [])) {
        const ir = im.image_result || null;
        searched.push({
          slot_query: im.image_search_query || null, layout: r.layout || null, aspect_ratio: r.aspect_ratio || null,
          image_url: ir ? (ir.content_url || ir.thumbnail_url) : null,
          thumb_url: ir ? ir.thumbnail_url : null,
          source_page: ir ? ir.url : null,
          original_content_url: ir ? ir.original_content_url : null,
          title: ir ? ir.title : null, resolved: !!ir
        });
      }
      if (!(r.images || []).length && r.query) for (const q of r.query) searched.push({ slot_query: q, resolved: false });
    } else if (r.type === 'entity') {
      entities.push({ name: r.name || null, category: r.category || null, disambiguation: (r.extra_params || {}).disambiguation || null, id: r.id || null });
    } else if (r.type === 'cite') {
      citeRefs.push({ matched_text: (r.matched_text || '').replace(/[\ue000-\uf8ff]/g, ''), refs: (r.refs || []).map(x => ({ url: x.url, title: x.title })) });
    }
  }

  turns.push({
    // —— 一条"对话数据"的完整形态 ——
    user: t.userText, userSource: t.userTextSource, userMessageId: t.userMessageId,
    assistant: t.assistantTextClean,
    assistantRawLen: t.assistantText.length,
    // —— 意图识别 / 分类层（typed 事件 server_ste_metadata）——
    intent: Object.assign({}, ste.metadata || {}, {
      turn_use_case: ste.metadata && ste.metadata.turn_use_case,
      tool_name: ste.metadata && ste.metadata.tool_name,
      tool_invoked: ste.metadata && ste.metadata.tool_invoked
    }),
    // —— 工具路由层（node.message.recipient / content_type / channel）——
    routing: t.routing,
    // —— 工具产出 ——
    search_queries: t.tools.search_queries,
    search_results: t.tools.search_results,
    images_searched: searched,
    images_generated: t.tools.images,
    entities, callsites: citeRefs, tool_calls: t.tools.tool_calls,
    cot: t.tools.cot, reasoning_recap: t.tools.reasoning_recap,
    inline_markers: t.inline_markers,
    // —— 其它服务端事件 ——
    markers_stage: t.markers, moderation: t.moderation, beacons: t.beacons,
    conversation_id: msc.conversation_id || null,
    title: t.title, node_count: t.node_count, source_file: f
  });
}

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/ai_chats_intent_dataset.json', JSON.stringify(turns, null, 1));
console.log('写出 out/ai_chats_intent_dataset.json ', fs.statSync('out/ai_chats_intent_dataset.json').size, 'bytes\n');
for (const [i, t] of turns.entries()) {
  console.log(`=== 第 ${i + 1} 条 ===`);
  console.log('  user      :', t.user, `[${t.userSource}]`);
  console.log('  assistant :', (t.assistant || '').slice(0, 50).replace(/\n/g, ' '), '... (len=' + t.assistant.length + ')');
  console.log('  意图分类  : turn_use_case=' + t.intent.turn_use_case + ' / turn_mode=' + t.intent.turn_mode + ' / tool=' + t.intent.tool_name + ' / invoked=' + t.intent.tool_invoked);
  console.log('  模型      : ' + t.intent.model_slug + ' / experience=' + t.intent.requested_model_experience + ' / plan=' + t.intent.plan_type + ' / region=' + t.intent.cluster_region + ' / first_turn=' + t.intent.is_first_turn);
  console.log('  工具路由  :', t.routing.map(r => `${r.role}${r.recipient && r.recipient !== 'all' ? '->' + r.recipient : ''}`).join(' '));
  console.log('  搜索词    :', JSON.stringify(t.search_queries));
  console.log('  搜索结果  :', t.search_results.length, '条 | 搜来的图:', t.images_searched.length, '| 生成的图:', t.images_generated.length, '| 实体:', t.entities.length, '| 引用:', t.callsites.length);
  console.log('  CoT       :', t.cot.map(c => c.summary).join(' | '), '| 摘要:', t.reasoning_recap && t.reasoning_recap.content);
  console.log('  URL审核   :', t.moderation.length, '条 | 阶段:', t.markers_stage.join(' '));
  console.log('  正文标记  :', Object.keys(t.inline_markers).join(','));
  if (t.images_searched.length) console.log('  图片样例  :', JSON.stringify(t.images_searched[0]).slice(0, 220));
  console.log('');
}
