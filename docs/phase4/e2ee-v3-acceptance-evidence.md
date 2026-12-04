# E2EE v3 M6 终验记录

验收日期为 2026-12-04。M6 自动化门禁通过。基线为 iChat Pro 工作树，HEAD `ad8c6b2`，含该工作树上的 M0–M5 与本次 M6 改动。唯一规范采用 [v12 冻结版](e2ee-key-management-plan.md)，向量采用 [e2ee-key-vault-vectors.json](e2ee-key-vault-vectors.json)。

| 输入 | SHA-256 |
| --- | --- |
| v12 规范 | `d7fc64630137979d32dc4cb094b010cbbeaf27e458b45bd1ee6f8cdfb9977b07` |
| 向量 JSON | `ec6baa4b232b60eb62c4f04b5a66aa3e85a41ed3b1ce951945e5a5a5141fb54c` |

## 门禁与环境

PostgreSQL 18.6 与 Redis 8.12.0 使用 M1 缓存的 Windows 二进制。每轮使用仅监听 `127.0.0.1` 的独立端口、临时目录和随机口令。应用启用 PostgreSQL、Redis channel layer 和 Redis cache。Django 从迁移创建 `test_postgres`。SQLite 对照轮清除 `DATABASE_URL` 和 `REDIS_URL`，使用默认 SQLite 与内存 channel layer。

| 验证 | 实际结果 |
| --- | --- |
| PostgreSQL 18.6 + Redis 8.12.0，M6 专项 | 39 项，0 失败，0 跳过，27.644 秒，退出码 0 |
| PostgreSQL + Redis，`accounts chat` 全量 | 600 项，0 失败，0 跳过，294.360 秒，退出码 0 |
| 默认 SQLite，`accounts chat` 全量 | 600 项中 595 项通过，0 失败，5 项因缺少 PostgreSQL 行锁语义跳过，214.358 秒，退出码 0 |
| Node.js 24.14.1，`npm run test:e2ee` | 4 个独立入口全部通过，TAP 247 项通过，0 失败，0 跳过 |
| 默认开关 | `E2EE_V3_SEND_ENABLED=False`，`E2EE_V3_MANDATORY_SETUP=False` |
| 迁移漂移 | `No changes detected` |
| Django 项目配置补测 | `manage.py test ichat_pro -v 1` 13 项通过 |

在仓库根目录运行。下列变量指向当轮隔离实例，用户名和口令由 `initdb --auth=scram-sha-256 --pwfile` 与 Redis `requirepass` 设置。

```powershell
$env:DATABASE_URL = $postgresUri
$env:REDIS_URL = $redisUri
.\.venv\Scripts\python.exe manage.py test accounts.test_e2ee_vault chat.tests.test_e2ee_v3_messaging -v 2
.\.venv\Scripts\python.exe manage.py test accounts chat -v 1

Remove-Item Env:DATABASE_URL,Env:REDIS_URL -ErrorAction SilentlyContinue
.\.venv\Scripts\python.exe manage.py test accounts chat -v 1
.\.venv\Scripts\python.exe manage.py makemigrations --check --dry-run
npm.cmd run test:e2ee
npm.cmd --prefix mobile run test:mobile
```

Windows 沙箱下 `pg_ctl start` 无法创建受限令牌（错误 87）。实际以 `postgres.exe -D <pgdata> -h 127.0.0.1 -p <port>` 直接启动同一二进制。Redis 从临时配置启动，禁用 RDB/AOF。结束时查询 `pg_database` 确认 Django 已删除测试库，执行 `SHUTDOWN NOSAVE` 和 `pg_ctl -D <pgdata> -m fast -w stop`，等待两个进程退出后删除隔离目录。

本机执行回执位于 `%TEMP%` 下的 `ichat-m6-pg-release-tests.log`、`ichat-m6-pg-release-services.log`、`ichat-m6-sqlite-release-tests.log` 与 `ichat-m6-node-final-tests.log`。最终 PostgreSQL／Redis 回执为 `Remaining Django test databases: []`、两个服务退出码均为 0、`Temporary service directory removed: True`。

在本机复跑可使用本次保留的临时启动脚本，Django 测试命令仍由脚本按上述参数执行。浏览器入口使用本机缓存的 Playwright Chromium。

```powershell
$env:ICHAT_M6_LOG = Join-Path $env:TEMP 'ichat-m6-pg-release-tests.log'
.\.venv\Scripts\python.exe (Join-Path $env:TEMP 'ichat-m6-services.py') test accounts chat -v 1

$env:ICHAT_M6_LOG = Join-Path $env:TEMP 'ichat-m6-browser-receipt.log'
.\.venv\Scripts\python.exe (Join-Path $env:TEMP 'ichat-m6-services.py') browser
```

## 跨端字节向量和双向签名

Python 的 `VaultProtocolTests.test_frozen_python_vectors` 与 Node 的 `e2ee_vault_vectors.test.js`、`key_vault_m3.test.js`、`e2ee_m4.test.js` 读取同一份 JSON。验证了 32 个零字节、`0x80 00…00 → G000…`、尾补拒绝、凭据派生、P1363、SAS 承诺、ECDH、所有 HKDF 输出、双向 MAC、六位数字、完整 64 项 Emoji 表及四个索引、交付 AAD 与 AES-GCM、正文承诺/签名/AAD/MEK info，以及附件元数据摘要和 file-key info。

额外执行了实时签名互验。Python 以测试 P-256 密钥在向量的规范字节上签出 64 字节签名，Node WebCrypto 验签并用独立测试密钥签回，Python 生产验签器接受签回值并拒绝篡改载荷。向量 JSON 的冻结字节保持原样。

## §5 M6 十项强制回归

表中的 Django 测试均包含在上述 PostgreSQL／Redis 专项命令与全量命令中。Node 测试使用真实 WebCrypto 复验客户端密码学与本地状态。

| 项 | Django 测试入口 | 断言与结果 |
| --- | --- | --- |
| ① 兼容公钥/Vault 同步 | [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_compat_upload_idempotency_and_rotation_are_atomic`、`test_compat_public_key_and_encrypted_vault_become_visible_together` | PASS。旧上传换钥返回精确 409，幂等重放返回 200。换钥事务尚未写 Vault 时，独立 PostgreSQL 连接只能见旧公钥与旧版本。提交后两处一起变更，两设备打开返回的 Vault 后恢复同一新公钥对应的私钥。 |
| ② 正文、附件及转发签名 | [chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py) `test_v3_forward_pair_and_signed_reference`、`test_attachment_preserves_each_issuers_file_key_context` | PASS。原件、同会话及跨会话转发的历史投影可按正文承诺验签。篡改回复引用返回 400，单独校验引用结构正确而签名不匹配的情况。 |
| ③ VMK 包裹矩阵 | [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_pin_disable_rotates_secrets_and_wrap_eligibility_ack_and_logout`、`test_memory_mode_requires_fresh_proof_and_rejects_other_sessions`、`test_pairing_registration_cancel_and_attached_confirm` | PASS。持久在线和注册 ACK 丢失后的 PoP 重绑都可领取连续代次包裹。适配当前设备的签名 ACK 即时删除包裹，错误代次、过期与他设备会话均受限。普通退出后及 `memory_only` 重新绑定为锁定态，同设备同会话的有效证明完成 `confirm-unlock`。 |
| ④ Tier 3 提交即失效 | [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_tier_three_commit_revokes_http_and_legacy_ws_without_broadcast` | PASS。暂扣提交后的吊销广播，旧 HTTP、v3/旧 WS 入站、经真实 Redis 送达的旧 WS 敏感出站、已完成的旧配对取密、旧注册令牌和旧确认令牌均立即被拒。 |
| ⑤ R-02 丢 ACK 后重放 | [chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py) `test_committed_group_send_replays_when_original_socket_loses_ack`、`test_group_v2_r02_muted_and_stale_sender_key` | PASS。等收件设备收到 Redis 投影后丢弃发件 WS ACK。实际轮换兼容钥，再切流、禁言及停发后仍回原消息 ID，保持单条消息/单条事件。停用公钥发送新消息返回 `409 sender_key_changed`。 |
| ⑥ 入站后远程注销 | [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_session_terminated_between_ws_admission_and_message_write` | PASS。经 WS 入站后、服务写入前调用真实会话终止接口。写事务拒绝旧会话，消息表无写入。同一未吊销设备重新登录并通过 PoP 绑定。 |
| ⑦ attach 404 后原请求提交 | [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_attach_404_precedes_inflight_pair_registration_commit`、`test_pair_cancel_and_registration_are_mutually_exclusive_under_row_lock` | PASS。独立连接把原注册请求停在用户行锁前，首次 attach 返回 404 后才放行提交。最终状态为 consumed，重绑返回原设备，两把公钥均匹配。`key_vault_m3.test.js` 验证持久及内存模式恢复分支保留双私钥。 |
| ⑧ 换根后历史验签 | [chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py) `test_tier_three_publishes_independent_history_boundaries_and_certificates` | PASS。验证旧根、SSK、设备各自的两个历史 ID 边界及历史正文签名。用新会话提交旧根的新签名返回 409。`e2ee_m4.test.js` 验证仅预先固定的历史根可用于历史解密，并拒绝超过边界的消息。 |
| ⑨ 附件完整性 | [chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py) `test_attachment_preserves_each_issuers_file_key_context` | PASS。PostgreSQL 存取的原始/转发包裹保留各自签发者、设备、成员版本与文件摘要。Chromium 实际上传三片、同会话与跨会话转发、解密原件及转发件，再注入缺片、乱序和密文截断，均报 `file_integrity_failed`。Node 补验偏移和错误认证元数据。 |
| ⑩ 停发与关闭 PIN | [chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py) `test_paused_switch_targets_signature_and_protocol_are_new_message_checks`、[accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py) `test_pin_disable_rotates_secrets_and_wrap_eligibility_ack_and_logout` | PASS。强制会话停发时 v2/v3 新写均返回 503，原重放可用。关闭 PIN 时检查 VMK、RootWrapKey、BackupKey 代次和槽位；错误包裹触发整体回滚。`key_vault_m3.test.js` 对轮换的实际客户端密钥材料补验。 |

## 三端证据

| 端 | 已执行与边界 |
| --- | --- |
| Web | Playwright 1.57.0、Chromium Headless 143、4 个独立浏览器上下文和 2 个本地测试账号，连接隔离 Daphne、PostgreSQL、Redis。已验证真实登录、两组六步 SAS、双向 v3 发送及每次三个在线设备的 WebSocket 投影和解密，原附件和两种转发、切号、普通退出及凭据重解锁、Tier 1/2 吊销、Tier 3 密码确认与页面重载，以及换根后通过已固定历史根验签解密。 |
| Electron | Electron 39.8.10 本机 `safeStorage` 真实加解密探针通过。Node 配置、生产主进程 IPC 与 renderer 测试覆盖 `persistent` 和 `memory_only`、非法 frame 拒绝、后者无 VMK 封存和重启后的凭据解锁。已覆盖自动化单测，实体机手工核验清单已附。 |
| Android | 本机 SDK API 36、JDK 23.0.1 用 `javac --release 21` 重新编译 `MainActivity.java`、`VmkKeystoreBridge.java` 及同包源码，两个目标类均生成。JUnit 4.13.2 `OriginPolicyTest` 10 项通过。移动配置 Node 测试 35 项通过。向已运行的本机 ADB 服务查询设备清单，返回 0 台设备。已覆盖自动化单测/编译验证，实体机手工核验清单已附。 |

浏览器验证仅在隔离数据库中将两个夹具账号标记为 `v3_enforced`。已固定的测试账号根和故障注入均局限于测试会话。Web 联调使用产品前端的 Vault、加解密、附件上传和转发入口，夹具脚本调用这些入口并驱动撤销、转发和换根对话框。

Web 验证回执记录在 `%TEMP%\ichat-m6-browser-receipt.log`。全部六段场景通过后关停浏览器。隔离 Daphne 的退出等待超时，由启动器终止该独立测试进程。已复查 Daphne、PostgreSQL、Redis、Chromium 和 Electron 临时进程及数据目录均已清理。本机原有 ADB 服务保留。

Android 编译输入使用 SDK `android.jar`、项目生成的 `R.jar`、Capacitor Android 类、Gradle 缓存的 AndroidX/WebKit API 与 JUnit 依赖。实际编译命令为 `javac -encoding UTF-8 --release 21 -classpath <上述本地依赖> -d <临时输出> <同包 Java 源码与 OriginPolicyTest.java>`，随后执行 `java -cp <临时输出和本地依赖> org.junit.runner.JUnitCore com.ichat.pro.OriginPolicyTest`。Gradle 原生库的缓存锁受到 Windows 沙箱权限限制，独立编译/JUnit 使用本地已缓存依赖在获批的权限范围内完成，未生成或安装 APK。

Android 桥接代码核验覆盖 `MainActivity` 注册 WebMessage 桥、配置源与主 frame 检查、按源和账号分隔的 AndroidKeyStore 别名，以及 AES-GCM 的 AAD 和密文长度校验。生产 Web renderer 侧的桥接选择和封存往返由 `key_vault_m3.test.js` 的替身桥测试覆盖。

### 实体机手工核验清单

- Electron 已安装包在支持 `safeStorage` 的系统账户启动，确认 `persistent`，退出进程重开后仍可解 Vault。验普通退出后需要凭据，切号后可 PoP 重绑，公共电脑清除仅影响选定账号。
- Electron 在真实不可用 `safeStorage` 的配置启动，确认 `memory_only`，冷启动后无可解 VMK、本地不持久化 VMK。完成 SAS 或凭据后确认重新绑定，检查掉线后的消息补同步。
- Android 安装目标构建后核对 WebView 仅为配置源的主 frame 暴露桥。配对后杀进程冷启，验证 Keystore 封装可恢复，其他账号与不同 source origin 无法解封。验证普通退出、切号、公共电脑清除、锁屏后恢复和 Tier 3 旧设备掉线。

## 发现与修复

1. **空闲 WebSocket 断线。** 四个 Chromium 会话在真实 Redis 上触发 `Timeout reading from 127.0.0.1`。`redis-py 8.1.0` 的默认读取超时与 `channels-redis 4.3.0` 的 `BZPOPMIN` 服务端等待均为 5 秒。为 channel layer 配置 10 秒读取超时，新增 `V3WebSocketTests.test_idle_socket_survives_channel_layer_blocking_read`，在真实 Redis 上空闲 6 秒后仍收到原连接的 pong。
2. **证据缺口。** 补齐 Python 生产编解码器的原像、双向签名与 SAS 交付验证。新增真实独立连接测试固定兼容换钥和 attach/注册的先后关系，并补真实 WS 丢 ACK、旧 v3 WS 吊销、旧根写入拒绝及附件引用签名断言。


## v12 独立审查修复复验（2026-12-04）

本轮基于 `ad8c6b2` 的 M0–M6 工作区。v12 规范和冻结向量的 SHA-256 与上表一致。

| 审查项 | 修复与自动化断言 |
| --- | --- |
| P0-1 | 踢人、退群和拉黑移除先锁定同一 `Conversation`，再提交成员状态和版本，提交后广播。PostgreSQL 专项用独立连接及 `pg_blocking_pids` 证明发送确实等在成员变更事务上。旧版本拒绝写入，当前版本的陈旧收件人集合也被拒绝。重发后只入库活跃成员的包裹，已移除成员查询新附件返回 `403 file_forbidden`。 |
| P0-2 | HTTP / WS 撤回和 WS 私聊 / 群聊回执共享 `Conversation → User` 行锁下的会话复核。远程注销及 Tier 3 发生在入口放行与写入之间时，旧会话被拒绝。消息及回执状态保持原值，业务广播未触发。 |
| P0-3 | 撤销通知包含账号、设备 ID 和旧 Session 摘要。旧标签页隔离其内存和连接，IndexedDB 仅删除确属被撤设备的封存状态。JS 覆盖切号、Tier 3 换根和同账号新会话，校验新账号、新设备的 `vmk_sealed` 仍在，收到通知及 `4401` 都没有发出通用退出请求。 |
| P0-4 | 下载逐条验证 v3 文件包裹的签发上下文。WebCrypto 回归验证转发包裹因旧根未固定而收到 `sender_auth_failed` 后，原件包裹仍可完成下载。认证元数据、完整密文哈希、分片及偏移、逐片解密和明文总长度仍由同一下载入口校验。 |
| P1-1 | 访问矩阵分别覆盖 `never_bound` 和 `attached_locked`。兼容账号的旧客户端可走普通聊天路径，Vault 和 VMK 包裹仍要求解锁。 |
| P1-2 | 实际 Daphne 独立进程用有效会话 Cookie 握手，旧协议先完成 HTTP `101`，随后收到 WebSocket `4003` 关闭帧，未登记业务连接。 |
| P1-3 | 跨解锁、槽位变更和 Tier 2 累积错误 PIN。第 5 次和第 8 次分别锁 5 分钟和 30 分钟，第 10 次冻结，失败计数已提交，设备和 Vault 业务变更未提交。 |
| P1-4 | 省略、跳代及同代查询只返回 Vault。持久且已授权设备显式提交连续上一代才可领取。测试还覆盖非法代次、ACK 消费及普通退出后的授权。 |
| P1-5 | 发送和接收使用可信设备目录时立即记录 MSK、SSK 和设备边界。测试验证首次查询即持久化私聊 / 群聊边界，隔离本地账号，后续响应只可收紧。 |
| P1-6 | 私聊和群聊在主槽认证失败后可用 `legacy:unversioned` 解开无版本旧 AES 附件。测试真实执行 AES-GCM，覆盖轮换后的读回，显式版本和认证标签校验仍有效。 |
| P1-7 | `accounts/0020` 记录 Vault 已同步的兼容公钥版本，初始化、原子轮换及 Tier 2/3 更新该字段。测试真实提交保留旧公钥的注册、拒绝 Path B 回退及轮换后成功回退。迁移前已有记录的同步版本保留为空，轮换同步后可回退。 |
| P1-8 | 生产和预发布模板补充独立 AES-256 密钥配置，部署在迁移及重启前拒绝空白、格式错误或占位密钥。回归读取两份真实模板并调用发布校验函数。 |
| P1-9 | Android WebView 在页面脚本执行前声明宿主和 Keystore 能力。桥不可用时，新注册走 `memory_only`，已有持久设备封存时要求原生桥。JVM 覆盖支持、缺特性及注册失败，JS 断言不可用时不落盘 Web KEK 或 VMK。 |
| P2 | `e2ee_vault_vectors.test.js` 调用 Vault、交叉签名及认证加密脚本的生产函数。冻结向量保持原样，覆盖 Recovery、PIN、SAS、P1363、正文与附件字节绑定。 |

专项用例位于 [accounts/test_e2ee_vault.py](../../accounts/test_e2ee_vault.py)、[chat/tests/test_e2ee_v3_messaging.py](../../chat/tests/test_e2ee_v3_messaging.py)、[chat/tests/js](../../chat/tests/js) 和 [VmkKeystoreBridgeTest.java](../../mobile/android/app/src/test/java/com/ichat/pro/VmkKeystoreBridgeTest.java)。

### 本轮实跑结果

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| `npm run test:e2ee` | 4 个独立脚本入口均通过，Node 测试 253 项通过、0 失败、0 跳过，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | 35 项通过、0 失败、0 跳过，退出码 0 |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | 609 项通过、0 失败、0 跳过，384.197 秒，退出码 0。含真实 Daphne 握手断言 |
| PostgreSQL 18.6 + Redis 8.12.0，`accounts.test_e2ee_vault chat.tests.test_e2ee_v3_messaging -v 2` | 48 项专项通过、0 失败、0 跳过，40.443 秒，退出码 0。日志逐项列出 PostgreSQL 行锁及 Daphne 握手测试 |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 622 项中 615 项通过、0 失败、7 项环境限定跳过，279.859 秒，退出码 0 |
| Android Java 编译与 JVM 单测 | SDK API 36 和 JDK 23.0.1，`javac -source 21 -target 21` 编译同包源码，JUnit 4.13.2 执行 `OriginPolicyTest` 与 `VmkKeystoreBridgeTest` 共 12 项全通过，退出码 0 |
| 发布脚本语法 | `bash -n deploy/deploy.sh` 退出码 0 |

SQLite 跳过项依赖 PostgreSQL 行锁或需要供 Daphne 子进程访问的共享测试库，均在真实 PostgreSQL 轮次执行。Android 证据覆盖 Java 编译和 JVM 测试，实体设备验证边界见上文。

PostgreSQL 和 Redis 都使用仅监听 `127.0.0.1` 的本轮独立实例。Django 移除了 `test_postgres`，复查无剩余测试库。Daphne 测试通过标准输入停掉 reactor 并确认子进程退出。Redis 以 `SHUTDOWN NOSAVE` 退出，PostgreSQL 以 `pg_ctl -m fast -w stop` 退出，两者进程退出码均为 0。测试实例目录和 Android 临时编译目录已清理。

本轮执行输出保存在 `%TEMP%` 的 `ichat-v12-verified-pg.log`、`ichat-v12-verified-sqlite.log`、`ichat-v12-final-regressions.log`、`ichat-v12-verified-js-final.log` 和 `ichat-v12-final-mobile.log`。

## v12 第二轮独立复核修复（2026-12-04）

本轮在 `ad8c6b2` 的 M0–M6 和第一轮修复工作树上完成。v12 规范与向量 JSON 的 SHA-256 复核结果与页首一致。

| 项目 | 修复及回归证据 |
| --- | --- |
| P0-1 群邀请原子消费 | 邀请审批、拒绝、接受先锁定同一 `Conversation`，再锁邀请并复核状态。PostgreSQL 回归用三个独立连接和 `pg_blocking_pids` 核对接受、踢人和重复接受的等待顺序。重复接受返 409，只提交一次入群，踢人后保持 `REMOVED`。用旧成员版本发送、用新版本为已移除成员申请包裹均被拒绝。合法重发只给剩余成员写入包裹。 |
| P0-2 HTTP 写入时复核会话 | `/clear/`、`/read/` 和单条个人删除沿用撤回的 `Conversation → User` 锁序，复核 Django Session 与设备授权。用独立数据库连接在 HTTP 已放行、业务事务取锁前提交远程注销和 Tier 3，各覆盖三个入口。请求均返 `403 device_revoked`，清空时间、未读数、已读位置和个人删除记录保持原值。个人删除的实时通知由提交后回调发送。 |
| P0-3 后台刷新范围 | 入队时固定账号、设备、VMK 代次及 Session 摘要，成功刷新也核对服务端返回的会话范围。JS 回归使用生产队列和 Vault 客户端，在等待期间切换 Cookie 对应账号，旧刷新收到 `device_not_bound` 后停止旧标签页，只清内存，两账号的封存记录都保留。 |
| P0-4 v3 附件候选 | 在候选循环内认证加密元数据并校验分片数、分片大小和明文长度。WebCrypto 回归证明首条更新包裹验链和 HPKE 均成功、解出错误 32 字节 FileKey 时继续命中原包裹，恢复原文件内容。另验整文件密文哈希、排序、偏移、逐片标签及明文总长。 |
| P1-1 旧端兼容授权 | 已绑定且锁定的兼容账号用两个真实会话，经 WS 在私聊、群聊发送消息、投递、读回执和撤回，再经 HTTP 发送、读、撤回、个人删除及清空。Vault 读取和 VMK 包裹 ACK 均要求解锁。 |
| P1-2 历史水位信任链 | 目录观察先比对已固定 MSK，再验 SSK 交叉签名与吊销设备的证书。WebCrypto 回归替换相同版本 MSK、SSK 和设备公钥，验证首次查询和已有水位均不受污染，恢复可信目录后历史消息仍可解密。 |
| P1-3 Vault 兼容钥确认 | `accounts/0021` 新增 Vault 同步版本。正常导入、换钥及通用更新共用活跃 SSK 的签名确认，绑定账户、兼容公钥和版本、Vault 版本、VMK 代次及密文哈希。回归使用 AES-GCM Vault 密文和真正的 P-256 签名，覆盖 Path B 正常导入后回退、旧迁移记录缺 Vault 版本时拒绝、重放旧签名拒绝、无证明覆盖后拒绝回退。既有记录的 Vault 同步版本由 `0021` 留空，需用当前版本确认后才可回退。 |
| P1-4 最早的 AES 附件 | 文件详情返回原始关联消息的发件钥代次。私聊、群聊均用精确代次结合接收方主槽或 `legacy:unversioned`，原消息缺版本时才枚举发件钥历史。回归实际让收发双方换钥，分别验证原代次命中、缺代次回退及篡改认证标签拒绝。 |
| P1-5 Android 持久登记 | 第一轮的 Android 缺桥时 `memory_only` 登记行为已替换。原生能力不可用时，Web 渲染器给出明确提示，阻止初始化登记、凭证登记和新设备 SAS。JS 回归确认未产生待登记密钥、未请求设备注册，恢复桥后登记为 `persistent` 且走原生封存。JVM 检查原生桥支持、WebView 不支持及监听器登记失败时的能力标记。 |

Android 实体设备验收时，可用不支持 WebMessageListener 的 WebView 或禁用测试构建的原生监听器，分别尝试初始化、凭证和 SAS 登记。页面应提示升级 Android System WebView，设备列表应无新增记录。恢复原生桥后，复测持久登记及冷启动解封。第二轮自动化证据覆盖 Java 编译、JVM 和 Web 渲染器，实体设备留待手工验收。

### 第二轮实跑结果

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | **613 项通过、0 失败、0 跳过**，274.210 秒，退出码 0（含真实 Daphne `101 → 4003` 与本轮全部并发/事务回归；`Remaining Django test databases: []`，Redis/PG 退出码均为 0，临时目录已清理） |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 626 项中 **618 项通过、0 失败、8 项环境限定跳过**，206.391 秒，退出码 0 |
| `npm run test:e2ee` | 4 个独立入口全部通过，Node 测试 **258 项通过、0 失败、0 跳过**，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | **35 项通过、0 失败、0 跳过**，退出码 0 |
| Android Java 编译与 JVM 单测 | SDK API 36 + JDK 23.0.1 编译通过，`OriginPolicyTest` 与 `VmkKeystoreBridgeTest` 共 **12 项全通过**，退出码 0 |
| `git diff --check` 与 `bash -n deploy/deploy.sh` | 退出码均为 0；v12 规范与向量 JSON 的 SHA-256 均保持原值未变 |

## 第三轮（Codex 终审）修复与实跑结果

本轮在 `ad8c6b2` 的 M0–M6 和前两轮修复工作区完成。

| 项目 | 修复及回归证据 |
| --- | --- |
| P0-1 群邀请会话复核 | 接受、审批和拒绝均按 `Conversation → User → GroupInvitation` 取锁，在读取邀请供写入前复核 Django Session 和设备授权。六个子场景分别在三个入口通过 HTTP 中间件后用独立连接提交远程注销或 Tier 3，均返回 `403 device_revoked`，邀请、成员和 `membership_version` 保持原值。 |
| P0-2 撤回与回执成员复核 | HTTP 与 WS 的消息变更在 `Conversation → User` 锁内复核活跃成员资格。回归通过实际踢人和退群入口变更成员状态，随后在原 WS 上尝试撤回和更新历史回执，均被拒绝。消息、回执、未读状态保持原值，对端无广播。 |
| P0-3 兼容换钥证明 | 换钥使用活跃 SSK 验证绑定账号、新兼容公钥和版本、Vault 版本、VMK 代次及密文哈希的 `compat_key_sync`。缺证明、错误 SSK、错误公钥或篡改密文均返回 `400 invalid_payload`，旧活动公钥与 Vault 保持原值，无换钥回调。合法签名提交后两个兼容同步版本均更新。 |
| P1-1 撤回终态 | 对已撤回私聊消息或群收件记录的迟到 `delivered`、`read` 直接忽略。双端 WS 回归验证终态和未读位置保持原值，没有回执推送。 |
| P1-2 后台刷新重试 | 网络错误及 5xx 保留当前解锁状态和解密上下文。JS 回归复测刷新成功，并覆盖 VMK 包裹 ACK 及后续公钥历史请求失败后的恢复。明确会话失效、设备授权拒绝或响应会话范围变化时隔离当前标签页。 |
| P1-3 标签页范围登出 | 登出 POST 携带页面绑定的账号及 Django Session 摘要，服务端匹配后才注销。回归覆盖同账号新 Session 和另一账号的新 Cookie 均收到 `409 session_mismatch` 且会话继续有效。旧标签页清理自身内存并转登录。传统无范围 GET 和 POST 登出继续通过原测试。 |
| P1-4 跨会话转发 | 在同一事务内按主键升序锁定源与目标会话，再校验源活跃成员和原消息在历史中的可见性。双向转发回归在首次会话锁前用独立连接提交源群踢人或源私聊个人删除，断言锁序及目标无写入。既有 v3 签名转发回归继续通过。 |
| P1-5 提交后消息推送 | HTTP、WS、转发和附件发送在创建分支注册 `transaction.on_commit`。HTTP 回归覆盖事务内无推送、回滚无推送、提交后实时推送和幂等重放无重复。WS 回归让 ACK 发送直接抛错，另一个真实 WS 仍收到消息，重放返回原消息 ID。 |

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | 619 项通过，0 失败，0 跳过，299.555 秒，退出码 0 |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 632 项中 624 项通过，0 失败，8 项真实服务或 PostgreSQL 行锁限定用例跳过，205.515 秒，退出码 0 |
| `npm run test:e2ee` | 命令全链通过，Node 测试 261 项通过，0 失败，0 跳过，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | 35 项通过，0 失败，0 跳过，退出码 0 |
| `git diff --check` | 退出码 0 |

真实服务复用 `%TEMP%\ichat-m6-services.py` 启动隔离实例。测试结束后查询无残留 Django 测试库，Redis 和 PostgreSQL 正常停止且退出码均为 0，隔离目录已删除。SQLite 使用默认内存测试库并完成销毁。

v12 规范与向量 JSON 的实际 SHA-256 均与页首冻结值一致。Django 实测 `E2EE_V3_SEND_ENABLED=False`、`E2EE_V3_MANDATORY_SETUP=False`。

## 第四轮复核修复与实跑结果

本轮在 `ad8c6b2` 的 M0–M6 和前三轮修复工作区完成。

| 项目 | 修复及回归证据 |
| --- | --- |
| P0 群写入口会话复核 | 发邀请、踢人、解散、退群、群信息、管理员升降、转让、公告、群禁言以及拉黑引发的群移除在 `Conversation → User` 锁序内复用 `check_locked_actor()`。旧版群表单增员、退群也使用同一锁序。建群 API 与旧版建群表单在创建前锁操作者并复核。涉及新用户外键的写入一起按主键锁定相关用户。回归在 17 个写路径的首个业务行锁前用独立连接提交远程注销，均返 `403 device_revoked`，邀请、成员、群状态、版本、公告和拉黑记录保持原值。 |
| P1-1 Vault 后台刷新退避 | 一个 `vault.updated` 在网络异常或 5xx 后最多追加三次重试，间隔 500、1000、2000 毫秒。原范围内同步成功后继续重试可见消息的解密。会话范围变化、切号、断线或隔离会取消定时器。WebCrypto 回归用实际加密的新 Vault 验证两类暂时故障均可自动恢复，并验证重试上限和取消后已派发的回调无法发请求。 |
| P1-2 范围登出响应 | 匹配时在 User 锁内结束设备会话并删除 Django Session，响应不设置 Session Cookie。不匹配返 `409 session_mismatch` 且不设置 Session Cookie。回归覆盖新 Cookie 先到、旧成功回包晚到、旧 Cookie 已失效后加载登录页，在 `SESSION_SAVE_EVERY_REQUEST=True` 时也能保护替换会话。另验证普通范围登出要求设备重新解锁并删除未消费 VMK 包裹。 |
| P1-3 兼容转发 ID 边界 | 锁会话或查原消息之前校验两个兼容转发引用均为有符号 64 位范围内的正整数，兼容十进制整数字符串。两个字段分别超界及其他非法引用都返 `400 invalid_payload`。 |

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | 622 项通过，0 失败，0 跳过，381.861 秒，退出码 0 |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 635 项中 627 项通过，0 失败，8 项环境限定跳过，295.181 秒，退出码 0 |
| `npm run test:e2ee` | 命令全链通过，Node 测试 262 项通过，0 失败，0 跳过，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | 35 项通过，0 失败，0 跳过，退出码 0 |
| `git diff --check` | 退出码 0 |

复用 `%TEMP%\ichat-m6-services.py` 启动独立实例。实跑结束后 PostgreSQL 确认无残留 Django 测试库，两个服务正常停止且退出码均为 0，隔离目录已删除。SQLite 使用 `file:memorydb_default?mode=memory&cache=shared` 并完成测试库销毁。

冻结规范和向量 JSON 的 SHA-256 均与本轮开工实测值及页首冻结值一致。Django 实测两个灰度开关均为 `False`。

## 第五轮收口修复与实跑结果

本轮在 `ad8c6b2` 的 M0–M6 和前四轮修复工作区完成。

| 项目 | 修复及回归证据 |
| --- | --- |
| P0 旧版群表单 | 旧表单增员在 `Conversation → User` 锁内复核操作者，并与现代邀请共用入群隐私及双向拉黑校验，保留旧表单的联系人限制。合法新增或重新激活成员在同事务推进 `membership_version`，旧表单退群写入 `LEFT` 并推进版本。回归覆盖 `nobody`、双向拉黑、加人回滚、成功入群、退群、重新入群和重复提交，通过真实 WS 验证只在提交后收到对应成员版本。 |
| P1-1 WS 重连恢复 Vault 刷新 | 断线暂停定时器并保留待刷新任务及原会话范围。重连后收到关联的有效设备绑定确认才恢复刷新。WebCrypto 回归覆盖网络异常和 503 后断线、过期绑定响应及同会话重连，确认只补发一次请求并安装新版加密 Vault。账号、Session 或设备变化、切号和撤销均不能恢复旧任务。 |
| P1-2 撤销 API 响应的 Cookie | JSON API 的 `403 device_revoked` 仅删除请求携带的旧 Session 行，并跳过 Session Cookie 的删除和重发。并发回归暂停已通过中间件的旧 Vault GET，完成旧会话登出和新账号登录后再放行，验证旧响应和后续旧 API 的拒绝回包均无 Session Cookie，新账号后续请求仍成功。另验证设备已吊销、旧 Session 行仍存在时会清除该行。 |

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | 626 项通过，0 失败，0 跳过，311.478 秒，退出码 0 |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 639 项中 631 项通过，0 失败，8 项环境限定跳过，211.330 秒，退出码 0 |
| `npm run test:e2ee` | 命令全链通过，Node 测试 262 项通过，0 失败，0 跳过，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | 35 项通过，0 失败，0 跳过，退出码 0 |
| `git diff --check` | 退出码 0 |

真实服务用 `%TEMP%\ichat-m6-services.py` 启动隔离实例。全量结束后确认无残留 Django 测试库，PostgreSQL 和 Redis 均正常停止且退出码为 0，隔离目录已删除。SQLite 使用默认内存测试库并完成销毁。

冻结规范与向量 JSON 的 SHA-256 均与本轮开工实测值及页首冻结值一致。Django 实测两个灰度开关均为 `False`。

## 第五轮复核两项回归收口与实跑结果

本轮针对第五轮只读复核发现的两项回归做了定点修正并重跑全量门禁。

| 项目 | 修复及回归证据 |
| --- | --- |
| 回归 1：目标设备已吊销与请求者会话失效区分（含挂载入口与前端启动） | 在 `chat/errors.py` 新增 `409 device_already_revoked`，`accounts/e2ee_views.py` 的 `session_device` 统一对已吊销目标设备（覆盖 `reset`、`attach-session`、`confirm-unlock`）返回 `409 device_already_revoked`；`accounts/e2ee_access.py` 的 `error_response` 与 `chat/views.py` 的 `_message_payload_error` 仅对请求者自身会话失效显式标记 `_caller_session_revoked`，`ScopedLogoutSessionMiddleware` 仅在携带该标记的 `/api/` 响应时删除请求对应的旧 Session。前端 `static/js/key-manager.js` 新增单事务 IndexedDB `clearRevokedDeviceSlots`、`static/js/key-vault.js` 的 `#findAttachment` 收到 `409 device_already_revoked` 时按匹配 `device_id` 分槽原子清理陈旧本地设备槽位（含 `pending_device` 与 `pending_registration` 独立核对，不误删并发写入的新设备）并退回 `unbound`，留在当前有效会话内进入解锁/设备登记弹窗而不跳转 `/login/`。回归 `test_revoking_already_revoked_target_keeps_caller_session_active` 与 `startup with a locally stored revoked device clears stale device slots and stays on page instead of redirecting to login` 均通过。 |
| 回归 2：Vault 刷新跨重连周期统一受限于最大尝试次数 | 在 `static/js/key-vault-ui.js` 定义 `MAX_VAULT_UPDATE_ATTEMPTS = 4`（首次请求加最多 3 次重试），在 `pending.attempt()` 入口（含 WS 重连恢复）、队列执行前及单次请求返回后统一检查剩余尝试次数并在达上限或非瞬时失败时立即取消待刷新任务。回归 `vault.updated retry cap holds across repeated disconnect/reconnect cycles while requests fail with 503` 在单次 `vault.updated` 后连续 7 轮模拟请求中 `503` 前断线并同会话重连，验证累计刷新请求严格封顶为 4 次且无残留定时器。 |

| 验证入口 | 实跑结果 |
| --- | --- |
| `manage.py makemigrations --check --dry-run` | 退出码 0，`No changes detected` |
| PostgreSQL 18.6 + Redis 8.12.0，`manage.py test accounts chat -v 1` | 627 项通过，0 失败，0 跳过，326.626 秒，退出码 0 |
| 内存 SQLite，`manage.py test accounts chat ichat_pro -v 1` | 640 项中 632 项通过，0 失败，8 项环境限定跳过，235.028 秒，退出码 0 |
| `npm run test:e2ee` | 命令全链通过，Node 测试 264 项通过，0 失败，0 跳过，退出码 0 |
| `npm.cmd --prefix mobile run test:mobile` | 35 项通过，0 失败，0 跳过，退出码 0 |
| `git diff --check` | 退出码 0 |

真实服务继续通过 `%TEMP%\ichat-m6-services.py` 启动隔离实例，跑完后确认无残留 Django 测试库，PostgreSQL 和 Redis 正常停止（退出码 0），临时目录已删除，系统无残留 `postgres` / `redis-server` 进程。冻结规范与向量 JSON 的 SHA-256 均未变化。
