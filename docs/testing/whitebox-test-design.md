# 白盒测试设计（P4 Test T11 / Issue #192）

> 日期：2026-12-21 · 聚焦高风险安全与可靠性模块的语句、分支、条件、循环与异常路径设计（支撑 `NEW-TST-005` / `NEW-TST-008`）。

## 1. 高风险模块清单（`NEW-TST-008`）

| 模块 | 核心职责 | 高风险原因 |
| --- | --- | --- |
| `accounts/e2ee_access.py` | `session_access` 会话有效性、密码变更/停用吊销、`X-iChat-E2EE-Cap: v3` 强制校验 | 鉴权与降级防御 |
| `accounts/e2ee_vault.py` | VMK 保险箱、会话吊销、设备绑定与 `end_device_session` | 密钥访问控制 |
| `accounts/e2ee_views.py` | 根密钥安装、设备目录可见性隔离、快照一致性重试 | 跨用户数据隔离 |
| `chat/services/messaging.py` | HTTP/WS 统一事务写入、幂等重放、嵌套 savepoint `IntegrityError` 恢复 | 并发写入与防重复 |
| `chat/services/sync.py` | `ConversationEvent` 增量游标校验、过期重置、撤回/删除边界 | 离线同步正确性 |
| `static/js/authenticated-e2ee.js` | HPKE Auth / V3 MEK 封装、ECDSA P-256 签名与验签 | 密码学协议实现 |
| `static/js/e2ee-details.js` | 密文列严格选取（禁止跨列回退）、冲突优先级判定 | 防误导安全展示 |

## 2. 关键分支与异常路径设计

### 2.1 `chat/services/messaging.py` — 幂等与并发异常路径

- **正常新写入分支**：权限/参数校验通过 → 创建消息 → 写入附件密钥包装 → 累加未读 → 生成 `ConversationEvent` → 广播。
- **重放命中分支**：相同 `(sender, client_message_id)` 已存在 → 不重复累加未读/不重复广播/不重复生成事件 → 返回既有结果。
- **并发 `IntegrityError` 恢复分支**：两请求同时通过查询后插入冲突 → 内层 `with transaction.atomic():` savepoint 回滚 → PostgreSQL 事务保持健康（避免 `InFailedSqlTransaction`）→ 重新查询返回既有消息。
- **验证测试**：`chat/tests/test_backend_audit_fixes.py`、`django.yml` PostgreSQL 16 `integration` 作业。

### 2.2 `accounts/e2ee_access.py` — `session_access` 判定路径

- 空会话/损坏会话 → `get_decoded()` 捕获异常 → 返回 `REVOKED`。
- 用户 `is_active=False` 或密码哈希变化（`constant_time_compare` 失败）→ 返回 `REVOKED`。
- 已撤销设备访问敏感写入 → 返回 `device_revoked`（HTTP 401/403）。
- `ENFORCED` V3 账号缺少 `X-iChat-E2EE-Cap: v3` → 拒绝降级（HTTP 400 `unsupported_protocol_version`）。
- **验证测试**：`chat/tests/test_backend_audit_fixes.py`、`SessionAndAccessAuditTests`。

### 2.3 `chat/views.py` — `delete_account_view` 死锁预防与分支路径

- **锁顺序路径**：查询并排序 `group_conv_ids` → `Conversation.objects.select_for_update().order_by('pk')` → `ConversationMember.objects.select_for_update().order_by('conversation_id')`（与 `_lock_group_for_write` 完全一致，消除 PostgreSQL AB-BA 死锁）。
- **群主继承分支**：按显式 `Case/When`（`owner=0, admin=1, member=2`）与 `joined_at` 选取继任者；无其他活跃成员则置 `Conversation.Status.DELETED`。
- **会话清理分支**：调用 `revoke_all_user_sessions(user.pk, except_session_key=current)` + `end_device_session(user.pk, current)` 后再 `logout(request)`。

### 2.4 `static/js/e2ee-details.js` — 严格字段与冲突优先级

- **禁止跨列回退**：`algorithm === V3` 时只读 `body_ciphertext`；否则只读 `ciphertext`。任一列缺失直接判定不可用，绝不互相兜底。
- **冲突优先级**：同一信封内部 `conversation_id != group_id` 或内外 `conversation_type` 冲突 → 返回 `envelope_conflict`（优先于 `cross_conversation`）。
- **动态派发安全性**：`data-ichat-onclick` 必须符合 `event-dispatcher.js` CSP-safe 语法；回归测试用 `vm.runInNewContext` 加载真实 `event-dispatcher.js` 并验证实际从 `chat-sync.js` 提取的属性串。

## 3. 循环与边界路径

- `conversation_sync_view`：使用 `limit + 1` 判定 `has_more`；末尾缺失事件时绑定 `last_sequence = high_water`，避免客户端死循环拉取。
- `complete_upload_view`：按分块顺序计算 `offset_bytes` 并 `bulk_update`；最终校验 `merged_bytes == ef.total_size_bytes`，无论成功或异常均在 `finally` 清理临时文件。
- `lookup_devices`：读写前/后对比 `UserKeyVault.vault_version`，遇并发轮换自动重试一次。

## 4. 覆盖率数据

最新可复核语句与分支覆盖率由 `scripts/coverage_report.py` 自动生成并经 `scripts/check_coverage_floor.py` 门禁校验，详见 [coverage-report.md](../quality/coverage-report.md)。
