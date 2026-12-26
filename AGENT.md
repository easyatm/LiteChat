# LiteChat 工作区说明

LiteChat 是个人自用的单账号 AI 对话应用（Vue 3 + Vite 网页/PWA、Node.js + Express + WebSocket + SQLite 后端、Siri / 快捷指令纯文本 HTTP 接口）。**修改项目功能、接口或目录结构时，必须同步更新本文件、对应设计说明和相关测试。** 本文件用于 AI 快速定位模块职责与跨模块约束。

## 文档与原型

- `LiteChat-项目规划.md`：功能与验收依据。
- `index.html`：单文件界面与交互参考原型（保留不动，不参与构建）。
- `README.md`：面向使用者的运行、部署与 Nginx 配置说明。

## 工程文件职责

- `package.json`：根工程配置与脚本（`dev:server` 使用 `--port=8421`、`dev:web` 监听 `8420`、`build`、`start` 默认监听 `8420`、`test`）。运行要求 Node.js >= 22.5（使用内置 `node:sqlite`）。
- `vite.config.js`：Vite 构建配置，前端根目录为 `web/`，构建输出到 `web/dist/`，开发态监听 `http://0.0.0.0:8420`（`allowedHosts: true` 允许所有域名访问）并代理 `/api` 与 `/ws` 到 `127.0.0.1:8421`；发布版后端 `npm start` 默认监听 `0.0.0.0:8420`。

### 后端 (`server/`)

- `server/index.js`：服务总入口，组装 Express 应用、挂载共享端口 WebSocket、托管 `web/dist/` 静态资源、定期清理过期草稿与失效待确认工具调用、优雅退出回收 stdio 子进程。
- `server/config.js`：运行端口、数据目录（`data/`）、附件限制、超时参数、安全 Cookie 与限流常量。
- `server/logger.js`：轻量统一后端日志模块（时间戳/级别/作用域/脱敏键值，通过 `LITECHAT_LOG_LEVEL` 控制，绝不记录密码、Token、API 密钥或对话正文）。
- `server/db.js`：SQLite（WAL + 外键）建表与迁移、`runTransaction` 同步事务、服务重启状态恢复（将 `running` 消息置为不完整、`executing` 工具置为 `unknown`）、键值设置与脱敏审计日志。
- `server/security/access.js`：HTTP 与 WebSocket 共用的来源判定函数（`evaluateAccess`）。严格按顺序判定：未知 → 存在代理头（忽略大小写，含 `Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Via` 与专用标记）→ 本机回环（`127.0.0.0/8`、`::1`）或 RFC1918 / IPv6 ULA 私有网段（免登录全权限）→ 其他来源（必须认证）；提供 `Host` 与 `Origin` 同源校验。
- `server/security/auth.js`：访问密码 `scrypt` 慢哈希与并发限制、会话/脚本 Token SHA-256 摘要校验、上游与 MCP 密钥 AES-256-GCM 加密/解密。
- `server/security/rateLimit.js`：登录与脚本 Token 独立限流器（按客户端 IP + 全局连续失败递增冷却）。
- `server/services/urlHelper.js`：上游地址规范化（缺省补 `http://`，绝不自动追加 `/v1`，拒绝 userinfo/query/hash）与远程 MCP 端点校验。
- `server/services/imageHelper.js`：纯 JS 校验 PNG/JPEG/GIF/WebP 魔数与宽高（≤10 MB、≤2500 万像素）以及 UTF-8 文本有效性（≤1 MB、禁止 NUL 字节）。
- `server/services/usage.js`：回复 Token 用量按上游请求唯一标识去重汇总，口径为净输入（扣除缓存）、净输出（扣除思考）、缓存、思考；缺失或异常项及其依赖差值返回 `null`。
- `server/services/files.js`：独立会话工作目录 `data/workspaces/<conversationId>/{uploads,outputs,tools}/`、草稿暂存 `data/drafts/`、真实路径与符号链接边界防护、归档、按会话/来源/关键词/游标分页查询与目录清理。
- `server/services/upstream.js`：OpenAI Responses API 适配器（`GET /models`、`POST /responses` 流式 SSE 与 JSON 解析、终态 `usage` 提取、错误脱敏、中止与超时）。
- `server/services/mcp.js`：MCP 客户端管理，支持本机 `stdio` 受管子进程（`shell: false`、最小隔离环境变量）与远程 Streamable HTTP（JSON/SSE 双支持），使用 Ajv 校验工具输入 schema 并限制结果大小。
- `server/services/chat.js`：网页与 Siri 共用的会话调度器。维护同会话串行锁、双入口独立绑定、结构化 `response_items` 回放、工具唯一名称映射与授权重检、SQLite 条件更新一次性消费确认、Siri 辅助模型严格三分类意图判断、删除助手原子化置只读与失效待确认。工具 DTO 的 `textOffset` 为调用在本条助手正文中的 UTF-16 偏移量，由 `upstream.js` 按输出项顺序定位并累加前轮正文，存入 `tool_calls.text_offset`；旧记录按 `response_items` 恢复。
- `server/ws.js`：同端口 `/ws` 实时通道，升级前独立执行 Host/Origin 校验与来源/Cookie 认证；处理 `chat.send`、`chat.regenerate`、`chat.stop`、`tool.confirm`、`chat.resume` 并支持按会话撤销连接。
- `server/routes/middleware.js`：请求上下文挂载、网页认证拦截、CSRF 与自定义头校验、脚本 Token 认证（响应始终为 UTF-8 纯文本且拒绝浏览器跨站）。
- `server/routes/auth.js`：`/api/auth/*`（状态、登录、退出、首次设密/改密、脚本 Token 读取 `GET /token` / 创建轮换 `POST /token` / 撤销 `DELETE /token`（同时保存摘要供校验及 AES-256-GCM 密文供配置页直接查看）、脱敏审计日志）。
- `server/routes/settings.js`：`/api/settings/*`（配置引导、上游与模型 CRUD、拉取模型、助手 CRUD 含默认思考深度、入口绑定与辅助模型、MCP CRUD/启停/测试/发现、单个工具启停 `POST /mcp/:id/tools/:toolId/toggle`、批量工具启停 `PUT /mcp/:id/tools/enabled`、未保存草稿测试与探测 `POST /mcp/test-draft` 与 `POST /mcp/discover-draft`，以及受保护且禁缓存的按需密钥回显 `GET /providers/:id/secret` 与 `GET /mcp/:id/secret`）。
- `server/routes/chats.js`：`/api/chats/*`（列表/跨来源搜索、详情、重命名、切模型、`PUT /:id/reasoning` 切换思考深度、删除并清理工作目录）。
- `server/routes/files.js`：`/api/files/*`（草稿上传/预览/删除、资料空间与单会话查询、受控读取/下载且禁止缓存）。
- `server/routes/shortcut.js`：`POST /api/shortcut/chat`（Siri / 快捷指令纯文本对话接口；`session_id` 与 `text` 必填，`request_id` 可选，传入时启用幂等去重）。

### 前端 (`web/`)

- `web/index.html`、`web/public/manifest.json`、`web/public/sw.js`、`web/public/icon.svg`：应用入口与 PWA 资源。`sw.js` 仅缓存静态应用外壳，严禁缓存 `/api/`、`/ws`、对话和文件。
- `web/src/main.js`、`web/src/style.css`：Vue 3 启动入口与主题样式（默认深色石墨灰 + 薄荷青，浅色冷灰 + 深青）。
- `web/src/lib/`：`icons.js`（24px 线性 SVG 路径与助手图标）、`markdown.js`（先转义 HTML 的安全 Markdown 与简单 CSV 解析）、`format.js`（大小/时间/用量/地址预览）、`api.js`（携带 CSRF 与请求标识的 HTTP 封装）、`ws.js`（自动重连 WebSocket 客户端）、`store.js`（响应式状态管理与事件分发）。
- `web/src/components/`：`App.vue` 主壳、`Sidebar.vue` 历史栏、`ChatView.vue` 对话与输入框（模型菜单保持简洁列表、悬浮显示模型详情、不含“管理上游与模型”入口，思考深度置于模型菜单二级菜单）/Token 用量与 AI 处理耗时/工具确认/语音、`FileWorkspace.vue` 全页资料空间与对话文件、`SettingsModal.vue` 五组设置（密钥、凭据及非登录密码均用 `type="text"` + CSS 遮罩并带眼睛图标查看与清空保存即删除；MCP 列表与助手授权中的 MCP 服务均默认折叠点击展开，工具启用/禁用使用复选框、按工具名快速过滤、按过滤范围全选、展示描述、添加时可测试与探测工具，助手授权列表不显示已禁用工具）、`LoginView.vue` 登录页、`SearchModal.vue` 跨来源搜索、`PopMenu.vue` 弹出菜单（支持 `menuClass`、`scroll` 事件与 `overlay` 插槽用于悬浮详情和二级菜单）、`Icon.vue`、`AgentFace.vue`。

- `web/src/lib/toolCalls.js`：按 `textOffset` 拆分助手正文与调用卡片、预览参数、格式化工具数据。`web/src/components/ToolCallCard.vue`：展示调用状态、可折叠详情与确认操作，工具数据仅作纯文本显示。

### 测试 (`tests/`)

- `tests/access-auth.test.js`：来源判定、代理头兜底、Origin 校验、密码慢哈希、密钥加密、登录与 Token 独立限流。
- `tests/url-usage-files.test.js`：上游路径规则、Token 用量口径、图片魔数与 UTF-8 校验、工作目录隔离与同名附件不覆盖。
- `tests/chat-mcp-siri.test.js`：工具卡片格式化与顺序、模拟上游 Responses API 与 MCP HTTP 服务的端到端测试（流式输出与历史回放、鉴权隔离、双入口绑定、删除只读、Siri 纯文本确认流程、请求去重）。

## 跨模块约束

- Node.js + Express 与 WebSocket 共用端口与来源判定；本机回环与私有内网直连免登录（全权限），带代理头或非私有网段来源必须认证；网页登录 Cookie 与脚本 Token 不可互换。
- 上游仅用 OpenAI Responses API 对话，保留自定义地址前缀，绝不自动补 `/v1`。
- 网页默认助手与 Siri 助手独立保存、互不回退；删除助手时同一事务解除绑定、关联会话置只读、待确认调用失效。
- Siri 手动确认仅由无工具的辅助模型判断自然语言意图，辅助模型用量不计入主回复；不明确、失效或故障时不执行。
- 所有私有数据与工作目录均位于非公开的 `data/` 下，严禁直接作为静态目录暴露；接口与文件读取响应设置 `Cache-Control: no-store, private`。
