# iChat Pro 总体测试计划（P4 Test T09 / Issue #190）

> 日期：2026-12-21 · 基线：`main`（PR #357 `0d56e99`）· 适用范围：Web / Windows Electron / Android Capacitor / Linux 云端部署。

## 1. 测试目标与范围

验证 iChat Pro 在功能正确性、端到端加密（E2EE）安全性、跨平台一致性、消息可靠性、部署隔离与可恢复性以及 UI 兼容性方面满足 [需求矩阵](../phase4/traceability-matrix.md)（114 条 `NEW-*` 需求）与课程验收要求。

| 层次 | 覆盖对象 | 主要工具/入口 |
| --- | --- | --- |
| 静态与格式门禁 | Python / JS / CSS 语法、ruff 致命规则、行尾空格、资源版本标签 | `scripts/check_quality.py`、`quality.yml` |
| 单元与协议测试 | Django 后端模型/视图/服务、E2EE V2/V3 加密与保险箱向量、Android JVM 策略 | `manage.py test`、`npm run test:e2ee`、`:app:testDebugUnitTest` |
| 集成测试 | PostgreSQL 16 + Redis 7 真实依赖、HTTP/WS 同步与幂等、Nginx/部署脚本 | `django.yml`（`integration`）、`deploy.tests.*` |
| 客户端与 E2E 测试 | Windows NSIS 安装/升级/卸载/桥接、双端加密收发、Android 模拟器向量与 UI 冒烟 | `windows-acceptance.yml`、`scripts/windows_stage.py`、`client-builds.yml` |
| 安全测试 | 秘密扫描、依赖 CVE 审计、密文边界审计、权限/会话/CSRF/CSP 回归 | `security-scan.yml`、`test_ciphertext_boundary`、`test_backend_audit_fixes` |
| 性能与弱网测试 | 并发 HTTP 延迟/RPS/错误率、断线补取、延迟与重启恢复 | `scripts/perf_stability_bench.py`、`scripts/online_sync_smoke.py` |
| 覆盖率门禁 | 核心后端（`accounts`/`chat`/`ichat_pro`）语句与分支覆盖率防回退 | `scripts/coverage_report.py`、`scripts/check_coverage_floor.py` |

## 2. 测试环境矩阵

| 环境 | 配置 | 用途 |
| --- | --- | --- |
| 本地开发/基准 | Windows + Python 3.13 + Node 24 + SQLite + Git Bash | 单元测试、JS E2E 回归、性能基准、本地浏览器核验 |
| GitHub Actions CI | Ubuntu (Python 3.13, Node 24, PG 16, Redis 7, KVM Android API 36) & Windows-latest | 强制合并门禁（6 项必需检查）与安装/升级/卸载验收 |
| 真实移动设备 | 小米 M2007J3SC (Android 12 API 31) & PHY110 (Android 16) | 切网重连、通知、文件选择保存、密钥库重装恢复 |
| 隔离演练环境 | `staging-drill.yml` 临时 PG 16 + Redis 7 + 合成配置 | 配置隔离、`HEAD -> HEAD^ -> HEAD` 发布回滚演练 |

## 3. 准入与准出标准

- **准入标准**：目标分支通过 `manage.py check`、`makemigrations --check --dry-run` 与 `git diff --check`；变更涉及静态资源时同步更新 `?v=` 缓存版本标签。
- **准出标准（合并与发布门槛）**：
  1. 6 项必需状态检查全部绿色：`javascript`、`test`、`integration`、`windows-installer`、`quality`、`coverage`。
  2. 扩展门禁通过：`windows-acceptance`、`android-jvm-tests`、`android-apk`、`android-instrumentation`、`dependency-policy`、`security-scan`。
  3. 高危/严重（High/Critical）安全漏洞在运行时依赖中清零，秘密扫描零泄露。
  4. 语句与分支覆盖率不得低于 `git HEAD` 已提交基线（`scripts/check_coverage_floor.py` 退出码 0）。
  5. 所有关键结论可由实际 CI run、测试日志或 JSON 报告复核，严禁虚构指标。

## 4. 风险与应对

| 风险 | 影响 | 缓解措施 |
| --- | --- | --- |
| UI 重构导致 E2E 选择器失效 | `windows-acceptance` 失败 | 将 E2EE 详情等核心入口收敛为稳定 ID 并配套 `event-dispatcher.js` 单元测试（PR #357） |
| 跨端加密参数/向量漂移 | 无法互解 | Web/Electron/Android 共用 `docs/phase4/e2ee-key-vault-vectors.json` 与 `scripts/vault_vector_check.js` |
| Maven Central / 代理瞬时抖动 | 模拟器任务偶发失败 | 仅对确认的瞬时网络错误重试单作业，不掩盖真实编译或断言错误 |
| SQLite 与 PostgreSQL 并发差异 | 生产死锁或事务中止 | CI `integration` 使用真实 PostgreSQL 16 + Redis 7，关键写入加嵌套 savepoint 与固定锁序 |

## 5. 关联文档

- [黑盒测试设计](blackbox-test-design.md) · [白盒测试设计](whitebox-test-design.md) · [安全测试报告](security-test-report.md)
- [性能与稳定性报告](performance-stability-report.md) · [弱网与故障报告](weak-network-fault-report.md) · [兼容性矩阵](compatibility-matrix.md)
