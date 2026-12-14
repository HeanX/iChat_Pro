# iChat Pro

iChat Pro 是基于 Django、Channels 和 Web Crypto 的安全即时通信课程项目，支持账号、联系人、私聊、群聊、加密文件、消息管理、设置和独立 AI Assistant。Windows 客户端通过 Electron 连接同一云服务。

**2026-12-14** · 生产版本 `2ab2f0c` 已上线多设备密钥同步、六位码与扫码绑定。Android 已有 Capacitor 工程和 Debug APK。当前桌面布局回归失败，Windows 与 Android 真机互通待验收。Phase4 原始任务关闭 38/78，组件进度和发布差异见[项目现状](docs/current-status.md)。

## 运行依赖

| 部分 | 当前实现 |
| --- | --- |
| 服务端 | Python 3.13+、Django 6.0.5、Channels 4.3.2、Daphne（由 channels[daphne] 安装，本地复核为 4.2.1） |
| 数据库 | 本地默认 SQLite；生产 PostgreSQL 16，驱动 psycopg 3.3.6 |
| 分发与缓存 | 本地内存；生产 Redis 6 系列、channels-redis 4.3.0；CI Redis 7 |
| Web | Django 模板、JavaScript、Web Crypto、生产自托管 Tailwind CSS 和 Lucide |
| Windows | Electron 39 系列、electron-builder 25 系列、NSIS，应用版本 1.0.0 |
| Android | Capacitor 8.5.3、WebView、原生扫码登录和 Keystore 桥 |

具体 Python 版本锁定见 [requirements.txt](requirements.txt)，Node 依赖以根目录、desktop 和 mobile 下的 package-lock.json 为准。Python `redis==8.1.0` 是客户端库版本，不是服务器版本。

## 本地开发

首次接手请读 [项目交接文档](docs/项目交接文档.md)；与其他成员共同开发请读 [GitHub 协作开发指南](docs/GitHub协作开发指南.md)，包含任务领取、分支、PR、冲突处理和验收记录。单元测试与代码评审过程见 [第四次实验报告](docs/course-testing/第四次实验-单元测试与代码评审报告.md)，中期完成情况见 [项目中期完成情况报告](docs/course-testing/项目中期完成情况报告.md)。

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python manage.py migrate
python manage.py runserver 127.0.0.1:8000
```

浏览器访问 `http://127.0.0.1:8000/`。本地未指定 DATABASE_URL/REDIS_URL 时使用 SQLite 和内存通道，不能据此证明 PostgreSQL 并发或 Redis 跨进程语义。

settings.py 从进程环境读取配置，不会自动加载 `.env`。`.env.example` 是占位说明；复制文件不会使配置生效。PowerShell 可明确设置 `$env:DJANGO_DEBUG = 'True'` 等变量。生产配置用 [deploy/env.production.example](deploy/env.production.example)，由部署脚本和 systemd 加载，说明见 [Runbook](deploy/runbook.md)。

### 本地直连真实 SMTP（可选）

`DEBUG=True` 下默认使用 `console.EmailBackend`（仅打印到终端）。若要在本地开发验证注册验证码或找回密码的真实发信，可在启动前设置直连 SMTP 环境变量（以东京 Amazon SES 的 `587` + STARTTLS 为例；使用 `465` 时改为 `DJANGO_EMAIL_USE_SSL = 'True'` 且关闭 `DJANGO_EMAIL_USE_TLS`）：

```powershell
$env:DJANGO_EMAIL_BACKEND = 'django.core.mail.backends.smtp.EmailBackend'
$env:DJANGO_EMAIL_HOST = 'email-smtp.ap-northeast-1.amazonaws.com'
$env:DJANGO_EMAIL_PORT = '587'
$env:DJANGO_EMAIL_USE_TLS = 'True'
$env:DJANGO_EMAIL_HOST_USER = '<SES SMTP 用户名>'
$env:DJANGO_EMAIL_HOST_PASSWORD = '<SES SMTP 密码>'
$env:DJANGO_EMAIL_FROM = 'iChat Pro <no-reply@notify.20060810.xyz>'
$env:DJANGO_EMAIL_LINK_ORIGIN = 'http://127.0.0.1:8000'
python manage.py runserver 127.0.0.1:8000
```

如需先单独测试发信连通性，可执行 `python manage.py sendtestemail <收件邮箱>`。切勿把真实 SMTP 凭据写入仓库文件。

### 扫码登录

电脑打开登录页，用手机相机扫描页面生成的二维码。手机浏览器未登录时，先用账号密码登录，再核对两端的六位号码并确认。电脑会自动进入聊天。二维码两分钟内有效，过期后可在电脑上刷新。跨设备测试时，手机需要能访问电脑上打开的站点地址。

扫码登录和密钥绑定使用不同的二维码。新设备用密码登录后，可输入旧设备生成的六位绑定码或扫描绑定二维码。已解锁设备批准扫码登录后可自动同步，失败时可切换手动绑定。详见[多设备使用与回归](docs/phase4/online-key-sync.md)。

## Windows 客户端

```powershell
cd desktop
npm ci
npm start
```

默认云地址为 `https://chat.20060810.xyz:8443`，来自 [defaults.json](desktop/defaults.json)。云模式不启动 Python/Django。需要覆盖服务地址时，在启动前设置 `$env:ICHAT_SERVER_URL = 'https://your-server.example:8443'`。

本地开发使用 `npm run dev` 或 `ICHAT_DEV=1`；未显式指定云地址时，开发模式启动本地 Django，默认 `127.0.0.1:8000`。`ICHAT_HOST`、`ICHAT_PORT`、`ICHAT_PYTHON` 用于该分支。显式 ICHAT_SERVER_URL 优先于 dev 请求；远程 HTTP 被拒绝，loopback HTTP 允许用于本地测试。旧变量 ICHAT_SKIP_DJANGO 已不适用。

```powershell
cd desktop
npm run dist
```

产物在 `desktop/dist/iChat-Pro-Setup-1.0.0.exe`。安装包只包含桌面壳与 Electron 资源，聊天页面和脚本由云端提供。卸载默认保留数据；交互选择“是”删除当前用户 `%APPDATA%\ichat-pro-desktop`，静默卸载保留数据。真实安装/卸载验收已完成，隔离 NSIS 测试不能代替原生验收。EXE 名称、图标和版本已校验，未配置商业代码签名证书。

## 验证

```powershell
python manage.py check
python manage.py makemigrations --check --dry-run
python manage.py test
npm ci
npm run test:e2ee
npm --prefix mobile ci
npm --prefix mobile run test:mobile
```

Windows 桌面专用检查：

```powershell
cd desktop
npm ci
npm run test:layout
npm run test:branding
npm run test:installer
```
最后一条需要 NSIS 编译器，可用 MAKENSIS 指定路径。2026-12-14 本地与[远端 CI](https://github.com/HeanX/iChat_Pro/actions/runs/49246912436) 均在竖屏深色面板颜色断言失败。两个版本不同，详见[验证记录](docs/current-status.md)。
最后一条需要 NSIS 编译器，可用 MAKENSIS 指定路径。基线 [CI run 37630595919](https://github.com/HeanX/iChat_Pro/actions/runs/37630595919) 的 test、integration、javascript、windows-installer 全绿：SQLite 和 PostgreSQL/Redis 各执行 404 条 Django 测试，Chromium 布局 36/36，NSIS 隔离断言 24/24。覆盖率门禁、扫描和强制合并检查仍待实施。

## 功能与边界

- HTTP/WS 文本、文件、转发共用事务消息服务；同 ID 原请求重放不重复落库、计未读或生成事件，冲突返回 409。
- ConversationEvent 记录新增消息、撤回和个人删除。升级时执行迁移 `chat.0025`，旧事件不回填。个人删除只对操作账号返回。
- 同一登录会话可在刷新后重发已加密的待确认文本消息。存储不可用时退回内存。适用条件和本地回归见[消息同步与客户端验证记录](docs/testing/sync-client-20261214.md)。
- 长期私钥在 IndexedDB 的不可导出 CryptoKey 中；桌面待导出备份、草稿和 AI 历史经 safeStorage 加密，Web 回退限制见 [协议存储边界](docs/phase4/protocol.md#7-敏感数据存储边界)。
- 设备注册、撤销和多设备同步已有实现。发布包、Android 真机行为、生产告警送达及自动更新仍需分别核对。

## 本地演示数据

仅在隔离的开发数据库中运行 `python demo_setup.py`，创建 alice、bob、carol，演示密码均为 `demo1234`。这些是本地演示数据，不是公网测试账号；不要在生产执行此脚本。

## 目录

```text
accounts/       账号、公钥与设置
chat/           模型、HTTP、WS、统一服务及测试
ichat_pro/      配置、ASGI、认证中间件、健康检查
static/         前端、加密与连接模块
templates/      Django 页面
desktop/        Windows 桌面壳、IPC、打包及原生测试
mobile/         Android 工程、Capacitor 配置与测试
deploy/         云部署、备份、恢复和续期脚本
docs/           现行说明、课程需求、历史报告及证据
```

交付不包含 `.env`、私钥、数据库、用户媒体、本地依赖或 dist 二进制。原始任务范围见 [Phase4 需求](docs/phase4/requirements.md)，实时完成状态以 [任务清单](docs/phase4/tasks.md) 和对应 Issue 证据为准。
