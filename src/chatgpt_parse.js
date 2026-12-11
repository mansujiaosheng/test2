/**
 * ChatGPT 对话全量提取器（Node CLI + 可被 hook 复用逻辑）
 * 用法: node work/chatgpt_parse.js <sse文件> [out.json]
 * 输入可为：纯 SSE 文本，或用 "@@@TURN " 分隔的多轮文件（含 req= 头）
 */
const fs = require('fs');
const { parseSSE, splitTurns } = require('./sse_lib.js');

const FINAL_CT = new Set(['text']);

function flattenSearchResults(groups) {
  const out = [];
  for (const g of groups || []) {
    for (const e of (g.entries || [])) {
      out.push({
        domain: g.domain || (e.attribution || null),
        url: e.url, title: e.title, snippet: e.snippet,
        pub_date: e.pub_date || null, thumbnail: e.thumbnail_url || null,
        ref_type: e.ref_id && e.ref_id.ref_type, ref_index: e.ref_id && e.ref_id.ref_index,
      });
    }
  }
  return out;
}

function extractTurn(body, head, req) {
  const { nodes, typed } = parseSSE(body);
  const ste = (typed.find(t => t.type === 'server_ste_metadata') || {}).metadata || {};
  const pick = n => ((n.message && n.message.metadata) || {});
  const rich = (n, k) => (n.__rich && n.__rich[k] && n.__rich[k].value !== undefined) ? n.__rich[k].value : pick(n)[k];
  const ct = n => (n.message && n.message.content && n.message.content.content_type) || null;
  const role = n => (n.message && n.message.author && n.message.author.role) || null;

  const routing = nodes.map(n => ({
    role: role(n), recipient: n.message && n.message.recipient, channel: n.message && n.message.channel,
    content_type: ct(n), message_type: pick(n).message_type || null,
  }));

  // —— 工具/意图载荷 ——
  const search_queries = [];
  const search_results = [];
  const tool_calls = [];
  const images = [];
  const cot = [];
  let reasoning_recap = null;
  const citations = [];
  let content_references = [];
  let safe_urls = [];

  for (const n of nodes) {
    const md = pick(n);
    if (md.search_model_queries && Array.isArray(md.search_model_queries.queries)) {
      for (const q of md.search_model_queries.queries) if (!search_queries.includes(q)) search_queries.push(q);
    }
    const srg = rich(n, 'search_result_groups');
    if (Array.isArray(srg) && srg.length) search_results.push(...flattenSearchResults(srg));
    const cref = rich(n, 'content_references');
    if (Array.isArray(cref) && cref.length > content_references.length) content_references = cref;
    const su = rich(n, 'safe_urls');
    if (Array.isArray(su) && su.length > safe_urls.length) safe_urls = su;
    const cit = md.citations;
    if (Array.isArray(cit) && cit.length) citations.push(...cit);

    const c = n.message && n.message.content;
    if (!c) continue;
    if (c.content_type === 'code' && typeof c.text === 'string') {
      let args = null; try { args = JSON.parse(c.text); } catch (e) { args = c.text; }
      tool_calls.push({ tool: (n.message.recipient), language: c.language || null, args, raw: c.text.slice(0, 4000) });
    }
    if (c.content_type === 'multimodal_text' && Array.isArray(c.parts)) {
      for (const p of c.parts) {
        if (typeof p === 'string') continue;
        if (p && p.content_type === 'image_asset_pointer') {
          const dm = (p.metadata && p.metadata.dalle) || {};
          const gm = (p.metadata && p.metadata.generation) || {};
          images.push({
            asset_pointer: p.asset_pointer, mime_type: p.mime_type, size_bytes: p.size_bytes,
            width: p.width, height: p.height, gen_id: dm.gen_id || gm.gen_id || null,
            prompt: dm.prompt || null, seed: gm.seed || null, orientation: gm.orientation || null,
            gen_size: gm.gen_size || null, title: md.image_gen_title || null,
            url: 'https://chatgpt.com/backend-api/estuary/content?id=' + encodeURIComponent(p.asset_pointer || ''),
          });
        }
      }
    }
    if (c.content_type === 'thoughts' && Array.isArray(c.thoughts)) {
      for (const t of c.thoughts) cot.push({ summary: t.summary, content: t.content || null, finished: t.finished });
    }
    if (c.content_type === 'reasoning_recap') reasoning_recap = { content: c.content, sec: md.finished_duration_sec || null, type: md.reasoning_recap_type || null };
  }

  // —— 最终答复（channel=final 的 text 节点；无则取最后一个 text assistant）——
  const finals = nodes.filter(n => role(n) === 'assistant' && ct(n) === 'text' && FINAL_CT.has(ct(n)));
  const finalNode = finals.find(n => n.message.channel === 'final') || finals[finals.length - 1] || null;
  let assistantText = finalNode ? (finalNode.message.content.parts || []).filter(p => typeof p === 'string').join('') : '';

  // —— genui / cite / entity / image_group 私有标记 ——
  const markers = {};
  const re = /\ue200([a-z_]+)\ue202([\s\S]*?)\ue201/g;
  let m;
  const text = assistantText;
  while ((m = re.exec(text)) !== null) {
    const kind = m[1]; let payload = m[2];
    try { payload = JSON.parse(payload); } catch (e) {}
    (markers[kind] = markers[kind] || []).push(payload);
  }
  const cleanText = text.replace(/\ue200[\s\S]*?\ue201/g, '').replace(/\ue201/g, '').trim();

  const markersOrder = typed.filter(t => t.type === 'message_marker').map(t => `${t.marker}/${t.event}`);
  const UT = userTextFromTurn(typed, nodes, role, req);
  const allUserMsgs = (nodes || []).filter(n => role(n) === 'user').map(n => ({
    id: n.message.id, recipient: n.message.recipient,
    text: ((n.message.content || {}).parts || []).filter(x => typeof x === 'string').join(''),
    create_time: n.message.create_time,
  }));

  return {
    ts: null,
    request: req || null,
    userText: UT.text, userTextSource: UT.source, userMessageId: UT.id,
    _reqMessages: req && req.messages ? req.messages : null,
    intent: {
      turn_use_case: ste.turn_use_case, turn_mode: ste.turn_mode,
      tool_name: ste.tool_name, tool_invoked: ste.tool_invoked,
      is_search: ste.is_search, search_tool_call_count: ste.search_tool_call_count, search_tool_query_types: ste.search_tool_query_types,
      did_auto_switch_to_reasoning: ste.did_auto_switch_to_reasoning, auto_switcher_race_winner: ste.auto_switcher_race_winner,
      is_autoswitcher_enabled: ste.is_autoswitcher_enabled,
      model_slug: ste.model_slug, requested_model_experience: ste.requested_model_experience, plan_type: ste.plan_type,
      is_multimodal: ste.is_multimodal, did_prompt_contain_image: ste.did_prompt_contain_image,
      is_first_turn: ste.is_first_turn, service: ste.service, server_ttfvt_ms: ste.server_ttfvt_ms,
      product_experience: ste.product_experience, region: ste.region, auto_switcher: ste.auto_switcher_race_winner,
    },
    routing,
    tools: {
      search_queries, search_results, tool_calls, images, cot, reasoning_recap,
    },
    citations, content_references, safe_urls,
    markers: markersOrder,
    inline_markers: markers,
    moderation: typed.filter(t => t.type === 'url_moderation').map(t => t.url_moderation_result),
    beacons: typed.filter(t => t.type === 'beacon_ui_response').map(t => ({
      id: t.beacon_id, name: t.beacon_name, title: t.ui_info && t.ui_info.title,
      upsell_context_id: t.action_items && t.action_items[0] && t.action_items[0].action_v2 && t.action_items[0].action_v2.upsell_context_id,
      action: t.action_items && t.action_items[0] && t.action_items[0].action_enum,
    })),
    title: (typed.filter(t => t.type === 'title_generation').slice(-1)[0] || {}).title || null,
    assistantText,
    assistantTextClean: cleanText,
    node_count: nodes.length,
    all_user_nodes: allUserMsgs,
  };
}

// ---------------- main ----------------
if (require.main === module) {
  const file = process.argv[2] || 'samples/sample_quantum.sse';
  const outFile = process.argv[3] || 'out/ai_chats_full_v2.json';
  const raw = fs.readFileSync(file, 'utf8');
  let turns;
  if (raw.includes('@@@TURN ')) {
    turns = splitTurns(raw).map(t => {
      const reqM = t.head.match(/req=(\{[\s\S]*?\})\s*$/);
      let req = null; try { req = reqM ? JSON.parse(reqM[1]) : null; } catch (e) {}
      const tsM = t.head.match(/ts=(\d+)/);
      const r = extractTurn(t.body, t.head, req);
      r.ts = tsM ? Number(tsM[1]) : null;
      // extractTurn 内部已从 SSE(input_message) 取到 user，仅当为 null 才回落请求体
      if (!r.userText) { r.userText = userTextFromReq(req); r.userTextSource = r.userText ? 'request:messages' : null; }
      return r;
    });
  } else {
    turns = [extractTurn(raw, '', null)];
  }
  fs.mkdirSync(require('path').dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(turns, null, 1));
  console.log('turns:', turns.length, '→', outFile, '(' + fs.statSync(outFile).size + ' bytes)');
  turns.forEach((t, i) => {
    console.log(`\n=== TURN ${i} === 意图: ${t.intent.turn_use_case} / tool=${t.intent.tool_name} / invoked=${t.intent.tool_invoked}`);
    console.log('  user:', (t.userText || '').slice(0, 60), '  [来源:' + (t.userTextSource || '-') + ']');
    console.log('  答复长度:', t.assistantText.length, '| 干净:', t.assistantTextClean.length);
    console.log('  路由:', t.routing.map(r => `${r.role}→${r.recipient}`).join(' '));
    console.log('  搜索词:', JSON.stringify(t.tools.search_queries));
    console.log('  搜索结果:', t.tools.search_results.length, '条 | 图片:', t.tools.images.length, '| 工具调用:', t.tools.tool_calls.length, '| CoT:', t.tools.cot.length);
    if (t.tools.reasoning_recap) console.log('  推理摘要:', t.tools.reasoning_recap.content, t.tools.reasoning_recap.sec + 's');
    if (t.beacons.length) console.log('  商业化 beacon:', JSON.stringify(t.beacons));
    if (t.moderation.length) console.log('  URL 审核:', t.moderation.length, '条');
    console.log('  正文内联标记:', Object.keys(t.inline_markers).join(','));
    console.log('  markers:', t.markers.join(' '));
  });
}
function userTextFromTurn(typed, nodes, role, req) {
  // ① SSE typed input_message（最可靠：服务端回显的本次提问）
  const im = (typed || []).find(t => t.type === 'input_message');
  if (im) {
    const p = ((((im.input_message || {}).content || {}).parts) || []).filter(x => typeof x === 'string').join('');
    if (p) return { text: p, source: 'sse:input_message', id: (im.input_message || {}).id || null };
  }
  // ② SSE 里 role=user 的节点
  for (const n of (nodes || [])) {
    if (role(n) !== 'user') continue;
    const p = ((n.message.content || {}).parts || []).filter(x => typeof x === 'string').join('');
    if (p) return { text: p, source: 'sse:user_node', id: n.message.id || null };
  }
  // ③ 回落：请求体里最后一条 user 消息
  const t = userTextFromReq(req);
  return t ? { text: t, source: 'request:messages', id: null } : { text: null, source: null, id: null };
}

function userTextFromReq(req) {
  const ms = (req && req.messages) || [];
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (typeof m === 'string') return m.replace(/^[a-z_]+:/, '');
    const role = m && m.author && m.author.role;
    if (role && role !== 'user') continue;
    const parts = (m && m.content && m.content.parts) || [];
    const t = parts.filter(p => typeof p === 'string').join('');
    if (t) return t;
  }
  return null;
}
module.exports = { extractTurn, userTextFromReq };
