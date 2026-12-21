# 交接文档：Android 客户端与竖屏前端适配

> 2026-12-15 · [生产真机记录](../testing/android-real-device-20261215.md)覆盖升级、竖屏修复和同账号配对。[隔离联调](../testing/ichat-progress-20261215.md)覆盖手机与 Windows 跨账号收发、图片与文档双向核验及重启补收。

优先复测直接强停后的登录态、重复传图等待、摄像头切后台恢复、系统通知和文件保存。正式安装版连接生产服务仍待验证。下文保留交接时的环境。

> 更新日期：2026-12-01（北京时间）
> 代码基线：`main` @ `c990782`（与 `origin/main` 同步）
> 交接范围：**Android Capacitor 8 混合外壳（`mobile/`）** 与 **手机竖屏 / 窄视口 Web 前端适配（`<= 767px`、`360×800`、`390×844`、`400×720`）**，覆盖 Issue #150（响应式适配）、#151–#156（Android 端能力完善）及 Android WebView 与 Web 前端的双向契约。
> 动代码前请同时阅读：[conventions.md](conventions.md)、[frontend-chat-workspace.md](frontend-chat-workspace.md)、[frontend-typography-rendering.md](frontend-typography-rendering.md)、[web-frontend-e2ee.md](web-frontend-e2ee.md) 及历史立项文档 [android-mobile.md](android-mobile.md)。

---

## 1. 当前交付现状（截至 `c990782`）

旧版 [android-mobile.md](android-mobile.md) 写于 2026-10（当时 Android 仅停留在 T22 骨架）。截至 2026-12-01，Android 与移动端已落地以下实质代码并合入 `main`：

| 提交 | 已落地能力 | 当前边界 / 待验收 |
| --- | --- | --- |
| `d577b3e` / `3667151` / `cb40876` | **Android 可用 WebView 外壳（Capacitor 8.5.3）**：支持同源云端登录与聊天导航、Cookie 持久化（`onPause`/`onStop` flush）、禁用混合内容（`MIXED_CONTENT_NEVER_ALLOW`）、不绕过 TLS 错误、断网/5xx 自动切本地离线恢复页、Capacitor 8 `SystemBars` 状态栏/导航栏/IME 边距与深浅色图标适配、系统返回键 `BACK_DISMISS_JS` 逐层关闭浮层与聊天页 | 尚缺系统性的真机/模拟器端到端验收记录与自动化 UI 测试（#151/#185/#197） |
| `b6aafba` | **Android v1.0.1 原生二维码扫码登录**：接入 `zxing-android-embedded:4.3.0`（含 `MIXED_SCAN`，兼容暗色反色二维码），通过 `WebViewCompat.addWebMessageListener` 暴露 `window.IChatQrLogin` 桥，页面加载后自动在主菜单注入「扫一扫」按钮，经 `OriginPolicy.qrLoginConfirmationUrl()` 严格校验仅允许同源 `/login/qr/confirm/<43位token>/` 并在 WebView 内打开确认页 | 需配合公网 `https://chat.20060810.xyz:8443` 做真机扫电脑端登录闭环验收 |
| `f7c86f3` / `739e19f` / `42afec5` / `be0ac75` / `7328e58` | **认证页与基础样式移动端兼容**：5 个认证页（登录/注册/重置/验证邮箱/扫码确认）已在 `390×844` 验证单列无横向溢出；`base.css` 已将全局 reset 收进 `@layer base`，`tailwind.css` 已接通 `tailwind.config.js` | **主聊天工作区在 `< 768px` 竖屏存在 P0 布局/交互阻断缺陷**（见第 3 节） |

---

## 2. 关键文件地图与双向硬契约（绝对不能破坏）

### 2.1 Android 原生层（`mobile/`）

| 文件 | 职责 |
| --- | --- |
| `mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java`（532 行） | WebView 配置、Cookie/TLS/离线容错、`SystemBars` 明暗栏图标、原生返回键 `BACK_DISMISS_JS`、`IChatQrLogin` WebMessage 桥与主菜单注入脚本 `QR_LOGIN_MENU_JS`、ZXing 扫码回调 |
| `mobile/android/app/src/main/java/com/ichat/pro/OriginPolicy.java` | 纯 Java URL/同源/外链白名单/历史回退与 `qrLoginConfirmationUrl` 安全策略 |
| `mobile/android/app/src/test/java/com/ichat/pro/OriginPolicyTest.java` | `OriginPolicy` JVM 单元测试（含扫码 URL 白名单与注入拦截用例） |
| `mobile/android/app/src/main/AndroidManifest.xml` | 禁用 `allowBackup`、相机权限、`CaptureActivity` 竖屏声明 |
| `mobile/android/app/build.gradle` | `versionCode 2` / `versionName "1.0.1"`、`androidx.webkit`、`zxing-android-embedded:4.3.0` |
| `mobile/www/`（`index.html`、`js/shell.js`、`js/mobile-config.js`） | 本地启动壳与离线错误恢复页 |
| `mobile/scripts/write-capacitor-config.js` | 构建期注入服务 Origin 到 `mobile/www/js/mobile-env.js` 与 `mobile-env.json` |
| `mobile/tests/mobile-config.test.js`、`mobile-env.test.js` | 30 条纯 Node 配置与环境契约测试（`npm run test:mobile`） |

### 2.2 Android ↔ Web 前端的硬性 DOM / JS 契约

**修改 Web 前端模板或 `chat.js` 时，以下符号被 `MainActivity.java` 写死注入依赖，改名或删结构会直接破坏 Android 原生功能：**

1. **原生「扫一扫」菜单注入契约（`MainActivity.java:55-81`）**
   - 依赖 `#main-menu-dropdown .main-menu-item-custom`（在首个菜单项后插入 `<button id="menu-scan-qr-btn">`）；
   - 依赖 `window.toggleMainMenu(event)`、`window._t4(...)`、`window.lucide.createIcons()`；
   - 依赖安全桥 `window.IChatQrLogin.postMessage('scan')`（仅在同源主帧生效）。
2. **原生返回键逐层关闭契约（`MainActivity.java:98-152`）**
   - 下拉菜单 ID：`#main-menu-dropdown`、`#chat-header-more-dropdown`、`#ai-header-more-dropdown` + `#drawer-btn`；
   - 弹窗：`dialog#report-modal`、`#fingerprint-modal`（`window.closeFingerprintModal`）、`.modal-backdrop:not(.hidden)` 及关闭按钮选择器 `[id^="close-"], [id*="cancel"], [data-ichat-onclick*="close"]`；
   - 抽屉与右侧栏：`#drawer-menu-overlay`（`window.toggleDrawer`）、`#right-panel`（检查 `.collapsed` 与 `offsetWidth > 0`，调用 `window.toggleRightPanel`）；
   - 竖屏返回列表：`window.innerWidth < 768` 且 `#chat-window-container:not(.hidden)` 时，若 `location.hash` 为 `#chat-open` / `#ai-assistant-open` 则交由 `webView.goBack()` 触发 `hashchange -> handleMobileNavigation()`，否则兜底调用 `window.backToSidebar()`。
3. **系统栏安全区职责边界（`MainActivity.java:188-191`）**
   - Capacitor 8 内置 `SystemBars` 插件已接管 `decorView` 的 `systemBars` / `cutout` / `IME` 内边距；
   - **Web 前端在 Android WebView 内不要盲目叠加双倍顶部/底部 `safe-area-inset`**，若需适配 iOS Safari / 独立浏览器安全区，务必在 Android 真机下核对是否产生多余黑边/白边。

---

## 3. 现存 P0 / P1 竖屏与 Android 适配问题清单（已实测代码确认）

### P0（必须最先修复）

1. **竖屏 `< 768px` 会话切入/返回状态割裂（严重 Bug）**
   - **位置**：`static/css/chat.css:2991-3030` vs `static/js/chat.js:2661-2667`、`3288-3301`、`10190-10201`
   - **现状**：`chat.css` 在 `@media (max-width: 767px)` 下用 `display: flex !important` 覆盖了 `#sidebar-container.hidden` 与 `#chat-window-container.hidden`，并把 `#chat-window-container` 移出屏幕（`transform: translateX(100%)`），仅当 `.chat-layout.chat-window-active` 存在时才滑入 `translateX(0)`。
   - **缺陷**：全仓 `chat.js` **0 处**添加或移除 `.chat-window-active`（仅 `chat.html:64` 在 `open_contacts` 服务端渲染时附加），导致手机竖屏点击会话或 AI 助手时，JS 只改了 `.hidden`，聊天窗口被锁死在屏幕右侧外！
   - **修复方向**：统一竖屏切换状态机——在 `selectChat()`、`selectAiAssistant()`、打开独立面板时同步给 `.chat-layout` 加上 `.chat-window-active`，在 `backToSidebar()` / `handleMobileNavigation()` 时同步移除 `.chat-window-active`（并核对 `chat.css` 中 `translateX` 与 `.hidden` 逻辑，确保无白屏、无闪烁、无横滚）。

2. **Android 返回键漏覆盖侧栏二级面板、设置更多菜单与右键菜单**
   - **位置**：`MainActivity.java:98-152`、`templates/components/sidebar.html`、`static/js/chat.js`
   - **现状**：`BACK_DISMISS_JS` 尚未处理：
     - `#settings-home-more-dropdown`（设置页右上角 `Sign Out` 下拉）与 `#context-menu`（长按菜单）；
     - 侧栏二级视图（如 `#sidebar-view-settings-home`、`#sidebar-view-settings`、`#sidebar-view-contacts`、`#sidebar-view-groups`、`#sidebar-view-search` 等）。
   - **影响**：用户在设置、联系人或群管理面板按 Android 返回键会直接把 App 退至后台，而不是返回上一级侧栏/会话列表。
   - **修复方向**：在 `chat.js` 暴露一个统一的 `window.handleMobileBack()`（按浮层 → 弹窗 → 右侧栏 → 聊天窗 → 侧栏二级页回退到 `chat` 的清晰优先级返回 boolean），并让 `MainActivity.java` 优先调用它（保留现有 DOM 兜底），避免 Java 字符串与 Web DOM 长期漂移。

3. **移动端 `100vh` 裁切底部输入栏与软键盘（IME）适配**
   - **位置**：`templates/base.html:6`、`static/css/base.css:109-110`、`templates/pages/chat.html:64`
   - **现状**：`body` 与 `.chat-layout` 使用固定 `height: 100vh` / `h-screen`（未用 `100dvh`），且 `viewport` 仅配置 `width=device-width, initial-scale=1.0`。
   - **修复方向**：改用 `height: 100vh; height: 100dvh;` 防止移动浏览器地址栏遮挡底部输入栏；针对 Android WebView 弹出软键盘时，验证输入栏是否紧贴键盘上方、消息列表是否自动滚到底部可见最新消息（必要时监听 `window.visualViewport` resize）。

### P1（竖屏核心可用性与体验升级，对应 Issue #150）

4. **触屏无 Hover 依赖与长按手势补全**
   - **现状**：`chat-message-actions.js:982-1056` 已对消息气泡实现 `touchstart` 长按菜单；但**会话列表（`chat-conversation-actions.js`）、文件夹与账号管理卡片仅监听 `contextmenu`**，竖屏手机无法便捷触发置顶/静音/归档/删除等操作。
   - **改造**：为会话列表补齐移动端长按（或左滑/可见操作入口），排查所有依赖 `:hover` 才显示的按钮（如消息快捷操作、编辑按钮、删除按钮），在 `@media (hover: none), (pointer: coarse)` 下保持可见或提供明确点击入口，同时避免长按误触发文本选中或点击穿透。

5. **360px–400px 竖屏排版精细适配**
   - **顶栏防挤压**：`chat_window.html` 顶栏（返回箭头 + 头像 + 名称/在线/E2EE 状态 + 搜索 + 详情 + 更多）在 `360px` 宽下压缩间距、对标题做 `min-width: 0; overflow: hidden; text-overflow: ellipsis;`。
   - **消息区与输入栏**：消息气泡最大宽度调优（如 `max-width: 82%`）、长链接/长文件名/代码块防撑破横向滚动、底部输入栏按钮触控目标 `>= 40px × 40px`、多选操作栏与回复引用条窄屏防重叠。
   - **右侧详情面板（`#right-panel`）**：在 `< 768px` 下改为全屏或带半透明遮罩的抽屉浮层，提供清晰返回按钮与点击遮罩关闭。
   - **独立页与弹窗**：核查 `standalone_contacts.html`、`standalone_groups.html`、`standalone_group_detail.html`、AI 助手模型设置抽屉、以及 6 个 `.modal-backdrop` 弹窗 + `#report-modal` + `#fingerprint-modal` 在 `360×800` / `390×844` 下的边距与滚动。

### P2（Android 后续迭代项，对应 Issue #151–#157）

- **网络切换与前后台重连（#153）**：接入 `@capacitor/network` + `@capacitor/app`（均已在 `mobile/package.json` 安装）状态事件，切 Wi-Fi/5G 或从后台恢复时主动调用 `ChatConnection` 的 `networkUp` / 立即触发 WS 重连与 `sync` 补取，确保不串号、不丢草稿（#152）。
- **Android 通知与文件选择/保存（#154 / #155）**：原生前后台通知跳转会话、WebView `onShowFileChooser` 文件选择与加密文件下载保存（不泄露 E2EE 明文）。
- **安全存储与真机回归（#156 / #151 / #164 / #185）**：验证 WebCrypto 不可导出私钥在 Android WebView IndexedDB 中的持久性及 Keystore 策略；在真实 Android 手机上完整走通「安装 APK → 登录 / 扫电脑码 → 私聊 / 群聊收发 → 切后台恢复 → 断网重连 → 退出登录」并留存证据。

---

## 4. 构建、环境与必跑验证命令

### 4.1 工作树与本机 Android 构建缓存说明

- 主仓库：`D:\Code\PythonProjects\PythonWeb\DjangoProject\iChat_Pro`（`main`）
- 本机保留的同级目录 `D:\Code\PythonProjects\PythonWeb\DjangoProject\iChat_Pro.wt-android`（游离 HEAD）内保留了现成的 `mobile/node_modules/` 与 Android Gradle 缓存；主仓库 `mobile/.android-sdk` 已预装 Android SDK（Platform 36 / Build-Tools）。

### 4.2 移动端契约与 Android 单测

```powershell
# 1. Capacitor / 环境变量注入契约测试（30 项，纯 Node）
Push-Location mobile
npm.cmd run test:mobile
Pop-Location

# 2. Android OriginPolicy JVM 单元测试（需 JDK 17/21/23；勿用旧 JDK 1.8）
Push-Location mobile\android
.\gradlew.bat testDebugUnitTest
Pop-Location
```

### 4.3 生成指向目标服务器的 Android Debug APK

```powershell
# 必须通过进程环境变量注入公网 HTTPS Origin（脚本不读取 mobile/.env）
$env:ICHAT_SERVER_URL = 'https://chat.20060810.xyz:8443'
Push-Location mobile
npm.cmd run config:generate
npm.cmd run cap:sync
Pop-Location

Push-Location mobile\android
.\gradlew.bat assembleDebug
Pop-Location
# 输出：mobile/android/app/build/outputs/apk/debug/app-debug.apk（已 gitignore，不入库）
```

### 4.4 Web 竖屏与回归验证（每次改前端必跑）

```powershell
# 修改 Tailwind 类后先编译
npm.cmd run build:css

# Django + JS + 桌面三档视口（含 400x720 竖屏）布局回归
$python = (Resolve-Path -LiteralPath '.\.venv\Scripts\python.exe').Path
$env:DJANGO_SETTINGS_MODULE = 'ichat_pro.settings'
$env:DJANGO_DEBUG = 'True'
$env:DJANGO_ALLOWED_HOSTS = 'testserver,127.0.0.1,localhost'
$env:DJANGO_SECRET_KEY = 'isolated-ichat-mobile-tests'
$env:DATABASE_URL = 'sqlite:///:memory:'
$env:REDIS_URL = ''
$env:DJANGO_EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
& $python manage.py check
& $python manage.py test accounts chat ichat_pro --noinput
npm.cmd run test:e2ee

Push-Location desktop
npm.cmd run test:layout
Pop-Location
```

> **重要提醒**：
> - 改 `static/css/chat.css` 或 `static/js/chat.js` 时，务必同步更新 `templates/pages/chat.html` 中两处共用的 `?v=2026YYYY-t19-<短名>` 版本标签，否则 `npm.cmd run test:e2ee` 会失败。
> - 严守 CSP（不新增裸 `onclick=`/`onfocus=` 等内联事件），保留全局 `--chat-bg-image` 底纹。
> - 浏览器实景验收必须覆盖 **`360×800`、`390×844`、`400×720`** 三档竖屏（明/暗双主题），并按 [conventions.md](conventions.md) §1 开全新上下文独立审查子 Agent 复核 diff。

---

## 5. 给下一个 Agent 的可直接复制 Prompt

```text
你正在接手 iChat Pro 的【Android 版与竖屏前端适配】工作（覆盖 Issue #150 及 Android WebView 体验优化）。

开工前请先按顺序阅读：
1. docs/handoff/android-and-portrait-frontend.md（本文档：Android 现状、WebView 注入契约、已确认的 P0 竖屏缺陷与构建/测试命令）
2. docs/handoff/frontend-chat-workspace.md（主聊天界面代码地图与 T19 版本号/CSP 红线）
3. docs/handoff/conventions.md（分支、提交、证据与强制独立审查规范）

开工第一步：
- 执行 git status --short 与 git log -n 5 --oneline，基于最新 main 切独立分支开发（如 feat/mobile-portrait-adapt），禁止直接在 main 上提交。

优先目标（按 P0 → P1 推进）：
1. 修复竖屏 < 768px 下 chat.css（.chat-layout.chat-window-active）与 chat.js（selectChat / selectAiAssistant / backToSidebar / handleMobileNavigation）的状态割裂 Bug，确保手机竖屏点进聊天/AI 助手与返回列表顺滑无白屏；
2. 统一移动端返回键链路（覆盖设置/联系人/群组二级侧栏、#settings-home-more-dropdown、#context-menu）并与 MainActivity.java 的 BACK_DISMISS_JS 对齐；
3. 修复移动端 100vh -> 100dvh 与软键盘弹出时的底部输入栏可见性（注意不与 Capacitor 8 SystemBars 双重叠加 safe-area）；
4. 补齐触屏端会话列表长按/无 hover 交互及 360px–400px 竖屏顶栏、气泡、弹窗、右侧详情栏排版适配。

不可破坏：
- MainActivity.java 依赖的 QR_LOGIN_MENU_JS（#main-menu-dropdown .main-menu-item-custom、toggleMainMenu、_t4、IChatQrLogin）与 BACK_DISMISS_JS DOM 契约；
- templates/pages/chat.html 中 chat.css 与 chat.js 共用的 ?v=2026YYYY-t19-<短名> 版本契约；
- CSP 红线、全局 --chat-bg-image 底纹、E2EE 协议与消息状态机；
- 完成后必须跑浏览器 390×844 / 360×800 明暗双主题实测、Django/JS/mobile/desktop test:layout 回归，并开全新上下文独立审查子 Agent 复核 diff。

请先确认当前仓库状态，并给出第一阶段（P0 缺陷修复 + 竖屏核心适配）的详细改动方案。
```
