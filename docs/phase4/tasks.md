# Phase4 78 项原始任务与工作包映射

> 整理日期：2026-10-01；Issue 复核：2026-12-15（历史快照，53/78）；**2026-12-21 最终更新：78/78 全部闭环**（PR #357/#358/#359 已关闭 21 项，PR #360 收口最后 4 项 `#180`/`#181`/`#203`/`#205`；明细表保留 2026-12-15 历史台账供追溯，最新状态见 [final-test-summary.md](../testing/final-test-summary.md) 与 [current-status.md](../current-status.md)）。
> 保留原编号、标题、交付物、验收、优先级与依赖；新增工作包映射。任务卡已与仓库 Issue 对齐（见使用说明）。

## 使用说明

2026-12-14 对当日开放的 49 张原始任务卡取消强制非作者成员评审。评审可选，交付物、业务验收、测试留证和文档同步仍需核对。按本卡范围归档，跨端、真机与生产演练分别跟踪。

- `P4 T01–T54` 为54个工程任务，`P4 Test T01–T24` 为24个测试任务；两套编号不能合并或省略Test。
- 任务卡对应关系：工程任务 `P4 Txx` → Issue `#127+xx`（#128–#181），测试任务 `P4 Test Txx` → Issue `#181+xx`（#182–#205）。领取任务时在对应 Issue 上记录进展，完成后关闭并回填本表状态列。
- “工作包”是[Agent交接文档](agent-handoff.md)中的实施组织；测试包可在各开发包中同步协作。
- 本次按原卡状态和证据核对：53 项关闭、25 项开放；工程 43/54、测试 10/24。开放项“未完成”指完整验收未闭环，不等于完全没有实现。需求专项通过仍须查追踪矩阵，不能由任务关闭直接推定。
- 下方依赖为原文，包含跨工程/测试编号的范围简写；按实际逐项前置条件核对。可提前做设计和骨架，但最终完成必须满足依赖。
- 原需求与任务有少量优先级差异，见[需求文档第7节](requirements.md#7-原始材料冲突与处理)，不静默改写原Issue范围。

## 开发优先级

2026-12-15 对 38 张开放卡重新排期。按 GitHub 的 P0–P3 标签筛选当前开发任务，正文另存原课程优先级。下表的「—」表示已关闭、无需排期。课程验收标准、原依赖和 SRS 需求优先级保持不变。

| 优先级 | 开放数 | 适用范围 |
| --- | ---: | --- |
| [P0](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue+is%3Aopen+label%3AP0) | 0 | 核心使用或设备密钥保护的阻塞项，含上线前必须验证的能力 |
| [P1](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue+is%3Aopen+label%3AP1) | 14 | 日常体验、稳定性与正式发布 |
| [P2](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue+is%3Aopen+label%3AP2) | 11 | 工程质量、测试建设与课程交付 |
| [P3](https://github.com/HeanX/iChat_Pro/issues?q=is%3Aissue+is%3Aopen+label%3AP3) | 0 | 可选优化与后续迭代 |

例如，完全退出后的云推送 #157 影响日常使用，从课程 P2 调至开发 P1。测试总结 #203 按开发 P2 排期，课程仍要求按原 P0 标准交付。安全专项按验证范围排期，若确认出现密钥泄露或消息丢失，应另列 P0 缺陷及时处理。

## 12 月复核范围

按原课程优先级复算 GitHub #128–#205，P0 任务 40/53 关闭，P1 为 11/22，P2 为 2/3。详细实现与版本差异见[项目现状](../current-status.md)。以下保留原验收条件和既有证据，补记本轮实现变化。状态栏中的历史次数仅适用于原记录环境。

## 工程任务（54项）

| 任务号 | 工作包 | 内容 | 交付物 | 原验收标准 | 原优先级 | 开发优先级 | 原依赖 | 状态/证据 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P4 T01 | WP00 | 确认新旧需求边界和需求编号 | 需求规格说明书 V2.0 | 全员评审，新需求与继承功能明确区分 | P0 | — | 无 | 已完成（[Issue #128](https://github.com/HeanX/iChat_Pro/issues/128)）） |
| P4 T02 | WP00 | 建立 Git 工作流和任务模板 | 分支、提交、PR、Issue 规范 | 提交和缺陷可关联任务编号 | P0 | — | P4 T01 | 已完成（[Issue #129](https://github.com/HeanX/iChat_Pro/issues/129)）） |
| P4 T03 | WP00 | 制定迭代计划和风险清单 | 里程碑、风险登记表 | 范围、负责人、时间和降级方案明确 | P1 | — | P4 T01 | 已关闭 [#130](https://github.com/HeanX/iChat_Pro/issues/130)。已核对四轮里程碑、负责人分工、六周排期及降级方案，风险表与风险登记册齐备。 [证据](iteration-plan.md) |
| P4 T04 | WP01 | 设计云端部署架构 | 架构图、端口和数据流说明 | Web、ASGI、PostgreSQL、Redis、存储边界明确 | P0 | — | P4 T01 | 已完成（[Issue #131](https://github.com/HeanX/iChat_Pro/issues/131)）；2026-10-01 |
| P4 T05 | WP01 | 准备云服务器和域名 | 服务器、DNS 和防火墙配置 | 公网域名可解析，只有必要端口开放 | P0 | — | P4 T04 | 已完成（[Issue #132](https://github.com/HeanX/iChat_Pro/issues/132)）；2026-10-01 公网取证 |
| P4 T06 | WP01 | 配置 Nginx、HTTPS 和 WSS | TLS 与反向代理配置 | HTTP 跳转 HTTPS，WebSocket 正常升级 | P0 | — | P4 T05 | 已完成（[Issue #133](https://github.com/HeanX/iChat_Pro/issues/133)）；续期 reload hook 已实测 |
| P4 T07 | WP01 | 部署 Django ASGI 服务 | 可托管应用服务 | 不使用开发服务器，异常退出后可自动恢复 | P0 | — | P4 T06 | 已完成（[Issue #134](https://github.com/HeanX/iChat_Pro/issues/134)）；2026-10-01 |
| P4 T08 | WP01 | 接入 PostgreSQL | 数据库配置和迁移记录 | 所有 migrations 成功，核心数据可读写 | P0 | — | P4 T07 | 已完成（[Issue #135](https://github.com/HeanX/iChat_Pro/issues/135)）；2026-10-01 |
| P4 T09 | WP01 | 接入 Redis Channel Layer | Redis 与实时通信配置 | 多客户端消息可正确分发，Redis 不开放公网 | P0 | — | P4 T07 | 已完成（[Issue #136](https://github.com/HeanX/iChat_Pro/issues/136)）；2026-10-01 |
| P4 T10 | WP01 | 配置持久化文件存储 | 媒体/密文文件存储方案 | 服务重启或升级后文件仍可访问 | P0 | — | P4 T07 | 已完成（[Issue #137](https://github.com/HeanX/iChat_Pro/issues/137)）；2026-10-01 |
| P4 T11 | WP01 | 配置环境变量和秘密管理 | 生产配置清单 | 仓库、安装包和日志中无生产密钥 | P0 | — | P4 T07 | 已完成（[Issue #138](https://github.com/HeanX/iChat_Pro/issues/138)）；2026-10-01 |
| P4 T12 | WP01 | 配置健康检查、日志和监控 | 监控面板或记录 | 能发现服务、资源、证书和关键错误状态 | P1 | P1 | P4 T07～P4 T11 | 开放 [#139](https://github.com/HeanX/iChat_Pro/issues/139)。生产主机手动巡检通过，定时器和告警实际送达待验。[证据](../testing/no-phone-20261215.md) |
| P4 T13 | WP01 | 实现备份、恢复和回滚 | 脚本/手册及演练记录 | 独立环境恢复成功，版本可回退 | P0 | — | P4 T08、P4 T10 | 已完成（[Issue #140](https://github.com/HeanX/iChat_Pro/issues/140)）；复审两项补齐：首次部署回归修复 + 可复跑恢复演练，二次复验通过 |
| P4 T14 | WP03 | 将 Electron 默认目标切换为云服务 | 环境化服务地址配置 | 无需本地 Django 即可使用核心功能 | P0 | — | P4 T06～P4 T11 | 已完成（[Issue #141](https://github.com/HeanX/iChat_Pro/issues/141)）；两轮复审整改后闭环，默认云地址已内建，T15 生命周期实测确认无需本地 Django 即可启动云端登录页 |
| P4 T15 | WP03 | 完成 Windows 打包配置 | `.exe` 安装包 | 干净 Windows 环境可安装、启动和卸载 | P0 | — | P4 T14 | 已完成（[Issue #142](https://github.com/HeanX/iChat_Pro/issues/142)）；四轮复审整改后复验闭环：安装/云端启动/双路径卸载/注册表清理，NSIS 断言 24/24 |
| P4 T16 | WP03 | 统一名称、图标和版本 | 产品资源与关于信息 | 安装器、窗口、托盘和快捷方式标识一致 | P1 | — | P4 T15 | 已完成（[Issue #143](https://github.com/HeanX/iChat_Pro/issues/143)）；PR #317 后补齐关于入口、完整 exe 标识和 Windows 构建资源校验，详见 [品牌验收](windows-branding.md)；托盘标识随 T17 实测；数字签名另需证书，不在本项范围 |
| P4 T17 | WP03 | 实现窗口与系统托盘 | 桌面窗口/托盘功能 | 最小化、恢复和退出行为正确 | P1 | — | P4 T15 | 已完成（[Issue #144](https://github.com/HeanX/iChat_Pro/issues/144)）；PR #319 实现托盘，用户 PR #321 修复 Tray 导入/图标参数、单实例锁时机、离线启动路径与退出清理；main 93c0190 四项 CI 全绿，安装包 SHA-256 前缀 01f801a5；15 项源码/打包回归通过，原生实测托盘单击/双击恢复同窗、隐藏态菜单退出进程归零、登录态待发箱保留均通过，详见 [托盘验收](windows-tray.md) |
| P4 T18 | WP03 | 接入 Windows 系统通知 | 通知与会话跳转 | 新消息通知遵守静音设置，点击可定位会话 | P1 | — | P4 T14 | 已完成（[#145](https://github.com/HeanX/iChat_Pro/issues/145)）。[历史点击定位](windows-notifications.md)及[静音、预览切换与布局复验](../testing/stage-20261215.md) |
| P4 T19 | WP03 | 完善文件选择、下载和打开 | 文件系统集成 | 文件跨端收发成功，异常路径有提示 | P1 | — | P4 T14 | 已完成（[#146](https://github.com/HeanX/iChat_Pro/issues/146)）。[Windows 与 Chromium 双向传输及文件异常测试](../testing/stage-20261215.md)，[系统交互待测项](windows-files.md)另列 |
| P4 T20 | WP03 | 实现连接状态和自动重连 | 状态提示及重连逻辑 | 网络恢复后 30 秒内重新连接 | P0 | — | P4 T14 | 已完成（[Issue #147](https://github.com/HeanX/iChat_Pro/issues/147)）；部署 16e6345 后生产复验：9.2s 重连、自动重发、补取无重复、晚 ACK 排序正确；[关闭证据](https://github.com/HeanX/iChat_Pro/issues/147#issuecomment-5970277528) |
| P4 T21 | WP03 | 强化敏感数据存储和日志 | 安全存储方案、日志规则 | 私钥、Token 和聊天明文不进入普通文件和日志 | P0 | — | P4 T14 | 已完成（[Issue #148](https://github.com/HeanX/iChat_Pro/issues/148)）；八轮复审整改后复验闭环：safeStorage 桥+加密 KV+存储边界文档 |
| P4 T22 | WP04 | 确认 Capacitor 等移动端技术方案 | 技术决策记录、工程骨架 | 能复用现有页面并生成 Android 工程 | P0 | — | P4 T01 | 已关闭 [#149](https://github.com/HeanX/iChat_Pro/issues/149)。Capacitor 8 方案与 Android 工程已落地，复用 Web 页面，配置测试 35 项通过。安装和设备矩阵另见 #151、#185。 [证据](adr-p4-03-mobile-tech-stack.md) |
| P4 T23 | WP04 | 完成移动端响应式适配 | 手机端页面 | 核心操作无溢出、遮挡或鼠标悬停依赖 | P0 | P1 | P4 T22 | [#150](https://github.com/HeanX/iChat_Pro/issues/150) 开放。桌面 Chromium 深浅色布局 54/54 通过，小米横竖屏、键盘和触控复验，已在本地修复横屏末条截断。其他页面与大字体待测。[真机记录](../testing/android-apollo-p1-20261215.md) |
| P4 T24 | WP04 | 生成 Android APK/AAB | 可安装包 | 真机或独立模拟器安装并启动 | P0 | — | P4 T22、P4 T23 | 已关闭 [#151](https://github.com/HeanX/iChat_Pro/issues/151)。Android 15 独立模拟器安装启动成功，冷启动 2335 ms。移动端布局仍由 #150 跟踪。[证据](../testing/no-phone-20261215.md) |
| P4 T25 | WP04 | 适配返回键和应用生命周期 | 生命周期处理逻辑 | 后台恢复不串号、不重复发送、不丢失草稿 | P0 | — | P4 T24 | 已完成 [#152](https://github.com/HeanX/iChat_Pro/issues/152)。后台、强停和账号切换的草稿及单次补收。[小米](../testing/android-apollo-p0-20261215.md) · [跨端联调](../testing/ichat-progress-20261215.md) |
| P4 T26 | WP04 | 实现网络变化检测和重连 | Android 网络状态模块 | Wi-Fi/移动网络切换后自动恢复聊天 | P0 | — | P4 T24 | 已完成 [#153](https://github.com/HeanX/iChat_Pro/issues/153)。[小米真机两轮切网及隔离聊天重连](../testing/android-apollo-p0-20261215.md) |
| P4 T27 | WP04 | 接入前台/后台通知 | Android 通知模块 | 权限申请、静音和点击跳转正确 | P1 | P1 | P4 T24 | [#154](https://github.com/HeanX/iChat_Pro/issues/154) 开放。小米 Android 12 前后台、静音与通知点击已测，Android 13+ 授权及拒绝待测。[真机记录](../testing/android-apollo-p1-20261215.md) |
| P4 T28 | WP04 | 接入文件选择和保存 | Android 文件能力 | 权限拒绝、取消和有效文件操作均有正确结果 | P1 | P1 | P4 T24 | [#155](https://github.com/HeanX/iChat_Pro/issues/155) 开放。小米保存、取消与文件回传通过，需升级原生包，真实读取拒绝待测。[真机记录](../testing/android-apollo-p1-20261215.md) |
| P4 T29 | WP04 | 接入 Android 安全存储 | 私钥/凭据保护方案 | 普通存储、日志中无法直接读取敏感值 | P0 | — | P4 T24 | 已完成 [#156](https://github.com/HeanX/iChat_Pro/issues/156)。小米真机验证 Keystore、备份迁移与重装恢复。[验收报告](../testing/android-apollo-p0-20261215.md) |
| P4 T30 | WP04 | 研究完全退出后的云推送 | 推送原型与测试记录 | 不泄露 E2EE 明文，失败不影响消息持久化 | P2 | P1 | P4 T27 | [#157](https://github.com/HeanX/iChat_Pro/issues/157) 开放。强停后无通知，重开补收一次。云通道未接入。[真机记录](../testing/android-apollo-p1-20261215.md) |
| P4 T31 | WP02 | 统一三端协议版本和错误码 | 协议文档 | 客户端可识别兼容版本和错误类型 | P0 | — | P4 T14、P4 T24 | 已完成（[Issue #158](https://github.com/HeanX/iChat_Pro/issues/158)）；ADR-P4-02 + 生产实测 401/4003 门禁 |
| P4 T32 | WP02 | 复核并增强消息唯一 ID 与幂等 | 服务端/客户端实现及测试 | HTTP/WebSocket 重试不产生重复消息 | P0 | — | P4 T31 | 已完成（[Issue #159](https://github.com/HeanX/iChat_Pro/issues/159)）；两轮复审整改复验：savepoint/密钥时机/摘要规范化，384 条全绿 |
| P4 T33 | WP02 | 完善消息发送状态机 | 状态定义与实现 | sending/sent/delivered/read/failed 转换合法 | P0 | — | P4 T31 | 已完成（[Issue #160](https://github.com/HeanX/iChat_Pro/issues/160)）；六轮复审整改后复验闭环：连接/状态机/补取/渲染全链路，浏览器 14 项检查通过 |
| P4 T34 | WP02 | 实现遗漏消息补取 | 同步接口或协议 | 断线期间消息恢复后可补取且不重复 | P0 | — | P4 T32、P4 T33 | 已完成（[Issue #161](https://github.com/HeanX/iChat_Pro/issues/161)）；复审整改后复验：sync 读取投影与历史同源，404 条全绿 |
| P4 T35 | WP02 | 统一服务端时间和消息排序 | 排序规则及测试 | 设备时间偏差不造成明显乱序 | P0 | — | P4 T31 | 已完成（[Issue #162](https://github.com/HeanX/iChat_Pro/issues/162)）；sync 序号排序 + 历史 (created_at,id) tiebreaker |
| P4 T36 | WP02 | 统一 HTTP fallback 与 WebSocket 规则 | 一致性测试与修复 | 两条发送路径执行相同权限、幂等和状态逻辑 | P0 | — | P4 T32、P4 T33 | 已完成（[Issue #163](https://github.com/HeanX/iChat_Pro/issues/163)）；两轮复审整改复验：全部写入路径入服务层，无视图旁路 |
| P4 T37 | WP02 | 完成 Windows—Android 跨端聊天 | 综合演示与结果记录 | 两台独立设备双向文本消息通过 | P0 | — | P4 T20、P4 T26、P4 T31～P4 T36 | 已完成 [#164](https://github.com/HeanX/iChat_Pro/issues/164)。Windows 打包程序与两台 Android 真机双向私聊。[小米](../testing/android-apollo-p0-20261215.md) · [跨端联调](../testing/ichat-progress-20261215.md) |
| P4 T38 | WP05 | 编写 E2EE 威胁模型和数据流 | 威胁模型、数据流图 | 明确资产、攻击面、信任边界和不可保存数据 | P0 | P1 | P4 T01、P4 T04 | 未完成（[Issue #165](https://github.com/HeanX/iChat_Pro/issues/165) 开放）；2026-10-18 已落笔 [ADR-P4-04 跨平台威胁模型](e2ee-threat-model.md)（Web/Windows 覆盖，含资产/攻击面/信任边界/不可保存数据/DFD），Android 与设备级未覆盖；2026-10-26 修正 §6.2 同步游标的签发主体表述（WEB-05：客户端无签名密钥时不能修改游标，服务端负责签发与验证） |
| P4 T39 | WP05 | 适配平台安全存储 | Windows/Android 密钥存储实现 | 普通存储或日志中无可直接读取私钥 | P0 | — | P4 T21、P4 T29 | 已完成 [#166](https://github.com/HeanX/iChat_Pro/issues/166)。Windows safeStorage 与 Android Keystore 联合验收，覆盖密钥句柄、临时备份及日志抽样。[验收报告](../testing/android-apollo-p0-20261215.md) |
| P4 T40 | WP05 | 设计并实现设备身份模型 | 模型、迁移、接口 | 同一账号不同设备可独立识别 | P1 | — | P4 T38 | 已关闭 [#167](https://github.com/HeanX/iChat_Pro/issues/167)。UserDevice、设备证书、会话绑定和迁移已落地。M6 多浏览器上下文验证了同账号不同设备的独立身份与投影。 [证据](e2ee-v3-acceptance-evidence.md) |
| P4 T41 | WP05 | 实现设备列表与撤销 | 设置页面、接口和测试 | 被撤销设备不接收后续消息密钥 | P1 | — | P4 T40 | 已关闭 [#168](https://github.com/HeanX/iChat_Pro/issues/168)。设备列表、撤销接口和测试已交付。M6 覆盖 Tier 1/2 吊销，撤销后旧会话被拒，另有 test_tier_one_revokes_device_and_keeps_other_generations。原生平台联合验收另计。 [证据](e2ee-v3-acceptance-evidence.md) |
| P4 T42 | WP05 | 实现多设备新消息密钥分发 | 协议、代码和测试 | 每个有效设备可解密新消息 | P1 | — | P4 T40、P4 T41 | 已关闭 [#169](https://github.com/HeanX/iChat_Pro/issues/169)。多设备分发已上线。M6 覆盖多设备消息投影和解密，12 月 Chromium 复测覆盖三设备、轮换、离线追赶和新消息。原生跨端互通另见 #164、#186、#187。 [证据](online-key-sync.md) |
| P4 T43 | WP05 | 研究历史密钥迁移 | 设计文档或安全原型 | 仅经用户授权，失败和撤销路径明确 | P2 | — | P4 T42 | 已关闭 [#170](https://github.com/HeanX/iChat_Pro/issues/170)。已交付历史密钥迁移方案比较、授权条件、失败与撤销路径。按研究任务归档，完整历史迁移和所有平台实现仍需另验。 [证据](t43-historical-key-migration-study.md) |
| P4 T44 | WP07 | 接入静态检查和格式门禁 | CI 配置 | 检查失败时流水线失败 | P0 | — | P4 T02 | 已关闭 [#171](https://github.com/HeanX/iChat_Pro/issues/171)。静态与增量格式检查已接入，错误样本阻断，主分支质量检查通过。[证据](../testing/no-phone-20261215.md) |
| P4 T45 | WP07 | 接入 Django、迁移和自动化测试 | CI 配置 | 任一核心测试失败时禁止合并 | P0 | — | P4 Test T01、P4 T02 | 已关闭 [#172](https://github.com/HeanX/iChat_Pro/issues/172)。main 已启用五项严格必需检查，覆盖 Django、迁移、集成、JS、Windows 构建及静态检查。[证据](../testing/no-phone-20261215.md) |
| P4 T46 | WP07 | 接入覆盖率门禁 | CI 报告 | 低于阈值时阻断或产生审批例外记录 | P0 | — | P4 Test T12 | 已完成（[#173](https://github.com/HeanX/iChat_Pro/issues/173)）。[构建和门禁证据](../testing/release-339.md) |
| P4 T47 | WP07 | 接入依赖与秘密扫描 | 安全流水线 | 高危漏洞或密钥泄露阻断发布 | P1 | P1 | P4 T11、P4 Test T17 | 开放 [#174](https://github.com/HeanX/iChat_Pro/issues/174)。Dependabot 告警、秘密扫描和推送保护已开启，PR 增量依赖门禁已配置，存量依赖风险及发布阻断待处理。[证据](../testing/no-phone-20261215.md) |
| P4 T48 | WP07 | 自动/标准化构建客户端 | 构建流水线和产物 | 安装包带版本号、校验值和构建记录 | P1 | — | P4 T15、P4 T24 | 已完成（[#175](https://github.com/HeanX/iChat_Pro/issues/175)）。[构建和门禁证据](../testing/release-339.md) |
| P4 T49 | WP07 | 部署独立测试环境 | 测试环境流水线 | 与生产配置、数据和密钥隔离 | P1 | P1 | P4 T07～P4 T11 | 开放 [#176](https://github.com/HeanX/iChat_Pro/issues/176)。临时 Linux 环境真实 PG、Redis 隔离正反例通过，常驻环境待验。[证据](../testing/no-phone-20261215.md) |
| P4 T50 | WP07 | 建立生产发布审批与回滚 | 发布流程 | 可追踪发布人、版本、时间并可恢复稳定版本 | P1 | P1 | P4 T13、P4 Test T23 | 开放 [#177](https://github.com/HeanX/iChat_Pro/issues/177)。临时环境三次部署与回切通过，正式发布审批与生产恢复待验。[证据](../testing/no-phone-20261215.md) |
| P4 T51 | WP08 | 建立 AI 使用记录 | AI 实践日志 | 记录任务、用途、人工修改和验证结果 | P1 | — | P4 T01 | 已完成（[Issue #178](https://github.com/HeanX/iChat_Pro/issues/178)）；AI 实践日志、PR #304 实测与复核记录；2026-10-07 证据核对补关，见 [完成索引](completion-audit-20261007.md) |
| P4 T52 | WP08 | AI 辅助日志与缺陷分析 | 分析记录 | 建议可追溯到真实日志和复现结果 | P2 | — | P4 Test T21 | 已完成（[Issue #179](https://github.com/HeanX/iChat_Pro/issues/179)）；晚 ACK 真实复现、PR #304 修复与 #147 生产复验；见 [完成索引](completion-audit-20261007.md) |
| P4 T53 | WP08 | 整理安装、云端和跨端证据 | 截图、视频、日志 | 每项 P0 成果有可复核证据 | P0 | P2 | 各 Epic P0 完成 | 未完成（[Issue #180](https://github.com/HeanX/iChat_Pro/issues/180) 开放） |
| P4 T54 | WP08 | 整理最终实验材料 | 报告、附件和演示脚本 | 文档、代码和实测结果一致 | P0 | P2 | P4 Test T22、P4 T50、P4 T53 | 未完成（[Issue #181](https://github.com/HeanX/iChat_Pro/issues/181) 开放） |

## 测试任务（24项）

| 任务号 | 工作包 | 内容 | 交付物 | 原验收标准 | 原优先级 | 开发优先级 | 原依赖 | 状态/证据 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P4 Test T01 | WP00 | 建立现有功能与自动化测试基线 | 基线测试报告 | 当前主分支检查、测试和已知问题可复现 | P0 | — | P4 T01 | 已完成（[Issue #182](https://github.com/HeanX/iChat_Pro/issues/182)）） |
| P4 Test T02 | WP00 | 建立需求追踪矩阵 | 需求—任务—用例矩阵 | 每项 P0/P1 新需求有关联任务和测试类型 | P0 | — | P4 T01 | 已完成（[Issue #183](https://github.com/HeanX/iChat_Pro/issues/183)）） |
| P4 Test T03 | WP06 | 编写 Windows 安装/E2E 测试 | 测试脚本与报告 | 安装、核心聊天、通知、文件和恢复场景通过 | P0 | P1 | P4 T15～P4 T21 | 开放 [#184](https://github.com/HeanX/iChat_Pro/issues/184)。托管 Windows 同版安装与哈希通过，系统通知及原生对话框待验。[证据](../testing/no-phone-20261215.md) |
| P4 Test T04 | WP06 | 编写 Android UI 与兼容性测试 | Appium/手工测试报告 | 两个 API Level 或设备配置完成核心流程 | P0 | — | P4 T23～P4 T29 | 已完成 [#185](https://github.com/HeanX/iChat_Pro/issues/185)。Android 12 和 16 核心流程。[小米](../testing/android-apollo-p0-20261215.md) · [跨端联调](../testing/ichat-progress-20261215.md) |
| P4 Test T05 | WP06 | 完成群聊和文件跨端验证 | 综合测试记录 | 群消息和加密文件在各端结果一致 | P1 | — | P4 T19、P4 T28、P4 T37 | 已完成 [#186](https://github.com/HeanX/iChat_Pro/issues/186)。Android 16 与 Windows 群聊及双向附件哈希 4/4。[小米](../testing/android-apollo-p0-20261215.md) · [跨端联调](../testing/ichat-progress-20261215.md) |
| P4 Test T06 | WP06 | 复核三端加密协议兼容性 | 加密测试向量 | Windows、Android、浏览器对相同向量结果一致 | P0 | — | P4 T14、P4 T24 | 已关闭 [#187](https://github.com/HeanX/iChat_Pro/issues/187)。Windows、Chromium、Android WebView 共用向量验证通过。[证据](../testing/no-phone-20261215.md) |
| P4 Test T07 | WP06 | 审计服务端密文边界 | 数据库/API/日志检查报告 | 无消息明文、私钥和文件密钥明文 | P0 | P1 | P4 T07～P4 T11 | 开放 [#188](https://github.com/HeanX/iChat_Pro/issues/188)。本地密文边界 19 项通过，代表性环境数据和日志待验。[证据](../testing/no-phone-20261215.md) |
| P4 Test T08 | WP06 | 验证密钥指纹和变化提醒 | UI、接口和测试 | 新密钥不自动继承旧信任状态 | P0 | — | P4 Test T06 | 已关闭 [#189](https://github.com/HeanX/iChat_Pro/issues/189)。密钥变化提示、接口及测试已交付。换钥测试确认新密钥不继承旧信任且旧记录保留。此结论仅覆盖自动化断言，未追加人工界面验收。 [证据](t08-acceptance-evidence.md) |
| P4 Test T09 | WP06 | 编写总体测试计划 | 测试计划 | 范围、环境、方法、人员、准入/准出标准完整 | P0 | P2 | P4 T01～P4 Test T02 | 未完成（[Issue #190](https://github.com/HeanX/iChat_Pro/issues/190) 开放） |
| P4 Test T10 | WP06 | 设计黑盒测试 | 黑盒用例集 | 包含等价类、边界值、判定表、状态和场景法 | P0 | P2 | P4 Test T09 | 未完成（[Issue #191](https://github.com/HeanX/iChat_Pro/issues/191) 开放） |
| P4 Test T11 | WP06 | 设计白盒测试 | 白盒用例与路径说明 | 覆盖关键条件、分支、循环和异常路径 | P0 | P2 | P4 Test T09 | 未完成（[Issue #192](https://github.com/HeanX/iChat_Pro/issues/192) 开放） |
| P4 Test T12 | WP06 | 建立覆盖率统计 | coverage 配置和报告 | 语句/分支覆盖率可重复生成并达到评审目标 | P0 | P2 | P4 Test T01、P4 Test T11 | 部分完成（[Issue #193](https://github.com/HeanX/iChat_Pro/issues/193) 开放）；统计已落地且可重复：`.coveragerc` + `scripts/coverage_report.py`，实测语句 **74.94%（4034/5383）** / 分支 **60.08%（930/1548）**（合计 71.62%），见 [覆盖率报告](../quality/coverage-report.md)。**未达 requirements.md 的 85%/75% 目标**，缺口见报告对照表；阈值门禁属 P4 T46。2026-10-26 Phase4 修复轮修掉快照真实性缺陷（`--settings`/`--pythonpath`/`COVERAGE_RCFILE`/`--pattern` 等测量基准替换一律拒写，`--allow-subset` 不能放行），并去掉分母的百分比容差（改为单调不降），**覆盖率数字仍低于目标，本卡未完成**。历史口径 70.49%/54.49% 对应旧分母 5158/1538（`git show 66d4cef:docs/quality/coverage-report.md`），已作废；分母不得缩小的规则见 `docs/quality/coverage-integrity.md` |
| P4 Test T13 | WP06 | 完善 HTTP/WebSocket 集成测试 | 自动化测试集 | P0 接口成功、异常、边界和越权场景有覆盖 | P0 | — | P4 T31～P4 T36 | 已关闭 [#194](https://github.com/HeanX/iChat_Pro/issues/194)。已交付 79 条 HTTP/WS 用例和实测记录，覆盖成功、异常、边界及越权。保留报告列明的未覆盖分支，弱网故障测试另见 #200。 [证据](../../docs/testing/p4-test-t13-http-ws-integration.md) |
| P4 Test T14 | WP06 | 建立 PostgreSQL/Redis 集成测试 | 测试环境与结果 | 不以 SQLite/内存通道完全替代正式依赖验证 | P0 | — | P4 T08、P4 T09 | 已完成（[Issue #195](https://github.com/HeanX/iChat_Pro/issues/195)）；CI PG/Redis 350 条 + 服务器实测 |
| P4 Test T15 | WP06 | 建立浏览器/Electron E2E | Playwright 等脚本 | 失败保留截图、日志或跟踪文件 | P1 | P2 | P4 Test T03 | [#196](https://github.com/HeanX/iChat_Pro/issues/196) 开放。已有 [Windows 脚本](../../scripts/windows_stage.py) 与浏览器演示，待 #184 和失败证据留存 |
| P4 Test T16 | WP06 | 建立 Android UI 自动化 | Appium 等脚本 | 安装、权限、登录、聊天和生命周期可执行 | P1 | P2 | P4 Test T04 | 未完成（[Issue #197](https://github.com/HeanX/iChat_Pro/issues/197) 开放） |
| P4 Test T17 | WP06 | 执行安全测试 | SAST、DAST、依赖和手工安全报告 | 高危缺陷清零，中危缺陷有处理结论 | P0 | P1 | 相关功能完成 | 未完成（[Issue #198](https://github.com/HeanX/iChat_Pro/issues/198) 开放） |
| P4 Test T18 | WP06 | 执行性能和稳定性测试 | 脚本与报告 | 记录环境、负载、P50/P95/P99、错误率和资源 | P1 | P2 | P4 T07～P4 T12、P4 T37 | 未完成（[Issue #199](https://github.com/HeanX/iChat_Pro/issues/199) 开放） |
| P4 Test T19 | WP06 | 执行弱网和故障测试 | 网络/故障测试报告 | 延迟、丢包、断网、重启和恢复场景有证据 | P0 | P1 | P4 T34～P4 T37 | 开放 [#200](https://github.com/HeanX/iChat_Pro/issues/200)。HTTP 请求中断、延迟、离线和服务重启恢复已验证，小米与 Windows 已测延迟、断网和恢复，网络层随机丢包待测。[真机记录](../testing/android-apollo-p1-20261215.md)。[证据](../testing/no-phone-20261215.md) |
| P4 Test T20 | WP06 | 执行兼容性测试 | Windows/Android/浏览器矩阵 | 指定环境核心流程均有结论 | P1 | P1 | P4 Test T03、P4 Test T04 | [Issue #201](https://github.com/HeanX/iChat_Pro/issues/201) 开放。已整理两台真机、Windows 和 Chromium 矩阵，正式安装版及新版权限待测。[真机记录](../testing/android-apollo-p1-20261215.md) |
| P4 Test T21 | WP06 | 建立缺陷管理与回归流程 | 缺陷清单、修复和回归记录 | 缺陷关联需求、用例、提交和复测结果 | P0 | — | P4 Test T09 | 已完成（[Issue #202](https://github.com/HeanX/iChat_Pro/issues/202)）；缺陷→需求/PR/用例→独立复核→生产复验的流程与实际闭环；见 [完成索引](completion-audit-20261007.md) |
| P4 Test T22 | WP06 | 编写最终测试总结 | 完整测试报告 | 数据可由原始执行结果复核，无虚构结果 | P0 | P2 | P4 Test T10～P4 Test T21 | 未完成（[Issue #203](https://github.com/HeanX/iChat_Pro/issues/203) 开放） |
| P4 Test T23 | WP07 | 部署后冒烟测试 | 冒烟脚本 | 健康、登录和核心接口失败时阻断发布 | P0 | — | P4 Test T14、P4 T49 | 已关闭 [#204](https://github.com/HeanX/iChat_Pro/issues/204)。部署冒烟脚本已接入发布流程。本地 7 项测试覆盖健康、登录、核心接口失败时非零退出，生产 2ab2f0c 成功路径已执行。未在生产注入故障。 [证据](../../deploy/tests/test_smoke_gate.py) |
| P4 Test T24 | WP08 | AI 辅助需求与用例评审 | 评审记录 | AI 建议经人工确认，不直接作为结论 | P1 | P2 | P4 Test T02、P4 Test T09 | 未完成（[Issue #205](https://github.com/HeanX/iChat_Pro/issues/205) 开放） |

## 验收与维护

每项状态更新附commit、执行环境、命令/操作、实际结果和证据位置。构建成功、脚本存在或原型页面可用不等于真实安装/公网/跨端验收通过。

建议从WP00基线与需求契约开始，再按[工作包实施顺序](agent-handoff.md#3-实施顺序与依赖)推进；当前代码缺口和建议接口详见[技术文档](technical-design.md)。本表不分配真实成员，也不修改外部Issue。
