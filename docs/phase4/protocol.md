# ADR-P4-02：三端协议版本与错误码规范（P4 T31 / Issue #158）

> WebSocket 外层协议沿用 P4 T31 的 1.0。本页同时记录 E2EE v3 的发布和互操作约定，密码学原像及版本边界以 [v12 冻结规范](e2ee-key-management-plan.md) 为准。客户端实测范围见 [M6 验收证据](e2ee-v3-acceptance-evidence.md)。

## 1. 协议版本协商

| 方向 | 载荷 | 约定 |
| --- | --- | --- |
| 服务端 → 客户端 | 每个事件外层 `protocol_version` | 常量 `"1.0"`（`chat.errors.PROTOCOL_VERSION`），早已存在，保持不变 |
| 客户端 → 服务端 | 请求外层 `protocol_version`（可选） | Web 端自 T31 起在 `wsClient.sendPayload` 统一注入；缺省按 `"1.0"` 处理（**1.0 兼容窗口**，正式版本 ≥2.0 时改为必填） |

- 服务端支持集合：`SUPPORTED_PROTOCOL_VERSIONS = {"1.0"}`。
- 不支持的版本：回 `error` 事件（code=`unsupported_protocol_version`）后以 **close 4003** 关闭；客户端收到 4003 不得用同一版本无限重连（Web 端已停止重连循环并置连接徽标 `unsupported`）。
- HTTP 通道暂不做版本协商（无 envelope）；T36 统一服务层时如需引入，沿用同一注册表。

## 2. 错误码注册表（单一事实来源：`chat/errors.py`）

每个码绑定：HTTP 状态、`retryable`、默认文案。**客户端按 code 分支，禁止按 message 字符串推断**。未知 code 防御性回退为 400/不可重试。

| code | HTTP | retryable | 语义 |
| --- | --- | --- | --- |
| `invalid_payload` | 400 | 否 | 载荷结构/类型/长度不合法 |
| `unsupported_algorithm` | 400 | 否 | 加密算法不符 |
| `unsupported_protocol_version` | 400 | 否 | 协议版本不受支持（WS 关闭码 4003） |
| `authentication_required` | 401 | 否 | 会话失效（WS 关闭码 4401；HTTP /api/* 由中间件直接回 401 JSON，修 R-06） |
| `receiver_not_found` | 404 | 否 | 接收者不存在或已停用，HTTP/WS 同源拒绝 |
| `invalid_file_metadata` | 400 | 否 | 密钥材料、算法、nonce/tag/版本等不合法；拒绝零写入 |
| `conversation_not_found` | 404 | 否 | 会话不存在/不可用 |
| `conversation_forbidden` | 403 | 否 | 无权在该会话发送 |
| `membership_conflict` | 409 | 否 | 成员版本变化，需刷新成员后重试 |
| `recipients_mismatch` | 409 | 否 | 接收者列表与成员不一致 |
| `group_muted` | 403 | 否 | 群禁言 |
| `group_too_large` | 400 | 否 | 超出成员上限 |
| `message_not_found` | 404 | 否 | 消息不存在/无权 |
| `already_recalled` / `recall_timeout` | 409 | 否 | 撤回状态冲突 |
| `file_not_found` / `file_forbidden` / `file_unavailable` / `file_type_mismatch` | 404/403/409/400 | 否 | 附件相关 |
| `not_implemented` | 501 | 否 | 未实现事件 |
| `storage_unavailable` | 503 | **是** | 存储层暂时不可用（原内部码 `database_busy` 更名；旧码保留注册至 1.0 兼容窗口结束） |
| `recipient_key_changed` | 409 | 否 | 收件密钥版本已过期，或附件封装和卡片的收件版本不一致 |
| `read_snapshot_stale` | 409 | 否 | 客户端已读取的历史快照落后于会话当前消息，保留未读状态 |
| `idempotency_conflict` | 409 | 否 | 同 client_message_id 携带不同内容（已实现，文本/文件/转发统一） |
| `sync_cursor_invalid` / `sync_cursor_expired` | 400/410 | 否 | 补取游标非法/过期（已注册并实现） |

WS `error` 事件 data 形状：`{code, message, retryable}`；`retryable` 自注册表输出（此前恒为 false）。HTTP 错误体形状：`{"error": code, "detail": ...}` + 上表状态码。

## 3. R-05 修复：在线状态判定

- 旧实现调用 channel layer 的非标准 `group_channels`，内存后端抛 AttributeError 被吞 → 多标签页下最后一个连接关闭即误判离线，且无法跨进程。
- 新实现：**每用户连接计数**存于 Django cache（生产 = Redis，跨 Daphne worker 共享；单进程开发/测试 = LocMem）。`connect` 原子 `add+incr`，`disconnect` 原子 `decr`；计数归零才置离线并广播 `presence.updated`（offline），首个连接才置在线并广播 online。
- 计数器不可用（cache 故障）时回退旧行为（connect 置在线 / disconnect 置离线），只降级精度不阻断连接。
- 键：`ws:connections:{user_id}`，无过期时间；连接/断开严格配对增减。
- 多连接/多进程语义由 Test T13/T14 在真实 Redis 上验证（服务器已具备）。

## 4. 客户端处置矩阵（按 code）

| 客户端收到 | 动作 |
| --- | --- |
| `unsupported_protocol_version` | 停止重连（4003），提示升级 |
| `authentication_required`（HTTP 401 或 WS 4401） | 跳转登录页（带 next），销毁本地连接状态 |
| `membership_conflict` / `recipients_mismatch` | 刷新成员列表/密钥后按原 client_message_id 重试（保留原 ID，处理冲突后重试） |
| `recipient_key_changed` | 停止重放本次已被拒绝的密文，获取活动公钥并确认新指纹后重新加密发送 |
| `idempotency_conflict` | 停止重试，提示冲突，不允许覆盖原消息（已实现） |
| `storage_unavailable`（retryable=true） | 保留待发项，按退避重试 |
| 其余 `retryable=false` | 消息标 failed，允许用户手动重试（仅未确认消息可失败，已持久化状态不回退） |

## 5. 兼容窗口与验收注记

- 服务端接受**缺省版本**的请求直至协议 2.0 引入；Web 客户端自 T31 起总是发送 `protocol_version: "1.0"`。
- `database_busy` 更名为 `storage_unavailable`：旧码保留注册，服务端代码已全部使用新码。
- T31 交付物：本 ADR、`chat/errors.py`、WS 版本门禁、API 401 中间件、R-05 计数器、Web 客户端处置逻辑、测试（`chat/tests/test_protocol.py`）。


### 已读回执

自动回执通过 `message.receipt.update` 提交 `message_only: true`，只更新已解密的单条消息。打开会话时，客户端用 `POST /api/conversations/{id}/read/` 的 `through_message_id` 标明已读取的历史快照。服务端按 JSON 对象解析请求数据，也继续支持不带数据的手动标为已读。服务端在持有会话行锁时核对当前用户可见的最新消息，快照落后时返回 409 并保留未读状态。存储暂时不可用时返回 503。

## 5.1 v2 兼容消息与附件密钥加密信封

兼容会话发送 `HPKE-Auth-P256-HKDF-SHA256-AES256GCM` 信封，使用 RFC 9180 Auth 模式及现有的 P-256 身份密钥。每个信封生成一把临时密钥，用序号 0 封装一次。`sender_ephemeral_public_key` 是 65 字节未压缩 P-256 点，`nonce` 是派生的 12 字节 nonce，`auth_tag` 保存独立的 16 字节标签。信封使用规范 Base64 编码，服务端校验临时公钥位于 P-256 曲线上。

消息的 HPKE `info` 绑定会话、收发账号、密钥版本、群成员版本（群聊）、消息类型及附件 ID（如有）。附件密钥的 `info` 绑定附件 ID、收发账号、密钥版本及包裹时的成员版本。文件分块使用原来的 AES-256-GCM。

客户端按发件人公钥版本验证持钥，并对照本地联系人指纹。已固定的联系人换新钥后，客户端需要重新确认指纹才能接受新版本的认证消息。仍持有收件私钥的设备可读取更早的认证消息，未固定的历史发件指纹会单独标明。HPKE 提供面向收件人的认证，身份可信度取决于联系人指纹验证。

已有 `AES-256-GCM` 消息可继续阅读，界面标注发件人未经消息级认证。系统消息由服务端生成，普通发送接口拒绝新写入的 `system` 类型。服务端与静态资源需配套更新。旧页面刷新到新版后可读新信封。

群发件人的 `sender_copy` 使用发送设备自身版本。若同账号的活动公钥版本不同，接口还向该账号返回使用活动版本的 `recipient_copy`。群附件在这种情况下也写入这两种接收版本的文件密钥包裹。

HTTP 和 WebSocket 的私聊、群聊发送接口均接收附件的 `file_id` 和 `file_keys`。新建认证附件消息时，缺少包裹或重复包裹槽位返回 400。附件转发可新增持有者、接收版本或算法。已有槽位保留第一次写入的包裹和发件人信息。发件人账号已删除的 HPKE 槽位可由合法转发补回。

HTTP 普通群消息和群转发为认证信封回推发件人副本。群附件专用发送接口继续向使用 AES 的发件人回推，供旧客户端实时显示刚上传的附件卡片。群附件推送仅向发件人回传 `client_message_id`。

下载按持有者返回包裹。如果存在 AES 包裹，接收版本最高的 AES 包裹在顶层，其余包裹放在 `recipient_copies`。HPKE 包裹按发件人首次包裹顺序排列，同一发件人内按接收版本从高到低。下载会跳过已失去发件人身份的 HPKE 包裹。认证卡片只使用认证包裹。应用迁移 0022 将文件包裹的唯一性扩展至接收版本及算法。需要回退应用时，保留能读取 HPKE 信封和多版本包裹的版本。

## 5.2 冻结的 E2EE v3 消息与附件

- HTTP 用 `X-iChat-E2EE-Cap: v3` 声明能力，WebSocket 用 `?e2ee_cap=v3`。设备 PoP 绑定会话后通过 `device.session.bind` 刷新连接的设备状态。仅支持 v2 的连接访问强制 v3 账号时收到关闭码 4003。
- `HPKE-Auth-P256-MEK-v3` 每条消息使用独立 MEK 加密正文。对活跃参与账号的每台活跃收件设备及每个活跃 BackupKey 分别做 HPKE Auth 封装，发件设备从自己的 BackupKey 副本读取。服务端在写事务内校验目标槽位的精确集合。设备签名用 P-256 ECDSA/SHA-256，编码为 64 字节 IEEE P1363、规范 Base64。
- `body_commitment` 覆盖会话、成员版本、发件设备和 MSK/SSK 代次、客户端消息 ID、消息类型、文件 ID、回复引用及正文密文字节摘要、nonce、tag。正文 AAD 和 MEK 包裹 `info` 与承诺使用各自的规范数组。转发客户端先确定回复引用再签名。跨会话引用原消息 ID，同会话及 AI 转发填 `null`。服务端校验签名及引用并原值落库。完整字节原像与编码见 [v12 §2.6](e2ee-key-management-plan.md#26-字节级原像与映射冻结跨端向量单一事实来源) 和 [测试向量](e2ee-key-vault-vectors.json)。
- 写入按结构校验、会话行锁、按主键升序锁定用户、成员/拉黑与存活会话复核、幂等重放、群禁言、发送门禁、当前密钥和目标集合复核的顺序执行。同载荷重放回原消息确认。新兼容消息引用停用的发件公钥版本返回 `409 sender_key_changed`。
- 实时、历史及补同步共用 `MSK → SSK → 设备证书 → body_signature → HPKE Auth` 核验链。旧根仅可用已固定的历史信任锚。旧根、旧 SSK 及吊销设备分别应用私聊和群聊边界。
- 附件保留每个包裹的签发上下文。`file_metadata_digest` 将完整密文摘要和加密元数据绑定到 `file_key_info`。下载验证完整密文 SHA-256、认证分片数、连续序号/偏移、分片 AEAD 和明文总长度。原件与转发件在校验失败时报告 `file_integrity_failed`。

## 5.3 Vault、SAS 与设备状态

- `UserRootKeyEnvelope` 用 RootWrapKey 封装 MSK，`UserKeyVault` 用 VMK 封装日常可漫游密钥，凭据槽分别包装两把密钥。8 位 PIN 和 256 位 Recovery Key 各自派生认证和包裹密钥。Recovery Key 按 v12 规定做 Crockford Base32 尾部补位。
- 设备各有加密与签名私钥。凭据注册以当前根和 VMK 代次签发会话绑定的单用 `unlock_token`。在线设备通过六步 SAS 交换临时 P-256 公钥，核对承诺与相同的六位数、四个 Emoji，双向验证 MAC 后交付经 AEAD 封装的 VMK 与代次。注册或确认事务消费令牌并擦除 SAS 密文交付包。
- 建立 Vault 后，旧 `/api/keys/upload/` 可重放活动兼容公钥，实际轮换必须用 `/api/keys/vault/rotate-compat-key/`，同事务启用新公钥并写回包含对应私钥的 Vault。
- `UserDeviceVmkWrap` 只发给符合代次连续条件、持久化且无需重新解锁的活跃设备。接收设备打开 Vault 后签名调用 `ack-vmk-epoch` 消费包裹。普通退出删除未消费包裹并要求下次凭据或 SAS 解锁。切号保留设备与本地密钥。公用电脑清钥是独立操作。
- `memory_only` 和普通退出后重登的设备绑定为 `attached_locked`。用同一会话、同一设备的新令牌调用 `confirm-unlock` 后进入解锁态。崩溃恢复遇到首次 `attach-session=404` 时，以最终绑定和配对状态确认是否保留待注册双私钥。

| 吊销等级 | 同事务更新 |
| --- | --- |
| Tier 1 `standard` | 吊销目标设备及会话，固化设备历史边界，轮换 BackupKey。 |
| Tier 2 `compromised_device` | 固化旧 SSK 和目标设备边界，轮换 SSK、USK、VMK、BackupKey 与兼容公钥，重包凭据槽并给符合条件的存留设备签发 VMK 包裹。 |
| Tier 3 `compromised_root` | 固化旧 MSK、SSK 和各设备的历史边界，换根，作废旧会话、配对和令牌，重建 Vault 与兼容公钥。提交后旧 HTTP、旧 WS 入站及敏感出站立即失效。`device.revoked` 在提交后通知客户端。 |

关闭 PIN 时同事务轮换 VMK、RootWrapKey 与 BackupKey，并重包 Recovery Key 槽。

## 5.4 两步发布与紧急回退

1. 先部署数据库迁移、服务端读路径和三端兼容客户端。保持 `E2EE_V3_SEND_ENABLED=False` 和 `E2EE_V3_MANDATORY_SETUP=False`，验证旧历史、v3 历史及设备绑定，再安排灰度。
2. 确认灰度参与端具备读写能力后启用发送开关。所有参与账号均处于 `v3_enforced` 的会话只接受 v3 新消息。混合会话沿用兼容写入。强制初始化是独立开关，默认关闭。

关闭发送开关时全强制 v3 会话的新写入返回 `503 v3_send_paused`，原已提交的重放和历史读取仍可用。灰度紧急迁回兼容协议需显式运行 `manage.py rollback_v3_accounts_to_compat`，核对目标账号已同步兼容钥、记录审计并向用户展示回退横幅。

## 6. 遗漏消息补取（T34/T35 落地，2026-10-01）

### 6.1 持久事件模型

- `Conversation.sync_sequence`：会话内单调致密序号，在发送事务内（持会话行锁时）分配——并发不会产生重复或空洞。
- `ConversationEvent` 以 `(conversation, sequence)` 唯一标识一次变更。事件记录类型、消息编号和时间。迁移 `chat.0025` 后，除新增消息外，还记录撤回和个人删除。个人删除通过 `target_user` 指向操作账号。成员变更仍未纳入。

### 6.2 补取接口

```
GET /api/conversations/{id}/sync/?cursor=&limit=100
→ 200 {items: [<event>],
       next_cursor, has_more, high_water}
```

- `limit` 默认 100，整型值截断到 1..200，非整型返回 400 `invalid_payload`；`items` 按 `sequence` 升序。
- **空 cursor**：快照新 high_water，从 sequence 0 起全量补取（首次进入会话用）。
- **游标语义**：`next_cursor` **恒返回**——walk 未完成时指向下一页（快照冻结，范围不含 high_water 之后的新事件）；walk 完成时绑定 high_water 并**释放快照**（`hw=null`），客户端下一次携带该游标即只取增量。客户端必须持久化 `next_cursor`（按服务 Origin + user + conversation 隔离），分页失败从上一游标重试，不得先存 high_water。
- 游标为 HMAC-SHA256 签名（绑定会话+用户，T34 P0；设备绑定 P1），TTL 7 天——过期返回 **410 `sync_cursor_expired`**（客户端重新快照），篡改/跨会话复用返回 **400 `sync_cursor_invalid`**。
- 读取时重做当前权限投影，与历史端点**完全同源**（复用同一批可见性 helper）：成员资格、群聊 pre-join 过滤（新成员拿不到加入前事件——与 E2EE 密钥边界一致）、逐 viewer 密文投影（sender_copy 语义与实时推送一致）、**cleared_at / 自动删除截断 / 个人删除排除 / 私聊拉黑 403**（复验整改：游标不能扩大任何可见性）。

每个事件包含 `sequence`、`kind` 和 `created_at`，附加字段如下。

| kind | 附加字段 | 接收范围 |
| --- | --- | --- |
| message | `message` 为当前用户可见的消息 | 按历史接口的可见性过滤 |
| recalled | `mutation` 含 conversation_id、message_id、sender_id、recalled_at | 仍能看到该消息的用户 |
| deleted | `mutation` 含 conversation_id、message_id | 仅操作账号 |

过滤后即使本页为空，也要按 `has_more` 继续。浏览器每个标签页分别在 sessionStorage 保存游标。若某条消息无法解密，继续处理后续变更，保留失败页之前的游标以便重试。

### 6.3 边界

- **不回填历史**：事件日志自部署起累积；部署前的旧历史仍走分页接口（其排序已加 `(created_at, id)` 稳定 tiebreaker，T35）。
- 客户端仍以实时推送为主通道，sync 用于断线补取与对账；`group_send` 成功不代表持久送达（见 technical-design §1）。



## 7. 敏感数据存储边界

> T21 已验收 #148；本节更新 2026-10-07，以当前 main.js/key-manager.js/chat.js 为准。

| 数据 | 位置及保护 | 已知边界 |
| --- | --- | --- |
| 长期 E2EE 私钥 | IndexedDB 不可导出 CryptoKey | 同源代码仍可使用密钥；不等同防御 XSS |
| 创建/导入/迁移后的待导出 JWK | 账户键控 sessionStorage；桌面经 safeStorage/DPAPI 加密 | 桌面桥不可用不写新明文并失效旧 pending；Web 回退明文、tab 作用域警告 |
| 公开密钥记录与对端公钥缓存 | localStorage，仅公开材料/版本 | 不得把缓存命中当身份验证或绕过密钥变化信任规则 |
| 聊天草稿、全部 Assistant 历史 | 桌面：内存缓存 + safeStorage 密文 localStorage | Web 回退明文；桌面无桥新写入仅内存；迁移失败保留旧记录 |
| 待确认文本 | localStorage 保存加密传输包和重试信息，按账号和登录会话隔离 | 确认或明确拒绝后清理。24 小时后停止重发，重新扫描时清理过期记录。存储不可用时仅保留内存副本 |
| 登录会话 | HttpOnly Session Cookie，生产 Secure/SameSite | Cookie/会话不是 E2EE 私钥；不得输出到日志 |
| 服务器日志 | journald/Nginx，按 Runbook 脱敏约束 | 不记录 Cookie、请求正文、密文载荷和完整凭据；专项审计仍需证据 |

桥 API 为 `iChatDesktop.secureStorage.{isAvailable,encrypt,decrypt}`。main 侧检查 sender frame：应用 Origin 或 file URL；preload 仅暴露窄接口。encrypt 限制 **2,097,152 UTF-8 字节**；decrypt 输入 `enc:`+base64 最多 **2,900,000 字符**，解码后密文最多 **2,162,688 字节**（2 MiB + 64 KiB DPAPI 余量）。这是不同单位的独立预算，不是旧 16KB 限制。

KV 启动扫描草稿和全部 AI 历史键，解密进内存缓存。脏键与 per-key epoch 防止在途水合/写入覆盖新值；清空使旧任务失效。迁移在同一键用确认得到的密文覆盖明文，不再 removeItem 删除刚写的密文。未解析或未解密成功的记录保留，迁移不可用时也保留旧明文；不能承诺旧记录全部加密。新持久化失败按 key+epoch 维护警告，其他键成功不清除；清空对应键清掉该失败状态。

运行中网络中断用覆盖横幅，保留 socket 与内存待发箱；启动失败才去本地离线页。内存 outbox 不承诺页面重载/重启恢复。Web pending 备份、草稿/AI 回退及原生 KeyStore 的完整迁移是明确限制，不能用 Windows DPAPI 结论代替 Android/多设备验收。

## 8. 前端补取与时间线应用约定

补取与实时新增共用应用队列。整 walk 占一个队列任务，各页直接顺序 await 应用，不能在同一队列里嵌套 enqueue 并等待。整页成功才写 next_cursor；占位解密失败不能冒充去重成功。本人来自另一设备的消息也应用；判重按条目自身会话，后台 seen registry 容量 500。

分页按 has_more（包括空 items）继续，100 页安全暂停后 2 秒续跑；过期 410 清旧游标并重新快照一次。暂停允许实时流动，因此呈现按 `(created_at, id)` 有序插入。ACK 采用服务端 created_at；临时/正式 ID 转换通过稳定行身份，先正确定位完整行再排序和重算相邻分组。回归入口为 npm run test:e2ee，包含实际接线的 message_accepted.test.js。
