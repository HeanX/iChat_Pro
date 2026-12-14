# iChat Pro 密钥管理前端交接给 Gemini

> **状态：已完成并验收通过（2026-12-14，可上线）** — 已按本文档完成全部 13 个视图的视觉与交互重设计（对齐登录/注册页 Scheme A 设计语言），静态资源版本已更新至 `?v=20261214-vault2`，全部本地回归与截图验收通过。

2026-12-14 · 基线为 `2ab2f0c` 加当前工作区未提交的前端改动。该版 UI 现已完成重设计并验收通过，准备随本次前端改动上线。

## 设计任务

请直接重新设计并实现聊天页中的密钥管理体验。以项目现有的**扫码登录和注册页**为视觉参考，优先完成设备管理、展开高级选项、设置 PIN 三个画面，再统一其余状态。可以重排信息、重新设计控件和改写提示。当前盾牌图标、蓝色提示框、字号、居中标题、弹窗宽度和底部链接布局都可以推翻。交接包里的截图仅记录待改版本。

用户希望打开后能立刻判断这台设备是否已同步，知道下一步怎么连接另一台设备。重点解决以下问题。

| 画面 | 设计要回答的问题 | 验收时看什么 |
| --- | --- | --- |
| 设备管理 | 哪台是本机，其他设备是否在线，如何连接新设备？ | 两台同名 Windows 设备加一台 Android 时仍能区分本机。设备名、存储方式、会话状态和操作层次清楚。当前版本已同步与旧版本缺失可同时成立。 |
| 高级选项 | 如何管理 PIN，什么时候才需要轮换或重置？ | PIN 已开和未开都要看。危险操作与常用操作分区，保留后果说明和确认步骤。展开后小屏能滚动到最后一项。 |
| PIN 表单 | 正在开启、修改还是关闭？需要哪些凭据？ | 使用注册页的标签、输入、聚焦、错误和提交节奏。关闭时不显示新 PIN。键盘弹起后仍可提交或返回。 |
| 同步与恢复 | 手里有旧设备时怎么做，没有旧设备时怎么办？ | 已解锁设备展示绑定码及二维码，新设备输入旧设备的六位码或扫码，备份恢复作为后备入口。六位绑定码与八位同步 PIN 分开描述。 |

保留聊天背景和原登录注册页面。可参考它们的留白、标题层次、控件比例、主题色和交互反馈。不要给聊天页套整页认证布局。请用实际页面截图检查效果，尤其留意深色主题、长文案、窄屏换行和浏览器缩放。

## 从哪里开始

以下路径相对仓库根目录。先运行 `git status --short` 和 `git diff -- static/css/key-vault.css static/js/key-vault-ui.js static/js/translations_data.js templates/base.html templates/components/key_vault_dialog.html templates/pages/chat.html chat/tests/js/e2ee_m5.test.js`。工作区另有项目进度文档等改动，请保留。

| 文件 | 作用 |
| --- | --- |
| [登录](../../templates/pages/login.html) · [注册](../../templates/pages/register.html) · [认证布局](../../templates/base_auth.html) · [认证样式](../../static/css/auth.css) | 对照扫码页的 `.auth-tabs`、`.login-qr-frame` 和注册页的 `.auth-field`、`.auth-input-wrap`、`.auth-submit`。查看 `--auth-*` 变量与深色覆盖。 |
| [聊天页](../../templates/pages/chat.html) · [隐私与密钥入口](../../templates/components/privacy_keys.html) · [待同步提示](../../templates/components/key_sync_notice.html) | 已解锁账号通过 `[data-open-key-vault]` 打开管理页。新设备从 `[data-key-restore]` 进入同步。聊天页约第 341 行引入弹窗和脚本。 |
| [弹窗模板](../../templates/components/key_vault_dialog.html) | 一个原生 dialog 承载 13 个视图。管理区约第 72 行，配对第 97 行，PIN 第 142 行，公共页脚第 215 行。 |
| [弹窗样式](../../static/css/key-vault.css) | 主要改动位置。该文件还包含聊天中的待同步提示、占位消息及扫码样式。模板先载入此文件，再载入 auth.css。注意同等选择器优先级下的覆盖顺序，新增规则限定在对应组件内。 |
| [界面控制器](../../static/js/key-vault-ui.js) | `view()` 切换标题、可见区域与关闭权限。`updateCompatStatus()` 填同步摘要和旧版缺口。`manage()` 动态生成设备行、图标、当前设备标识及管理按钮。`pinSettings()` 控制表单。调整设备行必须同步看这里。 |
| [文案](../../static/js/translations_data.js) · [公共模板](../../templates/base.html) | 搜索 `vaultTranslations`。保留英文、简中、繁中、日文及格式占位符。发布前按实际改动更新组件模板、聊天页、公共模板中的静态资源版本参数。 |
| [密钥客户端](../../static/js/key-vault.js) · [扫码控制](../../static/js/binding-qr.js) | 理解状态来源和摄像头生命周期即可。此次聚焦表现层，沿用原协议、存储、授权和异步流程。 |

## 重排 DOM 时的行为约束

- 保留 `#key-vault-dialog`、`#key-vault-title`、`#key-vault-status`、可访问名称和实时反馈。视图按 `data-vault-view` 建索引，当前页写在 `dialog.dataset.screen`。确保 `hidden` 始终生效，切换后焦点可见。关闭权限随状态变化，备份确认等场景不能强行显示关闭按钮。
- 视图清单为初始化与恢复 `online / setup / backup / retry / unlock`，管理与绑定 `manage / pair / pair-error / pin`，设备处理与重置 `revoke / tier2 / root-warning / root`。配对页内部还有提供端、接收端、数字输入、相机取景等状态。
- 保留 `data-vault-action`、`data-bind-*`、`data-vault-*`、表单字段名、提交类型和校验。脚本通过 `FormData` 取值，绑定控件多用首个匹配节点。避免为桌面和手机复制两套同名节点。管理表单的提交按钮负责连接新设备，其他按钮应显式指定类型。
- 目前 `forms.pair.querySelectorAll('b')` 取六个码位，真实输入是 `[data-vault-code]`。配对区添加粗体文字可用 `strong`。若重构码位，同时收窄查询并复测粘贴、退格和前导零。保留二维码 canvas、相机 video、扫码切换和 `pair-cancel`。轮询期间仍要能取消。检查通用按钮样式有没有扩大右上角关闭按钮的点击区域。
- 页脚的 `a[data-key-vault-logout]` 分别处理切换账号和退出，脚本还会查询 `footer a, footer button`。清除本地密钥、撤销设备、重置根密钥各有独立语义。保留原有确认、禁用和返回路径。
- 设备名称继续用 `textContent` 渲染。带图标的按钮把 `data-i18n` 放到文字子节点，避免翻译刷新覆盖图标。截图、日志和演示数据不要包含真实恢复密钥、PIN、绑定码或会话信息。

## 本地验证与交付

在仓库根目录运行以下 PowerShell 命令。需要项目虚拟环境、Node 依赖和 Python Playwright 的 Chromium。此机上次使用了临时 Playwright 依赖目录，其他环境请使用各自已安装的依赖。

```powershell
$env:DJANGO_DEBUG = 'True'
$pw = Join-Path $env:TEMP 'ichat-sync-playwright'
if (Test-Path $pw) { $env:PYTHONPATH = "$pw;$PWD;$env:PYTHONPATH" }
.\.venv\Scripts\python.exe manage.py check
npm.cmd run test:e2ee
.\.venv\Scripts\python.exe scripts/online_sync_smoke.py
.\.venv\Scripts\python.exe scripts/online_sync_smoke.py --scan-races
git diff --check
```

[设备管理测试](../../chat/tests/js/e2ee_m5.test.js) 的 `selectPhone()` 直接断言子节点层级。重排时可改用稳定的语义选择器，保留设备数、当前设备、存储模式、活跃状态及选中正确设备的断言。[浏览器脚本](../../scripts/online_sync_smoke.py) 创建临时 SQLite 和测试账号，可在管理页提交前暂停或截图。默认流程覆盖跨端口扫码登录、手动绑定、轮换和历史消息，`--scan-races` 覆盖并发取消、相机切换及中断恢复。

上一轮本地记录为 Django 检查通过、Node 288 项通过，两组浏览器流程通过。最后微调样式和文案后复跑了 Node 与布局检查。手机截图来自 Chromium 模拟视口，手机切后台再返回的实体摄像头表现仍未验收。

交付时提供桌面浅色与手机深色截图，至少包含管理页、展开高级选项、PIN 和绑定页。补查 320px 窄屏、长设备名、无旧密钥缺口、存在旧密钥缺口、错误提示和操作中状态。列出实际运行结果及未验证项。此次交接只涉及前端优化，未安排生产部署。

## 验收与交付记录（2026-12-14）

- **改动范围**：`templates/components/key_vault_dialog.html`、`templates/components/privacy_keys.html`、`static/css/key-vault.css`、`static/css/chat.css`、`static/js/key-vault-ui.js`、`static/js/translations_data.js`、`templates/base.html`、`templates/pages/chat.html`（静态资源版本已更新）。
- **视觉与交互验收**：
  - 推翻居中盾牌与扁平链接布局，改为固定头部 + 独立滚动主体（`#key-vault-body`）+ 固定页脚结构，全面采用 `--auth-*` 浅/深色变量体系。
  - 设备管理页采用双段同步状态卡（当前版本已同步 + 独立琥珀色旧密钥缺口提示），当前设备行使用主题色高亮区分同名设备。
  - 高级选项拆分为常用操作卡片与独立红色「危险操作」区；PIN 表单接入 `.auth-field` / `.auth-input-wrap` 与密码显隐切换；设备吊销页拆分为一级/二级卡片；配对页统一使用 `.auth-tabs` 与 `.login-qr-frame`。
  - 同步重构弹窗相邻的侧边栏「管理加密密钥」与「安全状态」页面（`privacy_keys.html` + `chat.css`），统一图标徽章、等宽指纹卡片、主按钮与折叠操作列表。
  - 已完成桌面浅色（1280×800）、手机深色（390×844）及 320px 窄屏长设备名截图核对（320px 视口 `scrollWidth === clientWidth === 294`，无横向溢出）。
- **回归测试结果**：
  - `manage.py check`：通过（0 issues）
  - `npm.cmd run test:e2ee`：288 / 288 项通过（含 `e2ee_m5.test.js` 21/21）
  - `scripts/online_sync_smoke.py`：通过
  - `scripts/online_sync_smoke.py --scan-races`：通过
  - `git diff --check`：通过
- **未验证项**：真机移动浏览器切后台再返回的实体摄像头生命周期（手机截图基于 Chromium 模拟视口）。
