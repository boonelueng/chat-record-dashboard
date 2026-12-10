# 聊天记录检查仪表盘 — 后续规划（ROADMAP）

> 生成日期：2026-12-10
> 适用对象：`@local/dsh-chat-inspector` v1.0.0
> 性质：规划文档，本轮不改动代码。

---

## 0. 已锁定的需求边界

以下来自需求澄清，作为本规划的前提；后续若改变，需重新评估对应条目。

| 维度 | 结论 |
|---|---|
| 用途定位 | **质检 / 报表 / 查看归档三者都要**（不是单一用途） |
| 技能方向 | ①插件内实用功能按钮；②接入自动数据来源（**但先做强手动导入，自动来源放最后**） |
| AI | **要引入**，但**独立模块化**，走 **DSH 已接入的模型**（Host 半 `ctx.llm` 直连），依赖 DSH 本身；消耗上游额度、数据会发给模型 |
| 数据规模 | 单批几百到几千条；**当前单文件全量读写够用**，本规划不做 SQLite / 分页 / 虚拟滚动 |
| 本轮交付 | 只出本文档；文档位置 = 插件目录 `docs/ROADMAP.md` |

**当前实现基线**（已核对源码，非记忆）：
- `lib/index.js`：Host 半，`/dsh-chat-inspector/*` 前缀路由（`GET /` 页面、`GET|POST /records`、`GET /health`），记录写 `~/.dsh/dsh-chat-inspector/records.json`，原子写（tmp + rename），同源校验只覆盖 POST。
- `lib/client.js`：Client 半，`main` keyed slot（key=`chat-inspector`）+ `sidebar.panellist` list slot（id 同 key），页面是 iframe。
- `public/index.html`：431 行单文件，`localStorage` 已改为 `fetch('/dsh-chat-inspector/records')`；记录结构 `{account, consumerId, sender, type, content, file, time}`；`sig(r)` 用于去重；`buildSessions()` 运行时按 gap 切会话。

---

## 1. 落地顺序总览

```
P0 地基（稳定 + 手动导入做强）
  0.1 写入安全与备份轮转
  0.2 导入增强：预览 / 脏行隔离 / 列映射
        ↓
P1 实用功能按钮（企业质检最常用）
  1.1 导出当前视图（CSV / Excel）
  1.2 会话标注与质检标签（含稳定锚点改造）
  1.3 关键词 / 敏感词命中统计与定位
        ↓
P3 AI 分析模块（独立模块化，ctx.llm）  ← 与 P2 可并行，但建议先做，因它决定配置面板
  3.1 配置面板（模型选择 / 开关 / 数据目录）
  3.2 AI 分析核心（lib/ai.js 独立文件）
        ↓
P2 报表可视化
  2.1 统计图表页（时间分布 / 发送方活跃 / 类型占比）
        ↓
P4 自动数据来源（最后）
  4.1 本地收件箱目录自动导入
```

> 为什么 AI(P3) 排在报表(P2) 前：AI 模块需要配置面板来选 provider/model，而配置面板一旦建好，报表开关、数据目录、收件箱目录都能复用，避免重复造轮子。

---

## 2. P0 — 地基：稳定与导入

### 2.1 写入安全与备份轮转

**要解决的问题**
当前 `POST /records` 是全量覆盖：无版本校验，多标签页 / 多窗口同时打开时后写覆盖先写；写失败虽用 tmp+rename 原子替换，但没有备份，一旦逻辑写坏数据无法回退。

**适用场景**
- 多个 DSH 窗口同时打开仪表盘。
- 误导入错误文件后想恢复上一版数据。
- 文件被外部程序占用 / 磁盘满导致写失败。

**实现思路**
- 写入前先读当前文件，计算一个轻量版本标识（如 `records.length` + 首末条 `time` + 内容 hash 前 8 位），随 `GET /records` 返回 `version`。
- `POST /records` 带 `baseVersion`；服务端比对不一致则拒绝（409），前端提示"数据已被其它窗口更新，请刷新"。
- 写入前把旧文件轮转为 `records.bak-1`（只保留最近 N=3 份），再原子写新文件。
- 写失败（rename 抛错）保留旧文件不动，返回明确错误。

**涉及改动点**
- `lib/index.js`：`readRecords()` 增加版本计算；`writeRecords()` 增加轮转 + 失败回退；`GET /records` 返回 `{records, version}`；`POST /records` 校验 `baseVersion`。
- `public/index.html`：`fetchRecords()` 记住 `version`；`saveRecords()` 带上 `baseVersion`，处理 409（提示刷新而非静默失败）。
- 新增：`~/.dsh/dsh-chat-inspector/records.bak-1..3`（运行时生成，不入库）。

**验证方式**
- `curl` 并发两个 POST（一个带旧 version）→ 第二个应被 409 拒绝。
- 手动写坏 `records.json` → 确认 `.bak-1` 存在且可恢复。
- 写失败注入（如临时把目录改只读）→ 确认旧文件未被破坏。

**风险 / 取舍**
- 版本校验会让"多窗口同时导入"变严格，需要用户刷新；这是刻意的正确性优先。若你觉得太麻烦，可退化为"只做备份轮转 + 最后写入者胜"。

---

### 2.2 导入增强：预览 / 脏行隔离 / 列映射

**要解决的问题**
当前 `normalizeRows()` 遇到缺"消费者ID"列直接抛错，其余脏行静默丢弃；没有导入前预览，用户不知道列名是否被正确识别。这是"手动导入做强"的第一步（你明确要先做这个）。

**适用场景**
- CSV 列名非标准别名（如"客户编号""聊天内容"）。
- 文件含 BOM、空行、缺字段行、日期格式混乱。
- 导入前想确认"我导对了吗"。

**实现思路**
- 导入按钮改为两步：选文件 → 弹出**预览面板**（显示识别到的列映射、前 5 行、脏行数量与原因）。
- 列映射可手动纠正（下拉选择"哪一列是消费者ID / 内容 / 时间"）。
- 脏行隔离：解析出 `{ok:[], bad:[{row, reason}]}`，只导入 ok，展示 bad 明细，可下载脏行 CSV。
- 保留现有别名表 `ALIAS`，扩充常见中文列名。

**涉及改动点**
- `public/index.html`：`parseCSV()` 保持；`normalizeRows()` 改为返回 `{ok,bad}`；新增预览 Modal（复用页面现有 toast/样式风格）；`fileInput` 的 change 流程改为"先预览后确认导入"。
- `lib/index.js`：无需改（导入仍在前端解析，后端只存结果）。

**验证方式**
- 构造含 BOM + 3 脏行 + 非标准列名的 CSV → 预览应正确显示列映射、脏行原因；确认后只导入有效行。
- 脏行下载得到的文件可用 Excel 打开。

**风险 / 取舍**
- 预览面板是纯前端新增 UI，工作量中等；若想更快，可先只做"脏行计数 + 原因提示"（不做可纠正列映射），列为后续小迭代。

---

## 3. P1 — 实用功能按钮

### 3.1 导出当前视图（CSV / Excel）

**要解决的问题**
只能看不能带走；质检结果、报表数据无法提交给他人。

**适用场景**
- 把筛选后的会话导出为 Excel 做质检留档。
- 导出某消费者 / 某时间段的完整记录。

**实现思路**
- 前端实现 CSV 序列化（复用 `esc()`/`parseCSV()` 的反向逻辑），字段加 UTF-8 BOM 保证 Excel 中文不乱码。
- 导出范围可选：当前筛选结果 / 当前选中会话 / 全部。
- 导出列与导入列对齐（含 account/consumerId/sender/type/content/file/time），可附带会话序号列。
- "Excel"先用 CSV（Excel 可直接打开）满足需求；真 .xlsx 需引入 SheetJS 或走 DSH office-kit，**列为可选增强，不在首版**。

**涉及改动点**
- `public/index.html`：工具栏加"导出"按钮 + 范围下拉；新增 `serializeCSV()` 与 `download()`。
- `lib/index.js`：无需改。

**验证方式**
- 导出后用 Excel 打开，中文正常、行数与页面统计一致、字段无错位（含逗号/换行的字段用引号正确包裹）。

**风险 / 取舍**
- CSV 注入：单元格以 `= + - @` 开头会被 Excel 当公式；导出时前置单引号或提示。建议做防护。

---

### 3.2 会话标注与质检标签（含稳定锚点改造）★关键设计点 — 已决策：方案C

**要解决的问题**
质检结论无处记录；无法按"已检/待检/有问题"管理和统计会话。

**适用场景**
- 客服会话逐条质检，标记"违规话术""服务好""待复核"。
- 按标签筛选、统计各标签数量。

**关键设计点（Q1 实证与决策）**
当前会话 ID 是**运行时派生**的：`s.id = consumerId + '#' + index`（`buildSessions()` 末尾重编号），依赖 `state.gap`。不能用它做持久化键。

> **实证纠正（2026-12-10，用真实 约1.5万 条 / 约1400 会话跑）**：
> - 原 ROADMAP 写"筛选变化也会让会话 id 变"——**错误**。实测筛选单个消费者 ID，会话锚点 100% 存活（`buildSessions` 先按消费者分组再组内切分，筛选不改变组内顺序）。
> - 真正会让标注丢的是 **gap 调大**（会话合并）：方案A 在 gap=60 存活 79.1%、gap=120 存活 58.5%；gap 调小（15）100% 存活。
> - 方案A 基线 约1400 个 key **0 冲突**；方案C 消息级 sig 在所有场景 **100% 存活**。

**已决策：方案C（消息级标注）** — 由用户 2026-12-10 拍板。
- 标注挂在**消息级**，键 = 现有 `sig(r)`（consumerId+sender+type+content+file+time）经 `encodeURIComponent` 编码后的安全字符串（sig 含 `\u0001` 控制字符，不直接进 HTML 属性）；**会话标签 = 会话内所有消息标注的聚合**（并集）。
- 理由：实测 gap/筛选 100% 稳定、零数据迁移、sig 现成；"会话里有一条消息被标违规 → 会话显示违规"符合质检直觉。
- 已知取舍：gap 调大合并多个旧会话时，它们的标签会自然聚合到一起（这是消息级语义的必然结果，可接受）。
- 未选：方案B（要迁移 约1.5万 条补 rid，工作量最大）；方案A（gap 调大丢 21%~42%，已否决）。

**实现思路（方案C）**
- 新增标注数据文件 `~/.dsh/dsh-chat-inspector/annotations.json`，结构 `{ [sig]: { tags:string[], note:string, updatedAt:string } }`（键即消息 sig）。
- Host 半新增 `GET|POST /annotations` 路由（与 records 同样的同源校验 + 原子写 + 备份轮转）。
- 前端：时间线每条消息气泡上提供"标注"入口（标签多选 + 备注），被标注的消息显示标签色点；会话列表中每个会话显示其消息标签的聚合色点。
- 顶部统计卡增加"标签分布"；筛选栏增加"按标签筛选会话"（会话含任一命中标签即入选）。
- 内置标签集（可后续扩展为可配置）：`违规话术`、`服务好`、`待复核`、`已质检`。

**涉及改动点**
- `public/index.html`：新增 `ANN` 标注状态 + `fetchAnnotations()/saveAnnotations()`；消息渲染加标注入口与色点；会话列表聚合标签；筛选栏加标签下拉；统计加标签分布。
- `lib/index.js`：新增 `/annotations` 路由 + `readAnnotations()/writeAnnotations()`（把 `writeRecords` 的原子写+轮转抽象成通用 `safeWrite(file, data)` 复用）。
- 数据结构：新增 `annotations.json`（运行时生成，不入库）。

**验证方式**
- 标注一条消息 → 刷新页面、改 gap（15→60→120）、重新筛选 → 标注仍在且消息内容与标签对应（100% 存活是核心验收点）。
- 会话列表正确聚合显示标签色点；按标签筛选与分布统计数字正确。

**风险 / 取舍**
- **消息重复内容的 sig 冲突**：若两条不同消息内容完全相同（同 consumerId/sender/type/content/file/time），会共享同一标注。实测 约1.5万 条中 sig 全局唯一（去重后），故当前数据无此问题；若将来同一秒发完全相同内容，会共享标注——可接受。
- 标签集首版内置固定，后续（Q2 配置面板）可改为可配置。

---

**Q2 决策依据（2026-12-10 实证）**：查了本机真实环境——`configEditor` 服务存在（`entries/configuration/edit`），但走 DSH Config 有代价：①profile 的 43 个 bundle 里没有 `settings`/`config-editor`，`dsh-client-ui-settings` 包也没装，要额外装 2 个官方包；②改配置会**重启插件**（`apply` 重建状态），除非用 `.volatile()`；③敏感词/AI 开关本质是插件业务数据，不是 DSH 运行参数。故选择**插件自有 JSON**：复用已成熟的 `safeWrite`（原子写+3 代备份+版本校验），改配置不重启、实时生效、零新增依赖。代价是配置不出现在 DSH 插件详情页，只在插件面板内管理。

---

### 3.3 关键词 / 敏感词命中统计与定位 — 已实现（2026-12-10）

**要解决的问题**
找问题话术靠肉眼翻；无法快速知道某敏感词命中多少条、在哪。

**适用场景**
- 质检：查"退款""投诉""辱骂"等词的出现位置。
- 报表：统计高频词趋势。

**实现思路（已落地）**
- 词表存 Host `sensitive.json`（**Q2 决策：插件自有 JSON**），顶栏「⚠ 敏感词」管理。
- `compileSensitive` 编译词表（转义元字符、`*` 通配符）；`matchSensitive` 字面量匹配忽略大小写；`countSensitive` 统计次数/消息数，同时扫 `content` 与 `file`。
- 时间线双层高亮：关键词黄色、敏感词红色。
- 统计卡显示命中次数 / 涉及消息数 / 词数。

**改动点**
- `lib/index.js`：`sensitiveFile`、`readSensitive/writeSensitive`、`GET|POST /sensitive`（trim/去空/去重/上限 500）。
- `public/index.html`：`compileSensitive/matchSensitive/countSensitive`（置于 `<parse-core>` 便于测试）、`hlAll`、`openSensitiveDialog` 管理弹窗、统计卡。
- `tests/parse.test.mjs`：新增 8 项敏感词测试。

**验证**
- 单测 20/20 PASS（含正则元字符安全、通配符、file 字段扫描等）。
- Host 路由 6/6 PASS（去重、回读、version、跨源 403、上限、非数组降级）。
- 待重启 web 后端到端验收高亮与统计。

**风险 / 取舍**
- 纯前端正则匹配，几千条规模性能可接受；上万条需改增量索引（当前规模不做）。
- 词表上限 500，足够常规质检使用。

---

## 4. P3 — AI 分析模块（独立模块化，ctx.llm）

> 已查证本机 DSH 契约（非假设）：`ctx.llm.stream(GenerateOptions)` 返回 `AsyncIterable<StreamChunk>`；`GenerateOptions` 含 `provider / model / system / messages / maxTokens / signal / purpose`；可用 `ctx.llm.listProviders()`、`listModels(provider)`、`resolveModelInfo(provider, model, signal)` 枚举模型；事件 `llm/adapters-updated`、`llm/models-updated` 用于刷新模型列表。网络请求属于 Host 半，符合 Agent 规则。

### 4.1 配置面板（settings.section）— 已按 Q2 决策调整为「面板内设置弹窗」

> **Q2 决策（2026-12-10）**：不走 DSH Config，改存插件自有 JSON。因此本节原计划的 `settings.section` 原生设置页改为**插件面板内的「✦ AI」设置弹窗**，无需安装 `dsh-client-ui-settings` 等官方包。

**实现结果**
- `GET|POST /settings` 存 `settings.json` 的 `ai` 节（enabled/provider/model/maxTokens）。
- 前端「✦ AI」弹窗：显示 llm 可用性、provider/model 下拉（来自 `/ai/status`）、maxTokens、隐私与成本提示。
- 改配置**不重启插件**，保存后立即生效。

### 4.2 AI 分析核心（lib/ai.js 独立文件）— 已实现（2026-12-10）

**要解决的问题**
无自动会话总结 / 质检评分。

**实现思路（已落地）**
- 独立 `lib/ai.js`，`registerAiRoutes(ctx, deps)`；仅在 AI 开关打开时真正可用（路由存在但内部按开关判断）。
- `POST /ai/analyze`：取会话消息 → 组装文本（12000 字符上限）→ `ctx.llm.stream()` → 拼 `text-delta` → 解析 JSON → 写 `annotations[key].ai`。
- 两种模式：`summary`（总结/诉求/情绪/要点）、`qc`（评分/问题/亮点/建议）。
- 契约已核实：`GenerateOptions` / `StreamChunk` / `RequestMessage` 均来自本机 dsh-llm 类型定义。

**验证**
- `tests/ai.test.mjs` 20 项全 PASS（mock llm，零额度消耗）；总计 40 项测试通过。
- 待重启 web 后做真实模型端到端验收。

**风险 / 取舍**
- 会消耗上游额度、会话文本会发给模型——UI 已明确提示。
- 单次 12000 字符上限，超长会话截断并在返回中标记 `truncated`。

---

## 5. P2 — 报表可视化

### 5.1 统计图表页 — 已实现（2026-12-10，Q5 决策：零依赖手写 SVG）

**要解决的问题**
只有数字卡片，没有趋势与分布，做日报/周报不便。

**实现结果**
- 新增视图切换：「会话与时间线」/「统计图表」两个 tab。
- 三张图，全部**纯 SVG 手写、零依赖、离线可用**：
  - **每日消息量**柱状图：自动补齐缺失日期为 0，超过 120 天只保留最近 120 天，X 轴最多 8 个标签防重叠，柱上带 `<title>` 悬浮提示。
  - **消息类型占比**环形图：带图例与百分比，中心显示总数；单类型 100% 时用 `circle` 而非退化 arc。
  - **发送方活跃度 Top 10** 横向条形图。
- 图表数据复用**当前筛选结果**（`getFiltered()`），切换筛选/日期后自动同步刷新。
- 空数据时显示占位提示，不崩溃。

**改动点**
- `public/index.html`：
  - HTML：新增 `.viewbar`（视图切换）与 `#viewChart` 容器。
  - CSS：`.viewbar/.view-tab/.chart-grid/.chart-card/.chart-legend` 等。
  - 聚合函数（置于 `<parse-core>`）：`aggregateByDate`、`aggregateByDateFilled`、`sortedDates`、`aggregateBySender`、`aggregateByType`。
  - 渲染函数（新增 `<svg-core>` 标记区间）：`svgEsc`、`svgBarChart`、`svgBarH`、`svgDonut`。
  - 视图控制：`switchView`、`renderCharts`；`renderAll` 与 `refreshFilter` 在图表视图下同步刷新。

**验证**
- `tests/chart.test.mjs` **19 项全 PASS**：SVG 合法性、空数据占位、全 0 数据无负高度/NaN、单类型环形图不退化、聚合守恒等。
- **真实 约1.5万 条数据端到端**：全部日期点、10 个发送方、5 种类型；日期合计与类型合计均**守恒等于总记录数**；无 NaN、无负尺寸。
- 全量 `npm test` = **70/70 PASS**。

**风险 / 取舍**
- 几千到上万条前端聚合即可（实测 约1.5万 条瞬时完成）；若将来数十万条，聚合需移到 Host 半。
- 未做「导出统计图片」——作为可选增强保留在后续。

---

## 6. P4 — 自动数据来源（最后）

### 6.1 本地收件箱目录自动导入

**要解决的问题**
每次都要手动点"导入表格"。

**适用场景**
- 有脚本/系统定时把聊天记录导出到某个目录，插件自动读取合并。

**实现思路**
- 配置一个"收件箱目录"（settings 面板，与 P3 共用）。
- Host 半新增 `GET /inbox/scan` → 扫描目录下新 `.csv/.json`（按 mtime > 上次扫描时间），返回待导入文件列表。
- 前端复用 P0.2 的解析/预览逻辑，确认后合并；去重沿用 `sig(r)`。
- 触发方式：进入面板时自动扫描 + 手动"扫描收件箱"按钮（不做后台 watcher，避免常驻进程与权限复杂度）。
- 安全：目录路径做白名单/存在性校验，只读，不执行文件内容。

**涉及改动点**
- `lib/index.js`：新增 `/inbox/scan` 路由 + 目录读取（注意 Node API trap 环境下用 `ctx.fs` 或 Host 半允许的 fs；需实测）。
- `public/index.html`：新增"收件箱"入口 + 复用导入预览。
- 配置面板：新增收件箱目录项。

**验证方式**
- 丢两个文件进目录 → 扫描列出 → 导入后去重正确（重复文件再扫不产生新记录）。
- 目录不存在 / 无权限 → 给出可读错误，不崩溃。

**风险 / 取舍**
- **明确放最后**：你已确认先把手动导入做强。此条依赖 P0.2（解析/去重）与 P3.1（配置面板），必须在其之后。
- 目录读取在 DSH 沙箱下可能受 fs 策略限制，**实施前需实测 Host 半能否读任意目录**；若不行，退化为"用户选文件、插件记住路径"。

---

## 7. 待你决策的关键取舍（实施对应条目之前需要拍板）

| 编号 | 问题 | 推荐 | 影响条目 |
|---|---|---|---|
| Q1 | 标注的稳定锚点用哪种？ | ~~A~~ → **已决策 C（消息级 sig）**：实证显示 gap 调大时 A 丢 21%~42%，C 全场景 100% 稳定、零迁移。用户 2026-12-10 拍板 | 3.2 |
| Q2 | 配置存哪里？ | ~~DSH Config~~ → **已决策：插件自有 JSON**（用户 2026-12-10 拍板） | 3.3 / 3.1 |
| Q3 | AI 的 provider/model 怎么选？ | **插件独立配置**（跟随设置，不随聊天会话漂移）— 已在 P3.1 按此实现 | 4.2 |
| Q4 | "Excel 导出"要不要真 .xlsx？ | 首版**用 CSV**（Excel 可开、零依赖）；真 xlsx 作为后续增强 | 3.1 |
| Q5 | 图表要不要引库？ | **零依赖手写 SVG** — 已在 5.1 按此实现并验证 | 5.1 |
| Q6 | 版本冲突策略严格度？ | 默认**严格（409 拒绝+提示刷新）**；若嫌多窗口麻烦可放宽为"最后写入者胜+仅备份" | 2.1 |

---

## 8. 已知限制与未验证项（诚实标注）

**已知限制（当前版本）**
- 单文件全量读写：几千条可用；上万条会变慢（你已确认当前规模，本规划不处理）。
- 会话 ID 运行时派生、随 gap/筛选变化 → 不能直接当持久化键（3.2 已给出方案）。
- `GET /records` 与页面 HTML 无同源校验（只读，风险低）；POST 有同源校验。若要更严，可给所有路由加 Origin 校验。
- AI / 图表 / 收件箱均为**规划**，尚未实现，不代表已具备。

**未验证项**
- ~~侧边栏启动按钮的视觉确认~~ ✅ **已验证（2026-12-10 用户确认）**：重启 web 后左侧边栏**直接显示**「聊天记录检查仪表盘」入口；`/health` 返回 `{"ok":true}`。client 加载链路正常，所有后续条目的前置条件已满足。
- Host 半在 DSH 沙箱下能否读任意目录（影响 P4）；需在 6.1 实施前实测。
- DSH Config schema 的具体接法（影响 Q2）；需在 3.1 实施前用 `dsh-doc` / `cordis_inspect` 复核。

---

## 9. 与现有结构的对应关系（便于对照实现）

| 能力 | 主要改动文件 | 新增文件 |
|---|---|---|
| 写入安全 / 备份 | `lib/index.js` | —（运行时 `.bak-*`、`annotations.json`） |
| 导入增强 / 导出 / 标注 UI / 高亮 / 图表 | `public/index.html` | — |
| 标注 / AI / 收件箱 路由 | `lib/index.js` | `lib/ai.js`（AI 核心） |
| 配置面板 / AI 按钮 / 成本提示 | `lib/client.js`（或新增 settings 文件） | `locale/zh.json` 补充 |
| 依赖声明 | `package.json` | — |
| 决策追踪 | `docs/plan.md`（本文件为 `docs/ROADMAP.md`） | — |

> 维护提示：本插件无构建步骤（`lib/*`、`public/*` 直接就是运行文件）。改动 `lib/*` 需**重启 web**；仅改 `public/index.html`（iframe 内容）刷新面板即可（若 iframe 缓存，强制刷新或加查询参数）。React 相关包保持 external，不要把第二份 React 打进 client。
