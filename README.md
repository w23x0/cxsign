# cxsign

轻量级学习通签到 Web 服务，支持多使用人隔离、多账号并发、扫码 / 人脸 / 位置 / 拍照 / 普通 / 签到码签到、代签帮忙链接与管理平台。

手机浏览器（iOS Safari / Android Chrome）直接访问即可使用，无需安装客户端。

## 特性

- **多引擎浏览器扫码**：基于原生 `BarcodeDetector`、`zxing-wasm`、`jsQR` 与按需加载的 `wechat-qrcode-wasm`，支持远距离高分取景、拍照识别与相册识别。
- **多种签到方式**：支持扫码、普通、位置（含 GCJ-02 地图选点与课程位置记忆）、拍照、签到码及组合校验（人脸写真上传 / 滑块验证码自动识别与人工兜底）。
- **多用户与权限隔离**：基于访问口令区分使用人与管理员，个人账号与记录按用户隔离，加密落库。
- **请人代签（帮忙链接）**：号主可生成有时效的只读代签链接（1/7/30 天或长期），随时可撤销。
- **管理平台（`/admin/`）**：支持使用人增删改查、重置口令、启停用、撤销帮忙链接、全站动态多维筛选以及连通性 / Webhook 自检。
- **自适应界面**：移动端优先的分组列表布局，支持浅色 / 深色模式自动切换。

## 快速开始

### 方式一：Docker Compose（推荐）

```bash
git clone <your-repo-url> cxsign && cd cxsign
cp env.example .env
# 按需修改 .env 后启动（首次启动会自动初始化 1 管理员 + 2 使用人口令并输出到日志与 data/tokens.txt）
docker compose up -d --build
docker compose logs cxsign
```

默认绑定在 `127.0.0.1:8000`，建议配合 Caddy 或 Nginx 提供 HTTPS 访问（手机摄像头与定位必须在 HTTPS 下使用）。

### 方式二：Linux systemd 部署

```bash
git clone <your-repo-url> cxsign && cd cxsign
sudo bash install.sh
```

安装脚本会自动创建 `cxsign` 系统用户、同步代码到 `/opt/cxsign`、安装依赖、初始化 `/opt/cxsign/.env` 与 `data/tokens.txt`，并启动 `cxsign.service` 与 `cxsign-health.timer`。

### 方式三：本地直接运行

```bash
python3 -m venv venv
./venv/bin/pip install -r requirements.txt

# 首次初始化管理员与测试使用人口令（仅显示一次，并写入 data/tokens.txt）
CXSIGN_HOME=$PWD ./venv/bin/python -m app.seed

# 本地调试（HTTP 下可设 CXSIGN_COOKIE_SECURE=0）
CXSIGN_COOKIE_SECURE=0 ./run.sh
```

访问 `http://127.0.0.1:8000`，使用 `data/tokens.txt` 中的口令登录。管理员登录后可从右上角「管理」或直接访问 `/admin/`。

## HTTPS 对外暴露

手机浏览器调用摄像头和 GPS 定位要求 **HTTPS 安全上下文**。

- **有公网服务器与域名（无需 Cloudflare）**：
  - **Caddy**（自动申请与续期证书）：参考 [deploy/Caddyfile.example](deploy/Caddyfile.example)
  - **Nginx**：参考 [deploy/nginx.conf.example](deploy/nginx.conf.example)
- **无公网 IP（内网穿透）**：可使用 Cloudflare Tunnel 或 frp 将 HTTPS 流量反代至 `http://127.0.0.1:8000`。

## 环境变量

全部配置位于 `env.example`（或 `/opt/cxsign/.env`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CXSIGN_HOME` | 项目根目录 | 运行基准目录 |
| `CXSIGN_DATA` | `$CXSIGN_HOME/data` | 数据库、密钥、人脸图存储目录 |
| `CXSIGN_HOST` / `CXSIGN_PORT` | `127.0.0.1` / `8000` | 监听地址与端口（Docker 下默认 `0.0.0.0`） |
| `CXSIGN_COOKIE_SECURE` | `1` | HTTPS 环境开启 `1`；纯本地 HTTP 调试设 `0` |
| `CXSIGN_PUBLIC_URL` | 空 | 可选对外访问地址 |
| `CAPTCHA_POOL` | `2` | 滑块题目预热池大小，`0` 关闭 |
| `CAPTCHA_X_TRANSFORM` | `raw` | 自动求解偏移换算模式：`raw` / `offset4` / `scale` |
| `CXSIGN_LOCATION_JITTER` | `0.00005` | 位置签到随机微调半径（度） |
| `CXSIGN_DATA_XXT` | `1` | 是否启用路由优化（`1` 开启 / `0` 关闭） |
| `CXSIGN_WEBHOOK` | 空 | 健康检查异常或管理台测试的 Webhook 推送地址（POST `{"text": "..."}`） |
| `CXSIGN_MAP_TILE_URL` | 内置 GCJ-02 瓦片 | 地图选点底图瓦片模板（支持 `{s}/{x}/{y}/{z}`，置空则不加载底图瓦片） |
| `CXSIGN_MAP_TILE_SUBDOMAINS` | `1234` | 瓦片子域名列表 |
| `CXSIGN_MAP_TILE_ATTRIBUTION` | `地图底图` | 地图右下角来源标注 |

## 常用运维命令

```bash
# 查看/新增管理员或使用人（口令仅打印一次）
sudo -u cxsign /opt/cxsign/venv/bin/python /opt/cxsign/tools/make_admin.py 管理员名
sudo -u cxsign /opt/cxsign/venv/bin/python /opt/cxsign/tools/add_person.py 用户名
sudo -u cxsign /opt/cxsign/venv/bin/python /opt/cxsign/tools/reset_token.py 用户名

# 自检与回归测试
./venv/bin/python tools/selftest.py
./venv/bin/python tools/backend.test.py
node tools/scan.test.cjs
```

## 目录结构

```text
app/        FastAPI 后端（鉴权、SQLite 存储、接口客户端、滑块求解、管理台 API）
web/        前端静态页面（移动端主界面、代签页、管理台、本地依赖组件）
deploy/     systemd 服务与 Caddy / Nginx 反代配置示例
tools/      初始化、自检、健康检查与前后端自动化测试
```

## 许可与声明

本项目以 **AGPL-3.0** 协议开源，协议详情见 [LICENSE](LICENSE)。

仅供个人学习、协议研究与本地自托管测试使用，请遵守所在学校及服务平台的相关规定，使用本项目产生的一切后果由使用者自行承担。
