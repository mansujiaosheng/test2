// 完整 dump SSE 里所有 typed 事件（non-patch）的真实值
const fs = require('fs');
const file = process.argv[2] || 'samples/sample_quantum.sse';
const raw = fs.readFileSync(file, 'utf8');
for (const line of raw.split(/\r?\n/)) {
  if (!line.startsWith('data:')) continue;
  const p = line.slice(5).trim();
  if (!p || p === '[DONE]' || p === '"v1"') continue;
  let j; try { j = JSON.parse(p); } catch (e) { continue; }
  if (typeof j === 'string') continue;
  if (j.type && !j.o && j.v === undefined && j.p === undefined) {
    console.log('--- typed:' + j.type + ' ---');
    console.log(JSON.stringify(j, null, 1));
  }
}
