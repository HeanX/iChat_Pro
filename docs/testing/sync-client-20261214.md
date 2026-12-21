# 消息同步与客户端验证记录

> 历史记录 · 保留当次环境和统计。后续结果见[跨端实测与加密解析](ichat-progress-20261215.md)和[真机验收](android-real-device-20261215.md)。

2026-12-14，在主分支 `262d356` 基础上的本地工作区执行。包含正在进行的密钥界面改版。测试使用临时数据库、模拟账号和浏览器上下文。未发布到生产，也未操作真实聊天数据。

## 功能核对

| 模块 | 实际验证 | 尚缺证据 |
| --- | --- | --- |
| 登录注册 | Django 邮件测试后端验证注册、验证码消费、单次重置链接。Chromium 验证跨端口扫码授权 | 真实外部邮箱投递与收件 |
| 联系人与群组 | 联系人、入群、成员权限与禁言接口。PostgreSQL 验证并发踢出与入群、成员移除与附件授权 | 多台实体设备同时变更群成员 |
| 私聊与群聊 | 两类会话均验证撤回增量、个人删除可见性和游标。私聊浏览器验证截断发送后刷新，接收方只显示一条，断线期间的撤回在重连及再次刷新后生效 | 进程强杀、长时间休眠、多人真机弱网 |
| 多设备密钥 | Chromium 覆盖扫码、六位码、取消、相机中断、断线重试。模拟视频轨道测试切后台释放与恢复、取消后不重启 | 真机相机、实际原生存储 |
| 历史恢复 | 三设备离线轮换后可读旧消息和新消息，备份恢复及无旧凭据重置流程通过 | 未备份且所有设备都已丢失的旧密钥无法由同步补回 |
| 文件 | 服务端附件、转发和桌面文件桥测试，Android 桥模拟分块保存、取消、空文件 | 真机文档提供程序、手机与 Windows 互传 |
| 隐私 | 首读计时不重置、群消息仅对对应接收人过期、静音与通知开关有回归 | 多端计时与离线长时间恢复 |

## 本次改动与边界

- 发布前先运行 `python manage.py migrate` 应用 `chat.0025_sync_message_mutations`，再更新服务、客户端与静态文件。新事件不回填上线前的变更。旧客户端需要刷新。成员变化事件仍未加入此增量流。
- `sync` 的 `message` 条目保留原结构。`recalled` 和 `deleted` 使用 `mutation`，含会话和消息 ID。撤回还带发送人和时间。个人删除只向操作账号投影，空页依然要按 `has_more` 翻页。游标按标签页保存。
- 仅已完成加密并进入待发箱的文本消息参与自动重发。按账号和本次登录会话隔离，保留原消息 ID，收到确认或明确拒绝后移除。每轮最多尝试 5 次，持久化记录冷却 60 秒后可在下一次重发时继续，24 小时后不再重试，下次初始化清理过期项。浏览器拒绝持久存储时只保留内存副本。文件上传、退出后换登录会话、加密前断网不在此保证内。
- Android 接入系统另存对话框和通知点击，正在运行的客户端收到实时消息时按静音与开关决定是否显示通用通知。网络切换时尝试重连。应用被系统挂起或杀死后不能依赖 WebSocket，尚未配置远程推送服务及服务端投递。原生桥需新版 APK 和新版网页配套。
- Windows 竖屏用例原先断言旧纯色。现按移动端样式校验卡片色、渐变两端和模糊半径，保留原有布局和交互检查。本地通过不代表 GitHub Actions 已通过。

## 复跑与结果

| 命令或环境 | 结果 |
| --- | --- |
| `python manage.py test accounts chat.tests --noinput` | 临时 SQLite 运行 638 项，630 通过，8 跳过。最终全套使用仅测试环境的快速密码哈希器 |
| 临时 PostgreSQL，内存通道 | 52 项通过，包含上述 8 项。与 SQLite 有重叠，不能累加 |
| `python manage.py test chat.tests.test_sync_api chat.tests.test_http_ws_integration chat.tests.test_group_realtime chat.tests.test_private_realtime --noinput` | 109 项通过 |
| `npm run test:e2ee` | Node 测试运行器 292 项通过，前置私聊、群聊、连接和桌面配置脚本通过 |
| `python scripts/online_sync_smoke.py` | 默认、单独加 `--offline-mutations`、`--scan-races`、`--interrupt-sync` 四种运行均通过 |
| `npm --prefix desktop run test:layout`、`test:branding`、`test:installer` | 布局 54/54，品牌打包通过，NSIS 宏 24/24。未卸载已装客户端 |
| `npm --prefix mobile run test:mobile` | 35 项通过 |
| 在 `mobile/android` 运行 `gradlew.bat --offline :app:testDebugUnitTest :app:assembleDebug` | JVM 13 项通过，含 1 项模板测试，Debug APK 构建成功。ADB 无连接设备 |

PostgreSQL 专项使用临时空实例，将测试进程的 `DATABASE_URL` 指向该实例，运行如下命令。

```text
python manage.py test accounts.test_e2ee_vault.VaultCommitBoundaryTests chat.tests.test_e2ee_v3_messaging.V3WebSocketTests chat.tests.test_messaging_service.ConcurrentSameIdTests chat.tests.test_t32_review.ConcurrentConflictAcrossConversationsTests chat.tests.test_sync_api --noinput
```

## 独立复审后的补测

2026-12-14 同一工作区。以下结果补充前一轮记录。

| 场景 | 核对结果 |
| --- | --- |
| 私聊、群聊解密中收到撤回或个人删除 | 迟到的解密结果不再显示原文。另测历史请求、附件发送回执晚到 |
| 同步先于发送回执 | 浏览器延迟真实回执，补同步后释放回执，只保留一条消息 |
| 侧栏显示已撤回或删除的内容 | 清除命中的预览，保留更新消息的预览 |
| 同毫秒多条待发消息 | 恢复时按保存的入队顺序重发 |
| 另一个标签页已确认或明确拒绝 | 旧标签页重连跳过已移除的待发记录。未验证两页同时写入的所有时序 |
| 非当前会话离线期间被撤回 | 浏览器重连后刷新侧栏，当前会话保持不变 |
| Android 文件选择超时 | 模拟迟到的选择结果，验证客户端请求释放文件句柄 |

- 末次运行 npm run test:e2ee 通过 298/298，移动端脚本通过 35/35。浏览器布局通过 54/54。
- scripts/online_sync_smoke.py 默认流程及 --interrupt-sync、--scan-races、--offline-mutations 分别通过。最后调整历史与回执共用的消息处理逻辑后，重跑了 --offline-mutations 和上述两套 npm 单测。
- Android JVM 测试与 Debug 构建成功，Gradle 复用了已有结果。ADB 未连接设备，未做真机和 Windows 安装版互通验收。

## 第二轮复审后的五项修复与复验

2026-12-14 在本地工作区补测。所有测试均使用隔离数据。

| 复现场景 | 验证结果 |
| --- | --- |
| 发送标签页重发后关闭，未收到确认 | 另一页沿用同一消息编号和累计尝试次数。已删除或被替换的信封不重发 |
| 核对指纹后恢复的消息被撤回或个人删除 | 侧栏跟踪恢复消息的编号并清空匹配预览 |
| 历史加载早于发送确认 | 旧版私聊、群聊历史补齐发送者的客户端消息编号。浏览器私聊在延迟确认前后均只保留一条正式消息 |
| 私聊和群聊旧消息晚到 | 正文按时间插入，侧栏保留最新消息 |
| 旧会话列表晚到 | 保留请求期间更新的预览，同时接受新元数据。另测列表解密失败及实时解密跨越列表替换 |

- npm run test:e2ee 通过，Node 测试运行器统计 304/304。独立运行的连接、待发箱等前置脚本也通过。
- python manage.py test chat.tests.test_sync_api chat.tests.test_e2ee_v3_messaging --noinput 在临时 PostgreSQL 上通过 53/53，包含 SQLite 跳过的两项行锁验证。
- python scripts/online_sync_smoke.py 默认流程与 --offline-mutations 均通过。后者新增历史请求早于确认的回归断言。初次浏览器回归发现旧版历史响应缺少客户端消息编号，补齐后复跑通过。
- 单独使用同一 Chromium 上下文内的三个标签页验证关闭、接管和确认后的重发抑制。使用真实 localStorage 和模拟发送回调，未覆盖并发写入的全部时序。
- 本轮未部署，未验证 Windows 安装版与 Android 真机互通。

## 提交前复审的六项修复

2026-12-14 本地工作区。以下记录补充前面的测试，保留原有各轮结果。

| 原复现场景 | 回归结果 |
| --- | --- |
| 缺少历史密钥时，后续消息和撤回、删除事件被阻塞 | 保留持久化游标，继续处理本页及后续页面。到达页数上限时用内存位置续读。密钥恢复后可越过原失败位置 |
| 其他标签页先于待发消息打开 | 重连时重新加载同一登录会话的待发记录，原标签页关闭后仍能接手 |
| 多个标签页同时重连 | Chromium 中五个预先打开的标签页同时申请 Web Lock，模拟发送回调仅执行一次。重试预算耗尽后保留记录并冷却 60 秒，仍遵循原有 24 小时保存期限 |
| 收到确认后又收到失败回调 | 已确认的记录不会被重新写入，后续重发数为零 |
| 发送回执未到时历史消息已被撤回 | 本地 Django 和 Chromium 验证正文、侧栏均清除原文，释放回执后仍只有一行 |
| 已读计时先于解密完成 | 私聊、群聊模拟计时验证过期内容不会重新进入正文、预览或通知 |

- npm run test:e2ee 通过，Node 测试运行器统计 307/307，独立执行的待发箱、同步分页等前置脚本也通过。
- python scripts/online_sync_smoke.py 默认流程和 --offline-mutations 通过。多标签页专项使用同源 Chromium 真实存储与锁、模拟发送回调。其余离线发送与撤回流程连接本地测试服务。
- 未验证缺少 Web Locks 的 WebView 的并发互斥，也未进行 Windows 安装版与 Android 真机联合测试。浏览器不支持锁时仍使用共享重试时间和服务器同编号去重。
- --interrupt-sync 通过。配对请求挂起 14 秒后自动重试，连续三次网络错误后恢复。

## 独立复审与推送前复验

2026-12-14，代码提交 `02228c7`。两位独立评审分别复查了消息同步和客户端。初次复审发现的问题已修复并通过复审。

- 实时推送已带撤回标记时，私聊和群聊跳过解密、预览和通知。历史、预览、实时和补取路径在解密后核对绝对截止时间，后台计时器延迟不会导致过期正文显示。
- 旧标签页迟到的拒绝仅清理同一密文包。重新加密后沿用消息编号的替换包可以继续重发。
- Android 通知设置使用系统授权结果。浏览器前进后退缓存恢复与可见性事件重叠时，扫码只重启一次。相关用例采用模拟权限和视频轨道。

| 复验范围 | 结果 |
| --- | --- |
| 从 Git 导出的干净目录 | npm run test:e2ee 的 Node 测试 310/310，Django 检查、迁移检查和 Chromium --offline-mutations 通过 |
| Chromium 工作区 | 默认流程、--scan-races、--offline-mutations 通过 |
| Django 应用 | accounts、chat.tests、ichat_pro 在 SQLite 上运行 653 项，645 项通过，8 项跳过。分组复跑使用仅限测试的快速密码哈希器 |
| 临时 PostgreSQL | 同步与 V3 消息 53 项、保险箱事务和并发写入 15 项通过，包含上述 8 项。与应用测试有重叠 |
| 运维和覆盖率工具 | deploy.tests 192/192，CI 三个脚本测试模块 85/85。Windows 分组复跑显式指定 Git Bash 并清除浏览器专用 PYTHONPATH |
| 客户端 | 桌面布局 54/54，品牌检查通过，NSIS 24/24，移动端配置 35/35，Android JVM 13 项含模板测试，Debug APK 构建通过 |

首次全量运行的失败集中在运维测试。分组复跑结果单独列出，未将其作为同一次全量运行的结果。未做生产部署、真机通知与安装版互通验收。
