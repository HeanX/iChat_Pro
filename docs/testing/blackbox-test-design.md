# 黑盒测试设计（P4 Test T10 / Issue #191）

> 日期：2026-12-21 · 方法覆盖：等价类划分、边界值分析、判定表法、状态转换法、端到端场景法。所有用例均一一映射到仓库中可执行的真实测试模块。

## 1. 等价类划分（Equivalence Partitioning）

| 功能点 | 有效等价类 | 无效等价类 | 对应测试文件 |
| --- | --- | --- | --- |
| 身份公钥上传 | 合法 P-256 SPKI Base64 | 空值、非 Base64、非 P-256、超长字符串 | `chat/tests/test_ciphertext_boundary.py` |
| 加密文件大小初始化 | `1 <= size <= 100 MiB` | `0`、负数、`>100 MiB`、非整数、布尔值 | `chat/tests/test_backend_audit_fixes.py`、FileApiHttpTests |
| 会话自动删除时长 | `disabled=True` 或合法正整数秒 | 布尔值 `true`、`float('inf')`、负数、超大值 | `chat/tests/test_backend_audit_fixes.py` |
| 恢复码与凭据派生 | 合法 Base32 恢复码 | 截断、篡改校验位、非法字符、空串 | `chat/tests/js/e2ee_vault_vectors.test.js`、`VaultVectorTest.java` |
| Android 原生 Origin | 精确匹配 `https://chat.20060810.xyz:8443` | `http://`、不同端口、`javascript:`、`data:`、foreign `blob:` | `OriginPolicyTest.java`、`AppUiSmokeTest.java` |

## 2. 边界值分析（Boundary Value Analysis）

| 对象 | 边界测试点 | 预期结果 | 对应测试 |
| --- | --- | --- | --- |
| 加密分块合并大小 | `merged_bytes == total_size_bytes` / `merged_bytes < total_size_bytes` / 超限 | 相等通过，不等返回 `invalid_file_metadata` 并清理临时文件 | `chat/tests/test_backend_audit_fixes.py` |
| WebSocket 帧体积 | `<= 2 MiB` / `> 2 MiB` | 快速长度拦截返回 `invalid_payload`，不触发大内存 UTF-8 拷贝 | `chat/consumers.py` + `chat/tests/test_backend_audit_fixes.py` |
| E2EE 详情密文片段 | 短密文（16 字符）/ 长密文（92 字符）/ 非 Base64 | 短密文最多展示一半（8 字符）；长密文上限 16 字符；非 Base64 不展示 | `chat/tests/js/e2ee_details.test.js` |
| 桌面 `safeStorage` IPC | 2 MiB 边界、损坏 `enc:`、无前缀密文 | 往返一致；畸形/无前缀密文明确拒绝 | `scripts/windows_stage.py`、`chat/tests/js/desktop_file_io.test.js` |
| 批量设备查询 `user_ids` | 1 个 / 100 个 / 0 个 / 101 个 / 含布尔值 | 1~100 合法；其余返回 `invalid_payload` | `accounts/e2ee_views.py`、`chat/tests/test_backend_audit_fixes.py` |

## 3. 判定表法（Decision Table）

### 私聊/群聊消息发送与 E2EE 详情认证结论

| 条件：携带逐条设备签名 | 条件：信任记录匹配 | 条件：无安全告警 | 详情页认证结论 | 对应测试 |
| :---: | :---: | :---: | --- | --- |
| 是（V3） | 是 | 是 | `已通过认证` | `e2ee_details.test.js` |
| 是（V3） | 否 / 变更 | 否 | `信任记录未匹配` / 警告 | `e2ee_details.test.js` |
| 否（V2 HPKE） | — | — | `无法判定`（绝不声称已通过签名认证） | `e2ee_details.test.js`、`test_demo_stage.py` |
| 否（旧版 AES-GCM） | — | — | `未认证（旧版格式）` | `e2ee_details.test.js` |

### 权限与拉黑判定

| 请求方角色 | 目标关系 | 是否允许发起私聊 / 查询设备目录 | 对应测试 |
| --- | --- | --- | --- |
| 自己 | 自己 | 允许 | `accounts/e2ee_views.py` |
| 已加联系人 | 未拉黑 | 允许 | `test_backend_audit_fixes.py` |
| 已加联系人 | 任意一方拉黑 | 拒绝 / 隐藏在线状态 | `test_backend_audit_fixes.py` |
| 陌生人 | 无共同活跃群 | 拒绝查询设备目录 | `test_backend_audit_fixes.py` |

## 4. 状态转换法（State Transition）

1. **消息状态机**（只前进不回退）：`sending` → `sent` → `delivered` → `read`；`sending` → `failed`（超时），晚到 ACK 仍可推进为 `sent`；撤回/个人删除进入终态后，迟到解密结果不得复活原文（验证：`chat_connection.test.js`、`notification_integration.test.js`、`detail_backfill.test.js`）。
2. **密钥保险箱与会话状态机**：`未初始化` → `已初始化未确认备份` → `已解锁` → `普通退出/锁定` → `SAS 六位码绑定 / 恢复码解锁`；改密或停用用户后 `session_access` 立即变为 `REVOKED`（验证：`key_vault_m3.test.js`、`test_backend_audit_fixes.py`）。
3. **分块上传续传状态机**：`created` → `uploading`（中断后刷新保留）→ `merged` → `message_acked`；取消上传后，并发的持久化回调不得复活已取消记录（验证：`upload_resume.test.js`、`download_resume.test.js`）。

## 5. 端到端业务场景（Scenario Tests）

| 场景编号 | 场景描述 | 自动化/验收入口 |
| --- | --- | --- |
| SC-01 | 双端登录 → 初始化密钥库 → 中文 E2EE 文本双向收发 → 双向图片/文件 SHA-256 核验 → 顶栏锁形徽章打开加密详情对照服务端密文 | `scripts/demo_stage.py --check`、`scripts/windows_stage.py --check` |
| SC-02 | Windows 安装旧版 `0.9.99` → 写入用户数据标记 → 原地升级新版 → 标记保留且哈希一致 → 静默卸载 | `.github/workflows/windows-acceptance.yml` |
| SC-03 | 六标签页并发重发 pending outbox，Web Locks 保证恰好投递一次 | `scripts/online_sync_smoke.py` |
| SC-04 | 弱网延迟注入 + 服务重启后自动重连补取且无重复气泡 | `scripts/online_sync_smoke.py --weak-network` |
| SC-05 | Android 12 小米真机 Wi-Fi/蜂窝切换、通知静音与跳转、文件保存与回传、设备撤销 | `docs/testing/android-apollo-p0-20261215.md`、`android-apollo-p1-20261215.md` |
