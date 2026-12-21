# iChat Pro 最终测试总结报告（P4 Test T22 / Issue #203）

> 编制日期：2026-12-21 · 代码基线：`main`（`7477926`，整合 PR #355–#359） · 适用范围：Web / Windows Electron / Android Capacitor / Linux 云端部署。
> 本报告全部数据均来自仓库内可复核的自动化测试输出、GitHub Actions CI 记录、JSON 基准快照与真机专项报告，严禁包含任何虚构指标。

## 1. 总体结论

**iChat Pro Phase 4 全部 78 项任务与核心质量门禁已实现闭环**（截至本报告合入并关闭 `#180`、`#181`、`#203`、`#205` 后，GitHub Open PR = **0**、Open Issues = **0**）。所有关键构建、跨端 E2EE、安全扫描、覆盖率防回退及安装升级测试均已接入持续集成并保持全绿：

- **PR #357（`0d56e99`）**：**12/12 CI 全绿**（修复 `Windows acceptance` 根因并合入 16 项后端安全与可靠性审计修复，`main` 6/6 工作流全绿）
- **PR #358（`339e54d`）**：**12/12 CI 全绿**（整合 Dependabot `#340`–`#346`：`Django 6.1.4`、`sqlparse 0.6.1`、`tzdata 2026.6`、`coverage 7.18.0`、`setup-node@v7`、`setup-java@v6`、`dependency-review-action@v5`）
- **PR #359（`7477926`）**：**14/14 CI 全绿**（接入 `secret-scan`、`dependency-audit`、`windows-acceptance-evidence`、`AppUiSmokeTest`、性能基准与 Phase 4 体系化测试报告）

## 2. 自动化测试与 CI 矩阵汇总

| 测试层 | 命令 / CI 作业 | 最新结果 | 覆盖重点 |
| --- | --- | --- | --- |
| 静态质量与格式门禁 | `quality`（`scripts/check_quality.py`、`test_check_quality.py`） | **通过**（8/8 单测 + 全量检查） | Python/JS 语法、ruff 致命规则、增量行尾空格 |
| 前端与 E2EE 协议回归 | `javascript`（`npm run test:e2ee`） | **457/457 通过** | HPKE Auth / V3 MEK、ECDSA 签名、保险箱向量、事件派发、断点续传、通知、竖屏/横屏布局 |
| 桌面端布局浏览器测试 | `windows-installer`（`desktop npm run test:layout`） | **54/54 通过** | 1260×720 / 900×480 / 400×720 / 1280×800 / 1440×900 / 1720×960 浅/深色 |
| 桌面端品牌与 NSIS 卸载 | `windows-installer`（`test:branding`、`test:installer`） | **通过** | 图标/版本/AUMID 与隔离卸载回归 |
| 后端全量与运维回归 | `test`（Django SQLite + `deploy/tests/*`） | **通过**（CI 全绿） | 账号、会话、权限、群组、文件、AI、密文边界（19/19）、后端审计修复（14/14）、运维脚本 |
| 真实依赖集成测试 | `integration`（PostgreSQL 16 + Redis 7） | **通过**（CI 全绿） | 迁移 `0001`–`0027`、并发 savepoint `IntegrityError` 恢复、真实 Redis 分发 |
| 覆盖率防回退门禁 | `coverage`（`coverage_report.py` + `check_coverage_floor.py`） | **通过**（17/17 门禁单测 + CI 绿灯） | 语句/分支覆盖率不低于 `git HEAD` 已提交基线（详见 [coverage-report.md](../quality/coverage-report.md)） |
| 演示脚本负向回归 | `scripts/test_demo_stage.py` | **57/57 通过** | E2EE 详情算法/密文片段/认证文案严格校验 |
| Windows 安装验收 | `windows-acceptance`（NSIS + Electron） | **通过**（PR #357/#358/#359 全绿） | `0.9.99 → 1.0.0` 原地升级保留数据、哈希一致、真实 `safeStorage`、双端加密收发与静默卸载 |
| Android JVM 单测 | `android-jvm-tests`（`:app:testDebugUnitTest`） | **通过**（PR #357/#358/#359 全绿） | `OriginPolicyTest`、`VmkKeystoreBridgeTest`、`NativeDocumentReadTest` |
| Android 模拟器检测 | `android-instrumentation`（API 36 KVM） | **通过**（PR #359 全绿） | `VaultVectorTest`（WebView 加密向量）+ `AppUiSmokeTest`（`MainActivity` JS WebView + `OriginPolicy`） |
| 隔离发布与回滚演练 | `staging-drill.yml`（临时 PG 16 + Redis 7） | **通过**（`main` `0d56e99` Run `50731467272`） | 配置/数据隔离与 `HEAD → HEAD^ → HEAD` 回滚 |
| 秘密扫描 | `secret-scan`（`gitleaks 8.24.2` SHA-256 校验） | **0 leaks**（PR #359 全绿） | 仅豁免已核实的测试向量、示例模板与头像校验 CSV |
| 运行时依赖审计 | `dependency-audit`（`pip-audit==2.9.0` + `npm audit`） | **通过**（PR #359 全绿） | `sqlparse 0.6.1` 清零全部 10 条 Python 告警；`mobile` 0 高危；`desktop` fail-closed 仅豁免构建期 `node-tar` |

## 3. 专项实测结果摘要

### 3.1 性能与稳定性（[performance-stability-report.md](performance-stability-report.md)）

通过 `scripts/perf_stability_bench.py` 在隔离 SQLite + 单进程回环 Daphne 下执行 **7 接口 × 120 请求（8 并发线程，共 840 次真实 HTTP 请求）**，禁用自动重定向且预检 `sessionid` 登录态：

- **错误率**：全部 7 个接口 **0 错误（0.00%）**。
- **核心指标**：`/health/live/` P95 **23.23 ms**（517.5 RPS）、`/health/ready/` P95 **27.86 ms**（387.6 RPS）、`/login/?mode=password` P95 **35.66 ms**（353.5 RPS）、`/api/search/?q=bench` P95 **102.38 ms**（95.4 RPS）、`/api/conversations/` P95 **138.56 ms**（70.3 RPS）、`/api/conversations/1/messages/` P95 **150.46 ms**（64.7 RPS）、`/` P95 **174.70 ms**（56.2 RPS）。

### 3.2 安全测试（[security-test-report.md](security-test-report.md)）

- 运行时 High/Critical 漏洞清零（GitHub Dependabot 告警由 50 降至 40，Python 告警清零；剩余 34 条高危为 `electron-builder` / `@capacitor/cli` 构建期 `node-tar`，不打包进入运行时产物）。
- 服务端密文边界审计 19/19 + 后端审计回归 14/14（共 **33/33**）全部通过；Nginx 上传前缀拦截、生产态 `wss://` CSP、改密/停用吊销会话、`delete_account_view` 固定锁序与 `end_device_session` 清理均已落地。

### 3.3 弱网、故障恢复与兼容性

- **弱网与故障**（[weak-network-fault-report.md](weak-network-fault-report.md)）：覆盖 400 ms HTTP 延迟注入、200 ms USB 真机转发延迟、断线补收、两轮 Wi-Fi/蜂窝切换、服务重启自动重连、6 标签页 Web Locks 幂等重发、上传/下载断点续传（3 块中断补 2 块）与退后台强停后补收。
- **跨平台兼容性**（[compatibility-matrix.md](compatibility-matrix.md)）：覆盖 Chromium（桌面/竖屏/横屏）、Windows Electron `1.0.0` NSIS 安装版、小米 Android 12 真机、Android 15 模拟器、PHY110 Android 16 真机与 CI Android 16 API 36 模拟器。

## 4. 缺陷闭环统计

| 批次 | 编号 | 级别与摘要 | 状态 |
| --- | --- | --- | --- |
| 课程中期/第四次实验 | BUG-001–BUG-006 | 晚 ACK 错行、显式公钥版本、NSIS 卸载前缀、通知预览泄露、侧栏滚动偏移、测试污染 `media/`（见 [缺陷跟踪清单](../course-testing/缺陷跟踪清单.md)） | **6/6 已关闭** |
| PR #357 安全与 CI 修复 | SEC-02–SEC-06 & E2EE 入口 | 改密/停用吊销、Nginx/CSP、`v3` 会话终止头、`delete_account_view` 锁序、`event-dispatcher.js` 派发吞点击与 `conv.is_secure` 动态晋升 | **全部已合入并验证** |
| PR #358 / #359 依赖与门禁 | SEC-01、SEC-07、SEC-08 | `sqlparse 0.6.1`、`gitleaks` SHA-256 校验与收窄白名单、fail-closed `desktop` `npm audit` | **全部已合入并验证** |

## 5. 已知边界与诚实声明

- 群公告（`GroupAnnouncement.content`）与举报正文（`ChatReport.details`）按设计为明文元数据；`UserLLMConfig.api_key` 为基于 `SECRET_KEY` 派生 Fernet 的服务端加密。
- 本地基准测试基于单进程 Daphne + SQLite（未测多 worker PostgreSQL 长稳与 IP 层随机丢包 `tc netem`）；Windows `.venv` 启动器垫片进程不反映子进程真实 RSS，报告中已显式记为 `null`。
- macOS / iOS 原生客户端、Safari / Firefox 全量矩阵及 Windows 商业代码签名不在本学期实测范围内。
- Android 完全退出（Force Stop）后的云推送已完成零明文唤醒原型设计（[android-cloud-push-research.md](../phase4/android-cloud-push-research.md)），尚未接入第三方云通道。
