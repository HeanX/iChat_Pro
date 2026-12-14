# iChat Pro 当前实现与交付状态

2026-12-14 · 本地功能基线与生产版本 `2ab2f0c` · [任务台账](phase4/tasks.md) · [需求矩阵](phase4/traceability-matrix.md) · [同步操作和复测](phase4/online-key-sync.md)

**Web 核心聊天和多设备密钥同步已上线，可开展多端试用。当前仍不具备全平台验收结论。** 最明确的失败是桌面布局回归，最大的验收空白是 Android 真机和 Windows 安装版互通。本次主分支同步纳入生产版本的 13 个提交。正在改版的密钥管理界面另行交付。

## 组件完成度

“已上线”表示生产包含实现。“专项通过”只覆盖列出的环境和用例。“待验收”保留未验证的交付条件。下表不按主观权重计算产品总分。

| 组件 | 可核实的进展 | 仍缺什么 |
| --- | --- | --- |
| 账号与登录 | 登录、注册、重置页已上线。扫码登录、跨端口确认和独立退出通过 Chromium 测试 | 真实邮箱收码、注册和重置链接的本版端到端记录 |
| 联系人与群组 | 联系人、屏蔽、建群、邀请审批和成员管理有实现。群聊收发及成员权限有后端用例 | 三端成员变化后的一致性、退出重进和文件可见性复验 |
| 私聊、群聊与弱网 | 事务写入、ACK、同 ID 重试、增量补取已有实现。多标签页和三设备离线轮换回归通过 | 补取只记录新增消息。重启后未确认消息、撤回及删除后的跨端一致性仍有限制 |
| 加密文件与转发 | 消息服务和桌面文件桥已实现，有文件密钥与文件 I/O 用例 | Windows 安装版拖放、另存、取消及 Android 文件互传 |
| 密钥保险箱与设备 | 设备身份、列表、撤销、扫码自动同步、六位码或二维码绑定、备份恢复已实现。浏览器专项通过 | 已失去全部旧密钥的历史不能保证恢复。真机密钥存储、设备撤销与旧端兼容需联合验收 |
| 设置与隐私 | `2db601d` 更新密钥与安全设置以及个人已读计时。隐私和屏蔽接口见 [chat/urls.py](../chat/urls.py) | 不同用户计时、离线重连及旧客户端仍需单独验收 |
| AI Assistant | 已有配置、状态、对话接口，历史模拟配置见[交接文档](项目交接文档.md) | 本轮未调用真实上游模型，无法据此确认线上模型可用性 |
| Windows | Electron 云端壳、安装、品牌、托盘、断线恢复和敏感存储有历史验收。当前布局测试失败 | 先确定深色面板规范并修复断言或实现，再复验通知定位和文件集成 |
| Android | Capacitor 8 工程、竖屏界面、原生扫码登录、返回键和 Keystore 桥已接入。配置 35 项、JVM 12 项通过 | Debug APK 不代表发布包通过。需真机覆盖权限、相机、旋转与后台恢复、网络切换、通知、文件和存储 |
| 云端与发布 | 双 HTTPS 入口可用，服务运行中，部署包含审批记录与发布后冒烟 | 测试环境隔离、告警实际送达、跨实例恢复和正式审批流程仍待证据 |
| 测试与 CI | 本版有后端、JS、移动端和浏览器专项。同步前主分支 CI 四个作业中三个通过 | 当前生产提交未在远端 main 跑完 CI。需更新覆盖率、弱网与长稳证据 |

## 版本与可复核证据

| 核对对象 | 2026-12-14 结果 |
| --- | --- |
| 本地与生产 | 本地代码与服务器检出均为 `2ab2f0c3e3fb551e54a483c95e02a743d7060d40`，服务为 `active`。此前发布后登录、会话、会话列表和个人资料冒烟通过 |
| 公网只读检查 | [443](https://chat.20060810.xyz/login/) 和 [8443](https://chat.20060810.xyz:8443/login/) 的 live、ready、登录、注册和密码重置页均为 200。验证码接口 GET 返回 405，本轮没有发送邮件 |
| GitHub main 同步前 | [88fcca5](https://github.com/HeanX/iChat_Pro/commit/88fcca5714ab02ff1aeeecdb80cd44c3d010e5ea) 到生产有 13 个提交，含配对、双入口、隐私与恢复改动。按 `git rev-list --count 88fcca5..2ab2f0c` 复算 |
| 同步后 CI | [c91a7ec](https://github.com/HeanX/iChat_Pro/actions/runs/49295261695) 的 Windows 作业仍在 Chromium 通知与侧栏布局检查失败 |
| 同步前 CI | [49246912436](https://github.com/HeanX/iChat_Pro/actions/runs/49246912436) 的 test、integration、javascript 成功。windows-installer 在 Chromium 布局步骤失败，后续品牌与 NSIS 步骤未执行 |
| 本版桌面复跑 | `npm --prefix desktop run test:layout` 退出码 1。[test-sidebar-layout.cjs 第 206 行](../desktop/scripts/test-sidebar-layout.cjs#L206) 的竖屏深色右侧面板预期 `rgb(16, 18, 20)`，实际 `rgb(23, 33, 43)`。与远端失败断言一致，尚未判定应改设计实现还是测试预期 |

### 复核入口

- 账号与密钥路径见[账号路由](../accounts/urls.py)、[设备模型](../accounts/models.py)、[配对服务](../accounts/e2ee_views.py)和[绑定界面](../static/js/key-vault-ui.js)。浏览器专项入口为 [online_sync_smoke.py](../scripts/online_sync_smoke.py)。
- 消息路径见[统一写入服务](../chat/services/messaging.py)、[补取游标](../chat/services/sync.py)和[事件模型](../chat/models.py)。桌面文件操作见[原生文件桥](../desktop/file-io.js)。
- Android 的[扫码登录与返回键](../mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java)和[密钥存储桥](../mobile/android/app/src/main/java/com/ichat/pro/VmkKeystoreBridge.java)需要分别验证。[绑定扫码](../static/js/binding-qr.js)使用网页摄像头，原生扫码登录成功不能替代该项验收。
- [CI 定义](../.github/workflows/django.yml)与[发布脚本](../deploy/deploy.sh)属于两条验证路径。本轮以隔离 SQLite 配置执行 `manage.py check` 和 `makemigrations --check --dry-run`，系统检查通过，未发现待生成迁移。

### 本版专项与历史测试

发布前共核对 **477 项**，由 288 项 Node 测试、142 项 PostgreSQL 后端专项、35 项移动端配置和 12 项 Android JVM 测试组成。浏览器流程另计。这个合计不包含桌面布局测试，也没有覆盖全部 Django 测试。

- **后端**覆盖保险箱、扫码登录、消息协议、加密消息、同步 API、消息服务与实时收发。使用临时 PostgreSQL 和内存通道。线上依赖与配置见 [部署手册](../deploy/runbook.md)。
- **浏览器**在 SQLite 和 PostgreSQL 隔离环境验证取消、扫码与手输切换、相机中断、提供端刷新、接受响应丢失及新码重试。另有注册响应丢失后再断网、双标签页、群聊及历史解密回归。相机使用真实二维码和合成视频流。
- **历史基准**见 [12 月 M6 记录](phase4/e2ee-v3-acceptance-evidence.md)和 [10 月覆盖率报告](quality/coverage-report.md)。其代码、环境和统计分母均与本版专项不同。当前版完整 PostgreSQL + Redis 回归与覆盖率仍需重跑。

### 本机产物指纹

以下 SHA-256 来自本次磁盘核对，未重新构建，不能由文件名推断与生产提交对应。

| 路径 | SHA-256 |
| --- | --- |
| `desktop/dist/iChat-Pro-Setup-1.0.0.exe` | `ac468df305bd43c73179555671b3aaf80fca06773427f64a42e14a2ad299d5f9` |
| `mobile/android/app/build/outputs/apk/debug/app-debug.apk` | `8931cd8bebd45f0898ee6860e2ec20419fdf632fecd0bad8b5e3550bf8eb1b3b` |

## 建议验收顺序

1. **恢复可复现发布。** 确认右侧面板颜色规范，复跑布局、品牌、安装及完整 CI。保留同一 SHA 的结果，新提交的结果见 [main 工作流](https://github.com/HeanX/iChat_Pro/actions/workflows/django.yml?query=branch%3Amain)。
2. **完成跨端实测。** 用正式 Windows 安装版和可追溯的 Android 包，记录设备、系统、包哈希与服务版本。双向发送文字和文件，断网后补取，切后台后扫码并取消，轮换后读历史，再撤销一台设备验证。特别检查相机轨道仍为 live 但画面冻结的场景。
3. **补齐交付证据。** 复核真实邮件链路、告警送达、独立环境恢复、当前覆盖率和长稳结果。按需求回填，满足验收条件后再关闭对应 Issue。

## Phase4 原始任务

2026-12-14 逐号查询 GitHub #128–#205 并与工作包映射交叉统计。**38/78 已关闭（48.7%）**，工程 31/54，测试 7/24。按原任务优先级，P0 关闭 29/53，P1 关闭 7/22，P2 关闭 2/3。该比例衡量任务关闭进度。需求矩阵另有 114 条 NEW-*，其中 71 条 P0，不能套用任务分母。

| 工作包 | 已关闭 / 总数 | 下一项证据 |
| --- | --- | --- |
| WP00 基线与统筹 | 5/5 | 本组原卡已关闭 |
| WP01 云端配置与运维 | 9/10 | 告警送达 |
| WP02 消息可靠性 | 6/7 | Windows 与 Android 跨端互通 |
| WP03 Windows | 6/8 | 通知和文件原生复验 |
| WP04 Android | 1/9 | 安装、设备矩阵与原生验收 |
| WP05 安全与设备 | 4/6 | 补齐威胁模型和原生存储验收 |
| WP06 测试与缺陷 | 4/20 | 缺失的专项、性能与长稳结果 |
| WP07 CI 与发布 | 1/8 | 同版 CI 与交付演练 |
| WP08 证据与材料 | 2/5 | 跨端证据和最终报告 |

逐项见 [78 项任务](phase4/tasks.md)、[114 条追踪矩阵](phase4/traceability-matrix.md)。[10 月审计](phase4/completion-audit-20261007.md)仅供历史对照。

## 实现边界与历史验收摘录

以下保留原有消息服务及 Windows 专题说明。旧安装版验收不能替代本次复测。

### 消息可靠性

`chat/services/messaging.py` 是 HTTP/WS 文本、文件、转发的事务写入路径。身份、会话权限及请求一致性先于合法重放；群聊重放不受之后的成员版本变化阻挡。两处 create 使用嵌套 atomic savepoint，IntegrityError 恢复在健康事务执行。created 分支才写附件密钥、计未读、广播和生成持久事件。

`Conversation.sync_sequence` 与 `ConversationEvent` 在同一事务、会话行锁内分配序号。迁移 `0021_conversation_sync_sequence_conversationevent` 已上线。sync 按序号推进，游标绑定用户和会话，TTL 7 天；走完释放快照，下次增量取新事件。读取复用历史可见性，包括清空、个人删除、自动删除、拉黑和群 pre-join 边界。

前端共享连接模块负责退避、心跳、ACK 和内存待发箱；实时与补取共享应用队列和会话内去重。游标只在整页成功应用后保存；空 items 仍按 has_more 翻页；过期游标重置一次。时间线按 `(created_at, id)`，晚 ACK 使用服务端时间及稳定行身份。完整契约见 [protocol.md](phase4/protocol.md)。

**限制**：事件仅覆盖部署后的新增消息；撤回/删除/成员变更事件属于后续工作。待发箱不持久化，页面重载/进程重启会丢未确认项。离线加密需要已缓存且符合信任规则的公钥；首次无缓存时不能离线建立新的加密收件关系。

### Windows 与安全存储

安装版默认加载云地址，不启动本地 Django；dev 显式启用。托盘隐藏/恢复同一窗口，不重载页面；X 与菜单退出真退出，单实例锁先于网络和启动服务。品牌名称、版本 1.0.0、图标与 AUMID `pro.ichat.desktop` 对齐，未配置商业数字签名。

卸载默认“否”保留数据，交互“是”删除当前用户 `%APPDATA%\ichat-pro-desktop`，静默路径保留数据。登记按安装所有权匹配清理；真实是/否路径已验收，隔离回归不触碰正式数据。

长期私钥是 IndexedDB 不可导出 CryptoKey；桌面待导出 JWK、聊天草稿和 AI 历史通过 safeStorage/Windows DPAPI 加密。新写入在桥不可用时不回退明文。旧明文迁移失败会保留原记录，未解密成功的密文也保留，因此不能承诺所有旧数据已经加密。Web 的 pending JWK 在 sessionStorage，草稿/AI 历史仍可明文存 localStorage。

main IPC：encrypt 上限 2,097,152 UTF-8 字节；decrypt 输入含 enc 前缀最多 2,900,000 字符，解码密文最多 2,162,688 字节（2 MiB + 64 KiB）。当前 sender frame 判断接受应用 Origin 或 file URL；它不是任意第三方页面的通用加解密接口。可信同源脚本仍能使用 CryptoKey/桥，OS 加密不消除 XSS 或云端脚本被替换的风险。
