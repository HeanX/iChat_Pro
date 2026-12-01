# 前端交接文档：主聊天界面（Chat Workspace）

> 更新日期：2026-12-01（北京时间）
> 交接范围：登录/注册/找回密码/扫码登录认证链路已验收完成，下一阶段进入**主聊天工作区（`/` 主界面、侧栏、聊天窗、右侧详情栏、AI 助手、设置与弹窗体系）**的视觉与交互优化。
> 适用对象：接手主聊天前端改造的开发者或 AI Agent。**动代码前请同时阅读 [conventions.md](conventions.md)、[web-frontend-e2ee.md](web-frontend-e2ee.md) 与 [frontend-typography-rendering.md](frontend-typography-rendering.md)。**

---

## 1. 当前基线与工作区现场

### 1.1 已完成并合并至 `main` 的成果

当前仓库入口：`D:\Code\PythonProjects\PythonWeb\DjangoProject\iChat_Pro`，主分支 `main`（已同步推送至 `origin/main`）已完整整合以下工作，且历史已合并的旧本地分支均已清理：

| 提交 | 内容 |
| --- | --- |
| `f7c86f3` | 统一重构 5 个认证页（登录、创建账号、找回密码、验证邮箱、扫码确认）：居中精炼单卡、顶部扫码/账号 Segmented Tab、3 列横向身份卡、实体邮箱验证码按钮（含 60s 冷却）、密码空态中性提示 |
| `739e19f` | 恢复全站统一的平铺聊天底纹（`--chat-bg-image`）、锁定扫码/账号双 Tab 等高无跳动（`418px` 面板 / `525.33px` 卡片）、实现二维码原子替换无闪烁与过期自动刷新（含后台 `visibilitychange` 补刷与快速过期熔断） |
| `42afec5` | 暗色模式二维码改为深炭黑底（`#12151c`）配柔白码点，并处理 `.is-stale` 灰化态与切主题 `0px` 尺寸稳定 |
| `be0ac75` | 修复设置页右上角 `Sign Out` 无法退出登录的根因（`.modal-backdrop.flex:not(.hidden)` 同时修复同类 6 个弹窗不可见问题）、补齐 `#logout-confirm-modal` 显式样式、修复 `Sign Out` 下拉折行 |
| `3667151` / `cb40876` | 合并 Android 可用壳分支（`feature/p4-t24-android-usable-shell`） |
| `7328e58` | 合并工作区样式与联系人热修（`base.css` `@layer base` 修复、`tailwind-input.css` 接入 `@config "../../tailwind.config.js"` 并重编 `tailwind.css`、修复 `standalone_contacts.html` 搜索下拉并清理该文件裸 `onfocus=`） |
| `b6aafba` | 合入 Android 1.0.1 原生二维码扫码登录（ZXing `MIXED_SCAN` 与 `OriginPolicy` 单元测试） |

### 1.2 工作树与分支纪律

- 主工作树：`D:\Code\PythonProjects\PythonWeb\DjangoProject\iChat_Pro`（`main`，已清理多余跟踪改动；仅保留本地历史未跟踪课程文档，提交时勿误加）。
- 同级保留 `D:\Code\PythonProjects\PythonWeb\DjangoProject\iChat_Pro.wt-android`（游离 `HEAD`，仅用于保留 Android 构建缓存与 `mobile/node_modules/`）。
- **开工纪律**：
  1. 开工前先执行 `git status --short` 与 `git log -n 5 --oneline` 确认基线。
  2. **禁止在 `main` 上直接开发提交**，基于最新 `main` 切独立前端分支开发（如 `git switch -c feat/chat-workspace-ui main`）。

---

## 2. 本地启动与预览

使用仓库内置虚拟环境 `.\.venv\Scripts\python.exe`（**不要使用系统 PATH 里的裸 `python`**），在仓库根目录执行：

```powershell
$python = (Resolve-Path -LiteralPath '.\.venv\Scripts\python.exe').Path
$previewPort = 8000
$previewOrigin = "http://127.0.0.1:$previewPort"
$previewDir = Join-Path $env:LOCALAPPDATA 'iChatPro\preview-web-release'
$previewDb = Join-Path $previewDir 'db.sqlite3'
$seedDemoAccounts = -not (Test-Path -LiteralPath $previewDb)
New-Item -ItemType Directory -Path $previewDir -Force | Out-Null

$env:DJANGO_SETTINGS_MODULE = 'ichat_pro.settings'
$env:DJANGO_DEBUG = 'True'
$env:DJANGO_ALLOWED_HOSTS = '127.0.0.1,localhost'
$env:DJANGO_CSRF_TRUSTED_ORIGINS = $previewOrigin
$env:PYTHONPATH = ''
$env:DJANGO_SECRET_KEY = & $python -c "from secrets import token_urlsafe; print(token_urlsafe(48))"
$env:DATABASE_URL = 'sqlite:///' + $previewDb.Replace('\', '/')
$env:REDIS_URL = ''
$env:DJANGO_MEDIA_ROOT = Join-Path $previewDir 'media'
$env:DJANGO_EMAIL_BACKEND = 'django.core.mail.backends.filebased.EmailBackend'
$env:DJANGO_EMAIL_FILE_PATH = Join-Path $previewDir 'mail'
$env:DJANGO_EMAIL_FROM = 'iChat Pro Preview <no-reply@localhost>'
$env:DJANGO_EMAIL_LINK_ORIGIN = $previewOrigin
$env:DJANGO_TAILWIND_CDN = 'False'
$env:ANTHROPIC_API_KEY = ''
$env:OPENAI_API_KEY = ''

& $python manage.py migrate --noinput
if ($seedDemoAccounts) { & $python demo_setup.py }
& $python manage.py runserver "127.0.0.1:$previewPort" --noreload
```

- **登录入口**：`http://127.0.0.1:8000/login/` → 切到「账号登录」Tab，可点击左下角「填入演示账户」一键填入 `alice` / `demo1234`（同库另有 `bob`、`carol`，密码均为 `demo1234`，已互加联系人）。
- **Tailwind 编译**：预览默认 `DJANGO_TAILWIND_CDN='False'`，新增或修改 Tailwind 工具类后必须运行 `npm.cmd run build:css`（开发期可用 `npm.cmd run watch:css`）。

---

## 3. 主聊天界面代码地图

主工作区无前端框架、无 JS 打包步骤，由 Django 模板 + IIFE/UMD 全局模块 + Tailwind CSS + 自定义 CSS 组成。

### 3.1 模板结构

| 模块 | 文件 | 行数 | 职责 |
| --- | --- | ---: | --- |
| 主入口外壳 | `templates/pages/chat.html` | 370 | 唯一主工作区容器、全局弹窗（6 个 `.modal-backdrop` + `#report-modal` + `#fingerprint-modal`）、Toast 容器、脚本加载序列 |
| 左侧栏总控 | `templates/components/sidebar.html` | 749 | 会话列表、搜索入口、文件夹栏、抽屉按钮，以及通过 `navigateSidebar(view)` 显隐切换的所有内嵌侧栏面板 |
| 侧栏内嵌页 | `templates/pages/settings_home.html` 等 15 个面板 | — | 设置首页、密钥/隐私、通知、数据存储、常规设置、聊天文件夹、表情贴纸、设备与快捷键、语言、个人资料、联系人/群组/群管理/群邀请侧栏 |
| 独立面板 | `standalone_contacts.html`、`standalone_groups.html`、`standalone_group_detail.html` | — | 宽屏/独立入口渲染的联系人、群组及群详情视图 |
| 抽屉菜单 | `templates/components/drawer_menu.html` | — | 侧栏左上角主菜单抽屉 |
| 空会话态 | `templates/components/empty_state.html` | 34 | 未选中会话时中间区域展示的端到端加密说明卡片 |
| 聊天窗口 | `templates/components/chat_window.html` | 309 | 顶栏（头像/状态/搜索/更多菜单）、消息时间线、多选操作条、置顶/回复预览、输入栏与附件/表情按钮 |
| AI 助手窗 | `templates/components/ai_assistant_window.html` | 139 | 独立 AI 助手会话界面、模型服务状态提示（模拟回复/已配置/不可确认）、窄屏模型设置入口 |
| 右侧详情栏 | `templates/components/right_panel.html` | 212 | 联系人资料、E2EE 安全指纹验证、群信息/群公告/成员列表/管理入口 |

> **孤儿文件（无任何 view 渲染，勿改）**：`templates/pages/settings.html`、`templates/components/chat_layout_base.html`、`templates/components/sidebar_page.html`、`templates/components/message_bubble.html`、`templates/components/chat_list_item.html`、`templates/components/auto_download_row.html`、`static/js/theme.js`。

### 3.2 样式与脚本

| 文件 | 行数 | 职责与修改建议 |
| --- | ---: | --- |
| `static/css/base.css` | 313 | 全局明/暗主题变量（`--color-primary`、`--color-bg`、`--color-sidebar-bg`、`--chat-bg-image` 等）、滚动条、基础 reset |
| `static/css/tailwind.css` | 编译产物 | 由 `static/css/tailwind-input.css` + `tailwind.config.js` 生成，勿手改 |
| `static/css/chat.css` | 7,174 | 主工作区全部样式（侧栏、消息气泡、右键菜单、弹窗、设置面板、右侧详情、响应式断点） |
| `static/js/chat.js` | 10,716 | 主应用逻辑；**禁止通读或整文件重构**，改动前按符号名检索定位（如 `navigateSidebar`、`selectChat`、`renderMessages`、`sendMessage`、`showLogoutConfirmModal`） |
| `static/js/chat-message-actions.js` | 1,058 | 消息右键菜单（复制、回复、转发、删除、撤回、重发、多选） |
| `static/js/chat-conversation-actions.js` | 403 | 会话右键菜单（置顶、静音、归档、清空、删除、标为已读） |
| `static/js/context-menu.js` | 218 | 单例右键菜单定位与渲染组件 |
| `static/js/file-transfer.js` | 1,263 | 加密文件分块上传与下载解密 |
| `static/js/event-dispatcher.js` | 124 | CSP 安全的事件委派（支持 `data-ichat-onclick` / `oninput` / `onchange` / `onsubmit`） |
| `static/js/translations_data.js` | 1,498+ | 4 语言（中/繁/英/日）国际化词条；修改 UI 文本时同步维护 `data-i18n` 与 4 语翻译 |

---

## 4. 主聊天界面已知问题与建议推进顺序

建议按“先基础视觉与缺陷清障 → 再逐区精修 UI → 最后响应式与端到端收口”的顺序推进：

### P0：基础视觉缺陷与生产 CSP 风险（优先处理）

1. **统一巡检全部弹窗样式（明/暗双主题、非 CDN 模式）**
   - `be0ac75` 已修复 `.modal-backdrop.flex:not(.hidden)` 使 6 个弹窗恢复可见，但仅对 `#logout-confirm-modal` 做了显式样式精修。
   - 需逐个打开检查 `#group-modal`、`#contacts-modal`、`#birthday-modal`、`#delete-conversation-modal`、`#qr-code-modal`、`#fingerprint-modal`、`#report-modal`（确认 `base.css` 的 `@layer base` 热修合入后是否还有 padding/背景/按钮对比度异常）。
2. **清理生产 CSP 遗留内联事件**
   - `static/js/chat.js` 中实测仍有 **21 处 `onclick=`**（20 处动态 `innerHTML` 拼接按钮 + 1 处 `[data-ichat-onclick=...]` 选择器），在生产 `DEBUG=False` 强制 CSP 下点击无响应。
   - `templates/components/sidebar.html:121` 仍有 **1 处裸 `onfocus=`**（`event-dispatcher.js` 暂未注册 `focus` 通道，可改为外部 `addEventListener('focus', ...)` 或扩展委派器）。
3. **统一空会话态与设置/联系人/群组页视觉语言**
   - `templates/components/empty_state.html`（No Chat Selected 卡片）当前偏简陋，可与新版认证页统一柔和圆角、层次阴影、文字排版与明/暗主题对比度。

### P1：主工作区四大核心区域视觉与交互升级

1. **左侧栏（`sidebar.html` + 设置二级页）**
   - 梳理顶栏搜索框、文件夹 Tab、会话列表项（头像、时间、未读角标、置顶/静音图标、选中态、暗色对比度）、主抽屉菜单与 15 个内嵌设置面板的间距与视觉一致性。
2. **中间聊天窗口（`chat_window.html` + `chat.css`）**
   - 优化聊天顶栏、消息气泡分组圆角与时间戳、发送状态图标（`renderStatusIconHtml`）、回复引用条、加密文件卡片/图片预览、底部输入区（圆角、高度自适应、附件/表情/发送按钮手感）与右键上下文菜单。
3. **右侧详情面板（`right_panel.html`）**
   - 优化联系人详情、E2EE 安全指纹核对与密钥变化提示（关联 Issue #189）、群详情/群公告展示与编辑入口、群成员列表交互。
4. **AI 助手窗口（`ai_assistant_window.html`）**
   - 保持清晰的服务状态提示（服务端模拟回复 / 已配置模型服务 / 状态无法确认）与发送区数据处理说明，提升气泡排版与窄屏模型设置抽屉体验。

### P1–P2：响应式适配与已知功能小缺陷

1. **响应式三档验收（关联 Issue #150 / Android 壳）**
   - 覆盖 `1260×720`（桌面标准）、`900×480`（桌面窄窗）、`400×720` / `390×844`（手机端）三档视口，明/暗双主题无横向溢出、无头部压缩遮挡、核心操作不依赖鼠标 hover。
2. **已知前端遗留小缺陷（按需顺手清理）**
   - `chat.js` 调用 `iChatFileTransfer._onUploadCompleted`，但 `file-transfer.js` 未导出该方法，导致 `file.upload.completed` 事件无效果。
   - `window.localKeyVersion` 全仓未赋值，文件消息兜底版本退化为 `1`。
   - `chat-conversation-actions.js` 中"永久静音"实际传参 `10080` 分钟（7 天）。

---

## 5. 不可破坏的硬性契约与高频踩坑

1. **T19 静态资源版本号契约（极易踩坑！）**
   - `chat/tests/js/desktop_file_io.test.js:1306-1329` 强断言 `templates/pages/chat.html` 中 `js/file-transfer.js`、`js/chat.js`、`css/chat.css` 的 `?v=` 必须匹配 `/^2026\d{4}-t19/`，且 **`css/chat.css` 与 `js/chat.js` 必须共用同一版本标签**（当前为 `20261201-t19-logout-modal`）。
   - 每次修改 `chat.css` 或 `chat.js` 后，务必同步更新两处 `?v=2026YYYY-t19-<短名>`，切勿写成不含 `-t19` 的格式，否则 `npm.cmd run test:e2ee` 立刻失败。
2. **保留全局聊天底纹背景**
   - `--chat-bg-image`（`chat-bg-light.svg` / `chat-bg-dark.svg`）是全站统一的视觉标识，**不要替换为纯色或渐变覆盖掉底纹**。
3. **严守 CSP（开发期不会报错、上线必炸）**
   - `DEBUG=True` 时后端发的是 `Content-Security-Policy-Report-Only`，不会拦截；`DEBUG=False` 时强制拦截一切未带 nonce 的内联脚本和裸 `on*=` 属性。
   - 禁止新增裸 `onclick=` / `oninput=` / `onchange=` / `onsubmit=` / `onfocus=`，必须走 `data-ichat-on*` 或外部 JS `addEventListener`。
4. **脚本加载顺序与核心 DOM/E2EE 契约**
   - `templates/pages/chat.html` 中 `key-manager → private-chat-e2ee → group-chat-e2ee → file-transfer → context-menu → chat-conversation-actions → chat-message-actions → chat-connection → chat-notifications → chat.js` 顺序不可打乱（`chat.js` 在求值期即读取 `ChatNotifications` 与 `ChatConnection`）。
   - 不得破坏 `data-row-message-id`、消息状态单向流转（`sending → sent → delivered → read`）、ECDH P-256 / AES-256-GCM / HKDF 参数及 IndexedDB `ichat-e2ee-keys`。
5. **四语与暗色模式同步**
   - 任何新增或改写的可见文案都应检查 `data-i18n` 与 `translations_data.js`；暗色模式下注意为表单/滚动条/弹窗使用语义变量并实测对比度。

---

## 6. 必跑验证与独立审查流程

每次提交代码前必须按以下顺序验证：

```powershell
# 1. 若修改了 Tailwind 类，先重新编译 CSS
npm.cmd run build:css

# 2. Django 检查与回归（隔离内存 SQLite + locmem 邮件）
$python = (Resolve-Path -LiteralPath '.\.venv\Scripts\python.exe').Path
$env:DJANGO_SETTINGS_MODULE = 'ichat_pro.settings'
$env:DJANGO_DEBUG = 'True'
$env:DJANGO_ALLOWED_HOSTS = 'testserver,127.0.0.1,localhost'
$env:DJANGO_SECRET_KEY = 'isolated-ichat-frontend-tests'
$env:DATABASE_URL = 'sqlite:///:memory:'
$env:REDIS_URL = ''
$env:DJANGO_EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
$env:DJANGO_EMAIL_LINK_ORIGIN = ''
$env:ANTHROPIC_API_KEY = ''
$env:OPENAI_API_KEY = ''

& $python manage.py check
& $python manage.py makemigrations --check --dry-run
& $python manage.py test accounts chat ichat_pro --noinput

# 3. JS 回归（170 项 + 4 脚本，含 T19 资源版本契约）
npm.cmd run test:e2ee

# 4. 涉及主工作区/侧栏布局时必跑桌面真 Chromium 布局测试（36 项）
Push-Location desktop
npm.cmd run test:layout
Pop-Location
```

- **浏览器实景验收**：在本地 `http://127.0.0.1:8000/` 用 `alice / demo1234` 登录后，实测明/暗双主题、桌面 `1280×800` 与手机 `390×844` 视口，确保无横向溢出、无控制台报错、核心交互闭环畅通。
- **强制独立代码审查（`docs/handoff/conventions.md §1`）**：显式 `git add <仅本次改动文件>`，将 diff 交给**全新上下文的独立审查子 Agent**按 7 项清单复核并拿到通过结论后再提交；出现 `BLOCKER` / `MAJOR` 修复后须另开新审查者复审。

---

## 7. 给下一个 Agent 的可直接复制 Prompt

```text
你正在接手 iChat Pro 的【Web 前端 — 主聊天界面（Chat Workspace）】改造工作。

开工前请先按顺序阅读：
1. docs/handoff/frontend-chat-workspace.md（最新主聊天交接文档，含基线、文件地图、改造优先级与踩坑）
2. docs/handoff/conventions.md（分支、提交、证据与强制独立审查规范）
3. docs/handoff/web-frontend-e2ee.md（E2EE、连接状态机、通知门控与存储契约）

开工第一步：
- 执行 git status --short 与 git log -n 5 --oneline，确认工作区是否有并行未提交改动，切勿覆盖或提交不属于本任务的改动；
- 确认基线后基于最新 main 切独立前端分支开发，不在 main 上直接提交。

核心红线：
- 保留全站统一的 --chat-bg-image 平铺聊天底纹；
- 修改 chat.css / chat.js 时同步更新 templates/pages/chat.html 中两处共用的 ?v=2026YYYY-t19-<短名> 版本号，保证 npm.cmd run test:e2ee 通过；
- 严守 CSP（不新增裸内联 onclick=/onfocus= 等事件，内联 script 带 nonce）；
- chat.js 勿整文件重构，按符号名精准修改；不破坏 E2EE 与消息状态机契约；
- 改完必须跑浏览器明暗双主题与多视口实景检查、Django/JS/desktop test:layout 回归，并按 conventions.md §1 开启全新上下文的独立代码审查子 Agent 复核 diff。

先基于交接文档向我确认当前工作区状态，然后针对主聊天界面给出第一阶段的具体视觉与交互改造方案。
```
