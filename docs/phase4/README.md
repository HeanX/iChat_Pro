# Phase4 开发与验收入口

> 2026-12-14 更新。生产基线 `2ab2f0c`，历史评估按各文件记录日期查阅。

本学期 Phase4 范围是 Windows/Android 产品化、公网云部署、可靠通信、E2EE 增强与软件测试工程。沿用 P4 T01–T54 与 P4 Test T01–T24 共 78 项任务；早期 Channel/Bot/Agent 的同名 Phase4 是独立远期规划。

## 当前进度

原始任务 38/78 关闭，工程 31/54、测试 7/24。Android 和设备管理已有实现，WP04、WP05 仍待原生及跨端验收。各组件证据与未决事项见[项目现状](../current-status.md)。

## 阅读顺序

| 文档 | 用途 |
| --- | --- |
| [项目现状](../current-status.md) | 当前部署、CI、验收与限制 |
| [78 项任务](tasks.md) | 原始验收、依赖及 Issue 状态 |
| [114 条需求矩阵](traceability-matrix.md) | 逐条映射和证据边界 |
| [需求基线](requirements.md) | 原始目标与范围冲突处理 |
| [技术方案](technical-design.md) / [现行协议](protocol.md) | 代码入口、已实现契约及待做设计 |
| [E2EE 密钥管理与多端同步定稿方案](e2ee-key-management-plan.md) | v12 定稿冻结：根钥隔离保险箱、8 位 PIN/恢复密钥、6 步 SAS、v3 MEK 与 M0–M6 路线 |
| [E2EE 威胁模型](e2ee-threat-model.md) | ADR-P4-04：资产、信任边界、数据流、不可保存数据（Web/Windows；Android 未覆盖） |
| [Agent 工作包](agent-handoff.md) | 文件边界与交接规则 |
| [风险登记](risk-register.md) / [基线报告](baseline-report.md) | 原缺陷取证、处置与历史测试数据 |
| [完成审计](completion-audit-20261007.md) | 逐卡完成判定与不能关闭的原因 |

## 任务与证据规则

工程 P4 Txx 对应 #127+xx；测试 P4 Test Txx 对应 #181+xx（原卡 #128–#205）。重复卡 #207–#249 已按 Duplicate 关闭，增量证据回评原卡，未删除原任务。

领取前先核对分支、工作区、任务状态和验收缺口。已关闭任务优先回归，不重复领取“重新实现”；共享 chat.js、模型、迁移及依赖串行整合。常规修复在独立分支提交，PR 附实际检查结果。原生、Android、跨实例等缺证据项保持开放。

## 当前验证

生产 `2ab2f0c` 发布后冒烟通过。GitHub main `88fcca5` 的[同步前 CI](https://github.com/HeanX/iChat_Pro/actions/runs/49246912436)在桌面布局检查失败，本地生产代码也能复现。详见[本版验证](../current-status.md)及[密钥同步专项](online-key-sync.md)。

优先复验布局，再完成通知、文件、Android 原生、设备与跨端验收。发布成功记录尚不能覆盖跨实例恢复与全部 CI 门禁。
