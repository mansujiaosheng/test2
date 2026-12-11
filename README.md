# ChatGPT 网页对话数据抓取

用浏览器 Hook 拦下 `chatgpt.com` 的 SSE 流，把一次问答里**所有**能拿到的结构化信息完整还原：
用户提问、AI 正文、**意图分类**、**工具路由**、**搜索词**、检索结果、图片、实体、**思考过程（CoT）**、URL 审核、商业意图、令牌。

纯黑盒：不反混淆、不逆 WASM、不碰加密参数。核心只有一句话 —— **目标不是"懂它"，是"拿到它的入参出参"。**

---

## 一、这个仓库解决什么问题

### 需求

公司要一份 ChatGPT 网页版的对话数据，用于分析和建模。看上去是"抓问答"，实际要的是**一次对话的完整决策链**：

| 我想要 | 页面 DOM 里有吗 | 公开 API 里有吗 |
|---|---|---|
| 用户提问 | 有 | — |
| AI 回答正文 | 有 | — |
| AI 把它判成了什么意图（聊天/检索/画图/多模态） | **没有** | **没有** |
| AI 调了哪个工具渲染、走了哪条工具路由 | **没有** | **没有** |
| AI 联网时**实际用的搜索词** | **没有** | **没有** |
| 它检索了哪些网页、判定结果多少条 | **没有** | **没有** |
| 思考过程 CoT 摘要 | 有（折叠） | **没有** |
| 每条 URL 的安全审核结果、商业意图打分 | **没有** | **没有** |

### 难点在哪

1. **没有公开 HTTP API**。只能复用网页自己的那条流式请求。
2. **数据不是 JSON**，是私有压缩流：`delta_encoding v1`，每条 `data:` 是一个 **JSON-Patch 片段**，且**允许省略操作符和路径**（复用上一次的值）——不按状态机解析就必然解析错。
3. **数据分散在三处**：`node` 节点（消息体）、`typed` 事件（意图/审核/阶段）、正文里的**私有 Unicode 标记**（图片槽位/实体/引用）。只抓正文会漏掉整个意图层。
4. **不能 curl 重放**：请求带会话态、`OpenAI-Sentinel-*` 令牌、设备指纹，脱离页面上下文重放不可行。
5. **注入时机苛刻**：页面模块初始化时就缓存了原始 `fetch` 引用，晚一步装的 Hook 什么都抓不到。

### 交付结果

一条命令得到一条对话的完整 JSON（约 20 个维度、上百个字段）：

```jsonc
{
  "user": "长沙今天天气怎么样", "userSource": "sse:input_message",
  "assistant": "长沙今天……",
  "intent": {                                  // ← 意图分类层
    "turn_use_case": "search",                 //   text / search / image gen / multimodal
    "tool_name": "SonicBrowserTool",           //   联网检索工具真名
    "tool_invoked": true,
    "model_slug": "gpt-5-6", "plan_type": "free", "cluster_region": "westus3"
  },
  "routing": [                                 // ← 工具路由层
    {"role":"system","recipient":"all"},
    {"role":"assistant","recipient":"web"},    //   分发到检索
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

## 二、数据流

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

同一份解析逻辑有两份实现，互为对照：**浏览器内联版**（`chatgpt_hook_v5.js`）与**独立离线版**（`sse_lib.js` + `chatgpt_parse.js`）。
`verify_hook_v5.js` 用假 `fetch` 把真实 SSE 喂给 Hook，逐字段比对两者，**22 项全绿**才发布。

## 三、快速开始

需要 Node.js（无第三方依赖，只用内置 `fs`/`path`）。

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

所有产物写到 `out/`。

### 浏览器内实时抓取

```js
// 1) 以 document-start 注入 src/chatgpt_hook_v5.js 的全文
// 2) 全量刷新页面（必须重载，见"坑 1"）
// 3) 发一条消息，然后读：
window.__ai_chat        // 数组，每轮一条
window.__ai_chat_last   // 最后一轮
```

## 四、三个关键实现

### 1. 解析 delta 压缩流：`o`/`p` 可以省略

```jsonc
{"o":"add","p":"","v":{...}}      // 完整
{"v":[...],"c":...}               // 省略 o 和 p → 复用上一次的 o/p（批量 patch）
```

必须维护 `lastOp` / `lastPath`，每帧先补全再判断。**`add` 也会省略 `o`** —— 直接用 `o.o === "add"` 筛节点会整片漏掉。

### 2. `append` 是类型分派，不是字符串拼接

| 目标值类型 | 追加值类型 | 正确行为 |
|---|---|---|
| string | string | 拼接 |
| array | array | **concat** |
| array | 标量 | push |
| object | object | **Object.assign merge** |

这条错了会得到 `"[object Object]"`，并伪造出一堆"服务端把数据清空"的假象（见下方旧结论）。

### 3. 用户提问的三级取值

```
① typed 事件 input_message.content.parts   ← 首选，9/9 真实样本命中
② SSE 里 role = user 的节点                ← 次选（可能是历史轮）
③ 请求体 request.messages[]                ← 兜底（语义 = 本次提问）
```

输出里带 `userTextSource` 标明来源，便于回归定位。

## 五、踩过的坑

### 坑 1：Hook 装了却抓不到请求

页面模块在初始化时就持有原始 `fetch` 引用，`eval` 里晚一步包装 `window.fetch` **完全失效**；网络面板式抓包跨导航还会丢。
**修法**：必须 document-start 注入（页面脚本执行前），然后全量重载。

### 坑 2：`add` 操作省略了 `o`/`p`，节点数被数成 0

我一开始用 `if (o.o === "add")` 筛节点，结果"SSE 里一个 user 节点都没有"，并据此写下"user 不在响应里"。
**真相**：后续批量包只有 `{"v":[...]}`，省略了 `o`。补全状态机后 user 节点一直都在。**这是我整个项目最大的一次误判。**

### 坑 3：把 `append` 当字符串拼接，metadata 变成 `"[object Object]"`

`{"o":"append","p":"/message/metadata","v":{...}}` 落到 object 时是 **merge**。当字符串拼接的后果：整个 `metadata` 变成一个字符串，`content_references` 等键全部消失。
**连带伪造出的错误结论**：「服务端在流末把 content_references 清空了」。实际遍历全部操作，只有 1 条 `remove`，删的是 `/content_references/4/invalid`。

### 坑 4：把 typed 事件当成 node 解析，状态机错乱

`input_message` / `message_marker` / `server_ste_metadata` 也是 `data:` 行，但**没有 `v` 字段、不是节点**。当节点解析会让后续 patch 打到错误对象上。
**修法**：先判 `type && !o && v === undefined && p === undefined`，先分流成 typed 事件，再进 delta 状态机。

### 坑 5：正文里藏着看不见的私有标记

正文混着 `\ue200<type>\ue202<json>\ue201` 三段式标记（`image_group` / `entity` / `cite` / `genui`）。
不 strip 掉会污染正文；strip 掉又丢了图片槽位和实体。**修法**：单独提取成 `inline_markers` 再清理正文。

### 坑 6：`execCommand` 写完立刻点发送，消息根本没发出去

`#prompt-textarea` 是 ProseMirror，`execCommand("insertText")` 后 React 还没提交就点发送，只产生**乐观本地渲染**：`/conversation/init` 返回 200，但 `/f/conversation` 压根没发，界面永远停在"思考中"，刷新后会话消失。
**我一度以为被风控了**，实际是前端时序 bug。
**修法**：插入文本 → 等 ~900ms 让框架提交 → 用工具级真实点击（`#composer-submit-button` 只有在有文本时才渲染）。

### 坑 7：DOM 直接 `.click()` 无效

React 合成事件不认 `element.click()`。必须用浏览器自动化工具级的点击。

### 坑 8：流结束读取抛 `AbortError`

SSE 结束时响应体被 abort，`reader.read()` 抛 `AbortError`。这是正常收尾，不是错误，读到 `[DONE]` 即视为完成。

### 坑 9：注入脚本会互相顶掉

工具内置的注入预设与自定义脚本**不能共存** —— 传自定义脚本会替换掉先前注册的注入，刷新后内置对象变 `null`。要两者共存，必须写在同一个脚本里。

## 六、被我自己推翻的三条结论

工程上最有价值的部分不是"抓到了什么"，而是"哪些结论经不起复核"。下面三条都曾被我写进笔记并标注"已验证"：

| 曾经的结论 | 复核后的真相 |
|---|---|
| 服务端在流末把 `content_references` 清空 8→0 | **解析器 bug 的幻觉**。原始流只有 1 条 `remove`，删的是无效子键 |
| 首轮 SSE 不含 user 节点，只能从请求体取 | 9/9 真实流都带 `input_message`，与首轮/续轮无关 |
| `add` 操作一定带 `o`/`p` | 后续批量包会省略，必须补全状态再判断 |

做法是：把结论写成**可执行的断言**（脚本遍历全部样本验证），而不是靠肉眼读一遍流就下结论。

## 七、目录结构

```
src/
  chatgpt_hook_v5.js      浏览器内 Hook（document-start，自包含解析器）
  sse_lib.js              SSE 解析库（delta 状态机 + 关键字段快照）
  chatgpt_parse.js        离线 turn 级解析器（一次问答 → 一条结构化数据）
  nodes_full.js           离线 node 级全保真 dump（侦察/写规格用）
  verify_hook_v5.js       交付级自检：两份解析器逐字段互证（22 项）
  build_intent_dataset.js 多条 SSE → 统一数据集
  dump_typed.js           只 dump typed 事件（找意图层）
  dump_detail.js          节点明细（搜索词 / CoT / 图片）
  enumerate_sse.js        穷举流里所有"内部信号"（换站侦察首选）
samples/
  sample_quantum.sse      真实样本（一条 text 意图的完整流）
out/                      运行产物（已 gitignore）
```

## 八、局限

- 协议为逆向所得，OpenAI 改版即失效；改动通常落在 typeds 事件与 `content_references` 结构上。
- `beacon_ui_response`（商业意图）目前只是相关性推断，置信度中等。
- 只覆盖网页版 `chatgpt.com`，不含 App 端。
- 仅用于学习与研究；实际使用请自行遵守目标站点的服务条款。
