# 聊天记录检查仪表盘（dsh-chat-inspector）

把单文件 HTML「聊天记录检查仪表盘」做成 DSH 插件：**从左侧边栏启动，在主区域整页查看**。

## 功能
- 侧边栏图标入口 → 主区域整页仪表盘（与「会话」平级）。
- 导入 CSV / JSON 聊天记录，按消费者分组、会话切分（可设间隔）、多维筛选（消费者、日期、发送方、关键词、消息类型、会话类型）、快捷日期、时间线查看。
- 数据持久化到本机文件 `~/.dsh/dsh-chat-inspector/records.json`（不是浏览器 localStorage），刷新、换会话都不丢。

## 安装
在开发工作区中，本插件位于 `plugins/dsh-chat-inspector`。用 DSH 插件管理把它作为本地目录加入 web profile：

```
dsh plugin --profile web add <本目录绝对路径>
```

安装后**重启 web**，刷新页面即可在左侧边栏看到「聊天记录检查仪表盘」图标。

> Node 侧改动不会热更新，必须重启 web；client 侧改动在 `pnpm run dev:web` 监听时刷新即可。

## 数据文件
- 位置：`$DSH_HOME/dsh-chat-inspector/records.json`（未设 `DSH_HOME` 时为 `~/.dsh/dsh-chat-inspector/records.json`）。
- 写入采用「临时文件 + 原子重命名」，避免中断导致文件损坏。
- 同源校验：写接口只接受来自本机页面 `Origin` 的请求。

## 结构
```
package.json          # bundle-client 形态声明
cordis.patch.yml      # bundle insert
lib/index.js          # Host half：HTTP 路由 + 文件存储
lib/client.js         # Client half：侧边栏图标 + 主区域 iframe
public/index.html     # 仪表盘页面（由原 HTML 适配后端存储）
locale/               # 预留
docs/plan.md          # 决策追踪
```

## 验证
- `node --check lib/index.js`
- `node --check lib/client.js`
- 启动后访问 `GET /dsh-chat-inspector/health` 应返回 `{"ok":true,...}`。
