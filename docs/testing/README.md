# 测试与验收证据

2026-12-15 · [项目现状](../current-status.md) · [演示稿与离线包](../course-delivery/2026-12-15/README.md)

| 想核对的内容 | 记录与证据 | 适用范围 |
| --- | --- | --- |
| 项目介绍、跨端实测和加密原理 | [主报告](ichat-progress-20261215.md) · [阅读版 PDF](ichat-progress-20261215.pdf) · [截图](project-20261215/) | Windows 打包程序和 Android 16 实体手机使用隔离服务。V2 有真机截图，V3 依据源码与自动化测试 |
| Android P1 联调 | [小米真机通知、文件与横屏](android-apollo-p1-20261215.md) | Windows 回传哈希、延迟断线与兼容性矩阵，含未验条件 |
| 平台存储与切网 | [小米真机和 Windows 联合验收](android-apollo-p0-20261215.md) | #153、#156、#166，覆盖原生存储、备份迁移、双向切网及日志采样 |
| 同账号设备配对 | [真机报告](android-real-device-20261215.md) · [配对专项](../phase4/android-key-sync-qa-20261215.md) | 生产环境 Android 与 Windows Chrome，记录版本 `90347e6` |
| 演示复现 | [演示步骤](stage-20261215.md) · [双浏览器原报告](ichat-progress-20261215-previous.md) | 本地脚本和真机联调分开记录 |
| 发布和异常退出 | [PR #339](release-339.md) · [同步回归](sync-client-20261214.md) | 合成升级、弱网和浏览器恢复的历史记录 |
| 基础设施与协议 | [模拟器和桌面专项](no-phone-20261215.md) · [HTTP 与 WebSocket 集成](p4-test-t13-http-ws-integration.md) | 保留各自运行日期、前置条件和跳过原因 |
| Phase 4 体系化测试报告（2026-12-21） | [总体测试计划](master-test-plan.md) · [黑盒设计](blackbox-test-design.md) · [白盒设计](whitebox-test-design.md) · [安全测试](security-test-report.md) · [性能与稳定性](performance-stability-report.md) · [弱网与故障](weak-network-fault-report.md) · [兼容性矩阵](compatibility-matrix.md) · [最终测试总结](final-test-summary.md) | 对应 #190–#192、#198–#201、#203，全部引用可复核实测数据 |
| 最终交付与证据索引 | [跨端证据总索引](../phase4/cross-platform-evidence-index.md) · [最终实验材料总目录与演示脚本](../course-testing/最终实验材料总目录与演示脚本.md) · [AI 评审记录](../course-testing/AI实践记录.md) | 对应 #180、#181、#205 |

## 下一轮复测

1. 在同一测试账号上分别直接强停、退后台后强停。记录登录页是否出现、历史能否解密、离线消息显示次数。
2. 多轮双向传图，分别记录文件选择、发送按钮可用、服务端确认、接收端解密和 SHA-256 核对结果。
3. 另用正式安装版和专用账号验证切网、通知点击、系统文件保存、设备撤销与新备份恢复。记录包版本、服务提交和设备系统。
