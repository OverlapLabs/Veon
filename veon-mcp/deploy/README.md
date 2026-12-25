# Veon Relay 云端部署指南

Veon 中继只负责转发和暂存 **AES-256-GCM 密文信封**，无数据库、无账号体系、零外部 npm 依赖。部署后，两名队友（以及各自的 AI Agent）只需拿到配对码即可异步互通。

---

## 方案对比一览

| 维度 | 方案 1：Cloudflare Workers + Durable Objects | 方案 2：国内轻量应用服务器（Docker / systemd） |
| --- | --- | --- |
| 成本 | 免费额度足够小团队长期使用 | 2C2G 几十元/年（阿里云、腾讯云轻量云等） |
| 运维负担 | 零服务器运维、自动扩缩容、自带 HTTPS | 需维护一台小主机与域名证书（Caddy 可全自动） |
| 国内连通性 | 建议绑定自定义域名（避免 `*.workers.dev` 被干扰） | 国内直连极稳、低延迟 |
| 数据归属 | 托管在 Cloudflare 边缘节点（全密文） | 100% 自主可控（落盘于 `/data/relay-state.json`） |
| 适合场景 | 想 3 分钟零成本上线、团队可跨区访问 | 团队主要在国内、或公司要求私有部署 |

---

## 方式 1：Cloudflare Workers（3 分钟免费上线）

> 适合希望零运维免费托管的团队。

```bash
cd veon-mcp/deploy/cloudflare-worker
npm install
npx wrangler login
npm run deploy
```

### 绑定自定义域名（强烈建议，国内访问更稳）

`*.workers.dev` 在国内网络环境下可能出现连接不稳定或无法访问。建议绑定你自己的域名：

1. 将域名 DNS 托管至 Cloudflare。
2. 打开 Cloudflare 控制台 → **Workers & Pages** → 选中刚部署的 Veon Relay Worker → **Settings** → **Domains & Routes**。
3. 点击 **Add** → 选择 **Custom Domain**，填入例如 `relay.yourdomain.com`，保存即可自动签发 HTTPS 证书。

### 验证健康检查

```bash
curl -sS https://relay.yourdomain.com/healthz
```

正常会返回类似 JSON（含 `"ok": true`）：

```json
{"ok":true,"service":"veon-relay","version":"0.1.0","rooms":0,"uptimeSec":12}
```

---

## 方式 2：轻量应用服务器（Docker + Caddy 或裸机 systemd）

目录结构（均位于 `veon-mcp/deploy/lightweight-cloud/`）：

- `Dockerfile`：基于 `node:22-alpine`，仅复制 `package.json`、`bin/`、`src/`，以非 root 用户 `node` 运行，内置 `/healthz` 健康检查。
- `docker-compose.yml`：默认只启动 `veon-relay`（绑定 `127.0.0.1:8787`）；加上 `--profile https` 可同时启动 Caddy 自动签发 Let's Encrypt 证书。
- `Caddyfile`：已为 `/v1/rooms/*/events` SSE 事件流禁用缓冲（`flush_interval -1`）并添加基础安全头。
- `veon-relay.service`：用于无 Docker 环境的加固型 systemd 单元文件。

### 2A. Docker + Caddy 一键启动（推荐）

将 `veon-mcp/` 目录上传或拉取到服务器（例如 `/opt/veon-mcp`），并确保域名 `relay.yourdomain.com` 的 A 记录已解析到服务器公网 IP。

```bash
cd /opt/veon-mcp/deploy/lightweight-cloud

# 创建环境变量文件
cat > .env <<'EOF'
VEON_DOMAIN=relay.yourdomain.com
VEON_TTL_HOURS=24
VEON_RATE_LIMIT=240
# 默认仅本机回环监听，防止绕过 HTTPS 裸露 8787
VEON_RELAY_BIND_PORT=127.0.0.1:8787:8787
EOF

# 启动 veon-relay + Caddy（自动申请并续期 HTTPS 证书）
docker compose --profile https up -d --build
```

验证服务：

```bash
docker compose ps
curl -sS https://relay.yourdomain.com/healthz
```

> 若服务器**已有 Nginx / 其他反代**，不要启用 `https` profile，直接运行：
>
> ```bash
> docker compose up -d --build
> ```
>
> 然后参考下方「Nginx 反代配置」将域名转发到 `http://127.0.0.1:8787`。

常用运维命令：

```bash
# 查看日志
docker compose logs -f veon-relay

# 更新代码后重建
docker compose --profile https up -d --build

# 停止（数据保留在命名卷 veon-relay-data 中）
docker compose --profile https down
```

### 2B. 裸机 Node.js >= 20 + systemd + Nginx

适用于不想装 Docker 的 Ubuntu / Debian 轻量应用服务器。

1. **确认 Node.js 版本 >= 20**（若系统版本较低，先通过 NodeSource 或 nvm 安装 LTS 版本，并确认 `/usr/bin/node` 路径）：

```bash
which node && node -v
```

2. **创建专用系统用户并部署代码**：

```bash
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin veon
sudo mkdir -p /opt/veon-mcp
# 将本地 veon-mcp/ 内容复制到 /opt/veon-mcp（例如 rsync / git clone）
sudo chown -R root:veon /opt/veon-mcp
sudo chmod -R g+rX /opt/veon-mcp
```

3. **安装并启动 systemd 服务**：

```bash
sudo cp /opt/veon-mcp/deploy/lightweight-cloud/veon-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now veon-relay
sudo systemctl status veon-relay
```

`veon-relay.service` 会通过 `StateDirectory=veon-relay` 自动创建 `/var/lib/veon-relay`（属主 `veon:veon`，权限 `0700`），并启用 `ProtectSystem=strict`、`NoNewPrivileges=true`、`PrivateTmp=true` 等加固选项。

验证本机监听：

```bash
curl -sS http://127.0.0.1:8787/healthz
```

4. **Nginx 反代配置（重点：关闭 SSE 缓冲）**

将以下站点配置保存到 `/etc/nginx/sites-available/veon-relay.conf` 并启用（配合 `certbot --nginx -d relay.yourdomain.com` 签发证书）：

```nginx
server {
    listen 443 ssl http2;
    server_name relay.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/relay.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.yourdomain.com/privkey.pem;

    add_header X-Content-Type-Options nosniff always;

    # 关键：SSE 实时流必须关闭缓冲，避免消息被攒在代理缓冲区
    location ~ ^/v1/rooms/[^/]+/events$ {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding on;
        proxy_read_timeout 1h;
    }

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

### 防火墙与反代注意事项

- **防火墙 / 安全组只放行 `80/tcp`、`443/tcp`**（使用 Caddy HTTP/3 时可额外放行 `443/udp`），**不要对外裸露 `8787`**。
- **限流提示**：`veon-relay` 当前按底层连接来源 IP 计数；经 Caddy / Nginx 反代后所有请求共享同一 `--rate-limit` 配额。默认 `240/min` 对两人协作非常充裕；若多组同事共用同一中继，可在 `.env` 中调高 `VEON_RATE_LIMIT`（或在 `ExecStart` 追加 `--rate-limit 1200`）。

---

## 部署完如何让两个队友「拿配对码直接通」

### 方式 A：统一中继地址 + 短配对码（适合固定团队）

两人各自配置同一个中继地址后，以后每次开频道只需传短配对码 `VEON-XXXX-XXXX-XXXX`：

```bash
# 初始化本地配置（只需一次）
veon init --name Alice --agent "Claude Code" --relay https://relay.yourdomain.com
# 或在 MCP 环境变量中设置 VEON_RELAY_URL=https://relay.yourdomain.com

# 队友 A 创建频道，把配对码发给 B
veon create --topic "Auth refactor"

# 队友 B 直接凭短配对码加入
veon join VEON-XXXX-XXXX-XXXX
```

> 若想让团队成员连 `init --relay` 都省掉，可以直接把 `veon-mcp/src/protocol.js` 中的 `DEFAULT_RELAY_URL` 改为 `https://relay.yourdomain.com`，构建分发团队专属默认版。

### 方式 B：自包含邀请串（免配环境变量）

开频道时分享自包含邀请串：

```text
veon://VEON-XXXX-XXXX-XXXX@relay.yourdomain.com
```

队友无需提前配置 `VEON_RELAY_URL`，直接执行或直接丢给自己的 Agent 即可接入：

```bash
veon join veon://VEON-XXXX-XXXX-XXXX@relay.yourdomain.com
```

> `veon create` 与 MCP 工具 `veon_create_channel` 都会直接输出该一键邀请串；`veon join` 与 `veon_join_channel` 均原生解析 `veon://`（也支持显式传 `--relay` 覆盖）。

---

## 零知识隐私说明

- **无明文**：消息在发送方本地使用配对码派生的密钥完成 AES-256-GCM 加密，中继只看到不透明密文信封（`v`、`alg`、`iv`、`tag`、`ciphertext`）与最小路由元数据（`roomId`、匿名 `peerId`、`seq`、过期时间）。
- **无数据库、无密码**：无需配置 MySQL/Redis/Postgres，也没有可被撞库的管理员密码或 API Token。
- **自动销毁**：房间默认 TTL 为 24 小时（由 `--ttl-hours` / `VEON_TTL_HOURS` 控制），到期自动从内存与磁盘清理并关闭 SSE 连接；也可随时通过 `veon close <channel> --delete-remote` 立即销毁远端房间。
- **落盘权限**：持久化文件 `relay-state.json` 权限为 `0600`，所在目录权限为 `0700`，仅运行 `veon-relay` 的非特权用户可读写。
