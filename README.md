# LiteChat

LiteChat 是个人自用的单账号 AI 对话应用。网页 / PWA 与苹果快捷指令（Siri）共用助手、模型、MCP 工具与 SQLite 历史记录，但认证凭据、交互方式与工具执行策略相互独立。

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
# 终端 1：后端服务（默认监听 0.0.0.0:8420）
npm run dev:server

# 终端 2：前端 Vite 开发服务器（监听 https://0.0.0.0:8421，代理 /api 与 /ws 到 8420）
npm run dev:web
```

> 前端开发服务默认加载 `E:\备忘信息\ssl证书文件\server.crt` 与 `server.key` 启用 HTTPS（可通过 `VITE_SSL_CERT` / `VITE_SSL_KEY` 覆盖；证书缺失时自动回退 HTTP）。

运行自动化测试：

```bash
npm test
```

## 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `LITECHAT_HOST` | `0.0.0.0` | 监听地址 |
| `LITECHAT_PORT` | `8420` | HTTP 与 WebSocket 共用端口 |
| `LITECHAT_DATA_DIR` | `./data` | SQLite、会话工作目录、草稿与加密主密钥存放位置 |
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
