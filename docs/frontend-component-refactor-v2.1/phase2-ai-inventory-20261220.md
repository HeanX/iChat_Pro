# 第 2 批 AI 助手隔离与菜单入口盘点

日期 2026-12-20。只读盘点，对照同目录的 `phase2-navigation-inventory-20261220.md`。本次没有修改业务代码，也没有把 AI 搜索、转发或密钥设置合并到通用导航组件。

## 入口与责任边界

| 区域 | 现有入口/实现 | 写入与返回责任 | 盘点结论 |
|---|---|---|---|
| 桌面主菜单 | `templates/components/sidebar.html:55-59` 的 `openAiAssistant(); toggleMainMenu(event)` | `openAiAssistant` 在聊天页选择 AI 会话。菜单关闭由 `toggleMainMenu` 负责 | AI 是菜单中的独立项，入口仍复用全局导航函数，未出现第二套路由 |
| 移动快速入口 | `sidebar.html:129-136` 的 `#mobile-header-ai-btn` | 直接调用 `openAiAssistant()`，仅在 `md:hidden` 区域呈现 | 移动有独立快捷入口，和桌面主菜单语义相同，需验证菜单打开状态不会覆盖按钮 |
| AI 视图容器 | `templates/pages/chat.html:114-117` 包含 `components/ai_assistant_window.html` | `openAiAssistant` 隐藏 empty/普通聊天，显示 `#ai-assistant-window`，清空 `activeChatId`，设置 `activeSpecialChatId` | AI 窗口与普通聊天窗口同层互斥，历史写入走 AI 专用存储键 |
| AI 会话状态 | `static/js/chat.js:11741` 起 | `ichat_ai_assistants` 保存会话目录，`secureKvWrite/getAiHistory` 保存每会话历史，模型设置按会话分键 | 会话、历史、模型配置均按 assistant id 隔离。需保留删除/切换时的缓存清理证据 |
| 发送与服务 | `chat.js` 的 `sendAiMessage`、`/api/ai/*` | 前端发送 assistant_id、endpoint、model。API key 由服务端 `UserLLMConfig` 解析，前端表单仍可编辑/同步配置 | 发送责任集中在 AI 状态机，不应被普通消息发送器接管。密钥生命周期和错误 UI 是独立审查面 |
| AI 搜索 | `ai_assistant_window.html:69-85`、`chat.js:12962-13118` | `openAiSearch/closeAiSearch/runAiSearch` 仅读取当前 AI 历史，在消息行添加高亮并滚动，不写普通聊天搜索状态 | 搜索 overlay 属于 AI 窗口。移动返回会在通用菜单前关闭它（`handleMobileBack` AI-search 分支） |
| AI 右侧面板 | `right_panel.html:101-150`、`chat.js:12914-12960` | `toggleAiRightPanel` 调用通用 `toggleRightPanel`，打开前 `updateDetailsPanelForAi` 隐藏普通资料、加密、群组和操作卡，并显示 AI 模型摘要与设置 | 面板 DOM 共享，内容责任按 AI/普通聊天切换。必须防止普通聊天残留字段或操作按钮泄露到 AI 面板 |
| AI 顶部更多菜单 | `ai_assistant_window.html:42-63` | 新建、重命名、清空调用 AI 专用函数。`handleMobileBack` 将 `ai-header-more-dropdown` 作为通用菜单关闭 | 菜单入口隔离清晰，但按钮文案未全部使用 `data-i18n`，是本地化与可访问性风险 |

## 桌面与移动差异

- 桌面保持 sidebar、聊天窗口和可折叠右面板并列。AI 打开时先折叠右面板，再由标题/信息按钮打开模型信息。
- 移动宽度小于 768px 时，`openAiAssistant` 添加 `chat-window-active`，隐藏 sidebar，聊天容器全宽，并写入 `#ai-assistant-open` hash。CSS 将窗口作为全屏滑入层，右面板改为 `inset: 8px` 的覆盖卡片。
- AI 头部返回按钮仅移动显示，调用 `backToSidebar()`。原生返回路径仍经过 `handleMobileBack`，先关闭上下文菜单、历史搜索、AI 搜索和右面板，再处理聊天/AI 窗口返回。
- 浏览器工具栏后退与 Android 原生返回的语义不同。AI hash 由 `openAiAssistant` 写入，关闭/返回是否 replaceState 由现有返回协调器决定，不能在本批次声称两者完全统一。

返回优先级当前是上下文菜单、历史搜索、AI 搜索、通用菜单、聊天搜索、模态层、抽屉或右侧面板，再处理聊天窗口。AI 搜索分支的单元探针已通过 3/3，浏览器与 Android 真机仍需独立验证。

## 风险与未决项

1. 共享 `#right-panel` 依赖 `updateDetailsPanelForAi` 的逐项隐藏。普通聊天详情请求已有 `detailsPanelRequestId` 失效门禁，仍需要调用顺序和竞态日志确认门禁覆盖所有字段，而非只看静态 DOM。
2. AI 搜索结果使用当前 `getAiHistory()`，结果激活依赖消息 bubble 的 `data-message-id`。历史重绘、清空或切换会话期间若结果未清空，可能出现旧索引或无法滚动的残留状态。
3. `openAiAssistant` 每次重绑 textarea Enter listener，但 AI 搜索和更多菜单的事件绑定在初始化阶段。重复页面初始化仍需证明不会叠加监听器。
4. `sidebar.html` 移动按钮和主菜单按钮都能打开 AI。需要确认窄屏点击路径不会同时留下 `main-menu-dropdown`、Dock 或 right panel 的可见层。
5. 右面板中的 endpoint/API key/model 设置是共享面板里的高风险写入区。配置保存先提交 endpoint 与 API key，再在成功后写入本地配置；普通发送请求仅带 assistant_id、endpoint 和 model。当前盘点不改变服务端解析规则，正式重构前应保留这些字段、会话切换、失败响应和清除配置的证据。
6. AI 窗口模板存在中英文硬编码标题、placeholder 和菜单文本，翻译键覆盖不完整。此项属于可访问性/本地化风险，不应借组件抽取顺手改动。

## 最小测试矩阵

| 场景 | 桌面横屏 | 移动竖屏 | 关键断言 |
|---|---:|---:|---|
| 主菜单入口打开 AI | ✓ | ✓ | 只显示 AI 窗口，普通聊天和 empty state 隐藏，活动会话 id 正确 |
| 移动快捷 AI 入口 | — | ✓ | `#mobile-header-ai-btn` 打开同一会话，不残留主菜单/底栏遮罩 |
| 会话切换与隔离 | ✓ | ✓ | 两个 assistant 的历史、模型设置、标题互不串写，普通聊天历史不变 |
| AI 搜索 | ✓ | ✓ | 只匹配当前 AI 历史，结果高亮/滚动，关闭清空结果和高亮 |
| AI 搜索返回 | — | ✓ | 一次返回关闭 overlay 并保持 `#ai-assistant-open`，第二次才处理窗口返回。它在历史搜索之后、普通菜单和聊天搜索之前消费 |
| 右面板 | ✓ | ✓ | AI 打开显示模型摘要与设置，普通资料/群组/加密/操作卡隐藏，关闭后可恢复普通聊天内容 |
| 更多菜单 | ✓ | ✓ | 新建、重命名、清空作用于当前 assistant，返回可关闭菜单 |
| 错误/竞态 | ✓ | ✓ | status 请求迟到不覆盖新会话，发送失败不写入错误的 assistant 历史 |
| 原生返回与浏览器后退 | — | ✓ | Android `handled/unhandled` 与浏览器 hash 行为分别记录，不能互相替代 |

## 证据边界

本文件是源码与模板静态盘点。没有执行浏览器、Android 真机或 API 请求，也没有宣称桌面/移动正式验收。下一步应在现有 `mobile_portrait_liquid_glass.test.js`、`landscape_workspace.test.js` 基础上补 assistant_id、右面板字段隔离、搜索返回和重复初始化调用计数。
