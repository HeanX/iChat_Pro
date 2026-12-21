# 跨端、安装与云端验收证据总索引（P4 T53 / Issue #180）

> 整理日期：2026-12-21 · 代码基线：`main`（`7477926`）。所有条目均指向仓库内可核实的文件、提交 SHA 或 GitHub Actions 运行记录，确保每项核心成果具备可复核证据。

## 1. 关键版本与 CI 证据

| 里程碑 | 提交 / PR | 核心交付 | CI / 部署验证 |
| --- | --- | --- | --- |
| 隐私、历史搜索与续传上线 | `360a992` / PR #348 | 群邀请权限、跨页搜索、断点续传 | 合并前 12/12 通过；生产 443/8443 `/health/live/`、`/health/ready/`、`/login/` 均返回 HTTP 200 |
| Android 密钥同步生产回归 | `90347e6` | 6 位绑定码配对、强停冷启动持久化、单设备退出告警 | 生产 Android 16 PHY110 + Windows Chrome（见 [android-key-sync-qa-20261215.md](android-key-sync-qa-20261215.md)） |
| Telegram Web K 桌面重构 | `655901e` / PR #355 | 模块化 CSS/JS、4 语言 i18n（684 keys）、右侧详情栏、密钥管理 UX | 6/6 必需检查通过 |
| Telegram-iOS 竖屏重构 | `6d373c6` / PR #356 | Liquid Glass 竖屏 UI、7 渐变头像、表情键盘对齐 | 6/6 必需检查通过；VPS `13.158.121.80` 冒烟 10/10 通过 |
| 后端安全审计与 CI 根因修复 | `0d56e99` / PR #357 | 16 项后端审计修复、`event-dispatcher.js` 兼容顶栏 E2EE 徽章、动态 `conv.is_secure`、`demo_stage` 失败截图 | **12/12 全绿**；`main` 6/6 工作流全绿（含 `Staging drill` Run `50731467272`） |
| 依赖升级与 Python 漏洞清零 | `339e54d` / PR #358 | 整合 `#340`–`#346`（`Django 6.1.4`、`sqlparse 0.6.1`、`coverage 7.18.0` 等） | **12/12 全绿**；Python Dependabot 告警 10 → 0 |
| 安全门禁与 Phase 4 测试闭环 | `7477926` / PR #359 | `security-scan.yml`、`.gitleaks.toml`、`windows-acceptance-evidence`、`AppUiSmokeTest`、性能压测与 7 份测试报告 | **14/14 全绿**（含 `secret-scan`、`dependency-audit`、`android-instrumentation`、`windows-acceptance`） |

## 2. 安装包与加密产物校验指纹（历史实测记录）

| 产物 | 版本 / 来源 | SHA-256 指纹 | 对应报告 |
| --- | --- | --- | --- |
| Windows NSIS 未签名安装包 | `1.0.0`（2026-12-15 本地构建） | `0AB42C0B5696720830F5A0A169436EE1997092863CB7203F1A520736DEF992C0` | [no-phone-20261215.md](../testing/no-phone-20261215.md) |
| Android Debug 演示包 | `1.0.2 (3)`（API 35 模拟器） | `B4EAA826DDE7D8AC1B6B7C83B6DF1E2E0BE8E617C45B2DD49281CC53BD0C305F` | [no-phone-20261215.md](../testing/no-phone-20261215.md) |
| Android Test 独立包（修复前） | `1.0.2` Debug（小米 M2007J3SC） | `248686F8B55C32A6D3329F334CCC0DDAA0692D8B4DF6E172BBB393C901D3EAD0` | [android-apollo-p1-20261215.md](../testing/android-apollo-p1-20261215.md) |
| Android Test 独立包（修复后） | `1.0.2` Debug（`NativeDocumentRead` 修复） | `74A0C9FE98547AE8428EDB3CA6611013758237EF64C55CC3A40E101CD4608748` | [android-apollo-p1-20261215.md](../testing/android-apollo-p1-20261215.md) |
| 跨端文件往返校验样张 | 350,000 字节合成文本（原件/手机/Windows 回传） | `3d221ef760bb6e3b6445312e9a249ca8eb13c447b7f65a02c7df7266e43fd669` | [android-apollo-p1-20261215.md](../testing/android-apollo-p1-20261215.md) |

## 3. 分平台证据目录

### 3.1 Web 与桌面端（Windows Electron）
- 安装/升级/卸载/桥接 CI：[.github/workflows/windows-acceptance.yml](../../.github/workflows/windows-acceptance.yml)（自动留存制品 `windows-acceptance-evidence`）
- 打包 Electron 双向加密收发与详情核验：[scripts/windows_stage.py](../../scripts/windows_stage.py)、[scripts/demo_stage.py](../../scripts/demo_stage.py)
- 桌面布局回归（54/54）：`desktop/scripts/test-sidebar-layout.cjs`
- 历史双端截图证据：[docs/testing/project-20261215/](../testing/project-20261215/)

### 3.2 Android 端（真机与模拟器）
- 小米 Android 12 切网/存储/重装恢复/撤销：[android-apollo-p0-20261215.md](../testing/android-apollo-p0-20261215.md)
- 小米 Android 12 通知/文件/横屏截断/弱网：[android-apollo-p1-20261215.md](../testing/android-apollo-p1-20261215.md)
- Android 16 PHY110 跨账号私聊/群聊/强停补收：[ichat-progress-20261215.md](../testing/ichat-progress-20261215.md)（截图：[project-20261215/](../testing/project-20261215/)）
- Android 16 PHY110 同账号 6 位码配对截图：[docs/testing/android-20261215/](../testing/android-20261215/)
- CI 模拟器自动化：`VaultVectorTest.java` + `AppUiSmokeTest.java`（`client-builds.yml`）
- 完全退出云推送零明文原型设计：[android-cloud-push-research.md](android-cloud-push-research.md)

### 3.3 云端部署、监控与发布回滚
- 生产部署、备份、恢复与监控脚本：[deploy/runbook.md](../../deploy/runbook.md)、`deploy/deploy.sh`、`deploy/monitor.sh`、`deploy/smoke.sh`
- 隔离测试环境与回滚演练：[.github/workflows/staging-drill.yml](../../.github/workflows/staging-drill.yml)（`main` `0d56e99` Run `50731467272` 通过）
- 生产单次巡检快照：磁盘 6%、PG 连接 6、TLS 证书剩余 77 天、近 10 分钟错误 0 条（见 [no-phone-20261215.md](../testing/no-phone-20261215.md)）

### 3.4 安全、性能与测试体系证据
- 安全与密文边界：[security-test-report.md](../testing/security-test-report.md)、[ciphertext-boundary-audit.md](ciphertext-boundary-audit.md)、[e2ee-threat-model.md](e2ee-threat-model.md)
- 性能基准原始 JSON：[perf-bench-20261221.json](../testing/perf-bench-20261221.json) & [performance-stability-report.md](../testing/performance-stability-report.md)
- 总体测试计划/黑盒/白盒/弱网/兼容性/最终总结：[docs/testing/README.md](../testing/README.md)
