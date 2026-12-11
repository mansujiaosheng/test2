# ChatGPT 网页对话数据抓取

用浏览器 Hook 截获 `chatgpt.com` 的 SSE 流，还原一次问答里全部可得的字段：用户提问、AI 正文、意图分类、工具路由、搜索词、检索结果、图片、实体、思考过程（CoT）、URL 审核、商业意图、会话令牌。

做法是黑盒 Hook：在浏览器网络层拿到原始字节流，用一套状态机解析，离线与在线两处实现同一套口径。全程只读 `fs`，无第三方依赖。

---

## 一、解决什么问题

目标是拿到一次对话的完整决策链。下表列出需要的字段与它们的可得位置：

| 需要的字段 | 页面 DOM | 公开 API | SSE 流 |
|---|---|---|---|
| 用户提问 | 有 | — | 有 |
| AI 回答正文 | 有 | — | 有 |
| 意图分类（聊天 / 检索 / 画图 / 多模态） | — | — | 有 |
| 工具路由（这次回答走了哪条渲染链路） | — | — | 有 |
| 联网时实际使用的搜索词 | — | — | 有 |
| 检索到的网页列表 | — | — | 有 |
| 思考过程 CoT 摘要 | 折叠可见 | — | 有 |
| 每条 URL 的安全审核结果 | — | — | 有 |
| 商业意图打分 | — | — | 有 |

五个字段卡点决定了这套实现的做法：

1. **没有公开 HTTP API。** 数据只走网页自己那条流式请求 `POST /backend-api/f/conversation`。
2. **响应体是私有压缩流 `delta_encoding v1`。** 每条 `data:` 是一个 JSON-Patch 片段，操作符 `o` 与路径 `p` 都允许省略（复用上一次的值），解析必须带状态机。
3. **字段散落在三处。** `node` 节点承载消息体，`typed` 事件承载意图、审核与阶段，正文里的私有 Unicode 标记承载图片槽位、实体与跨轮引用。三处都收齐才是完整数据。
4. **请求带会话态。** 含 `OpenAI-Sentinel-*` 令牌与设备指纹，脱离页面上下文重放不可行，因此选择在浏览器内 Hook。
5. **注入时机严格。** 页面模块初始化时就缓存了原始 `fetch` 引用，包装必须发生在它之前。

## 二、输出样例

一条对话解析成如下结构，约 20 个维度：

```jsonc
{
  "user": "长沙今天天气怎么样", "userSource": "sse:input_message",
  "assistant": "长沙今天……",
  "intent": {                                  // 意图分类层
    "turn_use_case": "search",                 //   text / search / image gen / multimodal
    "tool_name": "SonicBrowserTool",           //   联网检索工具名
    "tool_invoked": true,
    "model_slug": "gpt-5-6", "plan_type": "free", "cluster_region": "westus3"
  },
  "routing": [                                 // 工具路由层
    {"role":"system","recipient":"all"},
    {"role":"assistant","recipient":"web"},
    {"role":"assistant","recipient":"web.run"}
  ],
  "search_queries": ["长沙 今天天气 2026年9月18日"],
  "search_results": [ {"url":"…","title":"…"} ],
  "images_searched": [ {"image_url":"…","source_page":"…","title":"…"} ],
  "entities": [ {"name":"长沙","category":"place"} ],
  "cot": [ {"summary":"正在搜索 13 个网站"} ],
  "moderation": [ {"url":"…","verdict":"…"} ],
  "markers_stage": ["search_start","cot_token","user_visible_token","final_channel_token","last_token"],
  "inline_markers": {"image_group":1,"entity":2,"cite":3,"genui":1}
}
```

## 三、数据流

```
浏览器页面
   │  POST /backend-api/f/conversation        （fetch，携带会话态）
   ▼
  SSE 流  ──►  ① delta 状态机（补全省略的 o/p）
               │
               ├─► ② node 数组   → 正文 / recipient 路由 / metadata
               ├─► ③ typed 事件  → 意图 / 审核 / beacon / 令牌 / 阶段
               └─► ④ 私有标记    → 图片槽位 / 实体 / 跨轮引用
                          │
                          ▼
                  统一 turn 结构（Hook 实时 / Node 离线 同一套口径）
```

解析逻辑有两份实现：**浏览器内联版**（`chatgpt_hook_v5.js`）与**独立离线版**（`sse_lib.js` + `chatgpt_parse.js`）。`verify_hook_v5.js` 用假 `fetch` 把真实 SSE 喂给 Hook，逐字段比对两份实现，22 项全部一致。

## 四、快速开始

需要 Node.js，只使用内置 `fs` / `path`。

```bash
# 1) 离线解析一条 SSE（仓库自带样本）
node src/chatgpt_parse.js samples/sample_quantum.sse

# 2) node 级全保真 dump（角色 / 路由 / content_type / 元数据 / typed 事件）
node src/nodes_full.js samples/sample_quantum.sse

# 3) 交付级自检：Hook 内联解析器 vs 离线解析器
node src/verify_hook_v5.js samples/sample_quantum.sse

# 4) 构建数据集
node src/build_intent_dataset.js samples/sample_quantum.sse
```

产物统一写到 `out/`。

### 浏览器内实时抓取

```js
// 1) 以 document-start 注入 src/chatgpt_hook_v5.js 的全文
// 2) 全量刷新页面（原因见坑 1）
// 3) 发一条消息，然后读：
window.__ai_chat        // 数组，每轮一条
window.__ai_chat_last   // 最后一轮
```

## 五、三个关键实现

### 1. delta 状态机要补全省略的 `o` / `p`

```jsonc
{"o":"add","p":"","v":{...}}      // 完整形式
{"v":[...],"c":...}               // 省略 o 和 p，复用上一次的值（批量 patch）
```

实现上维护 `lastOp` / `lastPath`，每帧先补全再判断，最后更新状态。`add` 同样会省略 `o`，所以筛节点时要用补全后的 `op`，直接用 `o.o === "add"` 会漏掉整批节点。

### 2. `append` 按目标类型分派

| 目标值类型 | 追加值类型 | 行为 |
|---|---|---|
| string | string | 拼接 |
| array | array | concat |
| array | 标量 | push |
| object | object | Object.assign merge |

这四种分支由服务端逐个用到，照抄即可得到与原始流一致的终态。

### 3. 用户提问的三级取值

```
① typed 事件 input_message.content.parts   ← 首选，9/9 真实样本命中
② SSE 里 role = user 的节点                ← 次选（可能是历史轮）
③ 请求体 request.messages[]                ← 兜底（语义 = 本次提问）
```

输出里带 `userTextSource` 标明本次用的是哪一级，便于回归定位。

## 六、踩过的坑

### 坑 1：Hook 装上了，请求抓不到

**现象**：`window.fetch` 包装后发消息，捕获数组始终为空。
**原因**：页面模块在初始化阶段就把原始 `fetch` 存进了自己的闭包，后续包装 `window.fetch` 影响不到它。
**修法**：document-start 注入（页面脚本执行前），注入后全量重载页面。

### 坑 2：节点数被数成 0，得出「SSE 里没有 user」的结论

**现象**：用 `if (o.o === "add")` 筛节点，得到 0 个 `role=user` 节点，据此写了「user 不在响应里」。
**原因**：后续批量包只有 `{"v":[...]}`，省略了 `o` 和 `p`。
**修法**：补全状态机后重新统计，user 节点一直都在。这一条影响了后续两版解析器的取值顺序。

### 坑 3：`append` 当字符串拼接，metadata 变成 `"[object Object]"`

**现象**：解析出的节点 `metadata` 是一个字符串，`content_references` 等键全部消失，并且流末看起来「数据被清空」。
**原因**：`{"o":"append","p":"/message/metadata","v":{...}}` 落到 object 上是 merge，按字符串拼接会把对象转成 `"[object Object]"`。
**修法**：按目标类型分派 append。修正后遍历全部操作，原始流只有 1 条 `remove`，删的是 `/content_references/4/invalid`，数组从未被清空。

### 坑 4：typed 事件被当成节点，后续 patch 打错对象

**现象**：解析到中段时正文串位，节点属性互相污染。
**原因**：`input_message` / `message_marker` / `server_ste_metadata` 同样走 `data:` 行，但没有 `v` 字段，属于 typed 事件。
**修法**：先判 `type && !o && v === undefined && p === undefined`，分流成 typed 事件，再进 delta 状态机。

### 坑 5：正文里混着看不见的私有标记

**现象**：正文中夹带 `\ue200<type>\ue202<json>\ue201` 三段式标记，直接输出会带上乱码字符。
**原因**：`image_group` / `entity` / `cite` / `genui` 四类结构信息以标记形式内联在正文里。
**修法**：先提取成 `inline_markers`，再清理正文，两部分都保留。

### 坑 6：写完文本立刻点发送，消息实际没发出

**现象**：`/conversation/init` 返回 200，界面进入「思考中」并停在此状态，刷新后会话消失，`/f/conversation` 无对应请求。
**原因**：`#prompt-textarea` 是 ProseMirror，`execCommand("insertText")` 之后 React 尚未提交，此时点击发送只产生乐观本地渲染。
**修法**：插入文本后等约 900ms 让框架提交，再用工具级真实点击 `#composer-submit-button`（该按钮在有文本时才渲染）。这条排查花的时间最多，一开始怀疑风控，实际是前端时序。

### 坑 7：DOM 的 `.click()` 发不出消息

**现象**：`document.querySelector("#composer-submit-button").click()` 无反应。
**原因**：React 合成事件系统接管了点击，原生 click 不触发提交流程。
**修法**：改用浏览器自动化工具级的点击。

### 坑 8：流结束读取抛 `AbortError`

**现象**：`reader.read()` 抛 `AbortError`，流程中断。
**原因**：SSE 结束时响应体被 abort，这是流的正常收尾路径。
**修法**：读到 `[DONE]` 即视为完成并退出循环，把 `AbortError` 归入收尾分支。

### 坑 9：自定义注入脚本会替换掉内置注入

**现象**：传了自定义脚本后，先前注册的内置注入对象在刷新后变成 `null`。
**原因**：同一页面只保留最后一次注册的注入脚本。
**修法**：需要两者共存时，把逻辑写进同一个脚本。

## 七、目录结构

```
src/
  chatgpt_hook_v5.js      浏览器内 Hook（document-start，自包含解析器）
  sse_lib.js              SSE 解析库（delta 状态机 + 关键字段快照）
  chatgpt_parse.js        离线 turn 级解析器（一次问答 → 一条结构化数据）
  nodes_full.js           离线 node 级全保真 dump（侦察与写规格用）
  verify_hook_v5.js       交付级自检：两份解析器逐字段互证（22 项）
  build_intent_dataset.js 多条 SSE → 统一数据集
  dump_typed.js           只 dump typed 事件（定位意图层）
  dump_detail.js          节点明细（搜索词 / CoT / 图片）
  enumerate_sse.js        穷举流里所有内部信号（换站侦察首选）
samples/
  sample_quantum.sse      真实样本（一条 text 意图的完整流）
out/                      运行产物（已 gitignore）
```

## 八、局限与后续

- 协议由逆向得出，站点改版后需同步更新；改动通常落在 typed 事件与 `content_references` 结构上。
- `beacon_ui_response`（商业意图）目前基于关联推断，样本量偏少，后续需要补 3~5 条高意图样本定稿。
- 覆盖范围是网页版 `chatgpt.com`。
- 用途为学习与研究，实际使用请遵守目标站点服务条款。
