# V2.1 第 3 批只读盘点：聊天工作区与发送链路

日期：2026-12-20  
范围：会话控制、消息操作、输入框、发送入口，包含桌面横屏、移动竖屏与 Android WebView 宿主。  
状态：只读盘点。本文新增文档，不修改业务代码，也未执行发送、上传或真实 E2EE 操作。

## 1. 入口与责任边界

| 区域 | 当前模板/脚本 | 现有职责 | 重构时的边界 |
|---|---|---|---|
| 工作区路由 | `templates/pages/chat.html:73-125` | 根据 `open_contacts/open_groups/open_group_detail` 组装 sidebar、聊天容器、empty state、active chat、AI window、right panel。`#chat-window-container` 在 `<768px` 默认隐藏，桌面显示。 | 保留服务端 include 和页面状态契约。组件只能控制显示状态，不自行创建会话数据。 |
| 聊天头部/会话控制 | `templates/components/chat_window.html:7-94` | 移动返回、头像/名称/在线与加密状态、搜索、信息面板、更多菜单。更多菜单包含群信息、拉黑、静音、选择消息、举报、删除聊天。 | 头部组件只发出 `select/back/search/info/more` 事件，操作权限与 API 仍由 `chat.js`、`chat-conversation-actions.js` 负责。 |
| 消息历史 | `chat_window.html:115-118`；`static/js/chat.js:4006-4088` | 模板仅提供容器。JS 负责全量渲染、增量追加、分组头像、搜索和图片预览。 | 复用消息行/状态 patch API，避免重构后全量重绘导致文件图片重新加载。 |
| 消息行/失败占位 | `templates/components/message_bubble.html:1-72`；`chat.js:4091-4145, 5602-5604` | Django 组件包含系统、错误和普通消息静态形态。当前主路径由 JS `createMessageBubbleElementNew` 生成并局部 patch。错误模板的 retry 按钮没有 `data-ichat-onclick` 或显式 handler，不能视为可用重试入口。 | 失败行需使用统一 `client_message_id/status/retryable` 数据模型。retry 必须明确绑定到 outbox/auth retry，不在模板内直接重发明文。 |
| 输入框/发送入口 | `chat_window.html:140-205`；`chat.js:5413-5605, 8578-8625` | 选择模式 footer、E2EE banner、格式工具栏、Markdown preview、隐藏 file input、textarea、emoji、send。Enter 发送，Shift+Enter 换行，输入事件保存草稿并发送 typing 状态。 | 组件只负责输入和动作事件，E2EE、草稿、outbox、WebSocket/HTTP fallback 继续留在 JS service 层。 |
| 文件上传 | `chat.js:5309-5374`、`static/js/upload-resume.js:1-65`、`file-transfer.js`（由 chat 页加载） | 粘贴/拖放进入 `sendComposerFiles`，检查活动会话和 E2EE key，再交给 `iChatFileTransfer.sendSelectedFiles`。upload-resume 用 IndexedDB 保存加密恢复记录、24h TTL、同用户/会话 epoch 约束。 | 上传 UI 可抽为进度/失败/恢复组件，但密钥、nonce、chunk、resume record 不得进入模板状态或 localStorage 明文。 |
| 桌面宿主 | `desktop/` preload bridge（由 `window.iChatDesktop` 使用）及 `chat.js:1-...` secure KV | desktop safeStorage 参与草稿/AI 历史加密，通知通过 desktop bridge。 | 组件不探测 Electron API，使用已存在的 `window.iChatDesktop` 能力适配层。 |
| Android 宿主 | `mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java:85-179,241-262`、`NativeChatBridge.java:33-108,111-205` | MainActivity 处理 WebView、返回键、配置/深浅色和网络通知。NativeChatBridge 只接受同源主 frame 的 `IChatNative` 消息，负责通知权限、文档 picker/read/write、通知点击回传。 | Android 原生层保持宿主能力边界。会话/消息/输入仍由远端 chat.js，原生层只提供 picker、通知、网络、系统返回和安全存储等桥接。 |

## 2. 横屏与竖屏差异

### 桌面/横屏

- `static/css/chat.css:7361-7558` 在 `min-width:768px` 固定右侧详情面板宽度（默认 336px，随 1280/1440/1600 档位变化），聊天头部和 composer 使用较宽的气泡布局。
- `768–1023px`、`1024–1279px` 另有头部、footer 和右栏压缩规则（`chat.css:7721-7803`）。横屏矮窗口还有 `min-width:768px and max-height:560px` 规则（`7859-7875`），需验证 footer 不遮挡历史区。
- 桌面可同时显示 sidebar、聊天主体、right panel。消息历史为 `overflow-y:auto`，右栏折叠不应重置 active conversation。

### 移动/竖屏

- `chat.html:73-125` 与 `chat.css:3059-3147` 采用单列视图。选择聊天后 `chat-window-active` 显示聊天容器，sidebar 隐藏。头部返回按钮仅 `md:hidden`，移动浮动导航 dock 也在 `chat.html:78-79` 预留。
- `chat.css:10339-10670` 进一步覆盖移动头部、历史区、footer、触摸尺寸和键盘状态。需关注 `body.mobile-keyboard-open` 时 dock 隐藏、textarea 自动增高和 safe-area inset 的组合。
- Android 返回处理优先关闭下拉菜单、dialog、fingerprint、图片查看器、drawer、right panel，随后在窄视口调用 `backToSidebar()` 或清除 `#chat-open/#ai-assistant-open` hash（`MainActivity.java:85-179`）。组件不能绕过该顺序自行 `history.back()`。
- 竖屏右 panel 是覆盖层/抽屉形态（`chat.css:3131-3147`），桌面是并列列。详情按钮、更多菜单和返回按钮应分别验证。

## 3. 风险盘点

### E2EE 与会话切换

- `selectChat` 先保存旧草稿、清空 composer 并设 `readOnly`，再派生会话密钥和等待 `draftHydration`（`chat.js:3633-3679`）。组件重构若提前恢复 draft 或解除只读，可能把上一会话内容发送到新会话。
- `sendMessage` 在发送前检查/恢复 E2EE key，按单聊/群聊选择不同加密模块，并把 envelope 进入 outbox 后才尝试 WebSocket，失败再走 HTTP/retry（`chat.js:5413-5588`）。任何 UI 层“快捷发送”必须调用同一入口。
- E2EE 安全 banner 是静态提示，不代表 key ready。测试必须覆盖 key 缺失、接收方换钥、`v3_send_paused`、未验证升级和群成员版本变化。
- 读取回执仅在历史无解密错误时提交（`chat.js:3602-3626`），失败占位状态不可被重构成已读。

### 上传

- composer 文件按钮在模板中只有视觉按钮，当前主要可用入口来自 file input 绑定及 paste/drop 事件。重构时需补齐可访问名称、点击绑定和 Android picker 回流测试。
- 上传恢复记录包含加密 key/nonce/metadata wrapper，不保存明文文件；IndexedDB 受用户和 session epoch 限制，24h 后失效（`upload-resume.js:23-39,109-175`）。清理、切账号、切会话及恢复失败必须保留可理解的失败占位，不可误显示“已发送”。
- `sendComposerFiles` 要求活动会话和 E2EE key，调用 `iChatFileTransfer`，因此移动端 picker 只应提供文件，不承担加密或消息创建。

### 草稿

- 输入每次 `input` 即写入会话草稿并刷新 sidebar preview（`chat.js:8578-8588`）。发送成功清除草稿，密钥拒绝/接收方换钥会恢复被拒文本（`5401-5411,5589-5604`）。
- secure KV 桌面通过 safeStorage 加密，Web fallback 仍有明文 localStorage 限制（chat.js secure KV 段落）。新组件不得自行引入第二份 draft store。
- `textarea.draftOwner` 是防止切换会话时旧输入覆盖新会话的保护。组件卸载/重挂载需保留 owner 语义。

### 失败占位与操作

- optimistic message 先以 `status:sending` 追加。outbox failure 后通过 `patchMessageStatusInPlace` 更新状态，未成功 ACK 的消息不能消失。
- `message_bubble.html` 的 `is_error` 分支显示“Failed to encrypt payload”及旋转 retry 图标，但按钮无动作绑定。这是可复用组件候选，也是当前明确的断点。错误文案还把所有失败归为加密失败，无法区分网络、存储、接收方换钥和上传失败。
- 删除/撤回会局部替换消息行并重算相邻分组（`chat.js:4122-4145`）。批量选择 footer 与单条 context menu 必须共用消息操作服务，避免只更新 DOM。

## 4. 可复用组件候选（按风险排序）

1. **ConversationHeader**：头像、名称、presence/E2EE 状态、mobile back、search/info/more。输入为 conversation view model，输出标准 action 事件。
2. **ConversationActionMenu**：群信息、block、mute、select、report、delete。统一桌面 dropdown 和移动触摸尺寸，保留 Android 返回关闭顺序。
3. **MessageTimeline + MessageRow**：全量/增量渲染、分组头像、系统/文件/错误/发送状态、局部 patch。必须接受现有 `messages` 和 status patch API。
4. **Composer**：textarea、markdown toolbar/preview、emoji、attachment、send。只管理 DOM/输入法，向 `sendMessage`、`sendComposerFiles`、draft service 发事件。
5. **OutboxStatus/FailedMessageAction**：sending/sent/delivered/read/failed 图标与 retry。把 retryable 和错误代码显示映射集中化。
6. **UploadProgress/ResumeNotice**：复用 `iChatFileTransfer` 与 `iChatUploadResume` 的事件，不复制加密状态。
7. **MobileNavigationShell**：sidebar/chat hash、back、dock、键盘状态。Web 与 Android 共享事件名，原生只监听 `IChatNative`。

## 5. 最小测试矩阵（后续实现前置）

| 场景 | 桌面横屏 | 移动竖屏 Web | Android WebView | 核验点 |
|---|---:|---:|---:|---|
| 空工作区 -> 选择单聊 -> 返回列表 | ✓ | ✓ | ✓ | 容器显隐、hash/back 顺序、无旧 draft 泄漏 |
| 切换单聊/群聊 | ✓ | ✓ | ✓ | composer readOnly、密钥派生、draftOwner、群成员版本 |
| 更多菜单全操作 | ✓ | ✓ | ✓ | menu 关闭、block/mute/select/report/delete 权限和局部更新 |
| 搜索并定位消息 | ✓ | ✓ | ✓ | overlay 不遮 footer，结果定位不破坏分组 |
| 普通文本发送（WS） | ✓ | ✓ | ✓ | optimistic -> ACK -> 状态图标、已读回执 |
| WS 不可用 HTTP fallback | ✓ | ✓ | ✓ | outbox 先落盘、同 client id、重连重试 |
| E2EE key 缺失/换钥/暂停 | ✓ | ✓ | ✓ | 不清除被拒 draft，错误可区分，绝不明文发送 |
| 草稿输入、切换、刷新 | ✓ | ✓ | ✓ | 每会话隔离、桌面加密 KV、恢复高度/Markdown preview |
| 附件 file picker | ✓ | ✓ | ✓ | picker 回流、E2EE 前置、发送中占位 |
| 附件 paste/drop + 上传中断恢复 | ✓ | N/A（无拖放时标记） | N/A（系统 picker） | IndexedDB 记录、24h/epoch、重选同文件恢复 |
| 失败占位 retry | ✓ | ✓ | ✓ | retry button 真正绑定 outbox/auth，状态不会重复发送 |
| 键盘弹出/旋转横竖屏 | N/A | ✓ | ✓ | footer safe-area、textarea resize、历史滚动位置 |
| Android 返回/通知点击 | N/A | N/A | ✓ | 逐层关闭菜单/dialog/panel，通知点击选择正确会话 |

## 6. 结论与下一批边界

当前聊天页已经具备可抽取的视觉区域，但真正的状态机集中在 `chat.js`、`file-transfer.js`、E2EE 模块和宿主 bridge。下一步若实现组件化，应先抽取事件契约和 view model，再移动 DOM，优先处理失败行 retry 断点、附件按钮绑定、移动键盘/返回和切会话 draft 隔离。此次盘点未对这些断点做修复，也未把静态模板能力升级为已验收功能。
