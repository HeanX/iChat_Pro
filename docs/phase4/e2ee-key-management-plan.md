# iChat Pro E2EE 密钥管理、消息漫游与多端多账号完整开发方案（v12 · 定稿冻结）

> [!IMPORTANT]
> **定稿冻结声明（停止方案扩张，进入工程落地）**：
> 1. **完整保留全部能力**：根钥隔离保险箱、8 位同步 PIN + 256-bit Recovery Key、6 步 SAS 配对、每设备双私钥 + 多代证书、`HPKE-Auth-P256-MEK-v3`（含 `body_signature`）、三档吊销、18 态访问树与 M0–M6 渐进式交付。
> 2. **已合入最后 4 项对照真实代码库的 P0 手术修补**：`session_terminate_view`/`logout_view` 同步清 `UserDeviceSession` + 无条件复核 Django `Session`、群禁言放回幂等重放之后（守住 R-02）、Tier 3 明确允许非 `bound_revoked` 用户发起并同事务重建活跃兼容公钥、`/confirm-unlock/` 与 `/devices/` 对称核验并销毁令牌与 SAS 交付包。
> 3. **实施纪律**：**M0 可立即独立实施**（现有 v2 协议零破坏修复）；**M1–M6** 严格按本文冻结契约与真实 PostgreSQL/Redis 回归验收落地，非阻断性细节归入文末「定稿已知边界与实现约定」，不再重开方案评审循环。

---

## 1. 总体架构与根钥隔离模型

```mermaid
flowchart TD
    subgraph Unlock ["用户凭证解锁层"]
        PIN["8 位同步 PIN（默认启用，可在设置中关闭）"]
        REC["256-bit Crockford Base32 Recovery Key（始终必选，不可删除）"]
        PAIR["已有设备 6 步 SAS 互认（仅传 VMK，绝不传 RootWrapKey）"]
    end

    subgraph RootVault ["根身份隔离信封（独立于 VMK，永不落盘普通设备）"]
        RWK["RootWrapKey（仅由用户 PIN / Recovery Key 临时派生）"]
        RootEnv["UserRootKeyEnvelope — 仅存 MSK 根私钥"]
    end

    subgraph OpVault ["日常操作保险箱 (SSSS)"]
        Slot["UserKeyVaultSlot（按当前启用槽位包裹 VMK 与 RootWrapKey）"]
        VMK["VaultMasterKey (VMK, vmk_epoch, 本地受 LocalKeyWrapKey 保护)"]
        Vault["UserKeyVault — SSK / USK / BackupKey(1..N) / LegacyKeys / trusted_peers(含历史根)"]
        VmkWrap["UserDeviceVmkWrap（Tier 2 轮换 VMK 时静默分发给剩余好设备）"]
    end

    subgraph DeviceLayer ["每设备独有不可导出双私钥 + 多代证书"]
        DEV_ENC["device_enc_key (ECDH P-256) — HPKE 加解密"]
        DEV_SIGN["device_sign_key (ECDSA P-256) — 设备 PoP 与正文签名"]
        CERT["UserDeviceCertificate (保留每一代 SSK 签发的设备证书)"]
    end

    PIN & REC --> Slot
    Slot -->|"独立域标签派生"| RWK
    Slot -->|"校验通过才解封下发"| VMK
    RWK -->|"仅根操作时临时解密 MSK，用完清零"| RootEnv
    PAIR -->|"承诺 + 双向 MAC + 独立 pending 落盘后再注册"| VMK
    VmkWrap -->|"好设备静默切换 VMK_new"| VMK
    VMK <-->|"活跃 UserDeviceSession 读写 + on_commit 广播"| Vault
    RootEnv -->|"签发 SSK / USK 与槽位变更双证明授权"| Vault
    Vault -->|"SSK(v1, v2...) 签发多代设备证书"| CERT --> DEV_ENC & DEV_SIGN
```

---

## 2. 密码学规范、三层威胁边界与字节级约定

> [!NOTE]
> 全链路使用 **P-256（ECDH / ECDSA）+ SHA-256 + HKDF-SHA256 + PBKDF2-SHA256 + AES-256-GCM**。所有二进制编码统一为 **规范 Base64**，ECDSA 签名统一为 **64 字节 IEEE P1363 `(r || s)`**（Python 端转 DER 验签），所有 JSON 签名载体采用 **无空格规范 JSON 数组**（`separators=(",", ":")`, `ensure_ascii=False`，数值 ID 强制 `int` / `Number(...)`）。M1 交付时同步冻结跨端字节级测试向量 `docs/phase4/e2ee-key-vault-vectors.json`。

### 2.1 8 位同步 PIN、Recovery Key（唯一尾补 Crockford Base32）与三层威胁边界
1. **8 位同步 PIN（`passphrase_pin` 槽，默认启用，支持在设置中关闭）**：
   - 格式校验 `^\d{8}$` + 三端共享客户端弱 PIN 黑名单；PBKDF2 期间前端 Single-Flight 锁按钮；每次新建/修改强制生成全新 16 字节 `kdf_salt` 并递增 `slot_version += 1`。
   - 密钥分离派生（`pin_master = PBKDF2-SHA256(UTF8(pin), kdf_salt, 600000, 32)`）：
     - `auth_verifier = HKDF-SHA256(pin_master, kdf_salt, UTF8("ichat-pin-auth-v1"), 32)`
     - `pin_vmk_wrap_key = HKDF-SHA256(pin_master, kdf_salt, UTF8("ichat-pin-vmk-wrap-v1"), 32)`（`AAD="ichat-vmk-wrap-v1:{uid}:passphrase_pin:{slot_version}"`）
     - `pin_root_wrap_key = HKDF-SHA256(pin_master, kdf_salt, UTF8("ichat-pin-root-wrap-v1"), 32)`（`AAD="ichat-root-wrap-v1:{uid}:passphrase_pin:{slot_version}"`）
2. **256-bit Recovery Key（`recovery_key` 槽，始终必选，不可删除；唯一字节流尾补编码）**：
   - **算法组合**：**Crockford Base32 字符表 + 字节流大端 5-bit 切分末尾补 4 个零比特**（非大端整数左补 4 零）。
   - **精确字符表（32 字符）**：`0123456789ABCDEFGHJKMNPQRSTVWXYZ`（排除 `I`、`L`、`O`、`U`）。
   - **编码与解码（32 字节 = 256 bit → 精确 52 字符 = 13 组 × 4 字符）**：大端 MSB→LSB 每 5 bit 取索引，最后 1 bit 左移 4 位补 `0000`；解码去空格/`-`、转大写、映射 `O→0`/`I/L→1`、长度 ≠ 52 或表外字符或末尾 4 位 ≠ `0000` 一律拒绝。
   - **必过跨端区分向量**：
     - 全零 32 字节（`00...00`）→ `0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000`
     - 非零区分向量（首字节 `0x80`，其余 31 字节 `0x00`）→ **`G000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000`**
   - **密钥分离派生**（配独立 16 字节 `kdf_salt`）：
     - `rk_auth_verifier = HKDF-SHA256(rk_32B, kdf_salt, UTF8("ichat-rk-auth-v1"), 32)`
     - `rk_vmk_wrap_key = HKDF-SHA256(rk_32B, kdf_salt, UTF8("ichat-rk-vmk-wrap-v1"), 32)`（`AAD="ichat-vmk-wrap-v1:{uid}:recovery_key:{slot_version}"`）
     - `rk_root_wrap_key = HKDF-SHA256(rk_32B, kdf_salt, UTF8("ichat-rk-root-wrap-v1"), 32)`（`AAD="ichat-root-wrap-v1:{uid}:recovery_key:{slot_version}"`）
3. **服务端闸门、落库封包与三层威胁边界（遵循 W3C WebCrypto 安全模型）**：
   - `GET /api/keys/vault/status/` 只返回 `enabled_slots` 与各槽位元信息，绝不下发密文；`POST /api/keys/vault/unlock/` 经 `_rate_limit()` 与 `User` + `UserKeyVaultSlot` 行锁校验，PIN 槽 5/8/10 次锁定与永久冻结（仅可由 `recovery_key` 解冻重设）；内层包裹由环境变量/KMS `ICHAT_VAULT_SEAL_KEYS[seal_key_id]` 二次封装（`DEBUG=False` 缺失直接 `ImproperlyConfigured`）。
   - **三层威胁边界与关闭 PIN 的静态泄露时间口径**：
     - ① 在线爆破或仅 DB 泄露 → PIN（10 次冻结 + 外部 `PEPPER`/`SEAL_KEYS`）与 Recovery Key 均可防御；
     - ② 服务端静态数据 + 环境变量/KMS 全部泄露（被动快照）→ 8 位 PIN 可被离线穷举。用户在设置中关闭 `passphrase_pin` 槽位时（经 `recovery_key` + `MSK` 双证明），**服务端必须在同一事务内删除 PIN 槽位并同步轮换 `VMK(vmk_epoch+1)`、`RootWrapKey(root_wrap_version+1)` 与 `BackupKey(backup_epoch+1)`，仅用 `recovery_key` 重包新密钥**（同时按 §2.4 规则向符合条件的持久设备下发 `UserDeviceVmkWrap`）。**明确口径**：关闭 PIN 后的静态泄露保护**仅覆盖关闭之后新轮换的 `VMK_new` / `RootWrapKey_new` / `BackupKey(epoch+1)` 与后续新消息**；**不覆盖**关闭 PIN 前已落盘的历史 DB+KMS 冷备快照中的旧 PIN 槽位密文，以及当时由旧 `VMK_old` / `RootWrapKey_old` / 旧 `BackupKey` 保护的历史密文（离线旧快照中的 8 位 PIN 熵无法事后抹除）。若需全生命周期抵御 Threat 2，应在**首次初始化保险箱时即选择「仅 256-bit Recovery Key（不启用 PIN）」**，或确认旧冷备泄露后执行 Tier 3 换根并清除旧备份；前端关闭 PIN 确认弹窗须如实提示该时间边界；
     - ③ 服务端主动篡改下发的 Web 前端代码 → 动态加载服务端页面的 Web/Electron/Android 壳均依赖可信代码交付，仅靠恢复密钥无法防御主动篡改代码，需独立签名打包代码交付。

### 2.2 根钥彻底隔离（`UserRootKeyEnvelope` vs `UserKeyVault`）与本地存储
- **`UserRootKeyEnvelope`**（独立表，绝不用 `VMK` 加密）：仅存 `MSK` 私钥 JWK 与 `root_version`，由 `RootWrapKey` 以 `AES-256-GCM` 加密（`AAD="ichat-root-msk-v1:{user_id}:{root_version}:{root_wrap_version}"`）。`RootWrapKey` 永不落盘普通设备、永不通过 SAS 传输、无法由 `VMK` 推导。
- **`UserKeyVault`**（日常保险箱，由 `VMK` 加密）：存 `SSK`、`USK`、`backup_keys`、`legacy_identity_keys`、`trusted_peers`（**包含 `current_master` 与已核验的 `historical_masters` 字典**），`AAD="ichat-vault-v2:{user_id}:{vmk_epoch}:{vault_version}"`。
- **本地 `VMK` 两层保护、设备存储姿态与 Electron 内存模式**：Web 用 IndexedDB 不可导出 `LocalKeyWrapKey`（`u:{uid}:local_kek`）加密 `vmkBytes` 存于 `u:{uid}:vmk_sealed`；Android 用 Keystore；Electron 优先 `safeStorage.encrypt()`（以上注册声明 `vmk_storage_mode = "persistent"`）。若 Electron `safeStorage.isAvailable() === false`，注册声明 **`vmk_storage_mode = "memory_only"`**（不可变），`VMK` **仅驻内存**（不可导出双私钥仍存 IndexedDB），重启后必须重新通过凭证或 SAS 解锁 `VMK`。

### 2.3 交叉签名与严格双证明槽位授权（ECDSA P-256 · 64 字节 IEEE P1363）
- `MSK` 签 `SSK`：`["ichat-cs-ssk-v1", user_id, master_fingerprint, ssk_version, ssk_public_spki]`
- `MSK` 签 `USK`：`["ichat-cs-usk-v1", user_id, master_fingerprint, usk_version, usk_public_spki]`
- **槽位变更严格双证明（AND）**：在同一 `User.objects.select_for_update()` 事务内**同时**校验通过：① 至少一个当前未冻结启用槽位的合法 `auth_verifier` **AND** ② 当前活跃 `MSK` 对 `["ichat-slot-update-v1", user_id, master_key_version, slot_type, action, current_slot_version, new_slot_version, sha256_auth_verifier_hex, sha256_wrapped_payload_hex, challenge_nonce]` 的签名（原子 `bool(cache.delete(challenge_key))` 消费挑战码；禁止禁用 `recovery_key`；强校验 `new_slot_version == current_slot_version + 1`）。**变更/关闭槽位时事务内立即作废该槽位签发的所有待消费 `unlock_token`**。
- `SSK` 签 `UserDeviceCertificate`：`["ichat-cs-device-v1", user_id, ssk_version, device_id, device_enc_public_spki, device_sign_public_spki]`
- `SSK` 签 `UserBackupKey`：`["ichat-cs-backup-v1", user_id, ssk_version, backup_epoch, backup_public_spki]`
- `USK` 签联系人信任：`["ichat-cs-trust-v1", user_id, usk_version, peer_user_id, peer_msk_fingerprint]`
- **`device_sign_key`（设备独有私钥）签 PoP**：
  - `attach-session`：`["ichat-attach-session-v1", user_id, device_id, challenge_nonce]`
  - `devices/register`：`["ichat-register-device-v1", user_id, device_id, device_enc_public_spki, device_sign_public_spki, unlock_token_sha256]`
  - `ack-vmk-epoch`：`["ichat-vmk-ack-v1", user_id, device_id, vmk_epoch, vault_version]`
- `UserDeviceVmkWrap` HPKE `info`：`UTF8(canonical_json(["ichat-vmk-wrap-device-v1", user_id, vmk_epoch, sender_device_id, target_device_id]))`

### 2.4 新设备两条完整注册路径、`UserDeviceVmkWrap` 领取授权规则与交错崩溃恢复

#### 路径 1：无旧设备时凭 8 位 PIN 或 256-bit Recovery Key 注册
1. 新设备生成不可导出双私钥存入独立 `u:{uid}:pending_device_*`。
2. 凭启用槽位调 `POST /api/keys/vault/unlock/`（`{ slot_type, auth_verifier, include_root: false, pending_device_id, pending_device_enc_spki, pending_device_sign_spki }`）获取强绑定 `(user_id, session_key, auth_method="credential", slot_type, slot_version, pending_device_id, pending_device_enc_spki, pending_device_sign_spki, root_version, vmk_epoch)` 的 5 分钟 `unlock_token`、`wrapped_vmk` 与 `UserKeyVault` 密文。
3. 解出 `VMK` 与 Vault 写入独立 `u:{uid}:pending_registration`（`vmk_storage_mode: "persistent" | "memory_only"`），用 `SSK` 自签 `ssk_signature` 并用 `device_sign_key` 签注册 PoP。
4. `POST /api/keys/devices/` 在 `User` 行锁下核对 `unlock_token` 绑定字段、**签发槽位仍启用/未冻结且 `slot_version` 一致（否则 `403 unlock_token_invalidated`）**、`token.root_version == current_root_version`、`token.vmk_epoch == vault.vmk_epoch`、`SSK` 活跃及签名合法 → 原子创建 `UserDevice(vmk_storage_mode, requires_fresh_unlock=False)` + `UserDeviceCertificate` + `UserDeviceSession(is_vmk_unlocked=True)`（同步写入 `request.session['e2ee_bound_device_id']`）并销毁令牌。
5. **破坏性重置边界（`POST /api/keys/vault/reset/`）**：允许任意非 `bound_revoked` 的已登录用户（含 `unbound_or_locked` 与 `bound_active`）在无旧设备且所有启用槽位均无法解锁，或确认为 Tier 3 根泄露时，经账户密码复验后执行重置。

#### 路径 2：已有在线设备的 6 步 SAS 配对（全量字节派生）
1. `start`（先持久化 `pending_device_*`）→ `accept`（`commitment = SHA-256(pk_old_raw65 || UTF8(canonical_json(start_payload)))`）→ `key`（先验 `commitment`）→ `mac`（`transcript = UTF8(canonical_json(["ichat-sas-v2", session_id, user_id, approver_device_id, pending_device_id, pending_device_enc_spki, pending_device_sign_spki, pk_new_b64, pk_old_b64]))`，`salt = SHA-256(transcript)`；派生 `4B` 6 位数字 `ichat-sas-digits-v2`、`3B` 4 Emoji `ichat-sas-emoji-v2`、`32B` `mac_key_new` `ichat-sas-mac-new-v2`、`32B` `mac_key_old` `ichat-sas-mac-old-v2`、`32B` `pair_wrap_key` `ichat-sas-wrap-v2`，双端互验 `HMAC-SHA256(mac_key_*, transcript)`）→ `complete`（`AES-256-GCM(pair_wrap_key, 12B_nonce, {"vmk_b64","vmk_epoch"}, AAD=UTF8("ichat-sas-deliver-v2:") || transcript)` + `ssk_signature`）。
2. Step 6a 幂等拉取 `GET /pairing/<sid>/secret/` 落入独立 `u:{uid}:pending_registration`；Step 6b `POST /api/keys/devices/` 在 `User` 行锁下复核 `approver_device` 未吊销、`token.root_version == current_root_version`、`ssk_version` 活跃、`token.vmk_epoch == vault.vmk_epoch` 后入库（同路径 1 创建 `UserDevice(vmk_storage_mode, requires_fresh_unlock=False)` + `UserDeviceSession(is_vmk_unlocked=True)`）并擦除交付包。

#### 服务端 `UserDeviceVmkWrap` 签发与领取授权规则（防 `memory_only` / 已退出设备绕过解锁！）
- **两项服务端状态位**：`UserDevice.vmk_storage_mode ∈ {"persistent", "memory_only"}`（注册时固化）；`UserDevice.requires_fresh_unlock: bool`（**普通退出 `mode=normal` 时置 `True` 并立即删除该设备所有未消费 `UserDeviceVmkWrap`**；切号 `mode=switch` 保留 `False`）；`UserDeviceSession.is_vmk_unlocked: bool`。
- **签发规则（Tier 2 或关闭 PIN 轮换 `VMK` 时）**：服务端**仅允许且要求**为 `is_revoked=False AND vmk_storage_mode="persistent" AND requires_fresh_unlock=False` 的剩余活跃设备生成 `UserDeviceVmkWrap`（30 天 TTL）；**绝不为 `memory_only` 或 `requires_fresh_unlock=True` 的设备创建包裹**。
- **领取规则（`GET /api/keys/vault/`）与会话解锁态**：
  1. **`vmk_storage_mode == "memory_only"`（Electron 无 `safeStorage`）或 `requires_fresh_unlock == True`（普通退出后重登）**：
     - `POST /api/keys/devices/<id>/attach-session/` **仅**校验 `device_sign_key` PoP 并将当前会话置于 **`attached_locked`（`UserDeviceSession.is_vmk_unlocked = False`）**，返回 `{ device, current_vmk_epoch, requires_vmk_unlock: True }`；
     - 服务端**绝不**向此类设备返回任何 `UserDeviceVmkWrap`，且在 P4 拦截所有聊天/附件/Vault 请求直至该会话重新通过 **PIN / Recovery Key（`/vault/unlock/`）或 6 步 SAS** 验证并提交 `POST /api/keys/devices/<id>/confirm-unlock/`。**`confirm-unlock` 对称核验规则**：在 `User` 行锁下校验当前会话处于 `<id>` 的 `attached_locked` 且设备未吊销，校验 `unlock_token` 强绑定 `(user_id, session_key, device_id=<id>, device_enc_spki, device_sign_spki, root_version, vmk_epoch)` 且签发槽位仍启用未冻结/`slot_version` 一致（若为 SAS 则审批设备未吊销且 `approver_device_id != <id>`），**原子消费 `unlock_token` 并擦除 SAS 密文交付包**后再置 `UserDeviceSession.is_vmk_unlocked = True`（并对 `persistent` 设备清 `requires_fresh_unlock = False`）。
  2. **`vmk_storage_mode == "persistent"` AND `requires_fresh_unlock == False`（在线 `bound_active`、切号重绑、或丢 ACK 注册恢复）**：
     - `attach-session` 可直接进入 `is_vmk_unlocked = True`；允许通过 `GET /api/keys/vault/` 领取**仅限本设备且 `wrap.vmk_epoch == vault.vmk_epoch`（未过期、代次连续）**的 `UserDeviceVmkWrap`，验发件设备证书链解出 `VMK_new`、更新本地 `vmk_sealed` 并验证解开当前 Vault 后，调 `POST /api/keys/vault/ack-vmk-epoch/`（带 `device_sign_key` PoP）**由服务端立即删除该条单次包裹**。若包裹不存在或已过期（>30 天），退回弹窗要求凭证或 SAS 解锁。

#### 交错时序崩溃恢复闭环（严格以服务端持久注册结果为准！）
重启检测到 `u:{uid}:pending_registration` 时，先用 `pending_device_sign` PoP 调 `POST /api/keys/devices/<pending_device_id>/attach-session/`（成功响应必须包含 `{ device, vault_version, current_vmk_epoch, requires_vmk_unlock }`）：
1. **分支 A — `attach-session` 返回 `200`（原注册已提交，仅丢失 ACK）**：
   - **`requires_vmk_unlock === true`（Electron `memory_only` 或 `requires_fresh_unlock`）**：将 `pending_device` 转正复用该已注册设备，**会话处于 `attached_locked`，服务端不下发 `UserDeviceVmkWrap`**，必须弹窗重新通过 PIN / Recovery Key / SAS 解锁当前 `VMK` 入内存并调 `/confirm-unlock/` 后才进入已解锁态。
   - **`requires_vmk_unlock === false`（`persistent` 且本地已封存 `VMK`）**：**必须比对 `pending_registration.vmk_epoch` 与服务端 `current_vmk_epoch`**：
     - 若相等：拉取并确认本地 `VMK` 能解开当前 `UserKeyVault` 后，转正进入已解锁态；
     - 若 **`local_vmk_epoch < current_vmk_epoch`**（原注册成功后、本机恢复前，另一端执行了 Tier 2 或关闭 PIN 轮换了 `VMK`！）：**不得用过期 `VMK` 进入解锁态**，按上述持久设备领取规则调 `GET /api/keys/vault/` 领取本设备的 `UserDeviceVmkWrap` → 验发件设备证书链解出 `VMK_new` → 更新 `u:{uid}:vmk_sealed` 并解开当前 Vault → 调 `/ack-vmk-epoch/` 销毁包裹后才转正进入已解锁态（若无有效包裹则提示凭证/SAS 解锁）。
2. **分支 B — `attach-session` 返回 `404`（可能尚未提交，或原在途注册恰好刚在之后提交！）**：
   - **铁律：绝不能仅因 `GET /pairing/<sid>/secret/` 返回 `404/410` 就清除本地 `pending_device_*` 双私钥！**
   - **Electron 内存模式（`vmk_storage_mode === "memory_only"`）**：先调 `POST /api/keys/pairing/<sid>/cancel/`（在 `User` 行锁下原子互斥）：
     - 若 `/cancel/` 返回 **`200`**：服务端已保证原在途注册绝不可能再提交 → 安全清理 `u:{uid}:pending_*` 并重新发起配对或凭证解锁；
     - 若 `/cancel/` 返回 **`409 already_consumed`**（说明在途注册抢先提交成功！）：立即重调 `attach-session` → 走分支 A（复用已注册设备并弹窗解锁，不丢双私钥！）。
   - **持久模式（`vmk_storage_mode === "persistent"`）**：
     - 尝试 `GET /pairing/<sid>/secret/`（120s 内未消费可取回刷新后的 `unlock_token` 重提 `POST /api/keys/devices/`）；
     - 若 `/secret/` 返回 `404/410/409` 或重提注册报令牌失效：**必须做最终持久化核对门禁** —— 再查 `POST /api/keys/devices/<pending_device_id>/attach-session/` 与 `GET /api/keys/pairing/<sid>/status/`：
       - 若最终 `attach-session` 返回 **`200`** → 原注册已提交，转入分支 A（保全双私钥并追平 `vmk_epoch`）；
       - **仅当**最终 `attach-session` 返回 **`404`** **且** 服务端确认配对/令牌已终态不可再提交（`status ∈ {"expired", "cancelled"}` 或令牌已作废/过期）时，才安全清除 `u:{uid}:pending_*`！

### 2.5 v3 写入顺序、跨会话转发签名、总开关停发口径、三边界历史验签与附件校验
1. **严格消息写入事务顺序（`send_private_message` / `send_group_message`，锁序 `Conversation → User(pk 升序)`）**：
   - **Step 1**：结构化字段校验；
   - **Step 2**：加 `Conversation → User(pk 升序)` `select_for_update()` 行锁；
   - **Step 3 — 事务内当前会话/设备授权与成员权限复核（先于幂等重放！）**：核验发送方成员身份与拉黑（**群禁言 `group_muted` 留在 Step 5，确保不破坏 R-02 禁言前已落库消息的幂等重放**）；**无条件在事务内复核当前 Django `Session(session_key=caller_session_key, expire_date__gt=now)` 存活**（同时覆盖 `v2_only` 旧端已建 WS）；若当前请求属于已绑定会话或处于要求绑定的 v3 模式，同步复核 `UserDeviceSession(session_key=caller_session_key, device__user_id=sender_id, device__is_revoked=False, is_vmk_unlocked=True)` 仍存在（关闭 WS 入站检查后、入库前被远程注销或 Tier 3 换根的竞态窗口！失效返 `403 device_revoked` / `403 device_vmk_locked`）；
   - **Step 4 — 幂等重放（R-01/R-02 保持不变）**：命中已提交的 `(sender_id, client_message_id)` 且摘要一致 → 直接返回原 `SendResult(created=False, message=existing)`（确保「提交成功但 ACK 丢失后换钥/切流/群禁言」的原样重试仍返回原 ACK！）；
   - **Step 5 — 仅限新消息的群禁言、协议开关口径、转发字段锁定与活跃发件钥校验**：
     - 群聊先校验 `group_muted`（非群主/管理员禁言中拒写，保持 R-02 原顺序）；
     - 计算 `all_v3_enforced = all(account_mode(u) == "v3_enforced" for u in P)`：
       - **`all_v3_enforced == True` 且 `E2EE_V3_SEND_ENABLED == False`（关闭总开关定口径：Fail-Closed 暂停发送，严禁静默降级回 v2！）**：直接拒绝新消息写入并返回 **`503 v3_send_paused`**（保留全部历史读取与解密能力，避免配置误切或攻击者关闭开关导致静默剥离设备签名与每设备加密；若灰度期确需紧急回退，须由运维执行带审计日志的管理命令 `rollback_v3_accounts_to_compat`，显式将目标账号从 `v3_enforced` 迁回 `v3_enrolled_compat`、核验已存在 Vault 同步兼容钥并在前端展示「会话已临时切回兼容模式」横幅）。
       - **`all_v3_enforced == True` 且 `E2EE_V3_SEND_ENABLED == True`**：强制要求 `HPKE-Auth-P256-MEK-v3`（拒新 v2 返 `409 protocol_upgrade_required`）；校验 `sender_device` 活跃且最新证书属于活跃 `SSK`、`body_signature`（覆盖含最终 `reply_to_message_id` 的 `body_commitment`）合法、且 `supplied_targets == expected_targets`（精确集合：`{(u, "device", d) | u ∈ P, d ∈ D_active(u), d ≠ sender_device_id} ∪ {(u, "backup", E_active(u)) | u ∈ P}`，不匹配返 `409 device_list_changed`）。
       - **`all_v3_enforced == False`（混合/兼容会话）**：拒 v3 返 `409 recipient_protocol_unsupported`，允许带 `sender_copy` 的 v2；**禁止使用已停用的旧 `sender_key_version` 写入新 v2 消息**（校验 `UserPublicKey(user_id=sender_id, key_version=data["sender_key_version"], is_active=True)`，停用返回 `409 sender_key_changed`；因位于 Step 4 幂等之后，绝不破坏已提交消息的 ACK 重放）。
   - **v3 跨会话/同会话转发 `reply_to_message_id` 签名前定值规则（修复 [views.py](../../chat/views.py#L882-L989) 转发后改写问题）**：
     - 前端 [chat-message-actions.js](../../static/js/chat-message-actions.js#L624-L646) 在**加密与计算 `body_commitment` / `body_signature` 之前**即确定最终 `reply_to_message_id`：跨会话转发取 `Number(original_message_id)`，同会话转发或 AI 消息取 `null`，并将其纳入签名后显式随请求提交。
     - 服务端 `forward_message_view` 对 v3 消息**严禁在签发后覆写 `payload['reply_to_message_id']`**，改为严格断言 `data.get('reply_to_message_id') == expected_forwarded_reply_to_id`（不符返 `400 invalid_reply_reference`），校验通过后**原样传给 `send_private_message` / `send_group_message` 入库**（仅对旧版 v2 转发保留原服务端补填兼容逻辑）。
   - **Path B 第二台设备收到混合群/私聊入站 v2 消息的缺钥占位与恢复**：解密抛 `local_key_missing (missing_legacy_key_version=1)` → 气泡渲染明确占位并提供双入口：① 导入旧密钥 JSON 备份（自动入 Vault 全端重解）；② 一键「轮换可漫游兼容密钥（`max+1`）」（走 §3.2 原子接口同事务写 Vault + 启用新公钥）。
2. **三边界统一历史验签（含 Tier 3 换根后的历史根信任锚）**：
   - `Vault.trusted_peers[peer_id]` 同时保存 `current_master`（当前活跃 `MSK`）与 **`historical_masters[str(msk_version)]`**（Bob 此前已核验/固定过的历史 `MSK` 公钥与指纹）。
   - 服务端在 Tier 3 `/vault/reset/` 换根时，于 `User` 行锁内为旧 `MSK` 同样固化 `is_active = False`、`superseded_at` 与 `last_valid_single_message_id` / `last_valid_group_message_id`（与旧 `SSK`、`UserDevice` 保持同一模式），并在 v3 消息及 `/devices/lookup/` 中携带 `sender_msk_version` 与 `sender_ssk_version`。
   - **客户端三路径（实时/历史/补同步）统一判定 `verifyMessageSenderAuthority(msg, lookupMeta)`**：
     1. 确定根信任锚：若 `msg.sender_msk_version == current_master.key_version` 取 `current_master`；否则**仅当 `historical_masters[str(msg.sender_msk_version)]` 存在（此前已核验/固定过的旧根）**才取该历史根（绝不盲信未固定过的陌生旧根！）；
     2. 沿入库代次完整验签 `Root(msk_v) → SSK(ssk_v) → UserDeviceCertificate(device_id, ssk_v) → body_signature → HPKE-Auth(body_commitment)`；
     3. 分别独立核对三条边界（均须满足 `msg.message_id <= last_valid_{single|group}_message_id` 且不超本机首次观测撤销/换代时的 `observed_*_seq`）：① **`MSK` 换根边界**（旧根仅用于核对换根前已入库历史，后续新消息必须走 `current_master`）、② **`SSK` 换代边界**、③ **设备吊销边界**；
     4. 全部通过：活跃根 + 活跃设备（含 Tier 2 保留设备 B 用 `SSK v1` 发的旧消息）正常展示；旧根历史标注「由该联系人先前已验证的旧身份发送」，已吊销设备历史标注「由已移除设备发送的历史消息」。
3. **v3 附件下载全量完整性校验（防缺片、乱序、截断，原件与转发件双通）**：
   - 上传时 `encrypted_metadata`（`file_metadata_digest` 纳入 `file_key_info` 认证）必须包含 `{ original_name, mime_type, plain_size_bytes, chunk_count, chunk_size_bytes }`。
   - **下载端强制校验顺序**（[file-transfer.js](../../static/js/file-transfer.js#L485) 改造）：
     1. 按 `file_key_envelope` 返回的该条包裹自身签发上下文（`sender_id`、`sender_device_id`、`target_*`、`membership_version`、`ciphertext_sha256`、`file_metadata_digest`）验签并解包 `fileKey`；
     2. 用 `fileKey` 解密 `encrypted_metadata` 取出经认证的 `expected_chunk_count` 与 `expected_plain_size_bytes`；
     3. 下载完整密文文件字节并计算 `SHA-256(downloaded_bytes)`，**严格断言等于已认证的 `ef.ciphertext_sha256`**；
     4. 严格校验 `meta.chunks`：`chunks.length === expected_chunk_count`，`chunk_index` 为严格递增连续 `0 .. expected_chunk_count - 1`，`offset_bytes` 从 `0` 起无间隙无重叠连续覆盖，且 `sum(size_bytes) === downloaded_bytes.byteLength`；
     5. 逐片解密（`AAD="ichat-file-chunk-v1:" + clientFileId + ":" + i`）并断言拼接后的明文总长度 `=== expected_plain_size_bytes`。任一步不符立即报错 `file_integrity_failed`，绝不产出残缺或错序文件。

### 2.6 字节级原像与映射冻结（跨端向量单一事实来源）
1. **SAS `start_payload` 规范 JSON 数组顺序与 `commitment`**：
   - `start_payload = ["ichat-sas-start-v2", session_id, user_id, pending_device_id, pending_device_enc_spki, pending_device_sign_spki, pk_new_b64]`（`user_id` 为 `int`，其余为 `str`；`pk_new_b64` 为 65 字节未压缩 P-256 点 `0x04 || x || y` 的规范 Base64）。
   - `commitment = Base64(SHA-256(pk_old_raw65 || UTF8(canonical_json(start_payload))))`（32 字节规范 Base64）。
2. **SAS 6 位数字与 4 Emoji 映射**：
   - **6 位数字**（`d = HKDF(..., "ichat-sas-digits-v2", 4)`）：`val = int.from_bytes(d, "big")`（JS `((d[0]<<24)|(d[1]<<16)|(d[2]<<8)|d[3])>>>0`）→ `String(val % 1000000).padStart(6, "0")`。
   - **4 Emoji**（`e = HKDF(..., "ichat-sas-emoji-v2", 3)`，24 bit 均分 4 × 6 bit 索引 `0..63`）：
     `idx0 = (e[0] >> 2) & 0x3F`、`idx1 = ((e[0] & 0x03) << 4) | ((e[1] >> 4) & 0x0F)`、`idx2 = ((e[1] & 0x0F) << 2) | ((e[2] >> 6) & 0x03)`、`idx3 = e[2] & 0x3F`。
   - **固定 64 项 Emoji 表（`0..63`，同步写入 `docs/phase4/e2ee-key-vault-vectors.json` 的 `sas_emoji_table`）**：
     `0:🐶 1:🐱 2:🦁 3:🐎 4:🦄 5:🐷 6:🐘 7:🐰 8:🐼 9:🐓 10:🐧 11:🐢 12:🐟 13:🐙 14:🦋 15:🌷 16:🌳 17:🌵 18:🍄 19:🌏 20:🌙 21:☁️ 22:🔥 23:🍌 24:🍎 25:🍓 26:🌽 27:🍕 28:🎂 29:❤️ 30:😀 31:🤖 32:🎩 33:👓 34:🔧 35:🎅 36:👍 37:☂️ 38:⌛ 39:⏰ 40:🎁 41:💡 42:📕 43:✏️ 44:📎 45:✂️ 46:🔒 47:🔑 48:🔨 49:☎️ 50:🏁 51:🚂 52:🚲 53:✈️ 54:🚀 55:🏆 56:⚽ 57:🎸 58:🎺 59:🔔 60:⚓ 61:🎧 62:📁 63:📌`。
3. **`body_commitment` 原像、`body_signature` 与 v3 MEK `info`**：
   - `body_commit_array = ["ichat-body-commit-v3", conversation_type, conversation_id, membership_version, sender_id, sender_device_id, sender_msk_version, sender_ssk_version, client_message_id, message_type, file_id, reply_to_message_id, body_ciphertext_sha256_hex, body_nonce_b64, body_auth_tag_b64]`（私聊 `membership_version = 0`；无附件 `file_id = 0`；`reply_to_message_id` 为 `int | null` 且在签名前定值；`body_ciphertext_sha256_hex` 为小写 64 hex）。
   - `body_commitment_hex = SHA-256(UTF8(canonical_json(body_commit_array))).hexdigest()`（小写 64 hex）。
   - 正文 AES-256-GCM AAD：`UTF8(canonical_json(["ichat-body-aad-v3", conversation_type, conversation_id, membership_version, sender_id, sender_device_id, client_message_id, message_type, file_id, reply_to_message_id]))`。
   - `body_signature`（`device_sign_key` 64 字节 P1363 规范 Base64）：签名输入为 `UTF8(canonical_json(["ichat-body-sig-v3", body_commitment_hex]))`。
   - v3 MEK 包裹 HPKE `info`：`UTF8(canonical_json(["ichat-mek-wrap-v3", conversation_type, conversation_id, membership_version, target_user_id, target_kind, target_ref, body_commitment_hex]))`（`target_kind ∈ {"device","backup"}`；`target_ref` 为 `target_device_id` 字符串或 `backup_epoch` 整数）。
4. **`file_metadata_digest` 原像与 v3 `file_key_info`**：
   - `file_meta_array = ["ichat-file-meta-v3", client_file_id, ciphertext_sha256_hex, encrypted_metadata_sha256_hex, metadata_nonce_b64, metadata_auth_tag_b64]`（两处 `*_sha256_hex` 均为小写 64 hex，分别对完整密文字节与 `decode_b64(encrypted_metadata)` 求 SHA-256）。
   - `file_metadata_digest_hex = SHA-256(UTF8(canonical_json(file_meta_array))).hexdigest()`（小写 64 hex）。
   - v3 `file_key_info`：`UTF8(canonical_json(["ichat-file-key-v3", file_id, sender_id, sender_device_id, target_user_id, target_kind, target_ref, membership_version, ciphertext_sha256_hex, file_metadata_digest_hex]))`（私聊 `membership_version = 0`）。

---

## 3. 18 态穷举无重叠访问决策树、兼容换钥原子化与数据模型

### 3.1 新增模型（`accounts/0018` 10 张表 + `chat/0023`）
- `accounts`：`UserKeyVault`、`UserRootKeyEnvelope`（含 `root_version`、`root_wrap_version`）、`UserKeyVaultSlot`、`UserCrossSigningKey`（`MSK` 与 `SSK` 均含 `superseded_at`、`last_valid_single_message_id`、`last_valid_group_message_id`）、`UserDevice`（含 `vmk_storage_mode ∈ {"persistent", "memory_only"}`、`requires_fresh_unlock: bool`）、`UserDeviceCertificate`、**`UserDeviceSession`**（一对多；含 `is_vmk_unlocked: bool`，会话首次绑定时同步写 `request.session['e2ee_bound_device_id']`，以精确区分「从未绑定 / 锁定态」与「旧会话已失效」，且删除旧会话不影响同一未吊销设备重登后重新合法绑定）、`UserBackupKey`、`UserDeviceVmkWrap`（含 `expires_at` 30 天 TTL）、`DevicePairingSession`。
- `chat`：`EncryptedMessage` / `GroupMessage` 新增 `sender_device_id`、`sender_msk_version`、`sender_ssk_version`、`body_signature`（群聊增 `algorithm` + `body_*` 并留轻量 `GroupMessageRecipient`）；`MessageKeyWrap` / `EncryptedFileKey` 用条件部分唯一约束 + `CheckConstraint`；全量迁移 [messaging.py](../../chat/services/messaging.py#L466)（含 [file_key_envelope](../../chat/services/messaging.py#L559)）、[views.py](../../chat/views.py) 与 [consumers.py](../../chat/consumers.py) 读取链路。

### 3.2 18 态穷举严格优先级访问决策树（3 × 2 × 3 = 18 态全覆盖、零重叠）与兼容换钥防分叉
- **兼容期兼容公钥防分叉规则（改造 [accounts/views.py](../../accounts/views.py#L1088) `/api/keys/upload/`）**：
  - **`legacy_v2` 账号（尚未建 Vault）**：保持现有 `POST /api/keys/upload/` 行为不变。
  - **已建 Vault 的账号（`account_mode ∈ {v3_enrolled_compat, v3_enforced}`）**：`POST /api/keys/upload/` 仅对与当前活跃 `UserPublicKey` 完全一致的请求做幂等 `200` 放行；**任何试图启用新公钥的请求（无论来自 `v2_only` 旧客户端还是 `v3` 客户端）一律拒绝并返回 `409 vault_managed_key_rotation_required`**，杜绝旧端单方换钥导致公钥目录与 Vault 分叉！
  - **统一原子换钥入口 `POST /api/keys/vault/rotate-compat-key/`**：仅允许 `bound_active` 的 v3 设备调用，在同一 `User.objects.select_for_update()` 事务内按 `expected_vault_version` **原子提交**「停用旧 `UserPublicKey` + 启用 `UserPublicKey(next_version)` + 更新包含该新私钥 JWK 的 `UserKeyVault` 密文」，`on_commit` 广播 `vault.updated` 推送全端同步。
- **三正交变量**：
  - `account_mode`：`legacy_v2` | `v3_enrolled_compat` | `v3_enforced`
  - `client_cap`：`v2_only` | `v3`（显式头 `X-iChat-E2EE-Cap: v3` / WS 握手声明）
  - `binding_state`：
    - `unbound_or_locked`：`session['e2ee_bound_device_id']` 为空且无 `UserDeviceSession`（`never_bound`），**或** 已绑定设备但 `UserDeviceSession.is_vmk_unlocked == False`（`attached_locked`，如 `memory_only` 重启或普通退出后重登尚未解锁 `VMK`）
    - `bound_active`：当前 `session_key` 存在活跃 `UserDeviceSession` 且 `device.is_revoked == False` 且 `is_vmk_unlocked == True`
    - `bound_revoked`（撤销或旧会话已失效）：绑定设备已 `is_revoked=True`，**或** `session['e2ee_bound_device_id']` 非空但对应 `UserDeviceSession` 已被移除
- **按 P1 → P5 严格顺序求值（命中即终止，全写路径统一 `User` 行锁 + `on_commit`）**：
  1. **P1（覆盖 6 态：`* × * × bound_revoked` + Django `Session` 失效）**：撤销/失效最高优先 → 任何请求或 WS 事件（含 `v2_only` 旧端连接）先无条件复核当前 Django `Session(session_key=..., expire_date__gt=now)` 存活，并与 `bound_revoked` 同等处理：HTTP 清 Session 返 `403 device_revoked`；WS（连接、入站、**全部敏感出站处理器顶部**、以及消息写入事务内复核）阻断下发、推 `device.revoked` 并 `close(code=4401)`。
  2. **P2（`unbound_or_locked` 公共白名单，先于 P3/P4）**：HTTP 放行 `/api/keys/vault/status/`、`/init/`、`/unlock/`、**`/reset/`**（账户密码 + `_rate_limit`）、`/challenge/`、`/pairing/*`、`/devices/`、`/attach-session/`、`/devices/<id>/confirm-unlock/`、`/logout/`；WS 放行 `ping`、本 Session 配对事件与 `device.session.bind`。
  3. **P3（覆盖 2 态：`v3_enforced × v2_only × {unbound_or_locked, bound_active}`）**：已切流账号拒绝旧端 → HTTP 聊天写接口返 `400 unsupported_protocol_version`；WS 关闭 `4003` 提示重载升级。
  4. **P4（覆盖 2 态：`{v3_enrolled_compat, v3_enforced} × v3 × unbound_or_locked`）**：已建 Vault 的新版客户端未绑定或处于 `attached_locked` → 非白名单 HTTP 聊天/附件/Vault 接口返 `403 device_not_bound` / `403 device_vmk_locked`；WS 拦截全部敏感出站推送直至完成解锁绑定生效。
  5. **P5（覆盖其余全部 8 态，逐项明确无遗漏！）**：
     - **`legacy_v2 × v3 × unbound_or_locked`（1 态，新版页面上的旧账号）**：兼容期（`E2EE_V3_MANDATORY_SETUP=False`）完整允许完成 v2 注册（`/api/keys/upload/`）与 v2 HTTP/WS 正常收发；开启强制引导（`E2EE_V3_MANDATORY_SETUP=True`）后由前端拦截进入 P2 白名单 `/vault/init/` 升级，业务写接口返 `403 vault_setup_required`；
     - **`legacy_v2 × v2_only × unbound_or_locked`（1 态）**：完整保留现有 v2 HTTP & WS 路径（含 `/api/keys/upload/`）；
     - **`v3_enrolled_compat × v2_only × {unbound_or_locked, bound_active}`（2 态）**：保留现有 v2 收发与读取路径，但**禁止通过 `/api/keys/upload/` 启用新公钥**（非幂等写返 `409 vault_managed_key_rotation_required`，确保兼容公钥与 Vault 不分叉）；
     - **`{legacy_v2, v3_enrolled_compat, v3_enforced} × v3 × bound_active` 与 `legacy_v2 × v2_only × bound_active`（4 态）**：正常访问全部已授权 HTTP & WS（每次出站推送与消息写入事务内均无条件复核 Django `Session` 存活，已绑定会话同步复核 `UserDeviceSession` 有效且 `is_vmk_unlocked=True`）。

---

## 4. 三档吊销（含 Tier 3 事务提交即失效边界）、精准迁移与三分离退出

- **Tier 1 (`standard`)**：`User` 行锁内吊销目标设备与全部 `UserDeviceSession`、固化设备边界、轮换 `BackupKey(epoch+1)`。
- **Tier 2 (`compromised_device`)**：解出 `RootWrapKey`→`MSK`，`User` 行锁内固化设备与旧 `SSK` 双边界，轮换 `SSK(v+1)`/`USK(v+1)`（保留多代 `UserDeviceCertificate`）+ `VMK(vmk_epoch+1)` + `BackupKey(epoch+1)` + `UserPublicKey(max+1)`（同事务写回新 Vault），仅向 `persistent` 且 `requires_fresh_unlock=False` 的剩余活跃设备下发 `UserDeviceVmkWrap`，按 `enabled_slots` 经 `auth_verifier` AND `MSK` 双证明重包槽位（双槽要求提供两凭证或现场替换缺失凭证）。
- **Tier 3 (`compromised_root` / `POST /api/keys/vault/reset/`) 事务提交即全量失效边界（踢线通知送达前零窗口！）**：
  - 校验账户密码 + `_rate_limit` 后，**在同一 `User.objects.select_for_update()` 数据库事务提交之前原子执行**：
    1. 吊销全部既有 `UserDevice`（`is_revoked=True`）并逐个固化 `last_valid_single_message_id` / `last_valid_group_message_id`；
    2. 删除该用户全部既有 `UserDeviceSession`（含 `attached_locked`）以及全部其他 Django `Session`（发起本次重置的当前会话执行 `cycle_key()` 并仅绑定本次新建的根重置设备）；
    3. 将全部在途 `DevicePairingSession` 置为 `cancelled` 并擦除密文交付包；
    4. 作废全部既有待消费 `unlock_token`（同步删除记录，且 `POST /api/keys/devices/` 与 `/confirm-unlock/` 在 `User` 行锁下校验 `token.root_version == current_root_version` 与 `token.vmk_epoch == vault.vmk_epoch`）；
    5. 删除全部旧 `UserDeviceVmkWrap`，停用全部旧槽位、`MSK`、`SSK`、`USK`、`BackupKey`、`UserPublicKey`（并固化旧 `MSK` / `SSK` 边界），**同事务原子写入全新 `root_version+1` 根信封、新 Vault、新 `MSK`/`SSK`/`USK`/`BackupKey` 与新活跃兼容公钥 `UserPublicKey(max+1)`（私钥存入新 Vault，保证兼容会话与 `is_secure` 不中断）**；
    6. `transaction.on_commit(...)` 广播 `device.revoked` 踢线。
  - **踢线通知尚未送达时的零窗口保障**：因 HTTP P1 守卫、WS 敏感出站处理器顶部检查、消息写入 Step 3 事务内复核（无条件复核 Django `Session` 存活）、以及 `/devices/` 与 `/confirm-unlock/` 均**直接查已提交数据库状态**（不依赖内存踢线标记），**Tier 3 事务提交瞬间起，即使 `device.revoked` 广播尚未送达旧连接**：所有旧 HTTP 请求、旧 WS（含 `v2_only`）入站发消息、旧 WS 出站推送、以及换根前签发的配对/注册授权均立即失效并被拒绝！
- **既有会话终止/退出接口联动**（[accounts/views.py#L231-L234](../../accounts/views.py#L231-L234)、[accounts/views.py#L1945-L1988](../../accounts/views.py#L1945-L1988)）：`session_terminate_view` 与 `logout_view` 必须在 `User` 行锁事务内同步删除对应 `UserDeviceSession(session_key=...)`（`logout mode=normal` 同时置 `UserDevice.requires_fresh_unlock=True` 并删该设备未消费 `UserDeviceVmkWrap`），`on_commit` 推送断线通知。
- **迁移分支**：全新用户注册 `UserPublicKey(1)`；Path A 按 `/api/keys/fingerprints/` 历史公钥+指纹精准写入匹配旧版本并保留当前活动版本；Path B 除迁移全部 `${userId}:v{n}` 外无条件保留无版本主槽 `${userId}` → `u:{uid}:legacy:unversioned`（仅核对出精确版本时同步映射 `v{n}`）；Path C 保留导入旧版本并以 `max_v + 1` 同事务注册可漫游兼容公钥。
- **三分离退出**：切号（`mode=switch`）保留本地与设备（`requires_fresh_unlock=False`，`device_sign_key` PoP 重绑）；普通退出（`mode=normal`）删除当前 `UserDeviceSession`、本地 `vmk_sealed` 与该设备未消费 `UserDeviceVmkWrap`，并置 **`UserDevice.requires_fresh_unlock = True`**，但**保留 `u:{uid}:legacy:v*` 与 `u:{uid}:legacy:unversioned`**（重登须通过 PIN / Recovery Key / SAS 重新解锁）；公用电脑清钥为独立强警告入口。

---

## 5. 渐进式实施里程碑（M0 独立先行，M1–M6 含全量交错时序与授权验收）

| 阶段 | 核心交付与专项回归验收 |
| :--- | :--- |
| **M0：现有协议零风险安全修复（可立即独立推进）** | ① 按 `u:{uid}:` 隔离信任缓存、公钥缓存与草稿（验收：同浏览器切号无账号归属旧记录不变为新账号「已验证」）；② 正式逐人指纹核验弹窗；③ 统一消息与附件 `unwrapFileKey` 信任检查 + 收消息核对入口；④ 群聊解密失败占位与未读；⑤ 旧历史解密与附件转发完整回归 |
| **M1：后端根钥隔离 Vault + 多代证书 + 原子兼容换钥 + `UserDeviceVmkWrap` 授权 + 18 态守卫** | `0018` 迁移（10 张表，含 `vmk_storage_mode`、`requires_fresh_unlock`、`is_vmk_unlocked`）；Crockford 尾补恢复码 + `auth_verifier` AND `MSK` 双证明槽位变更（关闭 PIN 同事务轮换 `VMK`/`RootWrapKey`/`BackupKey`）+ 槽位变更即刻作废 `unlock_token`；已建 Vault 后 `/api/keys/upload/` 拒非幂等换钥（`409 vault_managed_key_rotation_required`）+ 原子 `/vault/rotate-compat-key/`；`UserDeviceVmkWrap` 严格签发/领取/单次 `ack-vmk-epoch` 销毁规则 + `/confirm-unlock/` 对称核验与 SAS 交付包擦除；`session_terminate_view`/`logout_view` 同步清 `UserDeviceSession`；Tier 3 事务提交即作废全部旧会话/配对/令牌并重建活跃 `UserPublicKey(max+1)`；18 态 P1→P5 决策树 + 6 步 SAS + 凭证注册 |
| **M2：后端 v3 MEK 写入事务复核、转发字段锁定、总开关停发与全读取链路** | `0023` 迁移；`MessageKeyWrap` / `EncryptedFileKey` 条件部分唯一约束；写入事务内按「成员/拉黑 + 无条件 Django `Session` 与设备/解锁复核 → 幂等重放（R-01/R-02）→ 群禁言 `group_muted` → `E2EE_V3_SEND_ENABLED=False` 时 `v3_enforced` 暂停发送 `503 v3_send_paused` → 协议与活跃发件钥校验（停用旧发件钥拒写 `409 sender_key_changed`）→ `expected_targets` 原子复核」执行；`forward_message_view` 对 v3 严禁覆写 `reply_to_message_id` 仅做一致性校验原样入库；固化 `MSK`/`SSK`/`Device` 三边界；改造消息读取与 `file_key_envelope` |
| **M3：前端双私钥设备、根钥隔离、全槽位 Path B 迁移与交错崩溃恢复** | `key-vault.js`、`cross-signing.js`、重构 `key-manager.js`（声明 `vmk_storage_mode`、`LocalKeyWrapKey` 两层封 `VMK`、`RootWrapKey`/`MSK` 永不落盘、注册恢复双分支：`attach=200` 按 `requires_vmk_unlock` 与 `vmk_epoch` 区分 `attached_locked` 重解锁或持久设备领取并 `ack-vmk-epoch` 销毁包裹、`attach=404` 服务端最终状态核对防误清私钥、Electron 内存模式 `/cancel/` 互斥、IDB 保留 `${userId}` 主槽与全部 `:v{n}`、三分离退出与 `requires_fresh_unlock`） |
| **M4：前端 v3 MEK 收发、签名前定值转发、三边界历史验签与附件全量完整性下载器** | 升级 `authenticated-e2ee.js` / `private-chat-e2ee.js` / `group-chat-e2ee.js` / `file-transfer.js` / `chat-message-actions.js`：跨会话/同会话转发在加密签名前确定最终 `reply_to_message_id` 并显式提交；支持 `historical_masters` 历史根锚与三边界统一 `verifyMessageSenderAuthority`；Path B 第二设备入站 v2 缺钥占位与原子轮换兼容钥入口；v3 附件下载强制全文件 `SHA-256` 与分片顺序连续性校验（缺片/乱序报 `file_integrity_failed`）；`unverified_upgrade` 首发送弹窗 |
| **M5：前端引导、双槽/仅恢复码吊销、设备管理与两步发布 UI** | WS `unbound_or_locked → bound_active` 状态机；强制 8 位 PIN 引导/迁移弹窗（提供首次即选「仅恢复密钥」入口）；三合一解锁弹窗；双槽 Tier 2 凭证/替换向导；设置页关闭 PIN 弹窗明示静态泄露时间边界（触发轮换新密钥）；`503 v3_send_paused` 友好提示与紧急回退横幅；先发读兼容再开 `E2EE_V3_SEND_ENABLED` 两步发布开关 |
| **M6：跨端测试向量、真 PostgreSQL/Redis 交错时序与授权验收、三端实测** | 冻结 `docs/phase4/e2ee-key-vault-vectors.json`（含 `00...00` 与 `0x80 00...00 → G000...` 向量、P1363、6 步 SAS 全标签/MAC/AAD、`body_commitment`、`file_metadata_digest`）；**真实 PostgreSQL + Redis 必测回归（10 项）**：① 兼容期已建 Vault 后旧端 `/api/keys/upload/` 被拒 `409`，原子 `/vault/rotate-compat-key/` 同事务同步公钥与 Vault 全端可解；② v3 普通文本及附件跨会话与同会话转发全部通过 `body_signature` 验签，篡改 `reply_to_message_id` 被拒 `400`；③ `UserDeviceVmkWrap` 授权矩阵（持久在线/丢 ACK 恢复可领且 `ack-vmk-epoch` 即删，普通退出后重登与 Electron `memory_only` 均拒发包裹并经 `/confirm-unlock/` 对称核验解锁）；④ Tier 3 换根提交后**人为延迟 `device.revoked` 踢线广播**，旧 HTTP、旧 WS（含 `v2_only`）发送、旧 WS 出站投递与换根前配对/`unlock_token` 均立即失败；⑤ 消息提交丢 ACK 后换钥/切流/群禁言重放返回原 ACK（守住 R-02），而停用旧发件钥发新消息被拒 `409`；⑥ WS 入站通过后入库前远程注销 Session（`session_terminate_view`），事务内复核拒写且未吊销设备重登可重绑；⑦ `attach=404` 后原在途注册提交不误删本地双私钥；⑧ Tier 3 换根后保留历史根成功验签旧历史且拒收旧根新消息；⑨ 附件缺片/乱序显式报 `file_integrity_failed`（原件与转发件双通）；⑩ 关闭 `E2EE_V3_SEND_ENABLED` 时 `v3_enforced` 会话返 `503 v3_send_paused` 不静默降级，关闭 PIN 轮换 `VMK`/`RootWrapKey`/`BackupKey`；**三端实测**：4 隔离 Chromium + Electron（`safeStorage` 有/无两态）+ Android |

---

## 6. 定稿已知边界与实现约定（收口清单，不再展开方案评审）

1. **错误码注册**：M1/M2 实现时将全部新增错误码（`v3_send_paused: 503/retryable=True`、`device_revoked: 403`、`device_vmk_locked: 403`、`protocol_upgrade_required: 409`、`device_list_changed: 409`、`recipient_protocol_unsupported: 409`、`sender_key_changed: 409`、`invalid_reply_reference: 400`、`vault_managed_key_rotation_required: 409`、`unlock_token_invalidated: 403`）统一登记至 [chat/errors.py](../../chat/errors.py#L36-L114) `REGISTRY`。
2. **关闭 PIN 时的槽位重包载体**：关闭 PIN 复用原 256-bit `rk_32B`、生成新 `kdf_salt` 并将 `recovery_key.slot_version += 1` 重包 `VMK_new` 与 `RootWrapKey_new`，`ichat-slot-update-v1` 的 `sha256_wrapped_payload_hex` 覆盖本次提交的完整重包载体（含 `recovery_key` 新包裹、新 `UserRootKeyEnvelope` 与新 `UserKeyVault`）。
3. **常规开发适配细节**：M2/M4 顺手落实 `forward_message_view` 对 v3 要求 `original_message_id` 与 `original_conversation_id` 成对校验、`get_file_metadata_view` 同步透出 `ciphertext_sha256`（主校验锚仍以已认证 `file_key_envelope` 为准），以及私聊发送/转发向发件方其他在线设备按设备投影 `MessageKeyWrap` 广播。
4. **已接受的安全模型边界**：关闭 PIN 不追溯关闭前已落盘的历史 DB+KMS 离线冷备（仅保护关闭后新轮换的密钥与新消息）；动态加载服务端页面的 Web/Electron/Android 壳不防服务端主动篡改前端代码（W3C WebCrypto Threat 3）。
