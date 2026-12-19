# 第 2 批菜单、设置更多与联系人 FAB 盘点

日期 2026-12-20。只读盘点，范围包括主菜单、主菜单 More 子菜单、设置首页 More、联系人页移动头部加号与联系人 FAB，以及返回和点击外部关闭责任。对照 `phase2-navigation-inventory-20261220.md` 的 R3/R5 边界，暂不抽取新组件，也不改变现有 Liquid Glass 或导航语义。

## 入口与真实责任

| 入口 | DOM/模板位置 | 当前行为与组件边界 | 桌面/移动差异 |
|---|---|---|---|
| 主菜单 | `templates/components/sidebar.html` 的 `#drawer-btn`、`#main-menu-dropdown` | `toggleMainMenu(event)` 负责开关、按钮 active 状态和关闭 More 子菜单。账号区、账户切换、收藏、联系人、群组、AI、设置属于菜单业务项。导航项仍调用 `navigateSidebar`，菜单本身不应成为第二路由源。 | 桌面侧栏始终可见。移动竖屏仍由侧栏容器承载，菜单浮层靠近汉堡按钮，不能假设固定屏幕宽度。 |
| 主菜单 More | `#menu-more-btn`、`#main-menu-more-submenu` | `toggleMoreSubmenu` 打开时把子菜单移到 `document.body`，按按钮矩形和视口边距计算 left/top，处理右侧空间不足后翻到左侧。关闭主菜单时清除 hidden、位置和 `is-open`。 | 桌面横屏优先向右展开。窄视口可能向左翻转。移动竖屏必须验证 body re-parent 后触控和返回关闭，不应依赖原父节点的 absolute 定位。 |
| 设置首页 More | `#settings-home-more-btn`、`#settings-home-more-dropdown` | `toggleSettingsHomeMoreMenu(event, forceClose)` 负责显示、按钮 active 和图标初始化。当前只有退出入口，点击后调用退出确认并 forceClose。 | 设置首页在桌面和移动共用侧栏视图。桌面/移动 CSS 尺寸不同，右对齐浮层不能遮挡返回按钮或视口边缘。 |
| 联系人移动头部加号 | `sidebar.html` 中 `#mobile-contacts-title-text` 旁的按钮 | 同样调用 `toggleContactsFab`，目标是联系人页顶部快速创建。它和底部 FAB 共用同一 `#contacts-fab-menu`，属于同一状态源。 | 头部按钮仅 `md:hidden`。桌面不显示该入口。若底部 FAB 在同一 DOM 仍存在，必须避免两个按钮产生两个独立 open 状态。 |
| 联系人 FAB | `#contacts-fab-container`、`#contacts-fab-btn`、`#contacts-fab-menu` | `toggleContactsFab` 切换 menu hidden、按钮 expanded，并重新创建图标。`fabNewPrivateChat` 打开既有 contacts modal，`fabNewGroup` 调用 `startGroupCreationFromGroups`，`fabNewChannel` 关闭后提示暂不可用。 | FAB 是联系人视图右下绝对定位，移动和桌面都存在。移动另有头部加号入口。短高视口、键盘可见时需验证不遮住联系人操作。 |

## 返回与点击外部关闭责任

本轮已补 `closeMainMenuMoreSubmenu()` 作为共享清理入口。移动返回、Escape、主菜单关闭、主菜单隐藏后的外部点击，以及 About、Help、更新、退出和个人资料动作都会清理 `hidden`、`left`、`top` 与 `menu-more-btn.is-open`。这只修复浮层生命周期，不改变菜单导航或布局。

### 点击外部

`static/js/chat.js` 的集中 document click 监听负责聊天 More、AI More、主菜单及其 More 子菜单、设置 More、联系人 FAB 和窄/中等横屏右面板。每个菜单通过按钮和菜单 `contains` 判断内部点击。主菜单的 More 子菜单被 re-parent 到 body，因此主菜单判断显式排除子菜单。联系人 FAB 外部点击调用 `closeContactsFab()`，同时移除 `expanded`。

`templates/components/chat_layout_base.html` 还注册了 standalone 页面用的 document click 监听，它无条件给四个菜单加 `hidden`。这与 `chat.js` 的精细 contains 判断是两套责任，standalone 页面可能没有 `chat.js`，而聊天页面两者都会存在。后续重构必须保留 standalone 页面可用性，并把“同一事件由多处监听、先后顺序影响内部点击”的风险纳入验收。

联系人搜索结果另有 `contacts_sidebar.html` 和 `standalone_contacts.html` 各自的 document click 监听，只关闭搜索结果下拉，不应被合并为菜单关闭逻辑。

### Escape 与移动返回

`chat.js` 的 Escape 监听关闭主菜单、设置 More、联系人 FAB 等浮层。移动返回由既有 `handleMobileBack()` 优先级协调器消费，菜单属于返回层级的一部分，保持 `phase2-navigation-inventory-20261220.md` 记录的“一次返回只消费一层”。主菜单 More re-parent 后，返回关闭必须同时恢复其位置和按钮状态。

浏览器工具栏 `popstate/hashchange` 与 Android 原生返回仍是独立路径。菜单关闭不能自行 pushState 或篡改聊天 hash。Android 原生返回只有在网页协调器返回 handled 时才应停止继续 WebView 后退。

## 组件边界与风险

1. 主菜单、设置 More、联系人 FAB 目前是模板 DOM 加全局函数，不是独立组件。组件化时应先抽取状态契约（open/close/toggle、触发按钮、浮层、focus target），不复制 `navigateSidebar` 或现有液态玻璃 DOM。
2. `chat_layout_base.html` 和 `chat.js` 存在同名全局 toggle 实现。后加载的 `chat.js` 会覆盖 standalone stub。改造时若只删一处，独立设置/联系人页面可能失去入口，若保留两套则容易出现 active/position 不一致。
3. More 子菜单 re-parent 到 body 是定位修复，也是生命周期风险。关闭、返回、视图切换和 DOM 重渲染都必须恢复 hidden、inline left/top 和按钮 `is-open`，否则会留下脱离侧栏的浮层。关闭、返回、Escape、外部点击和已盘点的主菜单 action 已统一经过共享清理，真实浏览器重挂载仍需矩阵验收。
4. 主菜单和联系人 FAB点击处理依靠 `stopPropagation` 加 document click。键盘激活、PointerEvent、Shadow DOM composedPath、触控滑动结束都没有同等证据。
5. 移动头部加号与底部 FAB共用 menu id。需验证任一入口打开后另一入口可正确关闭，且不会重复创建图标或重复绑定监听器。
6. 联系人 FAB 的私聊路径打开既有 contacts modal，群聊路径进入群创建流程，频道按钮是禁用提示。三者不能在组件化时被误合并为同一导航动作。
7. 菜单浮层使用 `z-50/z-30` 和 backdrop blur。短高视口、系统键盘、暗色主题、RTL/窄宽度下的可见性和点击命中仍需实测。

## 最小测试矩阵

| 场景 | 必查断言 |
|---|---|
| 桌面横屏 >=1280 | 主菜单开关与 active；More 向右展开；主菜单内点击不被外部监听误关；点击外部和 Escape 恢复全部状态。 |
| 桌面窄横屏 768–1279 | More 在右侧不足时向左翻转；定位不越界；右面板外部折叠与菜单关闭不互相误触发。 |
| 移动竖屏 | 主菜单、More、设置 More、联系人 FAB 逐层打开；一次 Android 返回只关闭最上层且保持聊天 hash；第二次返回才交给下层协调器。 |
| 联系人移动双入口 | 头部加号和底部 FAB分别打开同一 menu；打开一个后点击另一个不会产生双状态；私聊、群聊、频道提示均关闭菜单。 |
| standalone 设置/联系人页 | 无 `chat.js` 时 `chat_layout_base.html` stub 仍可开关；点击外部只关闭菜单，不破坏搜索结果下拉、表单提交和页面导航。 |
| body re-parent | More 打开后检查 parent、left/top；关闭、Escape、返回、点击外部、菜单 action 和切换视图后恢复 hidden、位置和按钮标记。Node 清理探针已通过，真实浏览器重挂载仍待验收。 |
| 触控/键盘/可访问性 | Pointer/touch 点击、Enter/Space、Escape、焦点回收和按钮 aria/title；菜单项可见且不被短高视口裁切。 |
| 回归 | 运行现有 `chat/tests/js/mobile_portrait_liquid_glass.test.js`、`history_search_back.test.js`、`landscape_workspace.test.js`，并新增菜单/FAB 调用计数和 DOM 状态探针。 |

## 进入改造前的证据门槛

在没有上述矩阵的桌面、移动和 Android 原生返回证据前，不改变返回优先级，不引入第二套菜单状态机，不删除 standalone stub。特别保留现有 `navigateSidebar`、`handleMobileBack`、Liquid Glass Dock 和联系人搜索的独立责任。
