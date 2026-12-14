# 全部文档维护索引

> 2026-12-15 已核对生产版本 `cb3e0d4`、主分支验收基线 `a36ba94`、[桌面与演示记录](testing/stage-20261215.md)、[任务台账](phase4/tasks.md)和[需求矩阵](phase4/traceability-matrix.md)。组件进度以[项目现状](current-status.md)为准。专题、设计与课程归档沿用各自的基线日期。

现行事实入口是 [项目现状](current-status.md)。同名旧 PDF/Word 并非 Markdown 本次状态补注的镜像；原需求/实验成果按当时版本归档，新交付状态报告另提供三个同步格式。未核实的姓名、学号、责任与验收不虚填。

## 文档清单

2026-10-12 增补：[项目交接文档](项目交接文档.md) 与 [GitHub 协作开发指南](GitHub协作开发指南.md)。用于成员接手与共同开发，已核对本地配置、脚本和 CI 定义；生产、Issue 与专项验收沿用原日期证据，本次未复验。

2026-10-13 增补：[第四次实验-单元测试与代码评审报告](course-testing/%E7%AC%AC%E5%9B%9B%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E5%8D%95%E5%85%83%E6%B5%8B%E8%AF%95%E4%B8%8E%E4%BB%A3%E7%A0%81%E8%AF%84%E5%AE%A1%E6%8A%A5%E5%91%8A.md) 与 [项目中期完成情况报告](course-testing/%E9%A1%B9%E7%9B%AE%E4%B8%AD%E6%9C%9F%E5%AE%8C%E6%88%90%E6%83%85%E5%86%B5%E6%8A%A5%E5%91%8A.md)。测试与评审数据为本机实测，评审统计取自 Git 提交历史；同时修复了头像测试向仓库 `media/` 写入真实文件的测试污染缺陷。


2026-10-18 增补：[ADR-P4-04 跨平台 E2EE 威胁模型与数据流](phase4/e2ee-threat-model.md)（P4 T38 / #165）。覆盖现有 Web 与 Windows 实现，含资产表、信任边界、DFD、攻击面、威胁清单与"不可保存数据"硬约束；Android 与设备级密钥明确标为未覆盖。代码基线 `cfe53be`，文中每条现行实现均标注 `文件:行`。**该文档不构成安全验收结论**，#165 仍保持开放。


2026-10-18 增补：[ADR-P4-03 移动端技术路线与工程骨架](phase4/adr-p4-03-mobile-tech-stack.md)（P4 T22 / #149）。记录 Capacitor 8 混合路线、转原生的三条触发条件、Session 认证复用、固定工具链版本与本机构建环境缺口；同步更新 [Android/移动端交接文档](handoff/android-mobile.md) §1 与 [docs/phase4/tasks.md](phase4/tasks.md) T22 行。**debug APK 已构建**（4.22 MB，SHA256 `67104134…26C878`，manifest 已禁用备份）；**真机/模拟器安装与启动、WebView 加载 Django 页面均未执行，不计为通过。**

2026-10-26 增补（AND-01 整改；**2026-10-27 更新**：条数同步到 30，并补入 §5.1.3 与可追溯矩阵的引用）：启动页的配置指引已与实现对齐，服务地址改为**构建期注入**——`npm run config:generate`（读进程环境变量，**不读** `mobile/.env`）生成 `mobile/www/js/mobile-env.js`，随 `npx cap sync android` 进 APK；未配置时生成器 `exit 1` 并删除陈旧产物。同步更新 [ADR-P4-03](phase4/adr-p4-03-mobile-tech-stack.md) §3.1/§5.1/§5.1.2/§5.1.3/§8.4–§8.6、[Android/移动端交接文档](handoff/android-mobile.md) §1/§6、[docs/phase4/tasks.md](phase4/tasks.md) T22 行与 [可追溯矩阵](phase4/traceability-matrix.md) NEW-TST-009 行。测试 **30/30**（13 + 17；LF 与 `core.autocrlf=true` 的 CRLF 工作树各跑一次）。**APK 数字口径**：上文 2026-10-18 的 `67104134…26C878` **已过期**（修复前产物）；AND-01 后为 4,138,535 B / `14B41ADA…EB48E9`，但 SHA 不可跨环境复现，核对产物应比对 `assets/public/**` 与 `mobile/www/` 的**字节**。**真机/模拟器仍未执行。**

| 文档 | 用途与本次维护 |
| --- | --- |
| [.github/ISSUE_TEMPLATE/task.md](../.github/ISSUE_TEMPLATE/task.md) | 提交/任务模板；补文档与真实验收证据约束 |
| [.github/pull_request_template.md](../.github/pull_request_template.md) | 提交/任务模板；补文档与真实验收证据约束 |
| [README.md](../README.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [deploy/runbook.md](../deploy/runbook.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [desktop/build/README.md](../desktop/build/README.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/README.md](README.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/GitHub协作开发指南.md](GitHub%E5%8D%8F%E4%BD%9C%E5%BC%80%E5%8F%91%E6%8C%87%E5%8D%97.md) | 现行说明/专题；成员加入、Issue、分支、PR、评审、冲突与 CI 约定 |
| [docs/项目交接文档.md](%E9%A1%B9%E7%9B%AE%E4%BA%A4%E6%8E%A5%E6%96%87%E6%A1%A3.md) | 现行说明/专题；接手顺序、环境搭建、代码入口、待办与签收表 |
| [docs/course-delivery/iChat Pro 项目课程交付总结报告.docx](course-delivery/iChat%20Pro%20%E9%A1%B9%E7%9B%AE%E8%AF%BE%E7%A8%8B%E4%BA%A4%E4%BB%98%E6%80%BB%E7%BB%93%E6%8A%A5%E5%91%8A.docx) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-delivery/iChat Pro 项目课程交付总结报告.pdf](course-delivery/iChat%20Pro%20%E9%A1%B9%E7%9B%AE%E8%AF%BE%E7%A8%8B%E4%BA%A4%E4%BB%98%E6%80%BB%E7%BB%93%E6%8A%A5%E5%91%8A.pdf) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-delivery/iChat Pro 项目课程交付总结报告_v2.docx](course-delivery/iChat%20Pro%20%E9%A1%B9%E7%9B%AE%E8%AF%BE%E7%A8%8B%E4%BA%A4%E4%BB%98%E6%80%BB%E7%BB%93%E6%8A%A5%E5%91%8A_v2.docx) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-delivery/iChat Pro 项目课程交付总结报告_v2.pdf](course-delivery/iChat%20Pro%20%E9%A1%B9%E7%9B%AE%E8%AF%BE%E7%A8%8B%E4%BA%A4%E4%BB%98%E6%80%BB%E7%BB%93%E6%8A%A5%E5%91%8A_v2.pdf) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-delivery/交付状态报告-20261007.docx](course-delivery/%E4%BA%A4%E4%BB%98%E7%8A%B6%E6%80%81%E6%8A%A5%E5%91%8A-20261007.docx) | 2026-10-07 新状态报告；从同名 Markdown 生成并渲染核对 |
| [docs/course-delivery/交付状态报告-20261007.md](course-delivery/%E4%BA%A4%E4%BB%98%E7%8A%B6%E6%80%81%E6%8A%A5%E5%91%8A-20261007.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/course-delivery/交付状态报告-20261007.pdf](course-delivery/%E4%BA%A4%E4%BB%98%E7%8A%B6%E6%80%81%E6%8A%A5%E5%91%8A-20261007.pdf) | 2026-10-07 新状态报告；从同名 Markdown 生成并渲染核对 |
| [docs/course-testing/AI实践记录.md](course-testing/AI%E5%AE%9E%E8%B7%B5%E8%AE%B0%E5%BD%95.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/course-testing/iChat Pro 软件需求规格说明书.md](course-testing/iChat%20Pro%20%E8%BD%AF%E4%BB%B6%E9%9C%80%E6%B1%82%E8%A7%84%E6%A0%BC%E8%AF%B4%E6%98%8E%E4%B9%A6.md) | 原始要求基线；补状态入口与范围冲突说明，不删需求 |
| [docs/course-testing/iChat Pro 软件需求规格说明书.pdf](course-testing/iChat%20Pro%20%E8%BD%AF%E4%BB%B6%E9%9C%80%E6%B1%82%E8%A7%84%E6%A0%BC%E8%AF%B4%E6%98%8E%E4%B9%A6.pdf) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-testing/代码规范、版本管理与测试工具说明.md](course-testing/%E4%BB%A3%E7%A0%81%E8%A7%84%E8%8C%83%E3%80%81%E7%89%88%E6%9C%AC%E7%AE%A1%E7%90%86%E4%B8%8E%E6%B5%8B%E8%AF%95%E5%B7%A5%E5%85%B7%E8%AF%B4%E6%98%8E.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/course-testing/小组分工表.md](course-testing/%E5%B0%8F%E7%BB%84%E5%88%86%E5%B7%A5%E8%A1%A8.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/course-testing/第一次实验-需求分析与任务拆解报告.md](course-testing/%E7%AC%AC%E4%B8%80%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E9%9C%80%E6%B1%82%E5%88%86%E6%9E%90%E4%B8%8E%E4%BB%BB%E5%8A%A1%E6%8B%86%E8%A7%A3%E6%8A%A5%E5%91%8A.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/course-testing/第一次实验-需求分析与任务拆解报告.pdf](course-testing/%E7%AC%AC%E4%B8%80%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E9%9C%80%E6%B1%82%E5%88%86%E6%9E%90%E4%B8%8E%E4%BB%BB%E5%8A%A1%E6%8B%86%E8%A7%A3%E6%8A%A5%E5%91%8A.pdf) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-testing/第二次实验-软件工程全链路与AI实践报告.md](course-testing/%E7%AC%AC%E4%BA%8C%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E8%BD%AF%E4%BB%B6%E5%B7%A5%E7%A8%8B%E5%85%A8%E9%93%BE%E8%B7%AF%E4%B8%8EAI%E5%AE%9E%E8%B7%B5%E6%8A%A5%E5%91%8A.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/course-testing/第二次实验-软件工程全链路与AI实践报告.pdf](course-testing/%E7%AC%AC%E4%BA%8C%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E8%BD%AF%E4%BB%B6%E5%B7%A5%E7%A8%8B%E5%85%A8%E9%93%BE%E8%B7%AF%E4%B8%8EAI%E5%AE%9E%E8%B7%B5%E6%8A%A5%E5%91%8A.pdf) | 原课程/需求/实验二进制快照；保留原文件，今日状态用新报告与现状页 |
| [docs/course-testing/第四次实验-单元测试与代码评审报告.md](course-testing/%E7%AC%AC%E5%9B%9B%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E5%8D%95%E5%85%83%E6%B5%8B%E8%AF%95%E4%B8%8E%E4%BB%A3%E7%A0%81%E8%AF%84%E5%AE%A1%E6%8A%A5%E5%91%8A.md) | 本次实验记录；单元测试分层/规模/设计与实测结果、代码评审流程与真实评审轮次、发现的测试缺陷 |
| [docs/course-testing/第四次实验-单元测试与代码评审报告.pdf](course-testing/%E7%AC%AC%E5%9B%9B%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E5%8D%95%E5%85%83%E6%B5%8B%E8%AF%95%E4%B8%8E%E4%BB%A3%E7%A0%81%E8%AF%84%E5%AE%A1%E6%8A%A5%E5%91%8A.pdf) | 本次实验提交格式；从同名 Markdown 生成并渲染核对 |
| [docs/course-testing/第四次实验-单元测试与代码评审报告.docx](course-testing/%E7%AC%AC%E5%9B%9B%E6%AC%A1%E5%AE%9E%E9%AA%8C-%E5%8D%95%E5%85%83%E6%B5%8B%E8%AF%95%E4%B8%8E%E4%BB%A3%E7%A0%81%E8%AF%84%E5%AE%A1%E6%8A%A5%E5%91%8A.docx) | 本次实验提交格式；从同名 Markdown 生成 |
| [docs/course-testing/项目中期完成情况报告.md](course-testing/%E9%A1%B9%E7%9B%AE%E4%B8%AD%E6%9C%9F%E5%AE%8C%E6%88%90%E6%83%85%E5%86%B5%E6%8A%A5%E5%91%8A.md) | 本次实验记录；中期文档/界面/代码完成情况、Bug 与修复、需求中期调整 |
| [docs/course-testing/项目中期完成情况报告.pdf](course-testing/%E9%A1%B9%E7%9B%AE%E4%B8%AD%E6%9C%9F%E5%AE%8C%E6%88%90%E6%83%85%E5%86%B5%E6%8A%A5%E5%91%8A.pdf) | 本次实验提交格式；从同名 Markdown 生成并渲染核对 |
| [docs/course-testing/项目中期完成情况报告.docx](course-testing/%E9%A1%B9%E7%9B%AE%E4%B8%AD%E6%9C%9F%E5%AE%8C%E6%88%90%E6%83%85%E5%86%B5%E6%8A%A5%E5%91%8A.docx) | 本次实验提交格式；从同名 Markdown 生成 |
| [docs/current-status.md](current-status.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/documentation-status.md](documentation-status.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro AI Assistant 增强整理文档.md](iChat%20Pro%20AI%20Assistant%20%E5%A2%9E%E5%BC%BA%E6%95%B4%E7%90%86%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro API 接口文档.md](iChat%20Pro%20API%20%E6%8E%A5%E5%8F%A3%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro Bot、LLM Agent 与 Channel 扩展方案文档.md](iChat%20Pro%20Bot%E3%80%81LLM%20Agent%20%E4%B8%8E%20Channel%20%E6%89%A9%E5%B1%95%E6%96%B9%E6%A1%88%E6%96%87%E6%A1%A3.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro Phase 2 验收手册.md](iChat%20Pro%20Phase%202%20%E9%AA%8C%E6%94%B6%E6%89%8B%E5%86%8C.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro Phase 3 演示脚本与验收文档.md](iChat%20Pro%20Phase%203%20%E6%BC%94%E7%A4%BA%E8%84%9A%E6%9C%AC%E4%B8%8E%E9%AA%8C%E6%94%B6%E6%96%87%E6%A1%A3.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro Phase 规划与一期交付审查文档.md](iChat%20Pro%20Phase%20%E8%A7%84%E5%88%92%E4%B8%8E%E4%B8%80%E6%9C%9F%E4%BA%A4%E4%BB%98%E5%AE%A1%E6%9F%A5%E6%96%87%E6%A1%A3.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro T32 一期文档对齐总结.md](iChat%20Pro%20T32%20%E4%B8%80%E6%9C%9F%E6%96%87%E6%A1%A3%E5%AF%B9%E9%BD%90%E6%80%BB%E7%BB%93.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro Twemoji 表情渲染方案文档.md](iChat%20Pro%20Twemoji%20%E8%A1%A8%E6%83%85%E6%B8%B2%E6%9F%93%E6%96%B9%E6%A1%88%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro UML 与架构图交付文档.md](iChat%20Pro%20UML%20%E4%B8%8E%E6%9E%B6%E6%9E%84%E5%9B%BE%E4%BA%A4%E4%BB%98%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 前端设计规范文档.md](iChat%20Pro%20%E5%89%8D%E7%AB%AF%E8%AE%BE%E8%AE%A1%E8%A7%84%E8%8C%83%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 后端设计规范文档.md](iChat%20Pro%20%E5%90%8E%E7%AB%AF%E8%AE%BE%E8%AE%A1%E8%A7%84%E8%8C%83%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 实时通信与端到端加密消息协议设计文档.md](iChat%20Pro%20%E5%AE%9E%E6%97%B6%E9%80%9A%E4%BF%A1%E4%B8%8E%E7%AB%AF%E5%88%B0%E7%AB%AF%E5%8A%A0%E5%AF%86%E6%B6%88%E6%81%AF%E5%8D%8F%E8%AE%AE%E8%AE%BE%E8%AE%A1%E6%96%87%E6%A1%A3.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro 技术栈.md](iChat%20Pro%20%E6%8A%80%E6%9C%AF%E6%A0%88.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 数据库设计规范文档.md](iChat%20Pro%20%E6%95%B0%E6%8D%AE%E5%BA%93%E8%AE%BE%E8%AE%A1%E8%A7%84%E8%8C%83%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 文件传输规范.md](iChat%20Pro%20%E6%96%87%E4%BB%B6%E4%BC%A0%E8%BE%93%E8%A7%84%E8%8C%83.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 浏览器端安全威胁模型.md](iChat%20Pro%20%E6%B5%8F%E8%A7%88%E5%99%A8%E7%AB%AF%E5%AE%89%E5%85%A8%E5%A8%81%E8%83%81%E6%A8%A1%E5%9E%8B.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 演示指南.md](iChat%20Pro%20%E6%BC%94%E7%A4%BA%E6%8C%87%E5%8D%97.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro 端到端加密通信设计文档.md](iChat%20Pro%20%E7%AB%AF%E5%88%B0%E7%AB%AF%E5%8A%A0%E5%AF%86%E9%80%9A%E4%BF%A1%E8%AE%BE%E8%AE%A1%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 系统性介绍文档.md](iChat%20Pro%20%E7%B3%BB%E7%BB%9F%E6%80%A7%E4%BB%8B%E7%BB%8D%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 群组左侧面板整合说明文档.md](iChat%20Pro%20%E7%BE%A4%E7%BB%84%E5%B7%A6%E4%BE%A7%E9%9D%A2%E6%9D%BF%E6%95%B4%E5%90%88%E8%AF%B4%E6%98%8E%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 群组管理与邀请流程实现文档.md](iChat%20Pro%20%E7%BE%A4%E7%BB%84%E7%AE%A1%E7%90%86%E4%B8%8E%E9%82%80%E8%AF%B7%E6%B5%81%E7%A8%8B%E5%AE%9E%E7%8E%B0%E6%96%87%E6%A1%A3.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 转发界面与文件转发问题梳理.md](iChat%20Pro%20%E8%BD%AC%E5%8F%91%E7%95%8C%E9%9D%A2%E4%B8%8E%E6%96%87%E4%BB%B6%E8%BD%AC%E5%8F%91%E9%97%AE%E9%A2%98%E6%A2%B3%E7%90%86.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/iChat Pro 部署安全说明.md](iChat%20Pro%20%E9%83%A8%E7%BD%B2%E5%AE%89%E5%85%A8%E8%AF%B4%E6%98%8E.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/iChat Pro 需求文档_修订版.md](iChat%20Pro%20%E9%9C%80%E6%B1%82%E6%96%87%E6%A1%A3_%E4%BF%AE%E8%AE%A2%E7%89%88.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/p3_t01_regression_report.md](p3_t01_regression_report.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/phase2_test_coverage.md](phase2_test_coverage.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/quality/coverage-report.md](quality/coverage-report.md) | 覆盖率快照；由 `scripts/coverage_report.py` 生成，勿手工编辑 |
| [docs/phase4/README.md](phase4/README.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/agent-handoff.md](phase4/agent-handoff.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/baseline-report.md](phase4/baseline-report.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/phase4/completion-audit-20261007.md](phase4/completion-audit-20261007.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/phase4/deploy-architecture.md](phase4/deploy-architecture.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [多设备密钥同步](phase4/online-key-sync.md) | 操作、恢复边界及浏览器回归命令 |
| [E2EE v3 M6 验收](phase4/e2ee-v3-acceptance-evidence.md) | 12 月历史测试基线，环境与样本见原文 |
| [docs/phase4/e2ee-threat-model.md](phase4/e2ee-threat-model.md) | 现行说明/专题；ADR-P4-04 跨平台 E2EE 威胁模型与数据流（资产/攻击面/信任边界/不可保存数据），2026-10-18 新增 |
| [docs/phase4/protocol.md](phase4/protocol.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/requirements.md](phase4/requirements.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/adr-p4-05-device-identity.md](phase4/adr-p4-05-device-identity.md) | 现行说明/专题；P4 T40 设备身份模型设计决策与阶段切分；随 #167 实现/会签进展更新 |
| [docs/phase4/t43-historical-key-migration-study.md](phase4/t43-historical-key-migration-study.md) | 现行说明/研究；P4 T43 历史密钥迁移的方案评估与失败/撤销路径；随方案 A 产品化或方案 B 立项进展更新 |
| [docs/phase4/risk-register.md](phase4/risk-register.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/iteration-plan.md](phase4/iteration-plan.md) | 计划/专题；更新迭代范围、负责人、排期或降级方案 |
| [docs/phase4/t20-late-ack-validation.md](phase4/t20-late-ack-validation.md) | 历史阶段/实测/规划；追加现行结论及日期，保留原结果 |
| [docs/phase4/tasks.md](phase4/tasks.md) | 逐行更新状态，保持编号/验收/优先级/依赖不变 |
| [docs/testing/p4-test-t13-http-ws-integration.md](testing/p4-test-t13-http-ws-integration.md) | 现行说明/专题；P4 Test T13（#194）的用例索引与验收记录，改动测试或错误码时同步 |
| [docs/phase4/technical-design.md](phase4/technical-design.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/traceability-matrix.md](phase4/traceability-matrix.md) | 逐行更新状态，保持编号/验收/优先级/依赖不变 |
| [docs/phase4/windows-branding.md](phase4/windows-branding.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/windows-notifications.md](phase4/windows-notifications.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/windows-tray.md](phase4/windows-tray.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/phase4/windows-files.md](phase4/windows-files.md) | 现行说明/专题；更新实现、运行/协议/存储/验收边界或文档入口 |
| [docs/handoff/README.md](handoff/README.md) | 现行说明/专题；8 模块交接入口与 12 文件清单，模块增删/改名时同步（2026-10-26 纳入版本控制） |
| [docs/handoff/cloud-deploy-ops.md](handoff/cloud-deploy-ops.md) | 现行说明/专题；云部署运维交接（发布/审批/回滚/监控/staging/备份恢复），以 `deploy/**` 实际实现为准，注明核对提交 |
| [docs/handoff/accounts-auth.md](handoff/accounts-auth.md) | 现行说明/专题；模块 1 账号/认证/公钥信任交接（按 `cfe53be` 勘察，符号名优先于行号） |
| [docs/handoff/messaging-protocol.md](handoff/messaging-protocol.md) | 现行说明/专题；模块 2 消息/协议/同步补取交接 |
| [docs/handoff/web-frontend-e2ee.md](handoff/web-frontend-e2ee.md) | 现行说明/专题；模块 3 Web 前端与 E2EE 交接 |
| [docs/handoff/windows-desktop.md](handoff/windows-desktop.md) | 现行说明/专题；模块 4 Windows 桌面端交接 |
| [docs/handoff/data-storage-file.md](handoff/data-storage-file.md) | 现行说明/专题；模块 6 数据模型/存储/加密文件交接 |
| [docs/handoff/testing-quality-ci.md](handoff/testing-quality-ci.md) | 现行说明/专题；模块 7 测试体系/CI/质量门禁交接（历史数字 404/36/24 只追加不改写） |
| [docs/handoff/android-mobile.md](handoff/android-mobile.md) | 现行说明/专题；模块 8 Android 端交接；其 `../phase4/adr-p4-03-*.md` 链接仅在 `feature/p4-t22-mobile-adr-and-skeleton` 上存在 |
| [docs/handoff/conventions.md](handoff/conventions.md) | 现行说明/专题；交接通用约定（分支/提交/评审/证据格式/安全红线），模块文档的前置 |
| [docs/handoff/issue-backlog.md](handoff/issue-backlog.md) | 现行说明/专题；开放 Issue 派工索引，Issue 状态变化时同步 |
| [docs/handoff/prompt-template.md](handoff/prompt-template.md) | 现行说明/专题；派工 Prompt 模板（最短版/完整版/审查者） |
| [docs/handoff/frontend-chat-workspace.md](handoff/frontend-chat-workspace.md) | 现行说明/专题；主聊天界面（Chat Workspace）前端专项交接文档（2026-12-01 新增，含代码地图、P0–P2 改造顺序、T19/CSP 契约与接手 Prompt） |
| [docs/handoff/android-and-portrait-frontend.md](handoff/android-and-portrait-frontend.md) | 现行说明/专题；Android 客户端与竖屏前端适配交接文档（2026-12-01 新增，含 Capacitor 8 / 扫码桥与返回键硬契约、已确认竖屏 P0 缺陷、APK 构建与验证命令） |


## 维护约束

状态来源依次为实际代码/部署、具体 CI、原生或专项验收、对应 Issue；需求/规划文件不构成完成证据。服务器、main、安装包分别记录 SHA。历史次数不替换成新次数；fixture 不推广成原生验收；CI 存在不宣传强制门禁。

新功能变更须同步对应现行文件及追踪矩阵；旧报告只追加带日期的后续结论。生成格式的内容以同名 Markdown 为源，旧二进制归档明确标注版本。
