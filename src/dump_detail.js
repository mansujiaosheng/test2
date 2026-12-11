// 深挖每个节点的 content 与关键 metadata 真值
const fs = require('fs');
const { parseSSE, splitTurns } = require('./sse_lib.js');
const file = process.argv[2] || 'samples/sample_quantum.sse';
const raw = fs.readFileSync(file, 'utf8');
const turns = splitTurns(raw);
const out = [];
turns.forEach((t, ti) => {
  const { nodes, typed } = parseSSE(t.body);
  console.log(`\n############ TURN ${ti} ############`);
  console.log('req:', t.head.slice(0, 300));
  nodes.forEach((n, ni) => {
    const m = n.message || {};
    const md = m.metadata || {};
    const c = m.content || {};
    const txt = (c.parts || []).filter(p => typeof p === 'string').join('');
    console.log(`\n--- node#${ni} role=${m.author && m.author.role} rec=${m.recipient} ch=${m.channel} ct=${c.content_type}`);
    if (txt) console.log('  TEXT:', txt.slice(0, 700));
    if (c.content_type && c.content_type !== 'text') console.log('  CONTENT:', JSON.stringify(c).slice(0, 1500));
    for (const k of ['search_model_queries', 'search_result_groups', 'reasoning_titles', 'reasoning_title', 'inline_cot_expandable_content',
      'reasoning_recap_type', 'finished_duration_sec', 'image_gen_title', 'permissions', 'tool_summary_type', 'tool_icons',
      'citations', 'content_references', 'story_events', 'debug_sonic_thread_id', 'message_type', 'content_references_queries', 'safe_urls']) {
      if (md[k] === undefined) continue;
      const v = md[k];
      const s = JSON.stringify(v);
      console.log(`  meta.${k} =`, s.length > 900 ? s.slice(0, 900) + '…[len ' + s.length + ']' : s);
    }
    // 其余 metadata 键名
    const keys = Object.keys(md).filter(k => !['search_model_queries','search_result_groups','reasoning_titles','reasoning_title','inline_cot_expandable_content','reasoning_recap_type','finished_duration_sec','image_gen_title','permissions','tool_summary_type','tool_icons','citations','content_references','story_events','debug_sonic_thread_id','message_type','safe_urls'].includes(k));
    if (keys.length) console.log('  other meta keys:', keys.join(','));
  });
  const typedDump = typed.filter(x => ['server_ste_metadata','url_moderation','beacon_ui_response','title_generation'].includes(x.type));
  typedDump.forEach(x => console.log('\n  [typed]', JSON.stringify(x).slice(0, 1500)));
  out.push({ turn: ti, head: t.head, nodes, typed });
});
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/nodes_detail.json', JSON.stringify(out, null, 1));
console.log('\n>>> 落盘 work/nodes_detail.json');
