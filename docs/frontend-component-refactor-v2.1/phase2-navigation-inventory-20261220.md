# 第 2 批导航与临时界面基线盘点

日期 2026-12-20。范围是 R3 返回分发、A 历史搜索返回和 R5 移动底栏。保留现有桌面横屏、移动竖屏布局与 Liquid Glass，不在本盘点中改变导航语义。

## 当前责任边界

| 区域 | 当前实现 | 已知写入/事件责任 | 第 2 批限制 |
|---|---|---|---|
| 移动聊天/AI 返回 | `chat.js:handleMobileBack()`、`backToSidebar()`、`handleMobileNavigation()` | 按固定优先级关闭 Vault、头像编辑、图片、菜单、弹窗、资料栏和聊天窗口 | 浏览器工具栏返回不走该函数，Android 原生返回才要求同步返回 handled/unhandled |
| 浏览器历史 | `chat.js:clearMobileChatHashWithoutPush()`、`hashchange`、`popstate` | 聊天和 AI 使用 `#chat-open`、`#ai-assistant-open`，关闭时 replaceState | 不新增 pushState，不把历史搜索强行套入浏览器后退 |
| 历史搜索 | `history-search.js` 的 `HistorySearch.open/close/cancel` | 搜索运行有 token、AbortController、结果去重和失败摘要 | 在上下文菜单之后、通用菜单之前检查搜索。缺少 close 时返回 unhandled，原生可能后退或退后台，异常路径不保证 hash 不变。Node 三组 40/40，未做本次真机验证 |
| 移动底栏 | `liquid-glass.js:mountMobileLiquidDock()`、`chat.js:syncMobileDockState()` | Liquid Glass 独占根节点、指针拖动、键盘隐藏、选中标签和未读徽标 | 不能重复创建根节点、重复绑定监听器或改变四项顺序 |
| Android 返回 | `MainActivity.java:357-410` | 先调用网页 `handleMobileBack()`，未处理时按同源历史决定 WebView 后退或退后台 | 网页不能同时后退，原生真机与浏览器模拟分开记录 |

## 当前已确认的问题

1. 已修复 `handleMobileBack()` 未优先检查 `HistorySearch.isOpen()` 的问题。历史搜索现在在通用菜单和聊天窗口之前消费一次返回，保持哈希不变并调用搜索模块的取消/关闭逻辑。
2. `HistorySearch` 自己有 `close()` 和取消运行逻辑，已由返回协调器读取其公开状态。打开、关闭、失败和结果跳转的焦点恢复仍需要单独记录。
3. `syncMobileDockState()` 每次导航、尺寸变化和主题恢复都会调用 `refreshGeometry()`。`mountMobileLiquidDock()` 通过 `data-lg-mounted` 拒绝同一根的重复挂载，`bindInteractiveGlow()` 通过脚本实例级标志避免重复 document pointermove 监听。新增 Node 证据覆盖重复初始化、观察器、Dock 指针监听和四项顺序。
4. `liquid-glass.js` 的 `selectIndex()` 和 `finishPointer()` 都能调用 `navigateSidebar()`。现有测试覆盖拖动态和重复抬手，仍需补充导航调用计数与隐藏状态下的真实触控路径。
5. `navigateSidebar()` 直接清除聊天 hash 并切换多个容器。它是业务导航函数，不应被新的组件重复包装成第二个路由源。

## 已有证据

- `chat/tests/js/mobile_portrait_liquid_glass.test.js` 已覆盖聊天/AI hash、返回优先级、独立页面 unhandled、Dock 几何和 Liquid Glass 视觉不变量。
- `chat/tests/js/history_search.test.js` 已覆盖取消、分页、去重、迟到结果和失败摘要，但尚未证明 Android 返回调用 `HistorySearch.close()`。
- 第 0 批桌面与触控基线包含聊天搜索、更多菜单、表情、AI 搜索、Dock 和设置子页截图。它们是旧行为证据，不能替代第 2 批组件接管验收。

## 第 2 批最小改造顺序

1. 先建立 `BackPolicy` 的只读登记入口，不改变现有优先级。每个层提供 `isOpen`、`close`、`focusTarget` 和 `source`，一次返回只消费一层。
2. 把 `HistorySearch` 接入登记入口，保留当前搜索 token、取消和结果跳转语义。浏览器工具栏返回继续按原历史处理，不声称统一。
3. R5 单实例保护已落地。保留 `data-lg-mounted`、现有液态玻璃 DOM 和动画参数，新增测试记录根节点、观察器、事件监听器与四项顺序。同一脚本实例已通过，重复加载两份脚本和中途异常销毁仍留作运行环境专项。
4. 补桌面横屏、触控竖屏、短高视口和 Android 原生返回的调用计数、焦点和哈希证据，再决定是否进入代码重构。

## 暂停边界

- 未取得历史搜索真实返回、浏览器工具栏历史和 Android 真机的分栏证据前，不改变返回顺序。
- 底栏单实例已在同一脚本实例通过。重复加载两份脚本和中途异常销毁仍未宣称通过，不抽取第二套 Dock 组件，也不复制液态玻璃监听器。
- AI 搜索、转发和密钥弹窗继续保持各自现有状态机，不随 R3 一起合并。
