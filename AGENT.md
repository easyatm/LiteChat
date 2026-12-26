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
- `server/config.js`：运行端口、数据目录（`data/`）、独立上游访问明细库路径（`data/upstream_logs.sqlite`）、附件限制、超时参数、安全 Cookie、限流与明细保留上限常量。
- `server/logger.js`：轻量统一后端日志模块（时间戳/级别/作用域/脱敏键值，通过 `LITECHAT_LOG_LEVEL` 控制，绝不记录密码、Token、API 密钥或对话正文）。
- `server/db.js`：SQLite（WAL + 外键）建表与迁移、`runTransaction` 同步事务、服务重启状态恢复（将 `running` 消息置为不完整、`executing` 工具置为 `unknown`）、键值设置与脱敏审计日志。
- `server/security/access.js`：HTTP 与 WebSocket 共用的来源判定函数（`evaluateAccess`）。严格按顺序判定：未知 → 存在代理头（忽略大小写，含 `Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Via` 与专用标记）→ 本机回环（`127.0.0.0/8`、`::1`）或 RFC1918 / IPv6 ULA 私有网段（免登录全权限）→ 其他来源（必须认证）；提供 `Host` 与 `Origin` 同源校验。
- `server/security/auth.js`：访问密码 `scrypt` 慢哈希与并发限制、会话/脚本 Token SHA-256 摘要校验、上游与 MCP 密钥 AES-256-GCM 加密/解密。
- `server/security/rateLimit.js`：登录与脚本 Token 独立限流器（按客户端 IP + 全局连续失败递增冷却）。
- `server/services/urlHelper.js`：上游地址规范化（缺省补 `http://`，绝不自动追加 `/v1`，拒绝 userinfo/query/hash）与远程 MCP 端点校验。
- `server/services/imageHelper.js`：纯 JS 校验 PNG/JPEG/GIF/WebP 魔数与宽高（≤10 MB、≤2500 万像素）以及 UTF-8 文本有效性（≤1 MB、禁止 NUL 字节）。
- `server/services/usage.js`：回复 Token 用量按上游请求唯一标识去重汇总，口径为净输入（扣除缓存）、净输出（扣除思考）、缓存、思考；缺失或异常项及其依赖差值返回 `null`。
- `server/services/files.js`：草稿暂存 `data/drafts/`、附件与产物归档、旧附件原位迁移、消息版本引用和目录清理。`workspace_files` 是消息附件引用，不能用它决定共享文件生命周期。
- `server/services/workspace.js`：项目以项目 ID、独立会话以会话 ID 为唯一空间标识；磁盘目录名为 `<YYYY-MM-DD.HHmmss-空间ID>`（使用项目或会话创建时间，独立会话仅在实际写入文件时创建目录）。`data/workspaces/<目录名>/` 内仅保留当前活跃的真实目录与文件结构（不存放 `blob_*`）；历史版本与回收站副本存放在同级 `workspace_history/<空间ID>/`。`workspace_nodes` 和 `workspace_versions` 持有逻辑路径、版本与时间线，`nodes` 按同级目录优先、自然排序返回层级顺序。`mutate` 统一校验路径、格式、容量和期望版本并支持原子回滚，模板复制使用同一写入路径，`migrateWorkspaceLayout` 负责启动迁移旧版目录、`blob_*` 文件与空聊天目录。
- `server/services/workspaceTools.js`：九个 `workspace_` 内置工具，按实时会话归属、助手和项目权限交集授权；分行读取、精确替换、冲突返回与历史查询。`server/services/chat.js` 负责接入 Responses 与一次性确认，不通过外部 MCP 执行。
- `server/routes/workspaces.js`：网页项目、文件树、正文检索、助手模板、内容保存、差异预览、时间线及还原接口；`GET /api/workspaces` 默认仅返回包含活跃文件的空间。`server/ws.js` 处理 `workspace.watch` 和 `workspace.changed`，只推送订阅空间的变更信息。删除项目聊天不得清理项目节点或目录。
- `server/services/upstream.js`：OpenAI Responses API 适配器（`GET /models`、`POST /responses` 流式 SSE 与 JSON 解析、终态 `usage` 提取、错误脱敏、中止与超时），并将每次请求的完整原始请求/响应与流式汇总写入独立日志库。
- `server/services/upstreamLogs.js`：上游 AI 访问明细独立 SQLite 数据库（`data/upstream_logs.sqlite`，WAL 模式），按配置保留条数（`upstream_log_max_count`，默认 200，范围 0~5000，0 表示关闭）自动裁剪；保留原始请求头（含 `Authorization`）、原始请求体（含图片 base64）、响应头、原始响应体/SSE 及流式结构化汇总。
- `server/services/mcp.js`：MCP 客户端管理，支持本机 `stdio` 受管子进程（`shell: false`、最小隔离环境变量）与远程 Streamable HTTP（JSON/SSE 双支持），使用 Ajv 校验工具输入 schema 并限制结果大小。
- `server/services/chat.js`：网页与 Siri 共用的会话调度器。维护同会话串行锁、双入口独立绑定、结构化 `response_items` 回放、工具唯一名称映射与授权重检、SQLite 条件更新一次性消费确认、Siri 辅助模型严格三分类意图判断、删除助手原子化置只读与失效待确认。工具 DTO 的 `textOffset` 为调用在本条助手正文中的 UTF-16 偏移量，由 `upstream.js` 按输出项顺序定位并累加前轮正文，存入 `tool_calls.text_offset`；旧记录按 `response_items` 恢复。
- `server/ws.js`：同端口 `/ws` 实时通道，升级前独立执行 Host/Origin 校验与来源/Cookie 认证；处理 `chat.send`、`chat.regenerate`、`chat.stop`、`tool.confirm`、`chat.resume` 并支持按会话撤销连接。
- `server/routes/middleware.js`：请求上下文挂载、网页认证拦截、CSRF 与自定义头校验、脚本 Token 认证（响应始终为 UTF-8 纯文本且拒绝浏览器跨站）。
- `server/routes/auth.js`：`/api/auth/*`（状态、登录、退出、首次设密/改密与回显 `GET /password` / `PUT /password`（同时保存 `scrypt` 慢哈希用于校验及 AES-256-GCM 密文供配置页回显）、脚本 Token 读取 `GET /token` / 创建轮换 `POST /token` / 撤销 `DELETE /token`（同时保存摘要供校验及 AES-256-GCM 密文供配置页直接查看）、脱敏审计日志）。
- `server/routes/settings.js`：`/api/settings/*`（配置引导、上游与模型 CRUD、拉取模型、助手 CRUD 含默认思考深度、入口绑定与辅助模型、MCP CRUD/启停/测试/发现、单个工具启停 `POST /mcp/:id/tools/:toolId/toggle`、批量工具启停 `PUT /mcp/:id/tools/enabled`、未保存草稿测试与探测 `POST /mcp/test-draft` 与 `POST /mcp/discover-draft`，以及受保护且禁缓存的按需密钥回显 `GET /providers/:id/secret` 与 `GET /mcp/:id/secret`）。
- `server/routes/upstreamLogs.js`：`/api/settings/upstream-logs/*`（明细分页筛选列表、单条完整原始详情、`PUT /config` 保留条数配置与裁剪、单条删除与清空；全部受网页认证保护且禁止缓存）。
- `server/routes/chats.js`：`/api/chats/*`（`project_id` 项目筛选、跨来源搜索、详情、重命名、切模型、`PUT /:id/reasoning` 切换思考深度；删除独立会话才清理工作目录）。
- `server/routes/files.js`：`/api/files/*`（草稿上传/预览/删除、资料空间与单会话查询、受控读取/下载且禁止缓存）。
- `server/routes/shortcut.js`：`POST /api/shortcut/chat`（Siri / 快捷指令纯文本对话接口；`session_id` 与 `text` 必填，`request_id` 可选，传入时启用幂等去重）。

### 前端 (`web/`)

- `web/index.html`、`web/public/manifest.json`、`web/public/sw.js`、`web/public/icon.svg`：应用入口与 PWA 资源。`sw.js` 仅缓存静态应用外壳，严禁缓存 `/api/`、`/ws`、对话和文件。
- `web/src/main.js`、`web/src/style.css`：Vue 3 启动入口与主题样式（默认深色石墨灰 + 薄荷青，浅色冷灰 + 深青；各主滚动容器统一配置 `scrollbar-gutter: stable` / `both-edges` 防止滚动条显隐引起内容跳动）。
- `web/src/lib/`：`icons.js`（24px 线性 SVG 路径与助手图标）、`markdown.js`（先转义 HTML 的安全 Markdown 与简单 CSV 解析）、`format.js`（大小/时间/用量/地址预览）、`api.js`（携带 CSRF 与请求标识的 HTTP 封装）、`ws.js`（自动重连 WebSocket 客户端）、`store.js`（响应式状态管理与事件分发）。
- `web/src/App.vue` 主壳；`web/src/components/`：`Sidebar.vue` 项目和历史栏（左下角个人空间菜单内置深色模式滑块开关）、`ChatView.vue` 对话与输入框（顶栏不显示主题切换与三点更多菜单；模型菜单保持简洁列表、悬浮显示模型详情、不含“管理上游与模型”入口，思考深度置于模型菜单二级菜单）/Token 用量与 AI 处理耗时/工具确认/语音、`SettingsModal.vue` 六组全屏设置页面（占满整个网页空间，不以居中弹窗显示；左上角提供带返回图标的“返回应用”按钮，移动端/窄屏下左侧分组导航隐藏为侧滑抽屉，通过顶栏菜单按钮滑出；新增“访问明细”分组支持保留条数配置、筛选搜索、清空/单条删除，详情以「请求体 / 响应体」Tabs 形式通过只读 `CodeEditor`（Monaco Editor）格式化展示（流式 SSE 支持切换「格式化汇总 / 原始 SSE」），不展示请求头与响应头；密钥、凭据等非登录字段用 `type="text"` + CSS 遮罩并带眼睛图标查看与清空保存即删除，仅“访问安全”中的访问密码内联表单使用 `<form>` + 单个原生 `type="password"` 输入框（无弹窗、无确认框、可回显当前已保存密码、`autocomplete="new-password"`）与隐藏用户名以触发浏览器密码保存，脚本 Token 生成/重新生成与撤销亦直接在页面内执行无需确认弹窗；MCP 列表与助手授权中的 MCP 服务均默认折叠点击展开，工具启用/禁用使用复选框、按工具名快速过滤、按过滤范围全选、展示描述、添加时可测试与探测工具，助手授权列表不显示已禁用工具）、`LoginView.vue` 登录页（含隐藏用户名与原生 `type="password"` + `autocomplete="current-password"` 以支持浏览器自动填充）、`SearchModal.vue` 跨来源搜索、`PopMenu.vue` 弹出菜单（支持 `menuClass`、`scroll` 事件与 `overlay` 插槽用于悬浮详情和二级菜单）、`Icon.vue`、`AgentFace.vue`。

- `web/src/components/Workbench.vue`、`workspace.css` 与 `web/src/lib/workbench.js`：项目独立工作台和普通资料空间共用的树、标签、历史、外部修改冲突、运行预览及移动视图。文件树按真实层级递归展开（同级目录在前、文件在后、支持 N 级嵌套，不显示“返回根目录”条目；选中目录后新建项默认置于该目录下，输入框仅填写新名称不预填父路径）；项目内 `.md` 文件默认以源代码编辑模式打开（仍可手动切换预览）。`App.vue` 在项目内不挂载普通侧栏，`store.js` 按项目筛选聊天、隔离新聊天草稿，支持 `#project/<id>`。
- `Sidebar.vue` 使用 `projects / web / siri` 三个图标视图，右侧加号只用于新建项目或聊天。`PathInput.vue` 是工作台和助手模板共用的行内路径输入，处理回车、取消、输入法和提交错误。文件搜索按需展开。
- `web/src/components/CodeEditor.vue`、`web/src/lib/monaco.js`：按需加载本地 Monaco 和 Worker、管理模型和只读差异编辑器及触屏降级，注册与站点浅/深配色一致的 `litechat-light` / `litechat-dark` 主题并跟随 `state.theme` 初始化与切换。`web/src/lib/preview.js`：清洗 SVG、打包项目内 HTML/CSS 依赖；外部 URL 交给浏览器，允许预览联网，不授予应用同源权限。`ProjectDialog.vue` 管理项目与模板导入，`TemplateEditor.vue` 编辑已保存助手的模板。
- `web/src/lib/toolCalls.js`：按 `textOffset` 拆分助手正文与调用卡片、预览参数、格式化工具数据。`web/src/components/ToolCallCard.vue`：默认以紧凑胶囊标签展示 `<服务名>.<工具名> >`（含状态圆点），点击展开详情面板（状态、授权信息、调用参数与执行结果）及确认操作，工具数据仅作纯文本显示。

### 测试 (`tests/`)

- `tests/access-auth.test.js`：来源判定、代理头兜底、Origin 校验、密码慢哈希、密钥加密、登录与 Token 独立限流。
- `tests/url-usage-files.test.js`：上游路径规则、Token 用量口径、图片魔数与 UTF-8 校验、工作目录隔离与同名附件不覆盖。
- `tests/workspace.test.js`：临时空间和模拟 Responses 上游验证项目共享、模板、工具权限、原子编辑、过期确认、迁移和删除边界。
- `tests/chat-mcp-siri.test.js`：工具卡片格式化与顺序、模拟上游 Responses API 与 MCP HTTP 服务的端到端测试（流式输出与历史回放、鉴权隔离、双入口绑定、删除只读、Siri 纯文本确认流程、请求去重）。
- `tests/upstream-logs.test.js`：上游访问明细独立数据库测试（`GET /models`、流式 SSE 与非流式 JSON 原始记录、保留 `Authorization` 与图片 base64、接口筛选禁缓存、保留条数裁剪与设为 0 关闭）。

## 跨模块约束

- Node.js + Express 与 WebSocket 共用端口与来源判定；本机回环与私有内网直连免登录（全权限），带代理头或非私有网段来源必须认证；网页登录 Cookie 与脚本 Token 不可互换。
- 上游仅用 OpenAI Responses API 对话，保留自定义地址前缀，绝不自动补 `/v1`。
- 网页默认助手与 Siri 助手独立保存、互不回退；删除助手时同一事务解除绑定、关联会话置只读、待确认调用失效。
- Siri 手动确认仅由无工具的辅助模型判断自然语言意图，辅助模型用量不计入主回复；不明确、失效或故障时不执行。
- 所有私有数据与工作目录均位于非公开的 `data/` 下，严禁直接作为静态目录暴露；接口与文件读取响应设置 `Cache-Control: no-store, private`。
