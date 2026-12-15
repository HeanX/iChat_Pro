# iChat Pro 当前实现与交付状态

**2026-12-15 阶段结论**　Windows 打包程序与 Android 16 真机在隔离环境完成跨账号私聊、群聊和双向附件传输，4 个附件解密后均与原件一致。手机先退到后台再强停后，重启可读旧会话，并只显示一条离线测试消息。

[汇报与下载](course-delivery/2026-12-15/README.md) · [图文报告](testing/ichat-progress-20261215.md) · [测试索引](testing/README.md) · [任务台账](phase4/tasks.md) · [需求矩阵](phase4/traceability-matrix.md)

**演示前需注意**　另一次直接强停后回到了登录页，重复传图时也出现过桌面发送按钮等待超时。两项均需复现。正式安装版连接生产服务的跨账号收发尚未验收。

## 组件完成度

线上版本、打包程序、模拟器和真机的证据分别记录。下表按使用场景汇总。

“已上线”表示生产包含实现。“专项通过”只覆盖列出的环境和用例。“待验收”保留未验证的交付条件。下表不按主观权重计算产品总分。

| 组件 | 可核实的进展 | 仍缺什么 |
| --- | --- | --- |
| 账号与登录 | 登录、注册、重置页已上线。扫码登录、跨端口确认和独立退出通过 Chromium 测试 | 隔离账号的注册与重置邮件已送达 Gmail，生产完整流程待验 |
| 联系人与群组 | 实体手机和 Windows 在两人测试群互发消息。后端已覆盖退群、移除和重进后的文件可见性 | 三端同步成员变更与历史文件权限复测 |
| 私聊、群聊与弱网 | 跨账号私聊和群聊双向通过。支持补取撤回、个人删除及同一登录会话的加密文本待发箱恢复 | 直接强停后的登录态、长时间离线和切网重连 |
| 加密文件与转发 | 双向图片、文本文件共 4 个，SHA-256 一致。浏览器上传、下载中断后分别只补 2 个缺块 | 复查重复传图超时，验证手机文件选择、保存和原生端续传 |
| 密钥保险箱与设备 | 设备身份、列表、撤销、扫码自动同步、六位码或二维码绑定、备份恢复已实现。新版密钥管理 13 视图 UI 已完成重设计（浅/深色、320px 适配）并通过 Node 288 项与 Chromium 浏览器专项 | 已失去全部旧密钥的历史不能保证恢复。真机已验证强停后解锁。Keystore 完整生命周期、设备撤销、实体摄像头和旧端兼容待验收 |
| 隐私与历史搜索 | 浏览器验证群邀请权限刷新后保留、两种范围跨页搜索和跳转。手机搜索命中目标消息 | 不同版本客户端的计时与离线一致性、生产端复验 |
| AI Assistant | 已有配置、状态、对话接口，历史模拟配置见[交接文档](项目交接文档.md) | 本轮未调用真实上游模型，无法据此确认线上模型可用性 |
| Windows | 打包程序已与 Chromium 和 Android 测试包互通。CI 用合成旧版本验证升级保留数据 | 正式安装版联调、系统通知与另存对话框、签名和更新 |
| Android | 原应用验证覆盖升级、账号切换和同账号配对。独立 Debug 包验证跨账号收发、搜索及后台强停后补收 | 真机扫码与后台恢复、系统推送、文件保存和 Keystore 生命周期 |
| 云端与发布 | 双 HTTPS 入口可用，服务运行中，部署包含审批记录与发布后冒烟 | 测试环境隔离、告警实际送达、跨实例恢复和正式审批流程仍待证据 |
| 测试与 CI | #348 合并前 12 项通过。加密专项复测 88 项通过，与此前 Node 套件有重叠 | 长稳、当前覆盖率和正式设备组合仍需记录 |

## 版本与可复核证据

[PR #348](https://github.com/HeanX/iChat_Pro/pull/348) 于 12 月 15 日 12:39（北京时间）发布 `360a992`，包括隐私、历史搜索和附件续传。443 与 8443 的存活、就绪、登录检查均返回 200，各抽查 7 个静态文件一致。后续真机联调使用本地临时数据库，未向生产联系人发送消息。

Android 专项从 `d2617d1` 依次发布 `a390733`、`2315174`、`90347e6`。三次发布冒烟均通过。密钥修复回归中，JavaScript 377 项通过，Django 62 项通过、6 项跳过。详见[密钥同步专项](phase4/android-key-sync-qa-20261215.md)。

### 同日较早的发布与 CI 记录

| 核对对象 | 2026-12-15 结果 |
| --- | --- |
| 发布 | [cb3e0d4](https://github.com/HeanX/iChat_Pro/commit/cb3e0d43b41d475dd720fdce538d49386ec8b784) 与生产检出、发布记录一致，服务 active。443 与 8443 的 ready 均为 200 |
| 代码差异 | [a36ba94 与生产的差异](https://github.com/HeanX/iChat_Pro/compare/cb3e0d4...a36ba94) 仅涉及 8 个测试和文档文件。后续 52a7547 另含桌面密文校验修复、CI 和监控配置，未重新部署 |
| CI | [生产提交](https://github.com/HeanX/iChat_Pro/actions/runs/49345421227)与[主分支验收提交](https://github.com/HeanX/iChat_Pro/actions/runs/49351845309)的 JavaScript、Windows Installer、Django、PostgreSQL/Redis 集成检查均通过 |
| 合并要求 | [main 严格必需检查](https://github.com/HeanX/iChat_Pro/rules/29534580)已启用，包含 javascript、test、integration、windows-installer、quality |
| 演示 | 临时数据库、两个 Chromium 客户端完成双向图文附件收发、解密校验与消息详情核验。演示账号不写入生产 |
| 测试包 | Windows x64 NSIS 未签名，Android Debug APK 通过 v2 验签。指纹及复测范围见[本版记录](testing/stage-20261215.md) |

### 复核入口

- 账号与密钥路径见[账号路由](../accounts/urls.py)、[设备模型](../accounts/models.py)、[配对服务](../accounts/e2ee_views.py)和[绑定界面](../static/js/key-vault-ui.js)。浏览器专项入口为 [online_sync_smoke.py](../scripts/online_sync_smoke.py)。
- 消息路径见[统一写入服务](../chat/services/messaging.py)、[补取游标](../chat/services/sync.py)和[事件模型](../chat/models.py)。桌面文件操作见[原生文件桥](../desktop/file-io.js)。
- Android 的[扫码登录与返回键](../mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java)和[密钥存储桥](../mobile/android/app/src/main/java/com/ichat/pro/VmkKeystoreBridge.java)需要分别验证。[绑定扫码](../static/js/binding-qr.js)使用网页摄像头，原生扫码登录成功不能替代该项验收。
- [CI 定义](../.github/workflows/django.yml)与[发布脚本](../deploy/deploy.sh)属于两条验证路径。本轮以隔离 SQLite 配置执行 `manage.py check` 和 `makemigrations --check --dry-run`，系统检查通过，未发现待生成迁移。

### 本版专项与历史测试

早期发布基线的 Node 测试 372/372、演示脚本单测 57/57、侧栏布局 54/54 通过。浏览器专项覆盖多设备密钥轮换、历史解密、离线撤回、断网重载、扫码取消及超时恢复。各套件存在交叉覆盖，不合计为独立场景总数。

12 月 14 日的 477 项为旧基线专项。另见 [M6 记录](phase4/e2ee-v3-acceptance-evidence.md)和[历史覆盖率](quality/coverage-report.md)。当前覆盖率和长稳结果仍需单独收集。

## 剩余工作

[GitHub 开放列表](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue%20is%3Aopen)在 12 月 15 日任务台账快照中共 32 项，均属于 Phase4。按[开发优先级](phase4/tasks.md#开发优先级)统计，**P0 有 5 项、P1 有 16 项、P2 有 11 项、P3 暂无**。当时已关闭 #151、#171、#172、#187、#173 和 #175。

### 最优先的 5 项

[当前 P0 列表](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue+is%3Aopen+label%3AP0)包含尚待验证的核心能力，不能据此认定已有 5 个严重故障。

| 核心能力 | 验收目标 |
| --- | --- |
| Android 基本可用 | [#152](https://github.com/HeanX/iChat_Pro/issues/152) 切后台返回后账号、草稿和消息状态正确，[#153](https://github.com/HeanX/iChat_Pro/issues/153) 切网自动恢复 |
| 设备密钥保护 | [#156](https://github.com/HeanX/iChat_Pro/issues/156) 验证 Android Keystore 生命周期，[#166](https://github.com/HeanX/iChat_Pro/issues/166) 验证 Windows 与 Android 的存储和日志边界 |
| 跨端加密互通 | [#164](https://github.com/HeanX/iChat_Pro/issues/164) Windows 与 Android 双向聊天 |

### 全部开放任务

下表按推进方式分组，每个编号只计一次。

| 推进条件 | 数量 | 任务与完成条件 |
| --- | ---: | --- |
| 可直接推进的 Windows 和浏览器回归 | 2 | #184 补齐真实通知与文件原生交互。#196 将失败截图、日志或跟踪文件纳入自动化流程 |
| Android 单端 | 9 | #150、#152–#156 验证布局、返回后台、切网、通知、文件和 Keystore。#157 研究应用完全退出后的云推送。#185 覆盖两种设备配置，#197 建立 Android UI 自动化 |
| 多端互通 | 2 | #164 正式安装版与手机的线上私聊，#186 群聊、附件与成员权限一致性。隔离联调结果见[图文报告](testing/ichat-progress-20261215.md) |
| 加密与数据保护 | 4 | #165 补齐 Android 和设备密钥威胁模型，#166 验收平台密钥存储，#188 核对代表性环境的数据库、接口和日志，#198 汇总安全测试与缺陷处理 |
| 工程与发布 | 4 | #139 验证监控告警送达。#174 补齐依赖及敏感信息发布门禁。#176 验证独立测试环境，#177 演练发布审批、回滚与恢复 |
| 测试设计和系统验证 | 7 | #190–#193 完善测试计划、黑盒和白盒用例、覆盖率报告。#199–#201 完成性能长稳、弱网故障和兼容性矩阵 |
| 汇报与最终交付 | 4 | #180、#181 归档原课程 P0 证据及实验材料，#203 完成可复算的测试总结，#205 留存 AI 建议的人工复核记录 |

### 建议验收顺序

先分开复现直接强停和先退后台再强停，记录是否回到登录页、消息能否解密及重复条数。随后连续多轮发送图片，区分按钮等待、上传和确认三个阶段。

1. **完成 Windows 原生验收。** 在隔离的 Windows 用户下运行安装向导，核对通知中心投递、点击定位、另存为和默认程序打开。
2. **完成跨端实测。** 用正式 Windows 安装版和可追溯的 Android 包，记录设备、系统、包哈希与服务版本。双向发送文字和文件，断网后补取，切后台后扫码并取消，轮换后读历史，再撤销一台设备验证。特别检查相机轨道仍为 live 但画面冻结的场景。
3. **补齐交付证据。** 复核真实邮件链路、告警送达、独立环境恢复、当前覆盖率和长稳结果。按需求回填，满足验收条件后再关闭对应 Issue。

## Phase4 原始任务

2026-12-15 按 GitHub #128–#205 和工作包映射统计，含本轮六项。**46/78 已关闭（59.0%）**，工程 38/54，测试 8/24。按原任务优先级，P0 关闭 34/53，P1 关闭 10/22，P2 关闭 2/3。该比例衡量任务关闭进度。需求矩阵另有 114 条 NEW-*，其中 71 条 P0，不能套用任务分母。

| 工作包 | 已关闭 / 总数 | 下一项证据 |
| --- | --- | --- |
| WP00 基线与统筹 | 5/5 | 本组原卡已关闭 |
| WP01 云端配置与运维 | 9/10 | 告警送达 |
| WP02 消息可靠性 | 6/7 | Windows 与 Android 跨端互通 |
| WP03 Windows | 8/8 | 原卡完成，完整安装与恢复专项见 #184 |
| WP04 Android | 2/9 | 设备矩阵与原生验收 |
| WP05 安全与设备 | 4/6 | 补齐威胁模型和原生存储验收 |
| WP06 测试与缺陷 | 5/20 | 缺失的专项、性能与长稳结果 |
| WP07 CI 与发布 | 5/8 | 安全门禁、独立测试环境与发布演练 |
| WP08 证据与材料 | 2/5 | 跨端证据和最终报告 |

逐项见 [78 项任务](phase4/tasks.md)、[114 条追踪矩阵](phase4/traceability-matrix.md)。[10 月审计](phase4/completion-audit-20261007.md)仅供历史对照。

## 实现边界与历史验收摘录

以下保留原有消息服务及 Windows 专题说明。旧安装版验收不能替代本次复测。

### 消息可靠性

`chat/services/messaging.py` 是 HTTP/WS 文本、文件、转发的事务写入路径。身份、会话权限及请求一致性先于合法重放；群聊重放不受之后的成员版本变化阻挡。两处 create 使用嵌套 atomic savepoint，IntegrityError 恢复在健康事务执行。created 分支才写附件密钥、计未读、广播和生成持久事件。

`Conversation.sync_sequence` 与 `ConversationEvent` 在同一事务、会话行锁内分配序号。迁移 `0021_conversation_sync_sequence_conversationevent` 已上线。sync 按序号推进，游标绑定用户和会话，TTL 7 天；走完释放快照，下次增量取新事件。读取复用历史可见性，包括清空、个人删除、自动删除、拉黑和群 pre-join 边界。

前端共享连接模块负责退避、心跳、ACK 和加密文本待发箱；实时与补取共享应用队列和会话内去重。游标只在整页成功应用后保存；空 items 仍按 has_more 翻页；过期游标重置一次。时间线按 `(created_at, id)`，晚 ACK 使用服务端时间及稳定行身份。完整契约见 [protocol.md](phase4/protocol.md)。

从旧版本升级需执行迁移 `chat.0025`。个人删除仅对操作账号补取，历史事件不回填。成员变更尚未纳入。离线加密需要已缓存且符合信任规则的公钥，首次无缓存时不能建立新的离线加密收件关系。

### Windows 与安全存储

安装版默认加载云地址，不启动本地 Django；dev 显式启用。托盘隐藏/恢复同一窗口，不重载页面；X 与菜单退出真退出，单实例锁先于网络和启动服务。品牌名称、版本 1.0.0、图标与 AUMID `pro.ichat.desktop` 对齐，未配置商业数字签名。

卸载默认“否”保留数据，交互“是”删除当前用户 `%APPDATA%\ichat-pro-desktop`，静默路径保留数据。登记按安装所有权匹配清理；真实是/否路径已验收，隔离回归不触碰正式数据。

长期私钥是 IndexedDB 不可导出 CryptoKey；桌面待导出 JWK、聊天草稿和 AI 历史通过 safeStorage/Windows DPAPI 加密。新写入在桥不可用时不回退明文。旧明文迁移失败会保留原记录，未解密成功的密文也保留，因此不能承诺所有旧数据已经加密。Web 的 pending JWK 在 sessionStorage，草稿/AI 历史仍可明文存 localStorage。

main IPC：encrypt 上限 2,097,152 UTF-8 字节；decrypt 输入含 enc 前缀最多 2,900,000 字符，解码密文最多 2,162,688 字节（2 MiB + 64 KiB）。当前 sender frame 判断接受应用 Origin 或 file URL；它不是任意第三方页面的通用加解密接口。可信同源脚本仍能使用 CryptoKey/桥，OS 加密不消除 XSS 或云端脚本被替换的风险。
