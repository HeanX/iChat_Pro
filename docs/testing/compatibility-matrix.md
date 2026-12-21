# 跨平台兼容性测试矩阵（P4 Test T20 / Issue #201）

> 日期：2026-12-21 · 汇总 Web / Windows Electron / Android 模拟器与真机的真实可复核结果（不包含未经实测的平台声明）。

## 1. 平台与环境矩阵

| 平台 / 浏览器 | 版本与分辨率 | 浅/深色 & 布局 | 登录 / 聊天 / E2EE | 附件 / 通知 / 生命周期 | 证据与状态 |
| --- | --- | :---: | :---: | :---: | --- |
| **Chromium Desktop** | CI & 本地，`1260×720` / `1280×800` / `1440×900` / `1720×960` | 54/54 通过 | V2/V3、搜索、详情、密钥同步通过 | 断点续传、通知去重通过 | `desktop test:layout`、PR #357 `windows-acceptance` |
| **Chromium Narrow / Portrait** | `400×720`、`390×844` | 响应式通过（Telegram-iOS Liquid Glass） | 核心操作无溢出、无悬停依赖 | 底部胶囊导航、返回堆栈通过 | PR #356、`mobile_portrait_liquid_glass.test.js` |
| **Chromium Compact Landscape** | `900×480` | 通过 | 输入栏与消息区可见 | 顶栏紧凑 E2EE 徽章腾出阅读空间 | `desktop test:layout`、`landscape_workspace.test.js` |
| **Windows Electron 安装版** | `iChat-Pro-Setup-1.0.0.exe` (x64 NSIS，GitHub `windows-latest`) | 通过 | `safeStorage` 往返、E2EE 向量、双端加密收发与加密详情通过 | 0.9.99→1.0.0 原地升级保留数据、哈希一致、静默卸载通过 | PR #357 / #358 `windows-acceptance`（**SUCCESS**） |
| **Android 12 真机（小米）** | M2007J3SC / API 31 / MIUI 14，`392×824` 竖屏 / `840×344` 横屏 | 横屏截断已修复 | 私聊/群聊、切网重连、备份重装恢复、设备撤销通过 | 静音/通知点击跳转、取消/保存/回传通过 | [android-apollo-p0-20261215.md](android-apollo-p0-20261215.md)、[android-apollo-p1-20261215.md](android-apollo-p1-20261215.md) |
| **Android 15 模拟器** | x86_64 API 35 | — | 冷启动 2335 ms；`VaultVectorTest` 1/1 通过 | WebView 向量与 Electron/Chromium 一致 | [no-phone-20261215.md](no-phone-20261215.md) |
| **Android 16 真机（PHY110）** | API 36，`1.0.2` Debug | 通过 | 跨账号私聊/群聊、6 位绑定码配对、退后台强停补收通过 | 双向 4 附件解密 SHA-256 一致 | [ichat-progress-20261215.md](ichat-progress-20261215.md)、[android-real-device-20261215.md](android-real-device-20261215.md) |
| **Android 16 CI 模拟器** | x86_64 API 36（KVM，`client-builds.yml`） | — | `VaultVectorTest` + `AppUiSmokeTest`（MainActivity JS WebView + OriginPolicy） | JVM 单测 + APK 组装归档通过 | PR #357 / #358 `android-instrumentation`（**SUCCESS**） |

## 2. 未覆盖环境（诚实声明）

- macOS 桌面客户端、iOS 原生客户端、Safari / Firefox 全量手工矩阵不在本次交付实测范围内。
- Android 13+ 运行时通知授权弹窗及大字体无障碍缩放待后续真机复测。
- Windows 商业代码签名与自动更新机制未配置（当前为未签名 NSIS 安装包，供课程与测试验收）。
