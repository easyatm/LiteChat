# LiteChat 工作区说明

LiteChat 是个人自用的单账号 AI 对话应用（Vue 3 + Vite 网页/PWA、Node.js + Express + WebSocket + SQLite 后端、Siri / 快捷指令纯文本 HTTP 接口）。**修改项目功能、接口或目录结构时，必须同步更新本文件、对应设计说明和相关测试。** 本文件用于 AI 快速定位模块职责与跨模块约束。

## 文档

- `LiteChat-项目规划.md`：功能与验收依据。
- `README.md`：面向使用者的运行、部署与 Nginx 配置说明。

## 工程文件职责

- `package.json`：根工程配置与脚本（`dev:server` 使用 `--port=8421`、`dev:web` 监听 `8420`、`build`、`start` 默认监听 `8420`、`test`）。运行要求 Node.js >= 22.5（使用内置 `node:sqlite`）。
- `vite.config.js`：Vite 构建配置，前端根目录为 `web/`，构建输出到 `web/dist/`，开发态监听 `http://0.0.0.0:8420`（`allowedHosts: true` 允许所有域名访问）并代理 `/api` 与 `/ws` 到 `127.0.0.1:8421`；发布版后端 `npm start` 默认监听 `0.0.0.0:8420`。

### 后端 (`server/`)

- `server/index.js`：服务总入口，组装 Express 应用、挂载共享端口 WebSocket、托管 `web/dist/` 静态资源、定期清理过期草稿与失效待确认工具调用、优雅退出回收 stdio 子进程。
- `server/config.js`：运行端口、数据目录（`data/`）、独立上游访问明细库路径（`data/upstream_logs.sqlite`）、附件限制、超时参数、安全 Cookie、限流与明细保留上限常量。
- `server/logger.js`：轻量统一后端日志模块（时间戳/级别/作用域/脱敏键值，通过 `LITECHAT_LOG_LEVEL` 控制，绝不记录密码、Token、API 密钥或对话正文）。
- `server/db.js`：SQLite（WAL + 外键）建表与迁移、`runTransaction` 同步事务、服务重启状态恢复（将 `running` 消息置为不完整、`executing` 工具置为 `unknown`）、键值设置与脱敏审计日志。
- `server/security/access.js`：HTTP 与 WebSocket 共用的来源判定函数（`evaluateAccess`）。严格按顺序判定：未知 → 存在代理头（忽略大小写，含 `Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Via` 与专用标记）→ 本机回环（`127.0.0.0/8`、`::1`）或 RFC1918 / IPv6 ULA 私有网段（免登录全权限）→ 其他来源（必须认证）；提供 `Host` 与 `Origin` 同源校验，以及 `isLocalMachineAddress` / `isLocalExplorerAllowed`（仅限 Windows、无代理头、真实 TCP 对端为环回或本机网卡 IP）。
- `server/security/auth.js`：访问密码 `scrypt` 慢哈希与并发限制、会话/脚本 Token SHA-256 摘要校验、上游与 MCP 密钥 AES-256-GCM 加密/解密。
- `server/security/rateLimit.js`：登录与脚本 Token 独立限流器（按客户端 IP + 全局连续失败递增冷却）。
- `server/services/urlHelper.js`：上游地址规范化（缺省补 `http://`，绝不自动追加 `/v1`，拒绝 userinfo/query/hash）与远程 MCP 端点校验。
- `server/services/imageHelper.js`：纯 JS 校验 PNG/JPEG/GIF/WebP 魔数与宽高（≤10 MB、≤2500 万像素）以及 UTF-8 文本有效性（≤1 MB、禁止 NUL 字节）。
- `server/services/usage.js`：回复 Token 用量按上游请求唯一标识去重汇总，口径为净输入（扣除缓存）、净输出（扣除思考）、缓存、思考；缺失或异常项及其依赖差值返回 `null`。
- `server/services/files.js`：草稿暂存 `data/drafts/`、附件与产物归档、旧附件原位迁移、消息版本引用和目录清理。`workspace_files` 是消息附件引用，不能用它决定共享文件生命周期。
- `server/services/workspace.js`、`server/services/workspaceWatcher.js`：项目以项目 ID（纯 UUID）、独立会话以会话 ID（纯 UUID）为唯一空间标识；`workspaceWatcher.js` 在客户端通过 `workspace.watch` 订阅期间引用计数式启用 `fs.watch({ recursive: true })` 实时监视磁盘变化，将外部编辑器对文件的增/删/改（`external_create`/`external_save`/`external_delete`/`external_mkdir`）同步入库并触发 WebSocket 广播，同时通过 `markInternalWrite` 与内容 SHA-256 摘要比对抑制自身写入回声。磁盘目录名为 `<YYYY-MM-DD.HHmmss-空间ID>`（使用项目或会话创建时间，独立会话仅在实际写入文件时创建目录）。`data/workspaces/<目录名>/` 内仅保留当前活跃的真实目录与文件结构（不存放 `blob_*`）；历史版本与回收站副本存放在同级 `workspace_history/<空间ID>/`。`workspace_nodes` 和 `workspace_versions` 持有逻辑路径、版本与时间线，`nodes` 按同级目录优先、自然排序返回层级顺序。`validateBytes` 对工作台文件取消扩展名白名单限制（支持任意类型文本/空文件/二进制，单文件上限 50 MB，总空间上限 512 MB），`uniquePath` 在重名时按 ` (2)`、` (3)` 数字递增自动重命名；`mutate` 支持原子回滚及可选 `recursive` 删除/还原非空文件夹，`copyNode` 支持复制文件与非空文件夹，`ensureDirChain` 自动创建拖拽目录链。`migrateWorkspaceLayout` 负责启动迁移旧版目录、`blob_*` 文件与空聊天目录。
- `server/services/workspaceTools.js`：九个 `workspace_` 内置工具，按实时会话归属、助手和项目权限交集授权。只读开放项目介绍（`workspace_info`）、列表、搜索、读取；读写增加建目录、新建文件、精确编辑、移动、删除。`read` 以 `startLine`、`endLine` 指定闭区间，返回带 `行号|` 的纯文本；`write` 只新建，`edit` 在当前正文上唯一匹配并整批替换。网页工作台的 `browse` 保留名称和正文搜索、游标分页与定位字段，和 AI 正文搜索分开。同时导出 `workspaceToolDefinitions`、`workspaceToolsForPermission` 与 `executeSpaceWorkspaceTool` 供项目独立 MCP Server 直接复用。
- `server/services/projectMcp.js`、`server/routes/projectMcp.js`：项目独立 MCP Server 服务与公开端点（`POST /mcp/<projectId>`，无状态 Streamable HTTP / JSON-RPC 2.0，置于 `/api` 与 SPA 回退之前；免网页登录/免内网判定/免 CSRF，访问密钥可选，配置后校验 `Authorization: Bearer` 或 `X-API-Key` 并恒定时间比对；工具清单随项目权限上限 `off`/`read`/`write` 动态同步；调用记录持久化于 `project_mcp_logs`（每项目最多保留 500 条）并通过 `projectMcpEvents` 触发 WebSocket `project.mcp.log` / `project.mcp.cleared` 实时推送）。
- `server/services/workspaceSearch.js`：`workspace_search(query, isRegexp?, includePattern?, maxResults?)` 的独立工作线程。只在当前空间已登记的活跃文本文件中逐行搜索，忽略大小写；相对路径 Glob 只过滤候选文件。按文件分组返回 `行号|正文`，默认 50 行、最多 200 行，正文限制 32 KiB，超限提示截断。自动和手动确认均需等待搜索结果，支持停止和 10 秒超时。
- `server/services/chat.js`：内置工具直接接入 Responses 自动执行和一次性确认。`workspace_read` 对视觉模型以 `input_text` 和 `input_image` 回传校验通过的图片，卡片只保存文字摘要；非视觉模型回放时省略工具图片。其他二进制只返回文件信息及说明。
- `server/routes/workspaces.js`：网页项目、文件树、正文检索、助手模板、内容保存、差异预览、时间线、还原、`POST /workspaces/:space/upload`（直传任意类型文件并支持相对路径与重名递增）、`POST /workspaces/:space/copy`（复制文件与非空文件夹）及 `POST /workspaces/:space/reveal`（调用 `explorer.exe` 前再次严格校验 `isLocalExplorerAllowed`，仅 Windows 本机环回/网卡 IP 可用）接口；`GET /api/workspaces` 默认仅返回包含活跃文件的空间。`server/ws.js` 处理 `workspace.watch` 和 `workspace.changed`，只推送订阅空间的变更信息。删除项目聊天不得清理项目节点或目录。
- `server/services/upstream.js`：OpenAI Responses API 适配器（`GET /models`、`POST /responses` 流式 SSE 与 JSON 解析、终态 `usage` 提取、错误脱敏、中止与超时），并将每次请求的完整原始请求/响应与流式汇总写入独立日志库。
- `server/services/upstreamLogs.js`：上游 AI 访问明细独立 SQLite 数据库（`data/upstream_logs.sqlite`，WAL 模式），按配置保留条数（`upstream_log_max_count`，默认 200，范围 0~5000，0 表示关闭）自动裁剪；请求发起即通过 `createPendingUpstreamLog` 写入 `pending` 状态记录并在响应头到达/终态时经 `updateUpstreamLog` 更新（重启遗留 `pending` 自动标记为 `aborted`），保留原始请求头（含 `Authorization`）、原始请求体（含图片 base64）、响应头、原始响应体/SSE 及流式结构化汇总。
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
- `web/src/main.js`、`web/src/style.css`、`web/src/lib/overlayScroll.js`、`web/src/lib/contextMenu.js`：Vue 3 启动入口、主题样式（默认深色石墨灰 + 薄荷青，浅色冷灰 + 深青）、全局 VS Code 风格悬浮半透明滚动条与全局仿桌面右键/选中控制。**滚动条全局规范：项目全局统一使用 `overlayScroll.js` + `style.css` 中的单一悬浮样式（`.lc-scroll-layer` / `.lc-scroll-track` / `.lc-scroll-thumb`），隐藏原生滚动条并严禁使用 `scrollbar-gutter: stable` / `both-edges` 预留右侧空白。** **右键菜单与文本选中全局规范：`contextMenu.js` 在全局范围隐藏浏览器原生右键菜单，仅对文本框（`input` 文本类/`textarea`/`contenteditable`）保留原生右键菜单，Monaco 编辑器（`.monaco-editor`）保留自身右键菜单，业务组件自定义菜单（如文件树，已 `preventDefault()`）优先生效，其余区域若有选中文本则弹出统一样式的自绘「复制」菜单；全局默认 `user-select: none` 防止单击 UI 控件误选文字，仅在输入区、Monaco 编辑器及正文/代码/预览等可读内容区（`.prose`、`.mine`、`.codeBox pre`、`.callSection pre`、`.ide-preview`、`.documentBody`、`.lc-dialog-message`、`.selectable`）启用 `user-select: text`。**
- `web/src/lib/dialog.js`、`web/src/components/AppDialog.vue`：**全局统一自定义对话框规范：严禁在项目中使用浏览器原生 `alert` / `confirm` / `prompt`，所有提示、确认、多选（如关闭未保存文件的「保存 / 不保存 / 取消」，默认选中保存且使用中性配色无特殊花哨颜色）均统一调用 `showAlert` / `showConfirm` / `showChoiceDialog` / `showUnsavedDialog`，完整支持 `Esc`、`Enter`、左右方向键与 `Tab` 键盘操作。**
- `web/src/lib/`：`icons.js`（24px 线性 SVG 路径与助手图标）、`fileIcons.js`（文件树与编辑器标签统一文件类型图标映射，含文件夹开/闭与未知类型兜底图标）、`markdown.js`（基于 `markdown-it` + `highlight.js` + `DOMPurify` 的统一 Markdown 解析与代码高亮引擎，已移除旧正则解析器；含 `tryParseSimpleCsv` 轻量 CSV 解析）、`diagrams.js`（按需加载 `mermaid` 与 `@plantuml/core` 并将图表渲染为已清洗 SVG；`vite.config.js` 的 `plantumlAssetsPlugin` 在开发与构建时将 `viz-global.js` 与 `themes.js` 暴露至 `/plantuml/`，完全离线可用）、`format.js`（大小/时间/用量/地址预览）、`api.js`（携带 CSRF 与请求标识的 HTTP 封装）、`ws.js`（自动重连 WebSocket 客户端）、`store.js`（响应式状态管理、事件分发与全应用 `#` Hash 路由：`#/chat`、`#/chat/<id>`、`#/projects`、`#/siri`、`#/project/<id>`、`#/library`、`#/settings/<tab>`）。
- `web/src/App.vue` 主壳；`web/src/components/`：`Sidebar.vue` 项目和历史栏（左下角个人空间菜单内置深色模式滑块开关）、`ChatView.vue` 对话与输入框（顶栏不显示主题切换与三点更多菜单；项目内聊天不显示对话文件文件夹图标，独立聊天右侧提供聊天区域对齐方式（`litechat_chat_align`，支持左对齐/居中/右对齐）与宽度分段弹出配置（`litechat_chat_width`，按当前显示器逻辑可用宽度比例 `45%/60%/74%/88%/100%` 动态计算并监听 `ResizeObserver`、`resize` 与 `devicePixelRatio` 变化以适配跨显示器与不同 DPI 缩放，移动端 `≤680px` 忽略对齐与宽度设置）及对话文件图标按钮（当前对话无文件时禁用）；输入框支持上下方向键切换当前会话发送历史（仅无选区且光标在首行/末行时触发，保留并可还原正在输入的草稿）；用户发送消息不显示 Token 用量与耗时，仅助手回复显示；模型菜单保持简洁列表、悬浮显示模型详情、不含“管理上游与模型”入口，思考深度置于模型菜单二级菜单）/Token 用量与 AI 处理耗时（生成中含工具调用后持续显示带实时计时的 `.thinking-bar`）/工具确认/语音、`SettingsModal.vue` 六组全屏设置页面（占满整个网页空间，不以居中弹窗显示；左上角提供带返回图标的“返回应用”按钮，移动端/窄屏下左侧分组导航隐藏为侧滑抽屉，通过顶栏菜单按钮滑出；新增“访问明细”分组支持保留条数配置、筛选搜索、清空/单条删除，详情以「请求体 / 响应体」Tabs 形式通过只读 `CodeEditor`（Monaco Editor）格式化展示（流式 SSE 支持切换「格式化汇总 / 原始 SSE」），不展示请求头与响应头；密钥、凭据等非登录字段用 `type="text"` + CSS 遮罩并带眼睛图标查看与清空保存即删除，仅“访问安全”中的访问密码内联表单使用 `<form>` + 单个原生 `type="password"` 输入框（无弹窗、无确认框、可回显当前已保存密码、`autocomplete="new-password"`）与隐藏用户名以触发浏览器密码保存，脚本 Token 生成/重新生成与撤销亦直接在页面内执行无需确认弹窗；MCP 列表与助手授权中的 MCP 服务均默认折叠点击展开，工具启用/禁用使用复选框、按工具名快速过滤、按过滤范围全选、展示描述、添加时可测试与探测工具，助手授权列表不显示已禁用工具）、`LoginView.vue` 登录页（含隐藏用户名与原生 `type="password"` + `autocomplete="current-password"` 以支持浏览器自动填充）、`SearchModal.vue` 跨来源搜索、`PopMenu.vue` 弹出菜单（支持 `menuClass`、`scroll` 事件与 `overlay` 插槽用于悬浮详情和二级菜单）、`Icon.vue`、`AgentFace.vue`、`MarkdownView.vue`（聊天与工作台 Markdown 预览共用的渲染组件，无固定标题栏、鼠标悬浮右上角显示毛玻璃操作条；文件预览传入 `show-outline` 且文档包含标题时，左侧显示可折叠的目录大纲面板（收起时右上角保留悬浮「大纲」按钮），支持平滑跳转、滚动高亮追踪与 `localStorage` 记忆展开状态）、`DiagramBlock.vue`（Mermaid / PlantUML 图表渲染块，无固定标题栏、悬浮右上角显示操作条、状态以呼吸圆点角标呈现、查看源码时锁定原图表渲染高度防止文档抖动，支持双击或按钮弹出大屏毛玻璃查看器并滚轮缩放/拖拽平移）。

- `web/src/components/Workbench.vue`、`workspace.css` 与 `web/src/lib/workbench.js`：项目独立工作台和普通资料空间共用的活动栏、文件树、标签、历史、外部修改冲突、运行预览及移动视图。最左侧为仿 VS Code 纵向图标工具栏（`.activity-bar`，宽 `48px`，图标 `25–26px`，满宽按钮区 `48×42`），顺序为「返回」「文件树」「MCP 操作记录」（仅项目内显示，未读时显示角标）以及固定在最底部的「项目设置」（仅项目内显示，点击在编辑器区打开单例 `kind: 'settings'` 标签，不再使用弹窗）；无通栏顶栏（已移除 `.ide > .ide-bar` 与 `.tree-tools`）；项目名置于文件树顶部 `.explorer-head`（与侧栏同宽、`42px` 高，与活动栏顶部「返回」按钮垂直居中对齐）。移动端（`≤900px`）隐藏 `.activity-bar`，改为顶部 `.mobile-ide-bar`（返回 + `聊天 / 文件 / MCP / 编辑` 分段切换 + 项目设置图标（直接打开设置标签页）；独立资料空间仅显示 `文件 / 编辑`），项目内默认显示「聊天」，刷新恢复标签时不抢占移动端当前视图，点击文件自动切至「编辑」、附加到聊天自动切至「聊天」。
- `web/src/components/ProjectSettingsTab.vue`、`web/src/components/McpLogTab.vue`：工作台编辑器区专用标签页。`ProjectSettingsTab.vue` 负责项目基础设置（名称、权限上限、导入模板、删除项目）及当前项目独立 MCP Server 配置（启停开关、按当前访问 Host 与项目 UUID 自动生成的 `/mcp/<projectId>` 地址复制、可选访问密钥生成/清空/回显遮罩）；`McpLogTab.vue` 在编辑器区以单例标签页展示当前选中的远程 AI MCP 调用完整详情（切换记录时复用同一标签，含元信息、格式化参数、结果/错误及一键打开关联文件）。文件树文字为 `14px`，按真实层级递归展开（同级目录在前、文件在后、支持 N 级嵌套），文件夹与文件共用统一折叠列宽与图标列实现严格对齐；支持单选/多选（`Ctrl`/`Cmd` 切换选中、`Shift` 连续范围、`Ctrl+A` 全选、多选批量拖拽移动/复制/剪切/删除）、空白区域双击新建文件、单击预览（复用未修改的预览标签）、双击正式打开、右键菜单（无 `menuTitle`，包含新建/上传/搜索/回收站切换/刷新及移动/重命名撤销重做入口，多选时切换为批量操作，已打开时再次右键直接切换并重定位，绝不弹出浏览器原生菜单）、常用快捷键（`F2`/`Delete`/`Ctrl+C`/`Ctrl+X`/`Ctrl+V`/`Ctrl+A`/`Ctrl+Z` 撤销移动或重命名/`Ctrl+Y` 或 `Ctrl+Shift+Z` 重做/方向键含 `Shift` 扩展选择/`Home`/`End`/`Enter`/`Esc`）、外部拖拽文件与非空文件夹、粘贴文件与内部复制剪切（自动数字递增重命名）、支持删除与复制非空文件夹。重命名直接在原位置行内编辑，保留原图标且不显示确认/取消按钮，回车确认、`Esc` 取消。编辑器标签高度紧凑、显示文件图标、未选中默认隐藏关闭按钮、选中标签悬浮不变更文本样式、支持中键关闭与双击标签正式打开（退出斜体预览态）；标签右键支持「固定标签 / 取消固定」（固定后显示钉子图标 `pin` 替代关闭按钮且不可关闭，状态随标签持久化）。原工具栏与图片查看器控制按钮（纯图标悬浮提示，图片默认原始 100% 大小支持缩放与适应窗口）集成在 `file-tabs` 右侧，不含「时间线」与「保存」按钮，源码/预览为单按钮切换（HTML 与 `md`/`svg`/`csv`/`json` 统一使用预览 `eye` 与源码 `code` 图标切换）。`GET /api/auth/status` 同时返回 `canRevealInExplorer` 供前端控制菜单显隐；文件树（含文件、目录、空白处）与编辑器标签均提供自定义右键菜单（标签右键支持关闭/关闭其他/关闭右侧/关闭已保存/关闭全部/固定标签/复制相对路径/在文件树中定位/在资源管理器中打开）。打开的标签、斜体预览标记、每个标签各自的文件视图模式（`viewMode`: `edit`/`preview`/`run`）、展开目录、时间线折叠与高度、输出控制台状态及未保存修改内容统一持久化在 `localStorage`（`litechat_wb:<spaceId>`），退出项目、切换标签或刷新页面均完整恢复（`refresh()` 合并并发请求并通过 `treeLoadedFor` 确保目录树完整加载后才执行 `restoreState()`，`restored` / `restoring` 守卫禁止在恢复完成前写入 `localStorage`，HTML 预览态自动重新打包渲染）；关闭单个未保存标签时弹出「保存 / 不保存 / 取消」统一对话框。时间线每条记录单行显示（操作 · 操作者 + 末尾时间，超长省略号），点击标题栏切换展开/折叠，顶边支持拖拽调整高度。外部修改监视：打开且无未保存更改的标签自动静默重载最新内容并提示（`.md` 实时重渲染，`.html` 预览态在自身或同空间任意资源变更时静默重新打包刷新 iframe；重新切回窗口焦点时也会复检）；本地有未保存更改时展示 `.conflict-bar` 冲突栏（支持对比差异、加载外部版本、覆盖保存、更新基线继续编辑与另存为），外部内容与本地一致时自动解除冲突。
- `Sidebar.vue` 使用 `projects / web / siri` 三个图标视图，右侧加号只用于新建项目或聊天。`PathInput.vue` 支持标准模式（模板编辑器）与 `inline` 原地重命名模式（工作台文件树）。文件搜索按需展开。
- `web/src/components/CodeEditor.vue`、`web/src/lib/monaco.js`、`web/src/lib/monaco-nls-zh.js`：按需加载完整本地 Monaco Editor（`editor.main.js`，含全部默认右键菜单如「格式化文档」「命令面板」「更改所有匹配项」「重命名符号」等）与五类 Worker（`editor`/`json`/`css`/`html`/`typescript`）；`vite.config.js` 同时通过 Rollup `monacoNlsZhPlugin` 与 `optimizeDeps.esbuildOptions` 的 `monacoNlsZhEsbuildPlugin` 将 Monaco 的 `nls.js` 替换为 `monaco-nls-zh.js`，确保开发态与发布态的菜单和交互文案均为简体中文。，注册与站点浅/深配色一致的 `litechat-light` / `litechat-dark` 主题并跟随 `state.theme` 初始化与切换。`web/src/lib/preview.js`：清洗 SVG、打包项目内 HTML/CSS 依赖，并向预览 iframe 注入 `console` / `error` / `unhandledrejection` / `fetch` / `XMLHttpRequest` / 动态 `Image` 捕获脚本通过 `postMessage` 回传到工作台下方可折叠、可调高度与筛选的输出控制台（`.preview-console`，状态随 `layout.consoleOpen` / `layout.consoleHeight` 持久化）；外部 URL 交给浏览器，允许预览联网，不授予应用同源权限。`ProjectDialog.vue` 管理项目与模板导入，`TemplateEditor.vue` 编辑已保存助手的模板。
- `web/src/lib/toolCalls.js`：按 `textOffset` 拆分助手正文与调用卡片、预览参数、格式化工具数据。`web/src/components/ToolCallCard.vue`：默认以紧凑胶囊标签展示 `<服务名>.<工具名> >`（含状态圆点），点击展开详情面板（状态、授权信息、调用参数与执行结果）及确认操作，工具数据仅作纯文本显示。

### 测试 (`tests/`)

- `tests/access-auth.test.js`：来源判定、代理头兜底、Origin 校验、密码慢哈希、密钥加密、登录与 Token 独立限流。
- `tests/url-usage-files.test.js`：上游路径规则、Token 用量口径、图片魔数与 UTF-8 校验、工作目录隔离与同名附件不覆盖。
- `tests/workspace.test.js`：临时空间和模拟 Responses 上游验证项目共享、模板、工具权限、正文搜索与 Glob 过滤、纯文本分页、图片回传与降级、新建防覆盖、精确编辑、确认、迁移和删除边界。
- `tests/chat-mcp-siri.test.js`：工具卡片格式化与顺序、模拟上游 Responses API 与 MCP HTTP 服务的端到端测试（流式输出与历史回放、鉴权隔离、双入口绑定、删除只读、Siri 纯文本确认流程、请求去重）。
- `tests/upstream-logs.test.js`：上游访问明细独立数据库测试（`GET /models`、流式 SSE 与非流式 JSON 原始记录、保留 `Authorization` 与图片 base64、接口筛选禁缓存、保留条数裁剪与设为 0 关闭）。

## 跨模块约束

- 新建项目、网页聊天与 Siri 聊天的 ID 均使用无前缀纯 UUID（`crypto.randomUUID()`）。
- 全应用统一使用 `#` Hash 路由（`store.js` 的 `syncHash` / `applyHashRoute`），刷新或分享 URL 可直接恢复对应视图。
- 全局滚动条统一使用 `overlayScroll.js` + `style.css` 的悬浮半透明样式，严禁使用 `scrollbar-gutter` 预留空白；Monaco 编辑器自身悬浮滚动条参数与之视觉对齐。
- 全局右键菜单与文本选中由 `contextMenu.js` + `style.css` 统一管理：隐藏浏览器原生右键菜单（仅文本框/可编辑区保留原生菜单，Monaco 保留自身菜单，自定义右键菜单组件优先生效，选中文本右键弹出自绘「复制」菜单）；默认全局 `user-select: none`，仅输入区、编辑器与正文/代码/预览内容允许 `user-select: text`。
- 全局对话框统一使用 `dialog.js` + `AppDialog.vue`，严禁使用浏览器原生 `alert` / `confirm` / `prompt`。
- Node.js + Express 与 WebSocket 共用端口与来源判定；本机回环与私有内网直连免登录（全权限），带代理头或非私有网段来源必须认证；网页登录 Cookie 与脚本 Token 不可互换。
- 上游仅用 OpenAI Responses API 对话，保留自定义地址前缀，绝不自动补 `/v1`。
- 网页默认助手与 Siri 助手独立保存、互不回退；删除助手时同一事务解除绑定、关联会话置只读、待确认调用失效。
- Siri 手动确认仅由无工具的辅助模型判断自然语言意图，辅助模型用量不计入主回复；不明确、失效或故障时不执行。
- 所有私有数据与工作目录均位于非公开的 `data/` 下，严禁直接作为静态目录暴露；接口与文件读取响应设置 `Cache-Control: no-store, private`。
