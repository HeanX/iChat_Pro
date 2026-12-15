# iChat Pro 部署 Runbook（AWS 东京节点）

> 更新日期：2026-10-18；核对代码基线：`cfe53be`。现行说明已按代码和验收证据更新。
> 当前状态见 [项目现状](../docs/current-status.md)；文档用途与归档规则见 [文档维护索引](../docs/documentation-status.md)。

## 本次更新

2026-12-01 Web 候选补上监控目标校验、systemd 已加载单元的隔离核对、发布记录与 checkout 的状态区分，以及独立 PostgreSQL 恢复演练。生产 webhook 投递、staging 实机和正式版本回滚仍待现场验收。

2026-10-18（#204 / P4 Test T23）：发布流程在 readiness 之后加了一道**冒烟门禁** `deploy/smoke.sh`，覆盖登录、CSRF、会话与核心 API；失败不写 `DEPLOYMENTS.log` 且 deploy 退出非零。新增第 7 节说明冒烟账号策略与前置条件。该门禁目前只在本地 SQLite + Django live server 下验证过（19 条用例，其中 6 条锚定 deploy.sh 的日志语义），**未在生产验证**。

2026-10-18（#176 / P4 T49）：deploy.sh 路径/服务名参数化（ICHAT_APP_DIR/ICHAT_MEDIA_DIR/ICHAT_SERVICE_NAME/ICHAT_SERVICE_USER），新增 deploy/staging/（env.staging.example、ichat-staging.service、check_isolation.sh）与第 3c 节；11 条隔离断言用例本地通过。**staging 实机未搭建，未在生产验证**。

2026-10-18（#139 / P4 T12）：新增 `deploy/monitor.sh`（readiness 连续失败/PG 磁盘与连接数/Redis 内存/证书余期/journal 错误，webhook 告警带限频），见第 3b 节；18 条用例在本地通过（第 2 轮审查后补 4 条不可观测场景）。**未在生产验证**。

2026-10-18（#177 / P4 T50）：发布加入**审批门禁**与**审计记录**。`DEPLOYMENTS.log` 由旧的 4 字段格式升级为结构化单行（`ts/sha/target/kind/actor/via/from/smoke/approval`），新增 `--status` 查询与 `/opt/ichat/.deploy-state` 状态目录。旧日志行仍是原样前缀，但字段不再对齐——解析旧行请按空格切分取前 4 段。43 条用例覆盖审计字段、审批语义、注入防护与状态跟踪，**未在生产验证**。

2026-10-07 生产记录的入口为 chat.20060810.xyz:8443，基线为 f2f60ec。上线验收以当次运行版本、日志和探针为准。应用回滚不自动降级数据库。

> 适用主机：AWS ap-northeast-1d / t3.small / Amazon Linux 2023 / EIP `13.158.121.80`。
> 本机与该主机共存代理服务（Xray 占用 TCP/UDP 443、面板 25383、订阅 2096），**这些端口不属于聊天系统，操作时禁止占用或重启它们**。
> 秘密（DB 密码、SECRET_KEY、3x-ui 凭据）只保存在服务器上；本文不记录任何真实秘密。

## 1. 架构与端口

```
Browser / Electron ──HTTPS(8443)/WSS──> Nginx(TLS) ──HTTP──> Daphne 127.0.0.1:8000
                                                              │
                                              PostgreSQL 5432 (localhost) + Redis 6379 (localhost)
```

| 端口 | 用途 | 开放范围 |
| --- | --- | --- |
| TCP 22 | SSH | 管理员 |
| TCP 80 | ACME HTTP-01 + 301 跳转 HTTPS | 公网 |
| TCP 8443 | iChat HTTPS / WSS | 公网 |
| TCP 8000 | Daphne（loopback） | 仅 127.0.0.1 |
| TCP 5432 / 6379 | PostgreSQL / Redis | 仅 127.0.0.1 |
| TCP 443 / UDP 443 / 2096 / 25383 | Xray 与 3x-ui（共存服务） | 勿动 |

AWS 安全组需放行 TCP 80、8443（入站 0.0.0.0/0）。TLS 证书由 Let's Encrypt HTTP-01 签发（webroot 指向 `/var/www/acme`），certbot 自动续期。

## 2. 首次部署

1. 安装依赖：`sudo dnf install -y python3.13 python3.13-pip git nginx postgresql16-server redis6 certbot`
2. 初始化 PostgreSQL：`sudo postgresql-setup --initdb && sudo systemctl enable --now postgresql`
3. 创建数据库与账号：先 `sudo -u postgres psql`，分别执行 `CREATE ROLE ichat LOGIN;`、交互 `\password ichat`（避免密码进入命令/日志），再执行 `CREATE DATABASE ichat OWNER ichat;`。将连接凭据安全写入 .env；CREATE DATABASE 必须在事务块之外执行，不能把它和建角色合并成同一条 `psql -c`。
4. Redis：`sudo systemctl enable --now redis6`（默认仅监听 127.0.0.1）
5. 建服务账号与目录：
   `sudo useradd -r -d /opt/ichat -s /sbin/nologin ichat`
   `sudo install -d -o ichat -g ichat /opt/ichat /var/lib/ichat/media /var/www/acme`
6. 配置：把 `deploy/env.production.example` 填好放到 `/opt/ichat/.env`（owner ichat，chmod 600）；`deploy/systemd/ichat.service` 复制到 `/etc/systemd/system/`。
7. **首次引导仓库**：`sudo git clone --branch main https://github.com/HeanX/iChat_Pro.git /opt/ichat/repo`（deploy.sh 在仓库内，首次需手动克隆；之后 deploy.sh 会自行 fetch/重置）。
8. **Nginx 必须先于首次部署**：替换 `deploy/nginx/ichat.conf` 中的 `__PLACEHOLDER__` 放到 `/etc/nginx/conf.d/`，用临时自签证书起 8443——因为 deploy.sh 的 readiness 门禁默认经 `https://127.0.0.1:8443` 全前门路径（Nginx 不可达时自动回退 loopback http，仅对带 health 免跳转的版本有效）。`sudo nginx -t && sudo systemctl enable --now nginx`。
9. **首次部署**：`sudo bash /opt/ichat/repo/deploy/deploy.sh`（自动 clone 兜底、建 venv、migrate、collectstatic、启动、探针；并安装稳定副本到 `/opt/ichat/bin/deploy.sh`，此后统一用该入口）。
10. 签发正式证书：`sudo certbot certonly --webroot -w /var/www/acme -d chat.20060810.xyz`，把 8443 server 块指向 `/etc/letsencrypt/live/.../fullchain.pem`，`sudo nginx -s reload`。把 `deploy/nginx/reload-nginx.sh` 安装到 `/etc/letsencrypt/renewal-hooks/deploy/ichat-reload-nginx.sh`（chmod 755）：`certbot renew` 成功续期后自动 `nginx -t` + reload，避免 Nginx 继续使用旧证书。用 `sudo certbot renew --force-renewal` 一次性验证整条链路（受 LE 每周重复证书限额约束，勿频繁执行）。

## 3. 日常发布与回滚（T50 路径）

- **统一入口：`/opt/ichat/bin/deploy.sh`**（仓库 checkout 之外的稳定副本）。调用仓库内副本时脚本会自动 `install` 自身到该路径并 re-exec——回滚到旧 commit 会把仓库里的 deploy.sh 一并回退，稳定副本保证工具行为不受影响。
- 发布：`sudo ICHAT_APPROVAL='<ticket-or-PR>' /opt/ichat/bin/deploy.sh`（审批门禁 → 校验配置 → migrate → collectstatic → restart → readiness 门禁 → 冒烟门禁 → 审计记录）。
- **审批门禁（T50 / #177）**。前向发布携带工单、PR 或变更号作为 `ICHAT_APPROVAL`。通过本站发布日志或 `.deploy-state` 确认的历史 SHA 可回滚。传入未记录的完整 SHA 按前向发布处理。`ICHAT_REQUIRE_APPROVAL=0` 的紧急例外会记录 `approval=none`。
- **readiness 门禁**：带 Host 头经本机 Nginx TLS 请求 `/health/ready/` 并校验 JSON body——对任意被部署版本都有效（旧版本会把 http 探测 301 到 https），301/400 不会误判成功。origin 由解析后的安装配置推导：`https://127.0.0.1:${ICHAT_TLS_PORT:-8443}`，回落 `http://127.0.0.1:${ICHAT_HTTP_PORT:-8000}`（staging 即 8444/8001，不会打到生产端口）；需要非常规 origin 时用 `ICHAT_READY_ORIGIN`/`ICHAT_LOOPBACK_ORIGIN` 覆盖。
- **冒烟门禁（T23 / #204）**：readiness 通过后执行 `deploy/smoke.sh`，断言 `health/live`、`health/ready`、登录表单与 CSRF、登录会话、`/api/conversations/`、`/api/profile/me/`，以及未认证 `/api/` 返回 401。任一失败则**不写 `DEPLOYMENTS.log` 并 exit 1**——"能连上但登录坏了"的版本不算发布成功。目标树**没有** `deploy/smoke.sh` 时，前向发布一律**失败且不写日志**；只有明确的历史回滚（`--commit <40位SHA>`，`IS_ROLLBACK=1`）才允许跳过并记 `smoke=skipped-no-script`。服务此时已重启，需用 `--commit <上一个SHA>` 回退。
- **审计记录（T50 / #177）**：每次成功发布向 `/opt/ichat/DEPLOYMENTS.log` 追加**一行**结构化记录：

  ```text
  ts=<UTC> sha=<sha> target=<branch[@commit]> kind=<deploy|rollback> \
  actor=<发布人> via=<sudo|direct> from=<来源IP> smoke=<passed|skipped|skipped-no-script> approval=<引用>
  ```

  - `actor` 回答"谁发布的"：`sudo` 下取 `SUDO_USER`（不是 root），否则取 `$USER`；CI 调用时用 `ICHAT_DEPLOYER`。字段经白名单清洗，注入字符会变成 `_`。
  - `from` 取 `SSH_CONNECTION` 的客户端地址，本地控制台记 `local-console`。注意：sudo 默认 `env_reset` 常丢弃 `SSH_CONNECTION`，此时远程发布也会记成 `local-console`；需要精确来源时请 `sudo -E` 或从 CI 注入 `ICHAT_DEPLOYER`。
  - 日志最后一条是最近通过配置门禁的发布。若发布在重启后失败，或执行了手工 checkout，需要单独核对服务当前状态。
- **查看发布记录**。`sudo /opt/ichat/bin/deploy.sh --status` 显示最近 5 条记录及最后通过门禁的 SHA。存在仓库时也显示 checkout HEAD。`--verbose` 保留全部审计字段，`ICHAT_STATUS_LINES` 控制行数。
- **回滚应用**。`sudo /opt/ichat/bin/deploy.sh --commit <已记录的40位SHA>` 切换到指定版本并保持该版本。对象在本地时可跳过 Git fetch。依赖、数据库兼容性及探针仍按发布流程处理。`.deploy-state/{current,previous}` 保存最近发布和上一个版本。涉及不可逆数据库迁移时，按第 4 节恢复备份。
- 失败排查：`journalctl -u ichat -n 100`、`tail -50 /var/log/nginx/ichat.error.log`、冒烟失败项见 deploy 输出。

## 3b. 监控告警（T12 / #139）

`deploy/monitor.sh` 以只读方式巡检验收标准点名的四类状态，**不重启任何服务、不碰 443/2096/25383、不读聊天数据**：

| 检查 | 触发条件（默认阈值） | 告警 key |
| --- | --- | --- |
| 服务 | `/health/ready/` 连续 3 次失败（单次失败只计数，发布重启不会误报） | `ready` |
| 资源 | PG 数据盘使用率 ≥ 85%；PG 连接数 ≥ 40 | `disk` / `pg-conn` |
| 资源 | Redis `used_memory` ≥ 512MB | `redis-mem` |
| 证书 | TLS 证书剩余有效期 < 14 天（说明 `certbot renew` 已静默失败） | `cert` |
| 错误 | `journalctl -u ichat -p err` 最近 10 分钟 ≥ 10 条 | `journal` |

每五分钟运行一次。由管理员从审核过的提交取出文件，在应用账号不可写的目录中安装。禁用重复的旧监控 cron 任务。更新时重新安装脚本和解析器。

```bash
install -d -o root -g root -m 0755 /usr/local/libexec/ichat-monitor
install -o root -g root -m 0755 deploy/monitor.sh /usr/local/libexec/ichat-monitor/
install -o root -g root -m 0644 deploy/ops_urls.py /usr/local/libexec/ichat-monitor/
install -o root -g root -m 0644 deploy/systemd/ichat-monitor.{service,timer} /etc/systemd/system/
```

管理员单独创建 `/etc/ichat-monitor.env`，属主 root，权限 0600。按 `monitor.sh` 的 `ENV_FILE_KEYS` 白名单提供 `DATABASE_URL` 或 `ICHAT_DB_URL`、`REDIS_URL`、`DJANGO_ALLOWED_HOSTS`、`ICHAT_BASE_URL` 和必要的阈值。脚本只解析文本，进程环境优先。使用系统 Python 及与主机匹配的 PostgreSQL 数据路径和 Redis 客户端。先确认单元中的路径与主机一致。

配置支持常见的 systemd `EnvironmentFile` 写法，包括 `KEY=1`、`KEY="1"`、`KEY='1'` 和 `KEY=1  # 说明`。脚本移除外层引号，只把引号外且前有空白的 `#` 作为行尾注释。服务不会把整个配置文件导入环境。

root 的 peer 认证通常无法映射到应用数据库角色。解析器只通过 stdin 接收数据库 URL，密码经 `PGPASSWORD` 传给 libpq，避免在命令行参数中暴露。缺少连接参数或认证失败时报告 `CHECK FAILED: pg-conn` 并以退出码 1 结束。

先执行 `systemctl daemon-reload` 和 `systemctl start ichat-monitor.service`，检查 `journalctl -u ichat-monitor.service`。数据库认证、证书读取或日志查询失败均应返回非零。计数保存在 `/var/lib/ichat-monitor`。证书检查只读取已安装证书的有效期。

未配置 webhook 时只记录本地日志。获准测试投递后，在独立配置中加入 `ICHAT_ALERT_WEBHOOK` 和临时的 `ICHAT_ALERT_TEST=1`，再次启动服务，核对接收端。移除测试开关后再启用 `systemctl enable --now ichat-monitor.timer`。投递失败时下一轮重试。

## 3c. 独立测试环境（T49 / #176）

下表描述 staging 的独立配置。`deploy.sh` 从调用方接收安装身份，并从所选安装树的 `.env` 读取应用配置。实际 systemd 配置按下方命令核验。

| 变量 | 作用 | 生产缺省 | staging 应设 |
| --- | --- | --- | --- |
| `ICHAT_APP_DIR` | 安装树（决定读哪个 `.env`） | `/opt/ichat` | `/opt/ichat-staging` |
| `ICHAT_SERVICE_NAME` | 重启/启用的单元 | `ichat` | `ichat-staging` |
| `ICHAT_SERVICE_USER` | media 属主 | `ichat` | `ichat-staging` |
| `ICHAT_MEDIA_DIR` | media 根 | `/var/lib/ichat/media` | `/var/lib/ichat-staging/media` |
| `ICHAT_TLS_PORT` | readiness 经 Nginx 的端口 | `8443` | `8444` |
| `ICHAT_HTTP_PORT` | readiness 回落 Daphne 的端口 | `8000` | `8001` |

**这些身份键只能由调用方提供**（review finding F-01）：`deploy.sh` 会先在 `$APP_DIR/.env` 里扫描 `ICHAT_APP_DIR`/`ICHAT_PROD_APP_DIR`/`ICHAT_SERVICE_NAME`/`ICHAT_SERVICE_USER`/`ICHAT_MEDIA_DIR`/`ICHAT_TLS_PORT`/`ICHAT_HTTP_PORT`/`ICHAT_READY_ORIGIN`/`ICHAT_LOOPBACK_ORIGIN`/`ICHAT_DEPLOYER`/`ICHAT_APPROVAL`/`ICHAT_REQUIRE_APPROVAL`/`ICHAT_SKIP_SMOKE`，**只要出现任一键就以 exit 2 拒绝执行**（绝不静默忽略：能被部署的树若能自己选择重启哪个单元、探测哪个端口、审计行记谁发布，OPS-01 的守卫就形同虚设）。其余键（`DATABASE_URL` 等应用配置）仍从 `.env` 读取。

布局（全部独立于生产）：

| 项 | 生产 | staging |
| --- | --- | --- |
| 代码树 | `/opt/ichat` | `/opt/ichat-staging` |
| systemd 单元 | `ichat.service`（Daphne 127.0.0.1:8000） | `ichat-staging.service`（Daphne 127.0.0.1:8001） |
| 数据库 | `ichat`（角色 ichat） | `ichat_staging`（角色 ichat_staging，独立密码） |
| Redis 逻辑库 | db 0 | db 1 |
| media | `/var/lib/ichat/media` | `/var/lib/ichat-staging/media` |
| static | `/opt/ichat/staticfiles` | `/opt/ichat-staging/staticfiles`（**不得**在生产根目录之内） |
| 发布端口 | `ICHAT_TLS_PORT=8443` / `ICHAT_HTTP_PORT=8000` | `ICHAT_TLS_PORT=8444` / `ICHAT_HTTP_PORT=8001` |
| 秘密 | `/opt/ichat/.env` | `/opt/ichat-staging/.env`（**全新 SECRET_KEY，绝不复制生产**） |
| 入口 | `https://chat.20060810.xyz:8443` | staging 专用 origin:8444（nginx server 块单独配） |

搭建（首次）：

```bash
sudo useradd -r -s /sbin/nologin ichat-staging
sudo install -d -o ichat-staging -g ichat-staging /opt/ichat-staging /var/lib/ichat-staging
sudo install -d -m 700 -o ichat-staging -g ichat-staging /var/lib/ichat-staging/mail
sudo -u postgres psql -c "CREATE ROLE ichat_staging LOGIN;"   # 交互 \password，勿进 shell 历史
sudo -u postgres psql -c "CREATE DATABASE ichat_staging OWNER ichat_staging;"
# 填 deploy/staging/env.staging.example -> /opt/ichat-staging/.env (600, ichat-staging)
sudo cp deploy/staging/ichat-staging.service /etc/systemd/system/
sudo systemctl daemon-reload
# 身份/端口**只能**在命令行给：deploy.sh 见到 .env 里出现这些键会 exit 2，
sudo ICHAT_APP_DIR=/opt/ichat-staging \
     ICHAT_MEDIA_DIR=/var/lib/ichat-staging/media \
     ICHAT_SERVICE_NAME=ichat-staging \
     ICHAT_SERVICE_USER=ichat-staging \
     ICHAT_TLS_PORT=8444 \
     ICHAT_HTTP_PORT=8001 \
     ICHAT_REQUIRE_APPROVAL=0 \
     bash deploy/deploy.sh --branch main
```

隔离证据（每次 staging 变更后复跑，可归档进 Issue）：

```bash
sudo deploy/staging/check_isolation.sh --check-runtime --check-data
```

默认模式检查环境文件和 unit 文件。`--prod-unit` 和 `--staging-unit` 可指定离线输入。`--check-runtime` 检查 systemd 已加载的单元、用户、组、工作目录、环境文件与 Daphne 端口。配置或身份存在冲突，检查返回非零退出码。media 与 static 两类根目录及 staging 邮件目录要与生产目录分离。

`--check-data` 以只读查询核对 PostgreSQL 会话角色、当前角色和库名，并用 `redis-cli -n <URL 里的库号> client info` 核对 Redis 实际库号。凭据通过客户端进程的环境传入。客户端失败或观测值与配置不符时报告 `UNVERIFIED` 并退出非零。

staging 的发布走同一条 deploy.sh（审批门禁可用 `ICHAT_REQUIRE_APPROVAL=0`，因为 staging 本身就是审批前验证环节），冒烟门禁照常运行（staging 有自己的 `SMOKE_USERNAME/SMOKE_PASSWORD`）。
测试环境的注册验证码和重置链接写入 staging 专用邮件目录，由测试人员在服务端读取。通过 `DJANGO_EMAIL_LINK_ORIGIN` 指向测试环境自己的 HTTPS 地址和端口。

## 4. 备份与恢复（T13）

- 每日备份（root crontab）：`30 17 * * * /opt/ichat/repo/deploy/backup.sh`（UTC 17:30 = 东京 02:30）。
- 备份内容：`pg_dump` 全库 + `media/` 打包 + SHA256 + 来源 commit，保留 14 天，目录权限 700。
- **合成数据演练**。使用普通账号运行 `bash deploy/restore_drill.sh --python /path/to/venv/bin/python --pg-bin /path/to/postgresql/bin`。脚本创建临时 PostgreSQL 实例及源库、目标库和各自的媒体目录。它用真实备份、恢复入口核对合成业务数据、关系和密文文件摘要。
- **操作员恢复**。`sudo bash deploy/restore.sh /var/backups/ichat/<STAMP>` 校验归档后要求输实际数据库名确认。数据库回放使用单一事务。媒体恢复先解包，原媒体保留在 `.pre-restore-*`。生产备份的独立实例恢复与客户端解密属于真实环境验收。

## 5. 共存服务红线

- 不修改 `/etc/x-ui/`、Xray 配置与 443 监听；不动 2096/25383。
- 聊天服务任何组件不得监听 TCP 443、UDP 443、2096、25383。
- 系统内存紧张（t3.small 1.9GiB）时优先检查 Xray 与 PostgreSQL 的 `shared_buffers`，不要通过停掉共存服务腾内存。

## 6. 健康与日志

- `GET /health/live/`（进程存活）、`GET /health/ready/`（DB+Redis 探测，失败 503）。
- 应用日志在 `journalctl -u ichat`；Nginx 访问/错误日志在 `/var/log/nginx/ichat.*.log`。日志不得记录 Cookie、密文载荷或完整请求体。

## 7. 部署冒烟账号（T23 / #204）

冒烟门禁需要一个**专用**账号来验证登录与核心 API。不要用真实用户账号：那会把生产会话写进真人账号的登录记录，且账号被改密/禁用后所有发布都会失败。

创建（在服务器上，一次性）：

```bash
sudo -u ichat -E env DIR=$(mktemp -d) \
    /opt/ichat/.venv/bin/python /opt/ichat/repo/manage.py shell -c "
from django.contrib.auth import get_user_model
U = get_user_model()
u, created = U.objects.get_or_create(username='deploy_smoke')
u.set_password('<强随机密码>'); u.is_active = True; u.save()
print('created' if created else 'updated', u.username)
"
```

然后把账号密码写进 `/opt/ichat/.env`（该文件已 chmod 600、owner ichat）：

```text
SMOKE_USERNAME=deploy_smoke
SMOKE_PASSWORD=<与上面 set_password 相同的强随机密码>
```

注意：

- 账号需要 `is_active=True` 且无 `must_change_password` 类限制，否则登录会失败。
- 每次发布冒烟会为它创建并立刻销毁一个会话（脚本 EXIT 时 `POST /logout/`）；发布日志里因此会出现该账号的登录/登出记录，属预期。
- **前置条件**：`.env` 的 `DJANGO_CSRF_TRUSTED_ORIGINS` 必须含带端口的 8443 Origin（如 `https://chat.20060810.xyz:8443`）。冒烟走真实登录表单，Referer 是带端口的 Origin，而 nginx 的 `$host` 会去掉端口；不匹配时登录 POST 被 CSRF 拒绝，冒烟判失败。浏览器登录的前置条件与此相同。
- **`http://127.0.0.1:8000` 回退不能用于冒烟**：`DEBUG=False` 下 `SECURE_REDIRECT_EXEMPT` 只豁免 `health/`，且 `CSRF_COOKIE_SECURE`/`SESSION_COOKIE_SECURE` 已开，登录在纯 http 上必然失败。回退只够跑健康检查，脚本会打印 WARNING。首次部署请先起 Nginx。
- **回滚到 #204 之前的版本**：目标树没有 `deploy/smoke.sh`，门禁打印 WARNING 并记 `smoke=skipped-no-script`，**不会**让回滚失败。
- **紧急例外**：若登录链路已确认损坏、需要先发布修复，可在该次发布前 `export ICHAT_SKIP_SMOKE=1`。这会把 `smoke=skipped` 明确写进 `DEPLOYMENTS.log`，属于可追溯的例外，**不是常规路径**。
- 缺 `SMOKE_USERNAME`/`SMOKE_PASSWORD` 时 deploy.sh **直接失败**（不会跳过），这是刻意设计：没有冒烟证据的发布不允许静默通过。

## 8. 注册和找回密码邮件

Django 把验证码和重置链接提交给本机 Postfix。Postfix 排队并经 STARTTLS 连接东京 SES 的 `email-smtp.ap-northeast-1.amazonaws.com:587`。Postfix 监听 `127.0.0.1:25`。发件地址为 `no-reply@notify.20060810.xyz`。

### 发件域验证

以下 Easy DKIM 记录已发布到 Spaceship 的 `20060810.xyz` 区域。第一列是相对记录名。两台 Spaceship 权威服务器均返回预期的 CNAME。东京 SES 已确认发件域通过验证，2048 位 DKIM 配置成功。

```dns
nkn5t33x3q2d5q7oosz3ydfpbu6r4esi._domainkey.notify  CNAME  nkn5t33x3q2d5q7oosz3ydfpbu6r4esi.dkim.amazonses.com
gjr5mrjtxa5pkj7a6kb6d3ypcdr2bumt._domainkey.notify  CNAME  gjr5mrjtxa5pkj7a6kb6d3ypcdr2bumt.dkim.amazonses.com
3tnuyx46favu5dfob23m6xteqzbmrtsq._domainkey.notify  CNAME  3tnuyx46favu5dfob23m6xteqzbmrtsq.dkim.amazonses.com
```

SES 仍处于沙盒时，测试收件地址须已验证。向其他用户发信前，以 Transactional 类型申请东京区域的生产访问。站点地址为 `https://chat.20060810.xyz:8443`。[SES 生产访问文档](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)

东京 SES 的账户级抑制已启用硬退信和投诉两种原因。遇到收不到邮件的反馈时，先按收件地址查 SES 抑制列表，再在账户控制面板查看退信率和投诉率。保留有硬退信或投诉的抑制项，待收件地址纠正或有效性重新确认后再评估解除。[SES 抑制列表说明](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html)

### 中继和上线验证

1. 为中继创建专用 IAM 身份。对本账户东京区域的 SES `identity/*` 资源授权 `ses:SendRawEmail`，并用 `ses:FromAddress` 精确限定发件地址 `no-reply@notify.20060810.xyz`。沙盒内的投递也会检查已验证的收件身份。将东京 SES SMTP 凭据写入 root 专用的 `/etc/postfix/sasl_passwd`。条目以 `[email-smtp.ap-northeast-1.amazonaws.com]:587` 为键，执行 `sudo postmap hash:/etc/postfix/sasl_passwd`。原文件和生成的 `.db` 权限均设为 `0600`。[SES IAM 权限说明](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html)
2. 备份 Postfix 配置。设置 `relayhost = [email-smtp.ap-northeast-1.amazonaws.com]:587`、`smtp_sasl_auth_enable = yes`、`smtp_sasl_security_options = noanonymous`、`smtp_sasl_password_maps = hash:/etc/postfix/sasl_passwd`、`smtp_tls_security_level = secure` 和 `smtp_tls_CAfile = /etc/ssl/certs/ca-bundle.crt`。恢复 `default_transport = smtp`，确认 `relay_transport` 使用该传输，清空准备期间的 `smtpd_recipient_restrictions`。SES 使用已发布的 Easy DKIM 记录签名，因此切换时清空 `smtpd_milters` 和 `non_smtpd_milters`，避免附加本机未发布的签名。保留只监听 loopback 和现有中继访问控制。运行 `sudo postfix check` 与 `sudo postfix reload`。如配置检查或重载失败，恢复原 `main.cf` 后重新加载。[SES Postfix 中继文档](https://docs.aws.amazon.com/ses/latest/dg/postfix.html)
3. 先用指定测试收件箱验收发件域，核对 Postfix 的 `status=sent` 和收件方邮件头中的 DKIM 结果。生产环境设置 `DJANGO_EMAIL_FROM` 为 `iChat Pro <no-reply@notify.20060810.xyz>`，并设置 `DJANGO_EMAIL_LINK_ORIGIN=https://chat.20060810.xyz:8443`。
4. 出沙盒并验证真实外部投递后，按第 3 节发布应用。用测试邮箱走一次注册、退出和重置密码，确认验证码只能用一次，重置链接打开生产站点。旧账号登录后可以在个人资料验证当前邮箱。

2026-11-30 在东京节点验收了此中继。SES SMTP 通过 TLS 1.3 完成认证。Postfix 的 `status=sent` 与 Gmail 收件箱中的测试邮件一致。
