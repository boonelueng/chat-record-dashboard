# dsh-chat-inspector 开发计划

## ① 需求捕获
- 一句话目标：把「聊天记录检查仪表盘」单文件 HTML 开发成 DSH 插件，从侧边栏启动。
- 能力面：工作区/仪表盘（主区域整页）+ 侧边栏入口 + 静态资源托管 + 后端文件持久化。
- 原始 HTML：`聊天记录检查仪表盘-无AI分析.html`（431 行，内联 CSS/JS）。

## ② 形态与分发决策（已与用户确认）
- 启动方式：**侧边栏图标 → 主区域整页**（与「会话」平级）。
- 数据存储：**插件后端/本地文件**（非浏览器 localStorage）。
- 命名：`@local/dsh-chat-inspector`，显示名「聊天记录检查仪表盘」。
- 形态：`bundle-client`（需要浏览器 UI）。
- 分发：本地目录（工作区内 plugins/），包管理器无需（纯 JS，无构建步骤）。

## ③ 配方装配
- **Node half**（`lib/index.js`）：`ctx.inject(['webServer'])` 注册 `/dsh-chat-inspector/*` 前缀路由：
  - `GET /` → 返回 `public/index.html`；
  - `GET /records` → 读取 `~/.dsh/dsh-chat-inspector/records.json`；
  - `POST /records` → 全量写回（同源校验 + 原子写）；
  - `GET /health` → 冒烟健康检查。
- **Client half**（`lib/client.js`）：
  - `main` keyed slot，key=`chat-inspector`，渲染 iframe 指向同一来源的仪表盘；
  - `sidebar.panellist` list slot，id 与 main key 一致，提供侧边栏图标。
  - 图标/页面引用参考 DSH 内置 `dsh-client-ui-schedule`（PANEL_ID + main + sidebar.panellist 同 id）。
- **HTML 适配**：仅把 `localStorage` 读写改为 `fetch('/dsh-chat-inspector/records')`，其余 427 行逻辑原样保留。
- patch：`cordis.patch.yml` insert id/name = 包名；client ModuleLoader id = 包名（三者一致）。

## ④ 本地验证
- JS 语法检查：`node --check lib/index.js` / `node --check lib/client.js`。
- 结构校验：verify_plugin.py（若可用）。
- HTTP 冒烟：启动后 `GET /dsh-chat-inspector/health` 返回 200。

## ⑤ 安装与浏览器冒烟
- ✅ 已安装到 profile web（link 方式，已加入 bundle 列表）。
- ✅ `node --check` 两个 JS 通过。
- ✅ HTTP 全链路实测：`GET /` 返回 HTML、`GET|POST /records` 读写本地文件、`/health` 返回 `{"ok":true}`；测试数据已清空。
- ✅ 侧边栏入口已由用户目视确认：重启 web 后左侧栏**直接显示**「聊天记录检查仪表盘」。
- ✅ 导入实操冒烟（2026-12-10）：从侧边栏进入整页（iframe 渲染正常），导入 `<导入目录>/聊天记录-2026-{09,10,11}.csv` 三个文件。
  - 解析：09月 5750 + 10月 5641 + 11月 约4600 = 约1.6万 行，全部有效（表头带 BOM，字段命中别名映射）。
  - 去重：`sig()` 去掉 约2%重复 → 约1.5万 条。
  - 写入：`POST /records` 返回 200 `{"ok":true,"count":约1.5万}`；回读 `GET /records` 得到 约1.5万 条，一致。
  - 持久化：`$DSH_HOME/dsh-chat-inspector/records.json` 约3.2MB 字节，约1.5万 条；中文编码经 Unicode 码点核对正确（终端 CLI 显示乱码只是 Windows 控制台编码，文件本身正常）。
  - UI 验证：刷新 iframe 后统计卡显示「本机文件 · 约1.5万 条 / 消费者 10 / 会话 约1400 / 时间范围 2026-09-01 ~ 2026-12-09 / 消息类型 5 种」，会话列表与时间线（角色气泡、图片附件）正常渲染。
  - 说明：导入前 records 已有 约5700 条（三个 CSV 的子集），本次为追加去重合并，未丢失既有数据。

## Q1 实现：消息级质检标注（方案C）—— 2026-12-10
- 决策实证：用真实 约1.5万 条 / 约1400 会话跑锚点稳定性；纠正了"筛选影响会话id"的错误表述（实测筛选100%稳定），确认 gap 调大才是丢标注主因（方案A 在 gap=60 存活79.1%、gap=120 存活58.5%）；方案C 消息级全场景100%存活、零迁移。用户拍板选 C。详见 ROADMAP 3.2 节。
- **Host 半**（`lib/index.js`）：把原子写+备份抽象为 `safeWrite(file,value)`；新增 `annotations.json` 读写；新增 `GET|POST /dsh-chat-inspector/annotations`（POST 同源校验）。`node --check` 通过。
- **前端**（`public/index.html`）：新增 `ANN` 状态与 `fetchAnnotations/saveAnnotations`；标注键 `annKey(r)=encodeURIComponent(sig(r))`（避免 sig 的 \u0001 控制字符进 HTML 属性）；消息渲染加"标注"按钮与标签色点；会话列表聚合标签；标签筛选下拉 `fAnnTag`；统计卡加"质检标注"；标注浮层（4 个内置标签 + 备注 + 保存/删除）；清空数据时同步清标注。inline JS 语法校验通过。
- **验证**：
  - Host 路由：直接加载模块 + mock webServer 捕获 handler，实测 GET 空/POST 写入/GET 回读/跨源 403 拒绝/清理，全部通过。
  - 前端 UI：刷新 iframe 后确认——标签筛选下拉存在、201 个标注按钮、7 个统计卡（含"质检标注 0 条"）、约1.5万 条数据正常渲染，无脚本崩溃。
- **"标注保存失败：not found" 的原因与修复（2026-12-10 已解决）**：
  - **原因**：不是前端请求写错，也不是路径/参数不匹配。是 Host 半新增的 `/annotations` 路由属于 Node 侧改动、不热更，当时运行中的 web 仍是旧代码，该路由返回 404 `{"error":"not found"}`，前端 `saveAnnotations` 把这个 404 响应体里的 `error` 抛出，显示成"标注保存失败：not found"。
  - **修复**：无需改代码逻辑——web 重启后新路由即生效。另外补了一处前端容错：`fetchAnnotations` 增加 `!res.ok` 判断，后端未就绪时干净回退到 `{}`，不会把 404 错误体当标注字典吃掉。
  - **验证（重启后实测）**：
    - `GET /annotations` → 200 `{"annotations":{}}`；`POST /annotations` → 200 `{"ok":true}`。
    - 端到端 API：写入 `{tags:["待复核","违规话术"],note:"E2E 验证"}` → GET 回读完全一致 → PASS。
    - 真实 UI：点标注按钮 → 选「待复核」+ 填备注 → 保存 → 落盘到 `annotations.json`（键为 `encodeURIComponent(sig)`）→ 刷新后仍显示（1 个标记按钮、2 个标签 chip、统计卡"待复核 1"）。
    - **稳定性核心验收**：gap 依次调 15 / 60 / 120，标注始终存活（1 marked、2 chips，100%）。
    - 标签筛选：筛「待复核」→ 正确收敛为 1 个会话。
    - 测试标注已清理，最终 `records=约1.5万`、`annotations=0`。
- **附带发现并已修复**：验证过程中发现 `records.json` 曾从 约1.5万 条降为 约4600 条（只剩 11 月），已用三个 CSV 重新导入去重恢复为 约1.5万 条。**这暴露一个真实风险**：`POST /records` 是前端全量覆盖写，若前端只加载到部分数据就保存，会截断数据——已由 P0.1 修复（见下）。

## P0.1 实现：写入安全与备份轮转 —— 2026-12-10
针对上面那次"约1.5万 → 约4600"的真实事故，实现三层保护：

**1. 乐观并发（版本校验）**
- `GET /records` 与 `GET /annotations` 返回 `version`（`长度-sha1前12位`）。
- `POST` 带 `baseVersion`；与服务端当前版本不一致 → **409 `version-mismatch`**，拒绝写入。避免多窗口/旧页面覆盖新数据。

**2. 缩水保护（shrink guard）**
- 全量替换时，若当前 ≥50 条且新数据 < 当前 50% → **409 `shrink-refused`**，不写入。
- 前端弹确认框说明"从 X 条减到 Y 条，通常是加载不完整"；确认后带 `allowShrink:true` 重试。
- 这条直接拦住本次事故：约4600 / 约1.5万 = 29.5% < 50%，会被拒绝。

**3. 多代备份轮转 + 可恢复**
- `safeWrite` 写入前把现有文件轮转为 `records.json.bak-1`，旧的依次后移，保留 **3 代**（`.bak-1..3`）。
- 新增 `GET /backups`（列出各代大小与时间）、`POST /restore`（指定 `file`+`generation` 恢复）。
- 恢复本身也走 `safeWrite`，所以"恢复"这个动作也可回退。
- 前端顶栏新增「↺ 从备份恢复」按钮：列出可用备份 → 选序号 → 二次确认 → 恢复并刷新。

**改动点**
- `lib/index.js`：`safeWrite` 改为多代轮转；新增 `versionOf`；records/annotations 的 GET 返回 version、POST 校验 baseVersion + shrink guard；新增 `/backups`、`/restore` 路由。
- `public/index.html`：新增 `recordsVersion`/`annVersion` 状态；`fetchRecords`/`fetchAnnotations` 记录版本；`saveRecords` 支持 `allowShrink` 与 409 处理（缩水弹确认、版本冲突提示刷新）；`saveAnnotations` 处理 409；新增恢复按钮与事件。

**验证（mock webServer 直接加载模块，10 项全 PASS）**
- 版本不匹配 → 409 `version-mismatch` ✅
- 正确版本 → 200 ✅
- 缩水（约1.5万→10）→ 409 `shrink-refused` ✅
- `allowShrink:true` → 200 ✅
- 连续写入后备份存在 `.bak-1..3` ✅
- 从备份恢复 → 200 且记录数回到 约1.5万 ✅
- 非法 generation(99) → 400 ✅
- 最终数据完整还原 约1.5万 条 ✅
- `node --check lib/index.js` 与 inline JS 语法均通过 ✅

**待重启生效**：新路由 `/backups`、`/restore` 及版本校验属 Node 侧改动，运行中的 web 实测 `/backups` 仍 404。**重启 web 后**：打开面板 → 应看到「↺ 从备份恢复」按钮可用；保存时若数据异常缩水会弹确认框。
- ✅ **重启后已实测生效**：`/backups` 可列出 3 代备份；实测缩水（约1.5万→100）返回 409 `shrink-refused`、过期版本返回 409 `version-mismatch`，数据保持完好。

## P0.2 实现：导入预览 / 脏行隔离 / 列映射 —— 2026-12-10
把"选文件就盲导"改成"**先预览、可纠正、脏行隔离**"三步。

**1. 列映射（可见 + 可纠正）**
- `mapColumns(headerRow)` 把表头解析为 `{header, ix}`，`ix` 中 `-1` 表示未识别。
- 预览弹窗用下拉框展示 7 个字段（消费者ID/账号/发送方/类型/内容/文件/时间）分别映射到哪一列，**可手动改**。
- 必填字段（消费者ID）未识别时，对应下拉标红并在底部禁用「确认导入」。
- 别名表大幅扩充：补了 `客户编号/买家编号/用户编号/消费者标识`、`发言者/发送人/消息来源`、`聊天内容/会话内容`、`消息类别`、`图片链接` 等常见中文列名。

**2. 脏行隔离**
- `normalizeRowsWithMap(rows, ix)` 返回 `{ok, bad}`，`bad` 项含 `{row, reason, raw}`。
- 缺消费者ID的行不再让整个导入失败，而是被挑出、给出原因与原始行号，其余有效行照常导入。
- 预览里列出前 20 条脏行原因，**可下载脏行 CSV**（带 BOM，Excel 直接打开）。

**3. 预览弹窗**
- 显示文件名、数据行数、列映射、前 5 行数据预览、可导入/跳过条数统计。
- 仅「确认导入 N 条」后才真正写入；取消不产生任何副作用。
- 真实 JSON 文件也走同一预览（先转成表头+行矩阵再复用映射逻辑）。

**改动点**
- `public/index.html`：新增导入预览 CSS（`.imp-*`）；`ALIAS` 扩充；新增 `FIELD_LABELS`/`REQUIRED_FIELDS`/`mapColumns`/`normalizeRowsWithMap`；`normalizeRows` 保留为兼容包装；导入 change 流程改为 `openImportPreview`；新增 `renderImportPreview`/`closeImportPreview`/`downloadBadRows`/`csvCell`/`confirmImport`。
- 新增 `tests/parse.test.mjs`：从 `public/index.html` 的 `<parse-core>` 标记区间**抽取**被测纯函数（不复制，避免测试与实现漂移）。
- `package.json`：加 `scripts.test`、`files` 加 `tests`。

**验证结果（7 项单测全 PASS + 真实数据回归）**
- 标准表头全字段识别 ✅
- 非标准中文列名（客户编号/发言者/聊天内容）识别 ✅
- 脏行隔离：有效 2 行、脏行 1 行、行号指向原始第 3 行、原因含"消费者ID" ✅
- 缺必填列抛错 ✅
- 手动映射救回无法自动识别的表头 ✅
- 引号内逗号、转义引号正确 ✅
- BOM 剥离且首列可识别 ✅
- **真实三份 CSV 回归**：09/10/11 各 5750/5641/约4600 行，全列识别、**零脏行**，去重后 约1.5万 条，与现有 records **完全一致**（约1.5万/约1.5万 匹配）。

**运行测试**：`pnpm test` 或 `node --test tests/parse.test.mjs`。

**注**：本次纯前端改动，刷新面板即生效，无需重启 web。

## Q2 决策：配置存插件自有 JSON —— 2026-12-10
**查证依据（本机实测，非推测）**：
- DSH 运行时确有 `configEditor` 服务（`entries()` / `configuration()` / `edit(entry, change)`）。
- 但走 DSH Config 有代价：①profile 的 43 个 bundle 中没有 `settings`、`config-editor`，`dsh-client-ui-settings` 包未安装，需额外装官方包；②改配置会**重启插件**（`apply` 重建状态），除非字段用 `.volatile()`；③敏感词/AI 开关属于插件业务数据，不是 DSH 运行参数。
- 插件当前 Config 状态为 `absent`（未声明 schema）。

**决策**：配置（敏感词、AI 开关、模型选择）统一存**插件自有 JSON**（`~/.dsh/dsh-chat-inspector/*.json`），复用已成熟的 `safeWrite`（原子写 + 3 代备份 + 版本校验）。
- 优点：改配置不重启、实时生效、零新增依赖、与 records/annotations 同一套机制。
- 代价：配置不出现在 DSH 插件详情页，只在插件面板内管理（已接受）。

## P1.3 实现：敏感词命中检测 —— 2026-12-10
**Host 半**
- 新增 `sensitive.json`（`{ words: string[] }`）与 `readSensitive()/writeSensitive()`。
- 新增 `GET|POST /dsh-chat-inspector/sensitive`：读取返回 `{words, version}`；写入做 trim、去空、去重、**上限 500 词**，返回规范化后的词表。

**前端**
- `compileSensitive(words)`：去空/去重/转义正则元字符；`*` 还原为通配符 `[\s\S]*?`；无法编译的词静默跳过。
- `matchSensitive(text, compiled)`：字面量匹配、忽略大小写、返回命中词列表。
- `countSensitive(rows, compiled)`：统计命中次数与涉及消息数，同时扫描 `content` 与 `file`。
- `hlAll()`：关键词（黄色 `<mark>`）+ 敏感词（红色 `<mark class="hit">`）双层高亮，用占位符保护避免嵌套污染。
- 顶栏新增「⚠ 敏感词」按钮 → 管理弹窗：多行文本框编辑词表、实时显示命中统计（按词降序）、保存即生效。
- 统计卡新增「敏感词命中」：显示命中次数 / 涉及消息数 / 词数；未配置时提示入口。

**验证结果（20 项单测全 PASS + Host 路由 6 项全 PASS）**
- 单测新增 8 项：空值去重、字面量忽略大小写、正则元字符不被当语法、`*` 通配符、多词同时命中、次数与消息数分开计、扫描 file 字段、空词表不报错。
- Host 路由：写入去重/去空白 → 回读一致 → 返回 version → 跨源 403 → 上限截断 500 → 非数组降级为空，全部 PASS。

**待重启生效**：`/sensitive` 是 Node 侧新增路由，运行中的 web 实测仍 404。**重启 web 后**：顶栏「⚠ 敏感词」→ 输入词表 → 保存后时间线中命中词显示红色高亮，统计卡出现命中数据。

## P3 实现：AI 分析模块 —— 2026-12-10
按 Q2 决策（配置走插件自有 JSON）与"模块化、独立文件、Host 半 ctx.llm 直连"实现。

**契约核实（本机 dsh-llm 类型定义，非推测）**
- `ctx.llm` 运行时**确实可用**，方法：`listProviders()`、`listModels(provider)`、`resolveModelInfo()`、`prepareCall()`、`stream(options)`。
- `GenerateOptions`：`{ provider, model, messages, system?, maxTokens?, temperature?, stop?, signal?, purpose? }`。
- `StreamChunk`：`block-start | text-delta{text} | reasoning-delta | tool-call-delta | block-end | usage | finish{reason}`；终态 `finish.reason.kind` 为 `error`/`aborted` 时带 `failure{code,message}`。
- `RequestMessage` 文本块形状：`{ role:'user', content:[{ type:'text', text }] }`。
- 本 profile 实测可用 provider：`llm-deepseek-account`（DeepSeek），日志显示已加载 2 个模型。

**新增 `lib/ai.js`（独立模块）**
- `registerAiRoutes(ctx, deps)` 返回路由处理器，由 `lib/index.js` 挂载；`aiHandler` 为 null 时不影响其它路由。
- `GET /ai/status`：返回开关、provider/model、`llmAvailable`、providers/models 列表（供前端下拉）。
- `POST /ai/analyze`：入参 `{ mode:'summary'|'qc', sigs:[...], key }`；按 sig 从 records 取回会话消息 → 组装文本（上限 12000 字符，超长截断并标记）→ `ctx.llm.stream()` → 拼接 `text-delta` → 解析 JSON（容忍围栏/废话/尾随逗号）→ 写入 `annotations[key].ai`。
- 两种模式：`summary`（总结/诉求/情绪/要点）、`qc`（评分/问题/亮点/建议）。
- 错误处理：未启用 → 403；无 llm 服务 → 503；未配模型 → 400；模型 error/aborted 终态 → 502 并透出 `failure.code`；输出非 JSON → 保留 `raw` 不报错。

**新增 `GET|POST /settings`**
- 存 `settings.json` 的 `ai` 节：`enabled / provider / model / maxTokens`（上限 8000，默认 800）。

**前端**
- 顶栏「✦ AI」按钮 → 设置弹窗：llm 可用性状态、启用开关、provider/model 下拉、maxTokens、**明确的隐私与成本提示**（会发送会话文本给模型、消耗额度、结果只存本机）。
- 时间线每个会话分隔处新增「✦ AI 分析」按钮；结果显示为会话下方的 AI 卡片（总结模式显示 总结/诉求/情绪/要点，质检模式显示 评分/问题/亮点/建议）。
- `AI_RUNNING` 防重复点击；失败时 toast 显示具体错误。

**验证：40 项测试全 PASS**
- 新增 `tests/ai.test.mjs` 20 项：消息渲染（压单行/附件/截断）、文本组装截断、JSON 解析 5 种容错、analyze 正常返回与 usage、请求体形状断言、AI 关闭 403、缺模型 400、模型错误 502、空选 400、消息不存在 400、非 JSON 保留 raw、status 正常与 llm 缺失降级。
- 全部使用 mock llm，**不消耗真实额度**。
- `npm test` = 40/40 PASS；三个文件语法检查通过。

**待重启生效**：`/settings`、`/ai/*` 均为 Node 侧新增路由，运行中的 web 实测 404。**重启 web 后**：顶栏「✦ AI」→ 应显示"llm 服务可用"→ 选择 provider/model → 保存 → 在任一会话点「✦ AI 分析」→ 生成 AI 卡片。

### 故障复盘：「保存失败：not found」+「未提供 llm 服务」（2026-12-10 修复）

**现象**：勾选「允许对本机会话记录调用模型分析」保存 → 报「保存失败：not found」；AI 面板显示「当前 DSH 环境未提供 llm 服务」。

**根因（一个根因 + 两处误导性代码）**
1. **唯一根因：web 进程未重启，跑的是旧代码。** 证据：web 进程 `StartTime = 2026/12/10 15:15:14`，而 `lib/index.js` 最后修改于 `19:42:14`。Node 侧 ESM 不热更，`/settings`、`/ai/status`、`/sensitive` 全部 404，只有第一版就存在的 `/health`、`/records` 是 200。
2. **误导点 A（前端）**：`fetchAiStatus()` 在 `!res.ok` 时直接 `return`，不改写状态，导致 `AI_STATUS.llmAvailable` 停留在初始值 `false`，把"路由 404"伪装成"没有 llm 服务"。**实际上 LLM 适配器是正常的**——日志持续输出 `[llm-deepseek-account] model listing ... loaded 2 model(s)`，服务目录中 `llm` 服务确实存在。
3. **误导点 B（前端）**：保存时把后端 404 的 `{"error":"not found"}` 原文抛给用户，显示「保存失败：not found」，看不出是后端没加载。

**修复（`public/index.html`，两处）**
- `fetchAiStatus()`：`!res.ok` 时写入 `routeMissing:true` 与明确错误文案（"后端未加载 AI 路由（需要重启 web）"），不再静默失败。
- `openAiDialog()` 保存分支：`res.status===404` 时抛出可读错误"后端 /settings 路由未加载——插件 Node 代码更新后需要重启 web"。
- `renderAiDialog()` 状态区新增 `routeMissing` 分支，优先显示"后端 AI 路由未加载（HTTP 404）…重启 web"，与真正的 llm 缺失区分开。
- `AI_STATUS` 初始值补 `routeMissing` / `error` 字段。

**验证（直接加载真实模块 + mock llm，模拟重启后注册）11/11 PASS**
- `GET /settings` 200、`GET /ai/status` 200 且 `llmAvailable:true`、providers/models 列表正确
- `POST /settings` 保存成功并回读一致（含 enabled/provider/model/maxTokens）
- `POST /ai/analyze` 200 且解析出结构化结果
- 关闭开关后 analyze 返回 403、跨源 POST 返回 403
- 全量测试 `npm test` = 40/40 PASS

**结论**：`llm` 服务与适配器本身没有问题，无需改动 profile 或启用任何 LLM 适配器；问题纯属"Node 代码未重启"。本次修复让该故障不再被误报成"llm 不可用"。

## P2.1 实现：统计图表页 —— 2026-12-10
按 Q5 决策，**零依赖手写 SVG**（不引入任何图表库）。

**视图**
- 新增视图切换 tab：「会话与时间线」/「统计图表」；图表视图才渲染，避免不必要开销。
- 三张图：
  - **每日消息量**柱状图：`aggregateByDateFilled` 补齐缺失日期为 0，超 120 天只留最近 120 天，X 轴最多 8 个标签，柱体带 `<title>` 悬浮提示。
  - **消息类型占比**环形图：图例含百分比，中心显示总数；单类 100% 用 `circle` 避免退化 arc。
  - **发送方活跃度 Top 10** 横向条形图。
- 数据源复用 `getFiltered()`，筛选/日期变化后自动刷新图表。

**改动点（全部在 `public/index.html`）**
- HTML：`.viewbar` 视图切换 + `#viewChart` 容器。
- CSS：`.viewbar/.view-tab/.chart-grid/.chart-card/.chart-legend/.chart-empty`。
- `<parse-core>` 新增聚合：`aggregateByDate`、`aggregateByDateFilled`、`sortedDates`、`aggregateBySender`、`aggregateByType`（`sortedDates` 自带日期格式化，不依赖区间外的 `fmt/pad`，保证可独立抽取）。
- 新增 `<svg-core>` 标记区间：`svgEsc`、`svgBarChart`、`svgBarH`、`svgDonut`（纯函数、不碰 DOM）。
- `switchView` / `renderCharts`；`renderAll` 与 `refreshFilter` 在图表视图下同步刷新。

**验证**
- `tests/chart.test.mjs` **19 项全 PASS**（新增文件）。
- **真实 约1.5万 条数据**：100 日期点/100 柱、10 发送方、5 类型（文本 11854 / 消息卡片 3069 / 文件 787 / 图片 3 / 视频 1）；日期合计与类型合计**守恒**；无 NaN、无负尺寸。
- 全量 `npm test` = **70/70 PASS**（parse 31 + chart 19 + ai 20）。

**注**：纯前端改动，**刷新面板即生效，无需重启 web**。

## 重启后验收（2026-12-10）：P0.1 / P1.3 / P3 全部通过
重启后 6 个路由全部 200（`/health /records /sensitive /settings /ai/status /backups`）。实测 **24/24 PASS**：

| 阶段 | 结果 | 关键证据 |
|---|---|---|
| P0.1 | **7/7** | 过期版本 409 `version-mismatch`；缩水 409 `shrink-refused`；拒绝后数据仍 约1.5万；备份 3 代且真实落盘；非法代号 400；跨源 403 |
| P1.3 | **6/6** | 写入去重去空（`["退款","投诉"]`）；回读一致；**磁盘已落盘**；跨源 403；上限 500；真实数据中「退款」命中 数百条 |
| P3 | **11/11** | `llmAvailable=true`；9 providers / 2 models；未配模型 400；保存设置 200（不再 not found）；**真实调用成功** 16.5s、`parsed=true`、usage 1447 tokens；关闭后 403 |

### 追加修复：「✦ AI 分析」按钮不可见

**根因（两个独立缺陷）**
1. **iframe 缓存（主因）**：`GET /dsh-chat-inspector/` 未发送任何缓存控制头。插件面板是 iframe，浏览器缓存了旧版 HTML——服务端代码里一直有按钮（实测 5 处），但浏览器执行的是旧页面。这是"重启后新功能仍不可见"的隐蔽成因。
2. **CSS 失效**：`.ai-sess-btn{float:right}` 放在 `.sess-sep{display:flex}` 内，**flex 容器里 `float` 无效**；且原 `.sess-sep::before/::after` 伪元素与新增按钮共存时布局会挤。

**修复**
- `lib/index.js`：页面路由增加 `Cache-Control: no-store, no-cache, must-revalidate, max-age=0`、`Pragma: no-cache`、`Expires: 0`、内容 `ETag`。
- `public/index.html`：
  - `.sess-sep` 改为 `flex-wrap:wrap`，用真实 `<span class="sess-line">` 线条替代伪元素分隔。
  - `.ai-sess-btn` 去掉 `float`，改为 `flex:none` + 紫色实线样式，hover 高亮。
  - AI 结果卡片移到 `.sess-sep` 之外（同级兄弟节点），不再混入 flex 布局。

**验证**：直接加载模块断言响应头，**11/11 PASS**（Cache-Control/Pragma/Expires/ETag/Content-Type 正确；页面含 AI 按钮、sess-line、AI 设置、视图切换、敏感词按钮）；全量 `npm test` 70/70 PASS；数据仍 约1.5万 条、敏感词已还原为 `["退款"]`。

**⚠️ 本次仍需重启 web**：缓存头是 Node 侧改动，`index.js` 修改时间（20:20:16）晚于本次重启，故当前运行进程尚未包含该修复。重启后按钮即会正常显示。

### 追加修复：模型选择无法切换 / 列表为空（2026-12-10）

**现象**：AI 设置弹窗里 Provider/Model 下拉无法切换，或 Model 列表为空。

**排查结论**：`/ai/status` 接口数据本身正常（9 providers / 2 models），问题在**取数链路**，共 4 处缺陷：

| # | 位置 | 缺陷 | 后果 |
|---|---|---|---|
| 1 | `lib/ai.js` `GET /ai/status` | **完全忽略 `?provider=` 参数**，永远用 `cfg.provider` 或第一个 provider 取模型 | 切换 provider 后模型列表**永远是同一份**（实测 4 个不同 provider 都返回 `["glm-5.2","deepseek-v4-pro"]`） |
| 2 | `public/index.html` `renderAiDialog()` 的 provider change 处理 | 请求 `/ai/status` **不带 `?provider=`**，且**没有用返回的 `models` 更新** `AI_STATUS.models` | 切了 provider，列表纹丝不动 |
| 3 | `public/index.html` `openAiDialog()` | **打开弹窗时不刷新** `AI_STATUS` | 若页面是在后端路由 404 时载入的，`models` 一直是空数组，**永远不会恢复** |
| 4 | `public/index.html` `renderAiDialog()` 文案 | 模型为空时统一显示「请先选择 provider」 | 已选 provider 却仍提示选 provider，误导排查方向 |

**修复**
- `lib/ai.js`：`/ai/status` 解析 `url.searchParams.get('provider')`，优先级 **显式参数 > 已保存配置 > 第一个 provider**；新增 `modelsProvider` 字段回传实际取数的 provider，便于前端校验。
- `public/index.html` `renderAiDialog()`：provider change 时请求 `/ai/status?provider=<新值>`，并用返回的 `models` 更新 `AI_STATUS.models`；若新 provider 只返回一个模型则自动选中。
- `public/index.html` `openAiDialog()`：改为 `async`，打开前先 `await fetchAiStatus()`；若已存 provider 但模型为空，再按该 provider 补拉一次。
- 空列表文案区分两种情况：「该 provider 未返回模型，请换一个 provider」/「请先选择 provider」。

**验证：新增 6 项单测 + 全量回归**
- `?provider=` 指定返回对应模型 ✅
- **切换 provider 不串台**（A→B 模型列表必须不同）✅
- 未传参数回退第一个 ✅
- 已保存 provider 优先于第一个 ✅
- 显式参数优先于已保存配置 ✅
- 未知 provider 返回空模型但不崩溃 ✅
- 全量 `npm test` = **76/76 PASS**；数据仍 约1.5万 条。

**仍需重启 web**：`lib/ai.js` 属 Node 侧改动。重启后模型下拉即可正常切换。

## ⑥ 发布准备
- 用户未要求发布；保持本地目录分发。

## 决策追踪
- [x] ① 需求捕获
- [x] ② 形态与分发决策（用户确认）
- [x] ③ 配方装配
- [x] ④ 本地验证
- [x] ⑤ 安装冒烟（侧边栏入口用户已确认；完整导入流程待用户实操）
- [ ] ⑥ 发布（不适用）
