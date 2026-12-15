# PR #339 发布验收 · 2026-12-15

> 历史记录 · 保留当次环境和统计。后续结果见[跨端实测与加密解析](ichat-progress-20261215.md)和[真机验收](android-real-device-20261215.md)。

[合并请求与最新检查](https://github.com/HeanX/iChat_Pro/pull/339/checks)记录本次发布候选版本。以下云端链接对应修订前的 c7e0e13，最终检查按合并请求头提交核对。

- #173 [覆盖率检查](https://github.com/HeanX/iChat_Pro/actions/runs/49441684536) 对照 Git 中保存的覆盖率基线，低于阈值会失败。main 的六项必需检查已包含 coverage。#193 的课程目标另行验收。
- #175 [构建归档](https://github.com/HeanX/iChat_Pro/actions/runs/49441684792) 提供 android-debug-apk 和 windows-nsis-installer，附版本、提交、SHA-256 与构建记录。Android 模拟器和 JVM 测试通过。Windows [安装升级](https://github.com/HeanX/iChat_Pro/actions/runs/49441684652) 使用合成旧版和数据标记，签名、自动更新和真实通知仍待验。
- [后端测试](https://github.com/HeanX/iChat_Pro/actions/runs/49441684535) 区分主动退群和被移除，覆盖重进后的历史文件可见性、不同阅读者的到期时间及旧消息格式。未验实体手机。
- 隔离测试的验证码和重置邮件均由收件人截图确认进入 Gmail。未使用生产账户重置密码。

## 异常退出与补发

在安装 Playwright 及 Chromium 的测试环境运行以下命令。

```sh
node chat/tests/js/chat_connection.test.js
python scripts/online_sync_smoke.py --weak-network --reliability-soak --soak-rounds=3 --crash-profile
```

本地临时数据库和独立浏览器配置。先注入 HTTP 请求中断、延迟和服务重启，再模拟发送后未收到确认。奇数轮主动移除 localStorage 镜像，保留 IndexedDB。初版 10 轮、复审修订后 3 轮均逐条恢复，接收端未观察到重复。修订后另测同 ID 重封装时任一镜像滞后、旧拒绝记录残留，均恢复新密文。两个聊天脚本同时更新缓存版本。测试只涵盖同一登录会话，网络层丢包、长稳和实体设备恢复仍待验。
