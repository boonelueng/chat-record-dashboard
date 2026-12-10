# 聊天记录检查仪表盘 — DSH 插件

把单文件 HTML「聊天记录检查仪表盘」做成可安装的 [DeepSeek Harness](https://github.com/deepseek-ai) 插件：
**从左侧边栏启动，在主区域整页查看**。

> 数据全部留在本机，AI 分析为可选功能、需显式开启。

## 功能

| 模块 | 说明 |
|---|---|
| 侧边栏入口 | 点击侧边栏图标直接进入仪表盘整页，与「会话」平级 |
| 导入 | CSV / JSON，**列映射可手动纠正**、脏行隔离并给出原因、可下载脏行 CSV，预览确认后才写入 |
| 会话切分 | 按消费者分组，按可调间隔（默认 30 分钟）切分会话，支持真实咨询 / 营销广播区分 |
| 筛选 | 消费者、日期区间、快捷日期、发送方、关键词、消息类型、会话类型、**质检标签** |
| 质检标注 | 消息级标注，内置 4 种标签（违规话术 / 服务好 / 待复核 / 已质检）+ 备注，会话标签自动聚合 |
| 敏感词检测 | 支持 `*` 通配符，时间线红色高亮，按词统计命中次数与涉及消息数 |
| 统计图表 | 每日消息量、消息类型占比、发送方 Top 10 —— **零依赖手写 SVG** |
| 导出 | CSV（含公式注入防护）/ JSON，可选字段、可选附带会话序号与质检标签 |
| AI 分析 | 基于 DSH 内置 `ctx.llm`，会话总结与质检评分，结果写入标注（可选开启，消耗上游额度） |

## 安装

```bash
# 本地目录安装
dsh plugin --profile web add link:/绝对路径/dsh-chat-inspector

# 或从 GitHub
dsh plugin --profile web add github:boonelueng/chat-record-dashboard
```

安装后**重启 web**，刷新页面即可在侧边栏看到「聊天记录检查仪表盘」。

> Node 侧（`lib/`）改动不会热更新，必须重启 web；`public/index.html` 改动刷新面板即可。

## 数据安全

数据存放于 `$DSH_HOME/dsh-chat-inspector/`（默认 `~/.dsh/dsh-chat-inspector/`），**不写入插件目录**，升级插件不丢数据。

| 文件 | 内容 |
|---|---|
| `records.json` | 聊天记录 |
| `annotations.json` | 质检标注与 AI 分析结果 |
| `sensitive.json` | 敏感词表 |
| `settings.json` | AI 配置（开关 / provider / model / maxTokens） |

写入保障：

- **原子写**：临时文件 + 原子重命名，中断不会写出半个文件。
- **乐观并发**：写入携带 `baseVersion`，版本不一致返回 `409`，避免多窗口互相覆盖。
- **缩水保护**：全量替换若掉落超过 50% 且原数据 ≥50 条，返回 `409 shrink-refused`，需显式确认才可继续——防止"加载不完整导致整份数据被截断"。
- **3 代备份**：每次写入前轮转 `.bak-1..3`，可通过面板「↺ 从备份恢复」回滚。
- **同源校验**：所有写接口只接受本机页面 `Origin` 的请求。

## AI 分析说明

- 只在你点击「✦ AI 分析」时，把**该会话的消息文本**发送给所选模型（单次上限约 12000 字符，超长自动截断并标记）。
- 未开启时 `/ai/analyze` 直接返回 403，前端不显示分析结果。
- provider / model 在插件面板「✦ AI」中选择，可随时切换；配置存本机，不上传。
- **每次分析都会消耗上游模型额度**，请自行权衡。

## 结构

```
package.json          # bundle-client 形态声明
cordis.patch.yml      # bundle insert
lib/index.js          # Host 半：HTTP 路由、文件存储、数据安全
lib/ai.js             # Host 半：AI 分析模块（独立，按开关生效）
lib/client.js         # Client 半：侧边栏图标 + 主区域 iframe
public/index.html     # 仪表盘页面（单文件，零构建）
locale/zh.json        # 元数据文案
docs/plan.md          # 开发过程与故障复盘
docs/ROADMAP.md       # 后续规划与决策记录
tests/                # 76 项测试
```

## 测试

```bash
npm test
```

覆盖解析与列映射、CSV 转义与公式注入防护、敏感词匹配、图表聚合与 SVG 输出、AI 模块（mock llm，不消耗额度）。
测试直接从 `public/index.html` 的 `<parse-core>` / `<svg-core>` 标记区间**抽取**被测函数，避免测试与实现漂移。

## 许可

MIT

## 相关

本仓库另含改造前的原始单文件版本 `聊天记录检查仪表盘.html`，供对照参考。
