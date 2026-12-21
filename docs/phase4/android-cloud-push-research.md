# Android 完全退出后的云推送研究与原型方案（P4 T30 / Issue #157）

> 状态：**研究与零明文原型设计已完成**（2026-12-21）。本报告对应 P2 调研要求：验证在不泄露任何 E2EE 明文、且推送失败绝不影响消息持久化的前提下，应用被系统回收或强停后的唤醒通知架构。

## 1. 现状边界

依据 [小米 Android 12 P1 联调报告](../testing/android-apollo-p1-20261215.md) 与 [Android 源码](../../mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java)：

- 当前通知路径为 **前台/后台 WebView 收到 WebSocket 或补取事件后触发本地通知**；
- 在系统强停（Force Stop）状态下，Android 会阻止任何广播与常规服务拉起，因此观察 3 秒内无系统通知，重开后通过增量游标（`ConversationEvent`）补收 1 条且无重复；
- 尚未接入 FCM / 厂商通道 / UnifiedPush 第三方云推送服务。

## 2. 候选通道对比

| 通道方案 | 国内可达性 | 系统强停/Doze 唤醒 | 隐私/明文风险 | 成本与依赖 | 建议 |
| --- | --- | --- | --- | --- | --- |
| **FCM（Firebase Cloud Messaging）** | 需 GMS/代理网络 | Doze 可唤醒；Force Stop 均不可唤醒 | 仅发空载荷 Wakeup 信号 | 需 `google-services.json` 与 Firebase 项目 | 海外/GMS 设备首选 |
| **UnifiedPush（自建 ntfy / Gotify）** | 可完全自建国内可达 | 依赖后台长连或系统白名单 | 完全自主可控、零第三方数据留存 | 无需 GMS，适合课程演示与私有化 | 开源私有化首选 |
| **厂商通道（小米/华为/OPPO/vivo）** | 国内最佳 | Doze 与划卡后台可达 | 仅发空载荷 Wakeup 信号 | 需企业资质与多套 SDK 集成 | 商业上架阶段可选 |

> Android 系统安全限制：无论哪种推送通道，用户手动“强停（Force Stop）”后均不会投递推送；“划掉后台任务/Doze 省电/进程被系统回收”场景下云推送可唤醒客户端执行补收。

## 3. 零明文唤醒协议契约（原型设计）

服务器在消息事务提交**之后**（`transaction.on_commit`），异步向独立唤醒队列投递最小信号，**绝不携带任何正文、昵称、摘要、文件名称或密文**：

```json
{
  "type": "ichat.wakeup",
  "version": 1,
  "conversation_id": 42,
  "event_seq": 108,
  "sent_at": "2026-12-21T04:00:00Z"
}
```

客户端被唤醒后的处理流：

```mermaid
sequenceDiagram
    participant S as iChat Server
    participant P as Push Relay (FCM / UnifiedPush)
    participant A as Android App (Native + WebView)
    S->>S: 1. 事务提交密文消息与 ConversationEvent
    S-->>P: 2. on_commit 异步发送无明文 wakeup（失败仅记指标）
    P-->>A: 3. 静默唤醒进程
    A->>S: 4. 带 Session 调用 /api/conversations/{id}/sync/
    S-->>A: 5. 返回密文事件
    A->>A: 6. 本地 VmkKeystoreBridge 解锁并解密
    A->>A: 7. 按静音与预览开关展示本地通知
```

## 4. 安全与可靠性保证

1. **零 E2EE 明文泄露**：推送载荷仅包含 `conversation_id` 与递增序号 `event_seq`，推送服务商与网络中间人无法获知消息内容、发送者身份或文件名。
2. **故障隔离（不影响持久化）**：推送派发严格挂在 `transaction.on_commit` 异步任务中，设短超时与有限重试；若推送网关超时、凭证失效或返回 5xx，仅记录告警计数，消息与 `ConversationEvent` 持久化状态不受任何影响。
3. **重复/乱序幂等**：客户端按 `(conversation_id, event_seq)` 与本地消息 `id` 去重，多次唤醒不会产生重复通知或重复气泡。
4. **隐私开关与未解锁保护**：若本机 VMK 未解锁或用户关闭预览，通知仅展示通用文案“收到一条新消息”；若会话已静音，则静默同步不弹窗。

## 5. 接入清单（后续工程实施）

- 后端：新增 `PushDeviceToken` 模型与注册/注销接口（绑定用户与设备 ID，登出/撤销设备时同步删除）+ 异步 `dispatch_wakeup()`（含超时熔断）。
- Android：在 `mobile/android/app/build.gradle`（已有 `google-services.json` 可选检测逻辑）接入 FCM 或 UnifiedPush Receiver，收到 `ichat.wakeup` 后拉起本地同步并在未解锁/失败时优雅回退。
