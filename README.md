# LiteChat

LiteChat 是个人自用的单账号 AI 对话应用。网页 / PWA 与苹果快捷指令（Siri）共用助手、模型、MCP 工具与 SQLite 历史记录，但认证凭据、交互方式与工具执行策略相互独立。

聊天记录中的 MCP 调用按发生顺序显示在回复中。点击卡片可查看授权判断、完整参数和执行结果，JSON 会自动缩进，参数与结果可分别复制原文。待确认的卡片默认展开，便于执行前核对。

## 环境要求

- Node.js `>= 22.5.0`（使用内置 `node:sqlite`，零原生编译依赖）
- npm `>= 10`

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 构建前端生产包
npm run build

# 3. 启动服务（默认监听 0.0.0.0:8420）
npm start
```

开发模式（前后端分离热重载）：

```bash
# 终端 1：后端开发服务（监听 0.0.0.0:8421）
npm run dev:server

# 终端 2：前端 Vite 开发服务器（监听 http://0.0.0.0:8420，代理 /api 与 /ws 到 8421）
npm run dev:web
```

运行自动化测试：

```bash
npm test
```

## 项目和资料空间

- 升级前停止服务并备份整个 `data/`（包括 SQLite、附件和加密主密钥）。首次升级旧表时会在数据库旁的 `before-workspace-*` 目录备份 SQLite 和可用旧附件，需预留磁盘空间；该副本不包含加密主密钥，也不会随项目删除而自动清理。启动时按旧附件 ID 原位建立文件树和首个版本，不移动原件。旧聊天保持独立，缺失或大小异常的旧文件会保留索引并在服务端提示。
- 主侧栏的三个图标依次为「项目 / 聊天 / Siri」，悬浮或键盘聚焦显示名称。右侧加号根据当前页新建项目或聊天，Siri 会话由快捷指令发起。创建项目可导入助手模板。
- 项目内左侧管理文件与时间线，中央编辑、对比或运行，右侧切换项目聊天。手机使用「文件 / 编辑 / AI」。新建文件、目录和重命名时直接在文件树内输入相对路径，回车提交、Esc 取消。点放大镜展开搜索。删除聊天保留项目文件；删除整个项目会删除聊天、文件、回收站和历史版本。
- 「设置 → 助手」中选择资料空间权限，默认为关闭。已有助手可展开「资料空间模板」，编辑目录、文本或上传文件后单独保存模板。模板只在主动导入时复制，更新模板不会覆盖现有项目。项目设置可再次导入，重名默认跳过。
- 使用支持工具的模型，助手与项目权限均允许时才会开放对应的内置文件工具，无需配置 MCP。只读可列目录、搜索和读取；读写还可建目录、新建文件、精确修改、移动和移入回收站。新建和移动不覆盖同名目标。手动模式逐次确认，自动模式直接执行。Siri 不开放内置文件工具。
- 助手搜索只匹配已保存的文本正文，不匹配文件名，忽略大小写。可以要求助手使用正则表达式，或限定目录（`src/**`）、文件类型（`**/*.js`）和单个文件（`src/main.js`）。结果按文件分组并标明行号，默认返回 50 行、最多 200 行；结果截断时可缩小搜索范围。工作台搜索仍可按名称查找。
- 助手读取已保存的文件。文本按行返回，支持视觉的模型还会收到通过校验的 PNG、JPEG、GIF、WebP 图片。读取的内容会发送给所选上游；非视觉模型读取图片或读取其他二进制文件时，只返回文件信息和说明。
- Monaco 用保存按钮或 `Ctrl+S` / `Cmd+S` 提交版本。触屏设备使用轻量文本框。出现外部修改时先对比再合并或另存。时间线可比较任意两版，恢复内容会追加版本，不回退文件路径。空间限额 512 MB（含文件历史）。
- 支持 UTF-8 的 TXT、MD、CSV、JSON、HTML、CSS、JS、SVG（单个 1 MB）和 PNG、JPEG、GIF、WebP（单张 10 MB）。打开 HTML 只显示源码，点击运行后直接启动，打包同空间样式、经典脚本和图片。外部脚本、样式、图片、链接和网络请求由浏览器直接处理，仍受跨域、混合内容和目标站点策略约束。只运行可信内容，外部脚本可以读取预览中的数据并发往网络。预览与 LiteChat 页面保持不同源，不提供服务端代理或命令执行。

## 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `LITECHAT_HOST` | `0.0.0.0` | 监听地址 |
| `LITECHAT_PORT` | `8420` | HTTP 与 WebSocket 共用端口 |
| `LITECHAT_DATA_DIR` | `./data` | SQLite、项目及独立会话资料空间、草稿与加密主密钥存放位置 |
| `LITECHAT_MASTER_KEY` | 自动生成到 `data/.master.key` | 加密保存上游 API 密钥与 MCP 凭据的主密钥（建议 64 位十六进制） |
| `LITECHAT_ALLOWED_HOSTS` | 空 | 可选允许的 Host 白名单（逗号分隔） |
| `LITECHAT_PROXY_HEADERS` | 空 | 额外的反向代理标记请求头（逗号分隔，小写） |
| `LITECHAT_SECURE_COOKIE` | `false` | 设为 `true` 时无条件为登录 Cookie 启用 `Secure` |
| `LITECHAT_LOG_LEVEL` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

## 访问控制与同机 Nginx 示例

- **本机与内网直连**：来自本机回环（`127.0.0.0/8`、`::1`）及私有内网网段（RFC 1918 / IPv6 ULA，或 `LITECHAT_TRUSTED_CIDRS` 指定网段）且不含任何代理头的连接自动免登录（网页全权限、脚本免 Token）。
- **代理与外网访问**：任何携带代理标记头（`X-Real-IP`、`X-Forwarded-*`、`Forwarded`、`Via`、`X-LiteChat-Proxy` 等）的请求以及公网直连，网页必须验证访问密码，快捷指令必须携带 `Authorization: Bearer <脚本 Token>`。
- 使用同机 Nginx 反向代理时，**务必配置并覆盖写入代理标记头**（如 `X-Real-IP`、`X-Forwarded-For`、`X-LiteChat-Proxy`）。

同机 Nginx 反向代理参考配置（连接 Node.js **回环地址** 并强制覆盖代理头）：

```nginx
server {
    listen 443 ssl http2;
    server_name chat.example.com;

    # ssl_certificate / ssl_certificate_key 按实际证书配置

    client_max_body_size 12m;

    location / {
        proxy_pass http://127.0.0.1:8420;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-LiteChat-Proxy 1;

        # 透传 WebSocket 升级头
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

## Siri / 快捷指令接入

接口：`POST /api/shortcut/chat`（请求体 JSON，响应始终为 UTF-8 纯文本）。

请求头（非内网直连时必填）：

```text
Content-Type: application/json
Authorization: Bearer <脚本 Token>
```

请求体示例：

```json
{
  "session_id": "本次启动生成的 UUID",
  "request_id": "可选：本轮口述的 UUID（网络重试沿用原值以去重）",
  "text": "帮我设置明天下午三点的会议提醒"
}
```

1. 在网页「设置 → Siri / 快捷指令」中选择 **Siri 助手**（独立于网页默认助手），并按需配置**辅助模型**（用于手动确认时的自然语言意图判断）与**脚本 Token**。
2. 快捷指令启动时生成 `session_id`，循环听写并生成每轮 `request_id`，POST 发送 JSON 并朗读返回的纯文本。

## 安全提示

- 仅向受信任的内网设备开放直连端口，并隔离访客网络。
- 手机完整 PWA 安装与浏览器语音识别需要设备信任的 HTTPS 安全上下文。
- 切勿将 `data/` 目录暴露为公开静态资源，注意定期备份 `data/litechat.sqlite`、`data/workspaces/` 与 `data/.master.key`。
