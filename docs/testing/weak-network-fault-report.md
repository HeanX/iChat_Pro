# 弱网与故障恢复测试报告（P4 Test T19 / Issue #200）

> 日期：2026-12-21 · 汇总自仓库可复核的自动化回归、隔离演练与真机实测记录。

## 1. 测试场景与真实证据汇总

| 场景类别 | 环境与注入条件 | 验证行为 | 证据来源 | 结论 |
| --- | --- | --- | --- | --- |
| **HTTP 延迟注入** | 本地 Daphne + SQLite，拦截两次补取请求并注入 **400 ms** 延迟 | 触发补取后约 0.5 s 恢复，再次补取无重复气泡 | `scripts/online_sync_smoke.py --weak-network`（见 [no-phone-20261215.md](no-phone-20261215.md)） | 通过 |
| **真机转发延迟** | 小米 Android 12 USB 专用转发链路，每次转发增加 **200 ms** 延迟 | 手机正常收发加密消息 | [android-apollo-p1-20261215.md](android-apollo-p1-20261215.md) | 通过 |
| **断线与恢复补收** | 断开现有连接并拒绝新连接，电脑发消息后恢复连接 | 断线期间显示 0 条，恢复后自动补收 1 条且电脑收到回复 | [android-apollo-p1-20261215.md](android-apollo-p1-20261215.md) | 通过 |
| **Wi-Fi / 蜂窝切网** | 小米 Android 12 真机两轮网络切换 | 隔离聊天自动重连、断线补收无重复 | [android-apollo-p0-20261215.md](android-apollo-p0-20261215.md) | 通过 |
| **服务重启恢复** | 重启本地 Daphne 服务 | 两端 WebSocket 自动重连，离线消息恰好显示 1 次 | [no-phone-20261215.md](no-phone-20261215.md) | 通过 |
| **多标签页并发重发** | 6 个 pre-opened Chromium 标签页 + Web Locks + 晚到 ACK | 仅 1 个标签页发出 pending outbox，晚到 ACK 后状态正确清理 | `scripts/online_sync_smoke.py`、`chat_connection.test.js` | 通过 |
| **上传/下载断点续传** | 3 块文件传完 1 块后中断 | 重试上传/下载均仅补齐剩余 2 块，SHA-256 与原件一致 | `upload_resume.test.js`、`download_resume.test.js`、[ichat-progress-20261215.md](ichat-progress-20261215.md) | 通过 |
| **退后台强停后补收** | Android 16 PHY110 切后台再强停，确认退出后电脑发消息 | 重启后无需重绑，离线消息计数为 1，电脑收到回复 | [ichat-progress-20261215.md](ichat-progress-20261215.md) | 通过 |
| **隔离发布与回滚演练** | GitHub Actions `staging-drill.yml`（PG 16 + Redis 7 临时容器） | `HEAD -> HEAD^ -> HEAD` 隔离切换、数据/配置隔离验证 | `main` `0d56e99` Run `50731467272`（**SUCCESS**） | 通过 |

## 2. 边界与后续关注项

- 本机与 USB 链路延迟注入未覆盖 IP 层随机丢包（如 `tc netem loss`）；公网抖动与弱网环境建议在后续联调中补充。
- 此前曾观察到 Android 16 “直接强停”（未先退后台）回到登录页的现象，已在 [current-status.md](../current-status.md) 中如实记录为待持续复查项。
