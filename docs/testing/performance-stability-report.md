# 性能与稳定性测试报告（P4 Test T18 / Issue #199）

> 日期：2026-12-21 · 原始数据：[perf-bench-20261221.json](perf-bench-20261221.json) · 可复现脚本：[perf_stability_bench.py](../../scripts/perf_stability_bench.py)。

## 1. 测试环境与口径

| 项目 | 实际值 |
| --- | --- |
| 操作系统 | Windows（本机复测环境） |
| 运行时 | Python 3.13 + Daphne（ASGI 单进程回环监听） |
| 数据库 | SQLite 3（独立临时文件，`transaction_mode = IMMEDIATE`） |
| 种子数据 | 2 名合成账号、1 个活跃私聊会话、40 条 Base64 合成密文消息 |
| 并发负载 | 每接口预热 4 次后，**8 并发线程 × 120 请求**（7 接口合计 **840 次真实 HTTP 请求**） |
| 重定向与断言 | 禁用 HTTP 自动重定向（`_NoRedirectHandler`）；仅 `HTTP 200` 计成功，登录态预检验证 `sessionid` 且离开 `/login/` |

复跑命令：

```powershell
.venv\Scripts\python.exe scripts/perf_stability_bench.py --requests 120 --concurrency 8 --output docs/testing/perf-bench-20261221.json
```

## 2. 实测结果（2026-12-21）

| 接口 | 总请求数 | 错误数 | 错误率 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/health/live/` | 120 | 0 | 0.00% | 517.5 | 13.95 | 23.23 | 32.36 | 35.94 |
| `/health/ready/` | 120 | 0 | 0.00% | 387.6 | 18.86 | 27.86 | 34.17 | 38.82 |
| `/login/?mode=password`（匿名） | 120 | 0 | 0.00% | 353.5 | 20.86 | 35.66 | 38.86 | 38.92 |
| `/`（已认证工作台） | 120 | 0 | 0.00% | 56.2 | 141.89 | 174.70 | 185.44 | 188.26 |
| `/api/conversations/` | 120 | 0 | 0.00% | 70.3 | 110.41 | 138.56 | 159.33 | 164.54 |
| `/api/conversations/1/messages/` | 120 | 0 | 0.00% | 64.7 | 120.40 | 150.46 | 153.40 | 176.61 |
| `/api/search/?q=bench` | 120 | 0 | 0.00% | 95.4 | 81.78 | 102.38 | 105.92 | 107.31 |

> 内存说明：Windows 下 `.venv\Scripts\python.exe` 为启动器垫片进程，直接采样其 PID 无法反映子进程 Daphne 真实 RSS，因此脚本按策略返回 `null`（不在报告中虚构或误报垫片进程内存）。在 Linux 生产/CI 环境运行同一脚本时，将直接从 `/proc/<pid>/status` 读取 `VmRSS`。

## 3. 结果分析与边界

- **可靠性**：840 次并发请求 **0 错误（0.00%）**，无 302 鉴权丢失、无 500 异常、无超时。
- **延迟表现**：轻量探针与匿名登录页 P95 均低于 **36 ms**；核心业务 JSON API（会话列表、消息历史、搜索）在单进程 SQLite 下 P95 均在 **102–151 ms**，工作台首页全量 SSR 渲染 P95 为 **174.70 ms**。
- **已知边界**：本基准测试使用单机回环 Daphne + SQLite（未模拟公网 TLS 延迟、多 worker PostgreSQL 16 + Redis 7 或数小时长稳压测）。后续可在云端预发布环境执行同脚本与 WebSocket 并发压测补充数据。
