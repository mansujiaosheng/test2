/* ChatGPT 全量对话抓取 hook v5（document-start 注入 / 也页面内直接 eval）
 * 覆盖 window.fetch，拦截 POST /backend-api/f/conversation 的 SSE 流，
 * 实时产出：意图分类 / 工具路由 / 搜索词 / 搜索结果 / 图片 / 实体 / 工具调用 / CoT / 审核 / 商业化 beacon / 最终答复
 * 结果在 window.__ai_chat（数组，每轮一条）与 window.__ai_chat_last（最后一条）
 */
(function () {
  if (window.__ai_chat && window.__ai_chat.__v5) return 'already';
  var KEY_RE = /\/backend-api\/f\/conversation(\?|$)/;
  var RICH = ['content_references', 'search_result_groups', 'safe_urls', 'citations', 'tool_icons'];

  // ---------- JSON-Pointer ----------
  function pget(o, p) {
    if (!p) return o;
    var s = p.split('/').slice(1).map(function (x) { return x.replace(/~1/g, '/').replace(/~0/g, '~'); });
    for (var i = 0; i < s.length; i++) { if (o == null) return undefined; o = Array.isArray(o) ? o[+s[i]] : o[s[i]]; }
    return o;
  }
  function pset(o, p, v) {
    if (!p) return v;
    var s = p.split('/').slice(1).map(function (x) { return x.replace(/~1/g, '/').replace(/~0/g, '~'); });
    var c = o;
    for (var i = 0; i < s.length - 1; i++) {
      if (c[s[i]] == null) c[s[i]] = /^\d+$/.test(s[i + 1]) ? [] : {};
      c = c[s[i]];
    }
    var l = s[s.length - 1];
    if (Array.isArray(c)) c[+l] = v; else c[l] = v;
    return o;
  }
  function pdel(o, p) {
    if (!p) return o;
    var s = p.split('/').slice(1).map(function (x) { return x.replace(/~1/g, '/').replace(/~0/g, '~'); });
    var c = o;
    for (var i = 0; i < s.length - 1; i++) { if (c == null) return o; c = c[s[i]]; }
    var l = s[s.length - 1];
    if (Array.isArray(c)) c.splice(+l, 1); else if (c && typeof c === 'object') delete c[l];
    return o;
  }
  // ChatGPT 私有 append 语义：string→concat / array+array→concat / array+标量→push / object→merge
  function app(t, p, v) {
    var prev = pget(t, p), nxt;
    if (Array.isArray(prev)) { if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) prev.push(v[i]); } else prev.push(v); return; }
    if (typeof prev === 'string') { pset(t, p, prev + (typeof v === 'string' ? v : JSON.stringify(v))); return; }
    if (prev && typeof prev === 'object' && v && typeof v === 'object' && !Array.isArray(v)) { for (var k in v) prev[k] = v[k]; return; }
    pset(t, p, v);
  }
  function snap(n) {
    var md = n && n.message && n.message.metadata;
    if (!md || typeof md !== 'object') return;
    n.__rich = n.__rich || {}; n.__rc = (n.__rc || 0) + 1;
    for (var i = 0; i < RICH.length; i++) {
      var k = RICH[i], v = md[k]; if (v == null) continue;
      var len = Array.isArray(v) ? v.length : Object.keys(v).length;
      var b = n.__rich[k], bl = b ? (Array.isArray(b.value) ? b.value.length : Object.keys(b.value).length) : -1;
      if (len > bl) { var s; try { s = JSON.parse(JSON.stringify(v)); } catch (e) { s = v; } n.__rich[k] = { value: s, len: len }; }
    }
  }
  // ---------- delta_encoding v1 ----------
  function parseSSE(text) {
    var nodes = [], typed = [], cur = null, lOp = 'add', lP = '';
    var lines = text.split('\n');
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li].replace(/\r$/, ''); if (line.indexOf('data:') !== 0) continue;
      var s = line.slice(5).trim(); if (!s || s === '[DONE]') continue;
      var j; try { j = JSON.parse(s); } catch (e) { continue; }
      if (typeof j === 'string') continue;
      if (j && j.type && j.o === undefined && j.v === undefined && j.p === undefined) { typed.push(j); continue; }
      var hO = j && 'o' in j, hP = j && 'p' in j, hV = j && 'v' in j;
      if (hO) lOp = j.o; if (hP) lP = j.p;
      if (!hO && !hP && hV && j.v && typeof j.v === 'object' && !Array.isArray(j.v) && j.v.message) { lOp = 'add'; lP = ''; }
      var op = hO ? j.o : lOp, p = hP ? j.p : lP;
      if (op === 'add' && p === '') { cur = JSON.parse(JSON.stringify(j.v)); nodes.push(cur); snap(cur); continue; }
      if (!cur) continue;
      try {
        if (op === 'append') app(cur, p, j.v);
        else if (op === 'add' || op === 'replace') pset(cur, p, j.v);
        else if (op === 'remove') pdel(cur, p);
        else if (op === 'patch' || op === 'batch') {
          var list = Array.isArray(j.v) ? j.v : [j.v];
          for (var x = 0; x < list.length; x++) {
            var sub = list[x]; if (!sub || typeof sub !== 'object') continue;
            var sp = sub.p !== undefined ? sub.p : p, so = sub.o || 'replace';
            if (so === 'append') app(cur, sp, sub.v);
            else if (so === 'remove') pdel(cur, sp);
            else pset(cur, sp, sub.v);
          }
        }
        snap(cur);
      } catch (e) {}
    }
    return { nodes: nodes, typed: typed };
  }
  // ---------- 摘要成"轮次记录" ----------
  function summarize(nodes, typed, req) {
    var ste = {}, i;
    for (i = 0; i < typed.length; i++) if (typed[i].type === 'server_ste_metadata') ste = typed[i].metadata || {};
    function md(n) { return (n.message && n.message.metadata) || {}; }
    function rich(n, k) { return (n.__rich && n.__rich[k]) ? n.__rich[k].value : md(n)[k]; }
    function ct(n) { return n.message && n.message.content && n.message.content.content_type; }
    function rl(n) { return n.message && n.message.author && n.message.author.role; }
    var search_queries = [], search_results = [], tool_calls = [], images = [], cot = [], cites = [], entities = [], refsBest = [], safeUrls = [], recap = null, mod = [], beacons = [];
    for (i = 0; i < nodes.length; i++) {
      var n = nodes[i], m = md(n);
      if (m.search_model_queries && m.search_model_queries.queries) search_queries = search_queries.concat(m.search_model_queries.queries);
      var srg = rich(n, 'search_result_groups');
      if (srg && srg.length) for (var g = 0; g < srg.length; g++)
        for (var e = 0; e < (srg[g].entries || []).length; e++) {
          var en = srg[g].entries[e];
          search_results.push({ domain: srg[g].domain, url: en.url, title: en.title, snippet: en.snippet, pub_date: en.pub_date || null, thumbnail: en.thumbnail_url || null });
        }
      var cr = rich(n, 'content_references');
      if (cr && cr.length > refsBest.length) refsBest = cr;
      var su = rich(n, 'safe_urls'); if (su && su.length > safeUrls.length) safeUrls = su;
      var c = n.message && n.message.content; if (!c) continue;
      if (c.content_type === 'code' && c.text) { var ar; try { ar = JSON.parse(c.text); } catch (e2) { ar = c.text; } tool_calls.push({ tool: n.message.recipient, language: c.language, args: ar }); }
      if (c.content_type === 'multimodal_text' && c.parts) for (var p2 = 0; p2 < c.parts.length; p2++) {
        var pt = c.parts[p2]; if (!pt || typeof pt === 'string') continue;
        if (pt.content_type === 'image_asset_pointer') {
          var dm = (pt.metadata && pt.metadata.dalle) || {}, gm = (pt.metadata && pt.metadata.generation) || {};
          images.push({
            kind: 'generated', asset_pointer: pt.asset_pointer, title: m.image_gen_title || null,
            gen_id: dm.gen_id || gm.gen_id || null, width: pt.width, height: pt.height, mime: pt.mime_type,
            size_bytes: pt.size_bytes, prompt: dm.prompt || null,
            url: 'https://chatgpt.com/backend-api/estuary/content?id=' + encodeURIComponent(pt.asset_pointer || '')
          });
        }
      }
      if (c.content_type === 'thoughts' && c.thoughts) for (var t2 = 0; t2 < c.thoughts.length; t2++) cot.push({ summary: c.thoughts[t2].summary, content: c.thoughts[t2].content || null, finished: c.thoughts[t2].finished });
      if (c.content_type === 'reasoning_recap') recap = { content: c.content, sec: m.finished_duration_sec || null };
    }
    // content_references → 图片/实体/引用
    for (i = 0; i < refsBest.length; i++) {
      var r = refsBest[i]; if (!r) continue;
      if (r.type === 'image_group') {
        var ims = r.images || [];
        for (var q = 0; q < ims.length; q++) {
          var ir = ims[q].image_result || null;
          images.push({
            kind: 'searched', slot_query: ims[q].image_search_query || null, layout: r.layout || null, aspect_ratio: r.aspect_ratio || null,
            image_url: ir ? (ir.content_url || ir.thumbnail_url) : null, thumb_url: ir ? ir.thumbnail_url : null,
            source_page: ir ? ir.url : null, original_content_url: ir ? ir.original_content_url : null,
            title: ir ? ir.title : null, show_url: ir ? ir.show_url : null, resolved: !!ir
          });
        }
        if (!ims.length && r.query) for (var q2 = 0; q2 < r.query.length; q2++) images.push({ kind: 'searched', slot_query: r.query[q2], resolved: false });
      } else if (r.type === 'entity') {
        entities.push({ name: r.name || null, category: r.category || null, disambiguation: (r.extra_params && r.extra_params.disambiguation) || null, id: r.id || null });
      } else if (r.type === 'cite') {
        cites.push({ matched_text: (r.matched_text || '').replace(/[\ue000-\uf8ff]/g, ''), refs: (r.refs || []).map(function (x) { return { url: x.url, title: x.title, attribution: x.attribution }; }) });
      }
    }
    // 最终答复
    var finals = nodes.filter(function (n) { return rl(n) === 'assistant' && ct(n) === 'text'; });
    var fin = null;
    for (i = 0; i < finals.length; i++) if (finals[i].message.channel === 'final') fin = finals[i];
    if (!fin) fin = finals[finals.length - 1] || null;
    var rawText = fin ? (fin.message.content.parts || []).filter(function (x) { return typeof x === 'string'; }).join('') : '';
    var inline = {}, re = /\ue200([a-z_]+)\ue202([\s\S]*?)\ue201/g, mm;
    while ((mm = re.exec(rawText)) !== null) { var kd = mm[1], pl = mm[2]; try { pl = JSON.parse(pl); } catch (e3) {} (inline[kd] = inline[kd] || []).push(pl); }
    // user 提问：① SSE typed input_message ② SSE user 节点 ③ 请求体
    var userText = null, userTextSource = null, userMsgId = null;
    var im = null;
    for (i = 0; i < typed.length; i++) if (typed[i].type === 'input_message') im = typed[i];
    if (im) {
      var ip = ((((im.input_message || {}).content || {}).parts) || []).filter(function (x) { return typeof x === 'string'; }).join('');
      if (ip) { userText = ip; userTextSource = 'sse:input_message'; userMsgId = (im.input_message || {}).id || null; }
    }
    if (!userText) for (i = 0; i < nodes.length; i++) {
      if (rl(nodes[i]) !== 'user') continue;
      var np = ((nodes[i].message.content || {}).parts || []).filter(function (x) { return typeof x === 'string'; }).join('');
      if (np) { userText = np; userTextSource = 'sse:user_node'; userMsgId = nodes[i].message.id || null; break; }
    }
    if (!userText) {
      var ms = (req && req.messages) || [];
      for (i = ms.length - 1; i >= 0; i--) {
        var m2 = ms[i]; var rl2 = m2 && m2.author && m2.author.role;
        if (rl2 && rl2 !== 'user') continue;
        var t3 = ((m2 && m2.content && m2.content.parts) || []).filter(function (x) { return typeof x === 'string'; }).join('');
        if (t3) { userText = t3; userTextSource = 'request:messages'; break; }
      }
    }
    return {
      ts: Date.now(), url: 'https://chatgpt.com/backend-api/f/conversation',
      userText: userText, userTextSource: userTextSource, userMessageId: userMsgId, request: req,
      intent: {
        turn_use_case: ste.turn_use_case, turn_mode: ste.turn_mode, tool_name: ste.tool_name, tool_invoked: ste.tool_invoked,
        is_search: ste.is_search, search_tool_call_count: ste.search_tool_call_count, search_tool_query_types: ste.search_tool_query_types,
        did_auto_switch_to_reasoning: ste.did_auto_switch_to_reasoning, auto_switcher_race_winner: ste.auto_switcher_race_winner,
        is_autoswitcher_enabled: ste.is_autoswitcher_enabled, model_slug: ste.model_slug, requested_model_experience: ste.requested_model_experience,
        plan_type: ste.plan_type, is_multimodal: ste.is_multimodal, did_prompt_contain_image: ste.did_prompt_contain_image,
        is_first_turn: ste.is_first_turn, service: ste.service, server_ttfvt_ms: ste.server_ttfvt_ms
      },
      routing: nodes.map(function (n) { return { role: rl(n), recipient: n.message && n.message.recipient, channel: n.message && n.message.channel, content_type: ct(n), message_type: md(n).message_type || null }; }),
      search_queries: search_queries, search_results: search_results,
      images: images, entities: entities, cites: cites,
      tool_calls: tool_calls, cot: cot, reasoning_recap: recap,
      inline_markers: inline,
      moderation: typed.filter(function (t) { return t.type === 'url_moderation'; }).map(function (t) { return t.url_moderation_result; }),
      beacons: typed.filter(function (t) { return t.type === 'beacon_ui_response'; }).map(function (t) { return { id: t.beacon_id, name: t.beacon_name, title: t.ui_info && t.ui_info.title, action: t.action_items && t.action_items[0] && t.action_items[0].action_enum }; }),
      markers: typed.filter(function (t) { return t.type === 'message_marker'; }).map(function (t) { return t.marker + '/' + t.event; }),
      title: (typed.filter(function (t) { return t.type === 'title_generation'; }).slice(-1)[0] || {}).title || null,
      content_references_count: refsBest.length, safe_urls: safeUrls,
      assistantText: rawText, assistantTextClean: rawText.replace(/\ue200[\s\S]*?\ue201/g, '').replace(/\ue201/g, '').trim()
    };
  }

  // ---------- fetch hook ----------
  var orig = window.fetch;
  window.fetch = function () {
    var a = arguments, url = '', init = a[1] || {};
    try { url = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || ''; } catch (e) {}
    var p = orig.apply(window, a);
    if (!KEY_RE.test(url)) return p;
    var req = null; try { req = init.body ? JSON.parse(init.body) : null; } catch (e) {}
    var rec = { url: url, request: req, raw: '', done: false, err: null };
    window.__ai_chat_raw = window.__ai_chat_raw || []; window.__ai_chat_raw.push(rec);
    p.then(function (resp) {
      rec.status = resp.status;
      var ct2 = (resp.headers && resp.headers.get && resp.headers.get('content-type')) || '';
      if (ct2.indexOf('event-stream') < 0) {
        resp.clone().text().then(function (t) { rec.raw = t; rec.done = true; }).catch(function (e) { rec.err = '' + e; });
        return;
      }
      try {
        var rd = resp.clone().body.getReader(), dec = new TextDecoder();
        (function pump() {
          rd.read().then(function (r) {
            if (r.done) { rec.done = true; finish(rec); return; }
            rec.raw += dec.decode(r.value, { stream: true });
            pump();
          }).catch(function (e) { rec.err = '' + e; rec.done = true; finish(rec); });
        })();
      } catch (e) { rec.err = '' + e; rec.done = true; }
    }).catch(function (e) { rec.err = '' + e; rec.done = true; });
    return p;
  };
  function finish(rec) {
    try {
      var r = parseSSE(rec.raw);
      var turn = summarize(r.nodes, r.typed, rec.request);
      turn.status = rec.status;
      window.__ai_chat.push(turn);
      window.__ai_chat_last = turn;
      if (typeof window.__ai_chat_onTurn === 'function') { try { window.__ai_chat_onTurn(turn); } catch (e) {} }
    } catch (e) { rec.parseErr = '' + e; }
  }
  window.__ai_chat = window.__ai_chat || [];
  window.__ai_chat.__v5 = true;
  return 'v5 installed';
})();
