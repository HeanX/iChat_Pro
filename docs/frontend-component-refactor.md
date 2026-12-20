# iChat Pro 前端组件化重构方案

**设计评审稿 · 2026-12-18**　桌面横屏 D1–D10 · 移动竖屏 M1–M8 · 共用业务 F01–F15

本方案沿用《前端功能分区方案》和 26 项界面评审编号。核对基线为本地 main 47a49e8 加当时的工作区改动。文中英文组件名是设计建议，已有文件、函数和选择器另行标明。所有验收项均为后续实施目标。

## 1　设计决策与边界

**用户看到的布局和风格保持原样。** 组件化解决相同内容由多处绘制、状态各自更新、入口行为不一致的问题。第一步建议验证头像从账号菜单到编辑页的完整路径，随后处理消息列表、输入区和浮层协作。

| 保留的界面 | 可调整的内部实现 | 需要单独评审的变化 |
| --- | --- | --- |
| 桌面左侧栏及其设置子页、中间会话区、按需开启的右侧资料栏 | 抽取模板片段、统一数据来源、移除重复事件监听 | 移动设置正文、加入常驻导航、改变搜索容器 |
| 手机浮动顶栏、消息列表、底部输入胶囊、聊天／联系人／群组／设置四项导航 | 复用消息和身份组件，统一键盘、返回与可视区测量 | 增减标签、改变页面层级、将现有弹窗全面换成底部面板 |
| 原有壁纸、玻璃效果、字体层级、主题、圆角、阴影、图标、动画 | 提取已有样式值，按入口保留尺寸变体 | 整体换色、调整信息密度、移动加密提示或删减入口 |

**两种变更分别验收。** 组件迁移保持正常状态的截图和交互等价。修复已确认的缺陷时另附复现、目标区域和预期差异。例如 26 可先收拢头像渲染逻辑，再单独修复字母比例和编辑遮挡。13–25 是体验建议，不能当作已确认的改版要求。

### 1.1 从现状到目标

| 现有证据 | 维护风险 | 设计决定 |
| --- | --- | --- |
| `templates/pages/chat.html` 组合侧栏、普通会话、AI、独立联系人和群组视图、右栏及密钥对话框 | 同一资料在多个入口出现，直接合并页面会破坏直达链接 | 页面和 URL 保持原样，只替换内部重复内容 |
| `sidebar.html` 输出初始列表，`chat.js` 中的 renderChatList、renderGroupsSidebar 等负责动态更新 | 首次加载与收到事件后的结构、样式容易分离 | 首屏模板与动态更新共用字段、状态样例和样式。相同输入做 DOM 对照 |
| `profile_edit_sidebar.html` 按多个选择器更新头像，`chat.css` 有独立字母字号和渐变 | 同一账号在各入口表现不同，也可能误更新群头像 | 根据主体类型和 ID 发布资料变更，每个头像自行刷新 |
| `event-dispatcher.js` 处理 data-ichat 事件，部分脚本还直接注册监听 | 重复绑定会重复发送、提交或弹窗 | 一个动作只保留一条处理路径，迁移期保留旧调用入口 |
| `chat.js` 同时处理连接、详情、消息、滚动和输入，`android-chat.js`、Electron preload 提供不同能力 | UI 重建可能引起重连、任务中断、重复回调 | 连接和传输归会话服务，组件只订阅。平台能力按可用接口选择 |

**实现路线建议**　沿用 Django 模板、现有 JavaScript 和 CSS 渐进迁移，不把换框架、替换构建链或修改后端协议作为前提。先复用已有的 history-search、key-vault-ui、file-transfer、liquid-glass 等模块。目录中同名模板须先确认实际引用和动态生成路径，不能仅凭文件名认定已复用或可删除。

### 1.2 四类职责

| 类型 | 持有的内容 | 对外约定 |
| --- | --- | --- |
| 基础组件 | 文本、图标、尺寸、焦点、只读、忙碌等显示状态 | 由调用方传数据，组件报告选择、取消等意图，不访问聊天接口 |
| 业务组件 | 会话行、消息、资料、设置等业务内容与局部表单 | 接收当前对象的展示数据，将动作连同对象 ID 交回所属业务 |
| 区域容器 | 现有栏位、插入位置、导航、可视区、浮层顺序 | 决定在哪里展示。桌面和手机可以用不同容器挂载同一内容 |
| 服务与平台适配 | 连接、资料、搜索、草稿、传输、密钥和系统能力 | 提供状态与操作结果，不拼接区域 HTML。页面关闭不等于任务取消 |

## 2　跨区与跨端复用目录

**直接复用**表示同一内容组件及交互规则共用，只按原入口选择尺寸或样式。**共享规则**表示数据和动作一致，外壳由各端实现。**专用**表示只在对应环境或流程装配。下表的区域为主要使用方。

| 编号与组件 | 拆分边界及关键输入 | 输出与复用范围 |
| --- | --- | --- |
| C01 Avatar、IdentityLabel、RoleBadge | 主体类型、ID、头像版本、显示名、首字母、底色、尺寸。身份标签与头像分开 | 直接复用 D1–D4、D7–D8、M1–M3，仅在原有入口出现。头像本身不自动打开资料 |
| C02 IconButton、ActionButton、BusyIndicator | 图标、可访问名称、按下／禁用／忙碌、危险操作样式 | 直接复用各区。一次激活只产生一个动作，焦点样式沿用当前主题 |
| C03 ListRow、SectionHeader、CountBadge | 左侧图标或头像、主副文案、尾部计数和操作位 | 直接复用 D2、D7、D8、M2、M3。行内按钮不触发行点击 |
| C04 Field、ToggleRow、ChoiceGroup、InlineError | 当前值、帮助、校验、待保存、只读、错误 | 直接复用 D2、D8、M3、M5 和认证页。口令和密钥仅借用外观 |
| C05 SearchField、ScopeTabs、ResultSnippet | 范围、关键词、结果来源、命中片段、定位 ID | 直接复用 D2、D9、M2、M7。用户目录、历史和 AI 使用不同查询服务 |
| C06 StatusNotice、EmptyState、RetryAction | 范围、严重程度、文案键、重试资格 | 直接复用 D2、D4、D5、D10、M3、M4、M8。全局故障与单条错误不重复提示 |
| C07 ActionList、ConfirmContent、DialogFrame | 动作列表、当前目标、危险说明、取消和焦点返回点 | 内容复用 D1、D3、D7–D9、M1、M7。右键、长按和定位逻辑各端处理 |
| C08 ConversationRow、DraftPreview、UnreadBadge | 会话摘要、草稿、时间、未读、静音、置顶、选中态 | 直接复用 D2、M3。M6 仅读取未读汇总，不复制会话行 |
| C09 ConversationIdentity、PresenceLabel、SelectionCount | 会话类型、名称、在线或输入状态、选择数量 | D3、M1 复用标题内容，D7、M3 复用身份摘要，AI 使用独立模型状态 |
| C10 Timeline、MessageGroup、MessageRow、MessageMeta | 消息顺序、分组、时间、状态、选择、阅读锚点 | D4、M3 共用消息内容与定位规则，滚动容器各自测量 |
| C11 TextBody、MarkdownBody、ReplyQuote、SenderWarning | 已获准显示的正文、引用摘要、发送者验证结果 | D4、M3 共享。D6、M5 复用格式预览。列表摘要只读纯文本，避免复制正文 DOM |
| C12 AttachmentCard、ImageFrame、TransferProgress | 附件与任务 ID、可用名称、大小、预览、阶段、允许操作 | D4、D6、D7、D9、M3、M5、M7 共用展示数据和动作，预览与保存容器独立 |
| C13 ComposerField、ReplyStrip、FormatToolbar、EmojiPanel、SelectionActions | 草稿、引用、选区、发送资格、提交状态、选中集合 | D6、M5 共用内容，D9、M7 定位弹层，AI 只复用支持的编辑控件 |
| C14 ProfileSummary、InfoRow、MemberRow、MemberPicker | 资料字段、可见性、成员角色、候选人、已选集合 | D2、D4、D7、D8、M2、M3 复用。建群与邀请独立保存选择 |
| C15 SettingsSection、PreferenceRow、SaveFeedback | 设置范围、当前值、是否变更、保存结果 | D2、M3、M5 复用设置内容，保留原侧栏层级和移动返回 |
| C16 TrustSummary、FingerprintView、DeviceRow | 可展示的验证状态、指纹、设备摘要和允许操作 | D2、D5、D7–D9、M3、M4、M7 共享展示，解锁和撤销由专用流程执行 |
| C17 AiSessionRow、ModelStatus、SuggestionList、ProviderForm | 独立助手会话、模型摘要、提示建议、配置状态 | D2–D4、D8、M1、M3 专用于 AI，密钥字段不进入共享资料对象 |
| C18 ViewportMetrics、OverlayPosition、BackPolicy | 可视边界、锚点、焦点、键盘、安全区、导航来源 | D4、D6、D9、D10、M1、M3、M5–M8 共享计算规则，浏览器和原生事件独立接入 |

### 2.1 复用时必须保留的差异

- **相同外观、不同权限**　普通成员与管理员共用 MemberRow。能力由当前群及当前身份决定，动作提交仍由原服务校验。列表不可用时隐藏或禁用行为沿用原设计。
- **相同术语、不同对象**　登录会话、加密设备、联系人和群成员分别标识。终止登录不触发撤销密钥，拉黑联系人不触发移出群组。
- **相同控件、不同数据路径**　普通对话与 AI 共享可视结构、Markdown 排版和输入基础件。发送、历史、搜索、数据说明和配置各自独立。
- **相同对象、不同布局**　头像的主体和回退规则相同，直径取自当前入口。行、标题、资料大图、编辑按钮的交互范围分别定义，不能直接套用同一字号。


## 3　桌面横屏以 Telegram Web K 为参考

对照用户指定的 [Telegram Web K 仓库](https://github.com/morethanwords/tweb)，以下链接固定在所查提交 [e37907d](https://github.com/morethanwords/tweb/commit/e37907d1a27e39f07743571e68fbf13aa803f7c7)。借鉴组件层级、职责划分和清理机制。本稿没有移植上游代码、资源或样式。

| 上游源码与观察 | iChat Pro 对应设计 | 保留项目差异 |
| --- | --- | --- |
| [左侧栏](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/index.ts) 与 [右侧栏](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/index.ts) 都通过 SidebarSlider 组织子视图 | D1、D2 与 D7、D8 共用子页进入、退出、销毁规则，左右各保留自己的历史 | 继续使用原侧栏和资料栏。手机四项导航不换成桌面抽屉 |
| [设置](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/settings.tsx)、[编辑资料](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/editProfile.tsx)、[联系人](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/contacts.tsx)、[新建群](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/newGroup.tsx) 分属不同子页 | D2、M3 以独立内容模块挂载，页面间通过资料和选择结果通信 | 个人编辑与群头像编辑不能依赖同一全局选择器 |
| [会话装配](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/chat.ts) 分别创建 [标题](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/topbar.ts)、[消息区](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/bubbles.ts)、[输入](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/input.ts) 与 [菜单](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/contextMenu.ts) | 以 ConversationView 协调 D3–D6、D9 和 M1、M3–M5、M7。选中会话一次，子区各自更新 | 沿用现有消息渲染、加密协议和 AI 独立窗口，不引入 Telegram 数据模型 |
| [选择](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/selection.ts)、[会话搜索](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/search.ts)、[引用](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/replyContainer.ts) 具有各自职责 | 选择集合、搜索定位和引用目标分别拥有生命周期。多选标题与底栏读同一份选择 | 历史搜索仍在原弹窗，保留跨会话范围和 AI 自有检索 |
| [头像](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/avatarNew.tsx) 响应主体变化并清理订阅，[头像编辑](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/avatarEdit.ts) 独立 | C01 只做身份展示，编辑按钮负责发起操作，裁剪与上传归资料流程 | 继续使用现有账号首字母、底色、图片版本和群头像规则 |
| [成员](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/chatMembers.tsx)、[权限](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/chatUserPermissions.tsx)、[群编辑](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/editChat.tsx) 分离 | 将 D7 成员摘要与 D8 管理分开，M3 复用成员和授权动作 | 仅展示本项目已经支持的角色与权限 |
| [导航控制器](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/appNavigationController.ts) 处理浏览器历史与逐项退出，[弹窗](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/popups/indexTsx.tsx) 单独组织 | D9、M7 登记关闭方式，M8 将系统返回送给最上层，关闭后恢复焦点 | Django 直达链接、Android 返回事件和桌面快捷键仍由本项目接入 |

**建议的装配层级**　下图表示逻辑包含关系。DOM 的实际父子关系继续服从现有布局、层叠和滚动要求。桌面与手机可复用同一个内容实例，避免在屏幕两侧各挂一个隐藏输入框。

~~~text
AppRoot
├─ AccessFlow                         启动、登录、验证、恢复
├─ Workspace
│  ├─ NavigationHost                   D1 D2 / M1 M2 M3 M6
│  │  ├─ AccountMenu · ConversationList · SearchView
│  │  └─ ContactsView · GroupsView · SettingsPages
│  ├─ ActiveContent                    D3–D6 / M1 M3–M5
│  │  ├─ EmptyState · StandaloneViews
│  │  ├─ ConversationView
│  │  │  └─ Header · Timeline · Notices · Composer
│  │  └─ AssistantView
│  │     └─ ModelHeader · AiHistory · DataNote · AiComposer
│  └─ DetailsHost                      D7 D8 / M3
│     └─ Profile · Members · GroupManage · ProviderForm
├─ OverlayHost · VaultFlow             D9 / M7
└─ PlatformServices                    D10 / M8
~~~

## 4　桌面横屏逐区设计

### D1　全局导航与账号菜单

**现有入口**　`sidebar.html`、`drawer_menu.html`、navigateSidebar、renderAccountsSwitcher。保持各自打开位置，菜单和抽屉可同时存在于模板中，但只响应当前活跃入口。

| 拆分 | 内容与事件 | 复用 |
| --- | --- | --- |
| AccountSummary、AccountSwitcher | 账号头像、名称、允许展示的标识、当前项。选择账号交给已有账号流程 | C01、C03，D2 设置首页、M1 菜单 |
| MainMenu、DrawerMenu | 按当前入口配置动作顺序和可见性，发出打开子页、建群、帮助等意图 | C02、C07，M1 与 M7 共享动作定义 |
| LogoutAction | 只发起确认，目标账号与打开时一致才可提交 | D9、M7 共用确认内容 |

**状态与验收**　导航持有来源入口、活动子页与焦点。资料更新后两处摘要一致。连续开关菜单不能叠加监听，取消退出不丢草稿。未开放功能保留现有提示。关联 26。

### D2　浏览、搜索与侧栏子页

**现有入口**　`#sidebar-chat-view`、`sidebar-view-*`、renderChatList、renderGroupsSidebar、renderSearchResults。保持设置各级页面在原侧栏内。

| 拆分 | 输入、动作与职责 | 复用 |
| --- | --- | --- |
| SidebarNavigator、SidebarPage | 记录子页、来源、滚动锚点与筛选。切换时暂停不可见视图更新 | 与 D8 共用子页机制，与 M3 共用页面内容 |
| ConversationList、ConversationRow | 接收排序后的会话 ID，按 ID 更新预览、草稿、未读、静音与时间。打开或显示菜单 | C01、C03、C08，M3 |
| DirectorySearch、SearchResults | 范围、词、查询批次、空态、失败和重试。选择结果交给导航 | C05、C06，M2。历史消息查询归 D9 |
| ContactsView、RequestsSection、GroupsView | 好友申请、联系人、邀请与群列表。接受、拒绝和打开详情分别处理 | C03、C14，D4 独立视图与 M3 |
| GroupCreateFlow、SettingsPages | 建群选人及确认单独存草稿。设置按分类挂载，保存状态由各页持有 | C04、C14、C15，M2、M3、M5 |

**状态与验收**　账号和子页共同确定列表位置。新搜索覆盖旧搜索，延迟回包不得重置当前结果。进入设置再返回时中栏会话保持原位置。核对 767／768／769 px、拖动侧栏、长名称、无结果和头像更新。关联 10–12、21、26。

### D3　标题、身份与选择模式

**现有入口**　`#chat-header-normal`、`#chat-header-select-mode`、`#ai-header-normal`、updateHeaderPresence、updateAiHeaderModel。

| 拆分 | 输入与动作 | 复用 |
| --- | --- | --- |
| ConversationHeader、HeaderActions | 会话类型、资料摘要、在线或输入中状态，触发搜索、查看资料、更多 | C01、C02、C09，M1 与 D7 |
| SelectionHeader | 读取同一会话的选择数量，退出时清空选择并恢复原标题 | D6、M1、M5 共用选择状态 |
| AssistantHeader | 会话名称、模型状态、AI 菜单，保持独立搜索入口 | C17，M1 复用 |

**状态与验收**　会话改变时清理前一会话的输入状态计时器。私聊不显示群管理文案，AI 不显示对方在线状态。多选时顶部计数与底部目标一致。关联 08、16、22、26。

### D4　主内容与消息时间线

**现有入口**　selectChat、renderMessages、createMessageBubbleElementNew、renderFileMessageBubble、setupInfiniteScroll、renderAiHistory 及 `standalone_*.html`。

| 拆分 | 输入与动作 | 复用 |
| --- | --- | --- |
| ActiveContent、StandaloneViews | 按原入口显示空状态、普通会话、AI 或独立页面。独立页面保留 URL | D2 的联系人和群内容、D7 的资料内容，M3 |
| Timeline、HistoryPager | 读取有序消息与历史游标，负责向前加载、跳转、高亮、保持锚点和贴底 | C10、C18，M3 |
| MessageGroup、MessageRow | 发送者、连续分组、选择状态与操作入口。按稳定标识更新一条消息 | C01、C10，M3、D9 |
| TextBody、ReplyQuote、AttachmentCard、MessageMeta | 按内容类型分派，处理引用缺失、已撤回、解密失败、回执及发送者警告 | C10–C12，M3，正文预览复用 C11 |
| AiHistory、Greeting、SuggestionList | 读助手自己的历史与建议，点击建议交给 AI 输入流程 | C17、C11，M3，不读普通会话历史 |

**状态与验收**　滚动锚点保存消息 ID 和相对可视顶端的偏移。历史前插、图片晚到、撤回、搜索跳转和窗口变化分别测试。消息确认只更新原临时行，不追加重复行。切换联系人独立链接后返回仍能定位原会话。关联 01–03、06、09、13–16、19–21、25。

### D5　会话状态与提示

**现有入口**　`#chat-protocol-notice`、`key_sync_notice.html`、输入区安全说明、`#ai-data-note`、updateConnectionBadge。

| 拆分 | 职责与优先关系 | 复用 |
| --- | --- | --- |
| ProtocolNotice、KeySyncNotice | 显示原协议状态、同步失败、重试、解锁入口。是否能发送由原业务判定 | C06、C16，M4、D6 |
| TimelineIndicators | 读取未读位置和是否贴底。已有提示发出定位请求，滚动只由 D4 执行 | M4。新增提示样式归 01 的单独修复 |
| ConnectionNotice、AiDataNote | 连接提示只消费连接状态，AI 数据说明仅出现在助手上下文 | D10、M4；AI 不套用普通聊天加密文案 |

**状态与验收**　阻断提示、一般状态和单条消息失败分别放回原位置。多行提示出现或消失时重新测量，不能覆盖末条或重复报错。切换会话后旧警告不残留。关联 01、16–17、25。

### D6　输入、附件和批量操作

**现有入口**　`#chat-input-textarea`、`#chat-input-select-mode-banner`、adjustTextareaHeight、setupFormatToolbar、setupComposerFileDropAndPaste、`#ai-input-wrapper`。

| 拆分 | 输入与动作 | 复用 |
| --- | --- | --- |
| Composer、ComposerField、SendAction | 读取草稿、光标和发送资格，处理输入法组合、换行、提交、失败恢复 | C13，M5，AI 仅读取自己的文本和提交状态 |
| ReplyStrip、FormatToolbar、MarkdownPreview | 引用目标、格式选择、预览。撤回或删除引用时显示原有回退 | C11、C13，M5 |
| AttachmentTrigger、PendingAttachment、EmojiTrigger | 文件选择、粘贴、拖放和表情插入，锁定发起会话与选区 | C12、C13，D9、D10、M5、M7、M8 |
| SelectionActions | 用当前选择与权限计算转发、删除资格，交给确认流程 | 与 D3、M1、M5 同步计数 |

**状态与验收**　输入区只报告尺寸，不调用全局滚动。按账号、业务类型、会话隔离草稿。按 Enter 确认中文候选不误发。提交失败能恢复，重复点击不产生第二次提交，切换会话时旧上传不会插入新草稿。关联 02–03、07、10、17–18、23–24。


### D7　当前对象资料

**现有入口**　`right_panel.html`、updateDetailsPanelRich、renderRightPanelMembers、updateDetailsPanelForAi。

| 拆分 | 内容与交互 | 复用 |
| --- | --- | --- |
| DetailsHost、ProfileSummary、InfoRow | 由对象类型选择资料字段。隐藏无权限字段，区分未提供和加载中 | C01、C14，D2、D4、M3 |
| QuickActions、NotificationToggle | 搜索、媒体、文件、二维码、会话免打扰。请求失败恢复旧值 | C02、C04、C07，D9、M3 |
| MemberSummary、TrustSummary | 成员数、角色、邀请与管理入口，指纹状态和核验入口 | C14、C16，D8、M3、M7 |

**状态与验收**　面板绑定当前对象及请求批次。快速由 A 切到 B，A 的资料不能覆盖 B。关闭右栏恢复触发按钮焦点，消息区不重建。验证私聊、群聊、AI 三种字段集合和无权限场景。关联 08–09、26。

### D8　群管理、模型配置与核验

**现有入口**　`group_manage_sidebar.html`、`group_invite_sidebar.html`、openGroupSubPanel、renderGroupManageSidebar、renderGroupInviteSidebar、syncAiModelSettingsForm、renderFingerprintModalState。

| 拆分 | 内容与交互 | 复用 |
| --- | --- | --- |
| GroupManageView、AnnouncementEditor、GroupPreferences | 群资料、公告、静音、自动删除，区分只读和可编辑；退群与解散分开确认 | C04、C14、C15，M3、M5 |
| MembersView、RoleActions、InviteView、PendingInvites | 管理成员、筛选候选人、已选、待处理邀请，按群和角色计算操作 | C03、C05、C14，D2、D7、M2、M3 |
| ProviderForm、EndpointPicker、ConfigStatus | 读取模型配置摘要，编辑服务地址、模型和凭据。保存、清除各有结果 | C04、C17，M3；仅与 AI 会话关联 |
| VerificationFlow | 展示目标身份、指纹、信任与取消。原验证弹窗交由 D9 显示 | C16，D7、M7，沿用原核验服务 |

**状态与验收**　权限变化后刷新可用动作。管理提交中切换群不污染新群，重复邀请结果可辨认。AI 表单编辑不改聊天草稿，密钥输入不进入导航记录。返回资料时恢复原成员位置。关联 08、26。

### D9　菜单、弹窗和预览

**现有入口**　`context-menu.js`、`history-search.js`、`#emoji-picker`、openImagePreviewViewer、chat.html 的确认框、独立 avatar_editor.html。

| 拆分 | 输入与动作 | 复用 |
| --- | --- | --- |
| OverlayHost、AnchoredMenu | 登记触发点、可见边界、层级、关闭回调。按钮菜单、消息右键、表情面板共享定位 | C07、C18，M7 复用动作及边界计算 |
| HistoryDialog、ForwardPicker、ReportDialog | 各自管理范围、目标、选择和结果。关闭只清理本次请求 | C05、C07、C14，M7 |
| ConfirmDialog、QrDialog、FingerprintDialog | 通用容器只接收标题、目标摘要及操作。敏感内容由专用流程维护 | C07、C16，M7 |
| ImageViewer、ImageSendPreview、AvatarCropPage | 查看、发送前确认、裁剪各保留原容器，只共享图片加载及释放规则 | C12，M7；裁剪仍走原页面 |

**状态与验收**　一次 Esc 只关顶层，焦点返回原触发点或原列表。检查 740×320、768×320、844×390 的最后一个菜单项。打开多行草稿的表情面板、缩放预览、取消转发和敏感确认时，底层不能收到误点击。关联 04–05、07–08、10、12、24。

### D10　桌面应用和系统能力

**现有入口**　`desktop/main.js`、`desktop/preload.js`、`desktop/file-io.js`、`desktop/offline.html`、setupSidebarResizer、setupDesktopNotificationBridge。

| 拆分 | 输入与动作 | 复用 |
| --- | --- | --- |
| DesktopWorkspace、SidebarResizer、ShortcutScope | 测量栏宽、拖动与键盘作用域，限制窗口级快捷键干扰编辑或弹窗 | C18，D2、D4、D9；拖动条桌面专用 |
| ConnectionStatus、DesktopRecovery、TrayAdapter | 连接服务报告状态，本地离线页管理重试；托盘由 Electron 主进程负责 | C06，M8 只共用状态含义 |
| DesktopNotificationAdapter、DesktopFileAdapter、StorageAdapter | 沿用 iChatDesktop.notifications、files、secureStorage。浏览器使用现有可用能力 | D6、D9、M8 共用业务请求及成功、取消、失败结果 |

**状态与验收**　浏览器无桌面桥时正常可用。托盘恢复和窗口重开不重复绑定。通知点击定位正确账号与会话，取消另存不显示传输失败，安全存储不可用不降低原保护。关联 03、05、11、21。

## 5　移动竖屏逐区设计

**竖屏以 [Telegram iOS](https://github.com/TelegramMessenger/Telegram-iOS) 为第一参考。** 对照 [4334a02](https://github.com/TelegramMessenger/Telegram-iOS/commit/4334a025cfdfcbf10ed5d98d5f07914797e7c19f) 的控制器、内容视图和面板边界。下表右侧为本项目设计，Swift 类仅作定位依据。移动浏览器和 Android 继续共用本项目的 Web 界面，无需引入 Swift、UIKit 或新增 iOS 工程。

### 竖屏的装配层级

~~~text
MobileRoot                                      M8 系统与可视区
├─ RootTabs                                     M6 保留四个原入口
│  ├─ Chats · Contacts · Groups · Settings       M1 + M2 + M3
│  └─ 每个入口保留自己的列表位置和来源
├─ ActiveTask                                   保留现有页面切换方式
│  ├─ ChatScreen
│  │  ├─ NavigationTitle · TitleNotice          M1 / M4
│  │  ├─ History · HistoryNavigation            M3 / M4
│  │  └─ InputPanelHost                         M5
│  │     ├─ AccessorySlot                       引用、预览、附件状态
│  │     └─ PrimarySlot                         普通输入或多选操作
│  ├─ AssistantScreen                           独立提示、历史和发送
│  └─ PeerInfo · GroupManage · SettingsDetail   M3 / M5
└─ PresentedContent                             M7 菜单、弹窗、预览
~~~

| 区域 | Telegram iOS 源码依据 | 对 iChat Pro 的具体影响 |
| --- | --- | --- |
| M1 | [ChatTitleView](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Components/ChatTitleView/Sources/ChatTitleView.swift) 按可用尺寸更新标题 | 先扣除返回和现有操作按钮宽度，标题只在剩余宽度排版，避免昵称挤掉按钮 |
| M2 | [ChatListController](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ChatListUI/Sources/ChatListController.swift) 与 [ChatListSearchContainerNode](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ChatListUI/Sources/ChatListSearchContainerNode.swift) 分开管理列表和搜索内容 | 搜索激活后保留来源列表锚点，取消时恢复，结果选择只发一次导航意图 |
| M3 | [ChatListItem](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ChatListUI/Sources/Node/ChatListItem.swift)、[ChatHistoryListNode](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Sources/ChatHistoryListNode.swift)、[PeerInfoScreen](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Components/PeerInfo/PeerInfoScreen/Sources/PeerInfoScreen.swift) 分层 | 列表行、消息历史和资料各有自己的滚动状态。资料内部的成员、媒体等内容绑定同一对象 |
| M4 | [ChatHistoryNavigationButtons](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Sources/ChatHistoryNavigationButtons.swift) 将回到底部与未读数关联 | 将阅读位置与提示外观分开。若以后采纳 01 的提示方案，点击才主动定位，计数不直接驱动滚动 |
| M5 | [ChatControllerNode](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Sources/ChatControllerNode.swift) 区分主、次和附属面板，[文本输入面板](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Components/Chat/ChatTextInputPanelNode/Sources/ChatTextInputPanelNode.swift) 继承[输入面板](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Components/Chat/ChatInputPanelNode/Sources/ChatInputPanelNode.swift) | 用同一容器汇总当前输入、选择栏和附属内容的实际高度，避免每个按钮分别修改列表间距。只装配已有功能 |
| M6 | [TelegramRootController](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TelegramUI/Sources/TelegramRootController.swift) 管理根标签控制器，[TabBarController](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/TabBarUI/Sources/TabBarController.swift) 负责标签呈现 | 标签选择属于导航状态，液态玻璃组件只负责呈现和交互。使用本项目的四个标签和原顺序 |
| M7 | [ContextController](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ContextUI/Sources/ContextController.swift) 区分来源、动作内容及关闭 | 记录长按目标、来源位置、完成或取消结果。关闭时只恢复来源，不重新选择会话 |
| M8 | [ContainerViewLayout](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/Display/Source/ContainerViewLayout.swift) 分开描述安全区和输入高度，[导航控制器](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/Display/Source/Navigation/NavigationController.swift) 负责页面层级 | M8 汇总浏览器和 Android 的测量结果，避免二次扣减键盘。返回处理先问当前最上层能否退出 |

**状态与动作分离。** 参考 [ChatPresentationInterfaceState](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ChatPresentationInterfaceState/Sources/ChatPresentationInterfaceState.swift) 和 [ChatPanelInterfaceInteraction](https://github.com/TelegramMessenger/Telegram-iOS/blob/4334a025cfdfcbf10ed5d98d5f07914797e7c19f/submodules/ChatPresentationInterfaceState/Sources/ChatPanelInterfaceInteraction.swift)，把当前会话、标题提示、输入模式、选择集合投影给界面。点击、提交、返回都由显式动作处理。M1、M3、M5 读取同一份选择状态，切换多选时不销毁草稿。移动端保留浏览器历史和原生返回的原有接入点，不额外创建第二套路由。



移动端沿用同一套业务组件。以下逐区列出手机容器负责的具体工作，移动浏览器和 Android 原生桥分开核验。

### M1　顶栏与返回入口

**现有入口**　`#mobile-chat-title-bar`、联系人与群组标题、`#chat-header-normal`、AI 标题、各设置子页的返回按钮。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| TabHeader、PageHeader | D1 菜单、C02、D2 分类标题 | 一级保留原菜单、新建、AI 入口，子页保留返回和已有保存位置 |
| MobileConversationHeader | D3 的 C09、SelectionHeader、AssistantHeader | 保留浮动容器、安全区和长昵称裁切规则。返回请求交 M8 |
| HeaderMenuTrigger | D3 动作、D9 菜单内容 | 把触控锚点交给 M7，设置可访问名称 |

**验收**　320 px 下检查返回、昵称、搜索、详情和更多按钮。开启多选、切换 AI、旋转再返回，标题内容与当前任务一致，不额外增加按钮。关联 08、16、22、26。

### M2　检索与筛选

**现有入口**　侧栏搜索、联系人查询、群列表搜索、建群选人、群邀请搜索以及历史弹窗的输入区域。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| MobileSearchHost、ScopeTabs | D2 DirectorySearch、C05 | 保留原搜索入口。管理触控聚焦、取消和键盘时的可视空间 |
| CandidateFilter、SelectedMembers | D2 建群、D8 邀请，C14 | 选择项独立于筛选结果，键盘收起时不清空选择 |
| HistoryQuery、AiQuery | D9 历史搜索或 C17 的 AI 查询 | 普通历史仍在弹窗，AI 仍走原窗口。关闭后回到触发会话 |

**验收**　输入法组合过程中不误选，快速更改查询只显示最后一批结果，取消后恢复来源位置。当前私聊与跨会话结果分开测试。关联 10、12。

### M3　列表、会话和资料主体

**现有入口**　四个一级视图、`#chat-window-container`、`#right-panel`、设置子页和独立链接。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| MobilePageHost、TabContent | D2 会话、联系人、群组、设置内容 | 缓存各自的筛选与列表锚点，切换后只激活当前页面 |
| MobileConversationView | D4 的 C10–C12、AiHistory | 处理浮动标题和底部输入的有效可视高度。加载前页、旋转时恢复同一消息 |
| MobileDetailsHost、GroupSubView | D7 资料、D8 成员和管理表单 | 沿用手机版资料容器，记录来源会话和上一层子页 |
| SettingsSubView、StandaloneView | D2 设置内容，D4 直达链接 | 处理返回来源，保留编辑状态，独立访问时不假设已有会话 |

**验收**　从联系人发消息、群组进入管理、设置编辑头像、通知直达会话后分别返回。滚动到历史时收到新消息不丢位置。回到前台不重复渲染同一条。关联 01–02、06、09、11–16、19–20、25–26。

### M4　状态反馈与提示

**现有入口**　消息安全提示、密钥同步通知、加载和错误提示、AI 数据说明。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| MobileNoticeHost、TimelineIndicators | D5、C06、C16 | 监听实际占用高度，把布局变化交给 M3。正常提示留在原位 |
| InlineFeedback、RetryAction | D2 表单反馈、C06、C15 | 当前字段就近反馈，权限拒绝与业务失败使用不同提示 |
| TransferStatus | C12 的进度与失败状态 | 离开页面后从原任务恢复，避免重复弹出完成提示 |

**验收**　长语言文案、密钥未就绪、离线和多行输入同时存在时，重要信息可读，重试可达，最后一条可滚到完整显示。关联 01–02、17、23、25。

### M5　输入胶囊与当前任务操作

**现有入口**　普通输入区、AI 输入区、多选底栏、建群下一步及编辑页的原有保存按钮。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| MobileComposerHost、ComposerMetrics | D6 的 C13、C18 | 读取实际高度及键盘可用空间，保留输入胶囊。按原位置挂接附件和表情 |
| MobileAttachmentAction、SelectionActions | C12、D6 选择集合 | 打开选择器前保存目标和光标，返回时校验任务归属，防止连续触摸重复提交 |
| FormActionSlot | C02、C15、D8 业务动作 | 在原顶栏或页内位置显示保存、确认、下一步。一个任务只保留原有提交入口 |

**验收**　单行增至八行再清空，输入法候选、表情、粘贴、文件选择取消、旋转时验证光标和草稿。进入多选后隐藏普通提交，退出恢复草稿。关联 02、07、18、23–24。

### M6　底部主导航

**现有入口**　`#mobile-liquid-dock-nav`、MOBILE_DOCK_TABS、syncMobileDockState、syncMobileDockUnread、`liquid-glass.js`。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| DockHost、DockItem、DockIndicator | C02、C03，D2 会话未读汇总 | 沿用聊天、联系人、群组、设置的顺序及玻璃效果。动画只读取选中项 |
| DockVisibility、DockGeometry | C18、M8 键盘和页面层级 | 仅手机一级页、未进入任务且键盘关闭时显示。隐藏同步停止命中和焦点 |
| DockLabel、DockBadge | 翻译资源、C08 未读数据 | 沿用 updateLabels、setUnreadCount、refreshGeometry 的现有接入点 |

**验收**　四个标签逐个切换，进入聊天、二级设置、搜索输入和键盘状态后确认显隐正确。主题切换与旋转后选中位置、未读数、触摸区域一致。桌面不装配第二套可交互底栏。

### M7　触控菜单与临时界面

**现有入口**　长按消息、会话更多、表情、历史搜索、转发、图片预览、二维码、密钥弹窗。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| TouchMenuTrigger、MobileOverlayHost | D9 的 C07、C18 | 区分滚动、长按与点击，按原有容器显示，计算可见边界和触发点 |
| TouchMediaViewer、TouchPicker | D9 查看器内容、C12、C14 | 触控缩放、滚动锁定和取消后恢复原消息位置 |
| ModalBackHandler | D9 确认、验证、搜索表单 | 只关闭当前层，阻止点击穿透，不把系统返回当成提交 |

**验收**　横屏低高度下末项可达；多行草稿、表情和键盘连续切换不遮光标。双层弹窗逐层返回，关闭后底层可滚动。关联 04–05、07、10、12、24。

### M8　移动系统与平台能力

**现有入口**　setupMobileViewportHandler、followAndroidTimeline、handleMobileBack、handleMobileNavigation、`android-chat.js`、`mobile/www/index.html`。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| ViewportObserver、SafeAreaInsets | C18、D4 阅读位置规则 | 汇总 visualViewport、布局高度、方向和系统边距。区分键盘覆盖与窗口已经缩小 |
| MobileBackCoordinator、ResumeHandler | D9 退出顺序、M6 当前入口 | 合并浏览器历史与原生返回，处理前后台和通知直达。一次返回只消费一次 |
| AndroidFiles、AndroidNotifications、MobileShell | 与 D10 共用结果语义 | 保留 pickSource、readChunk、closeSource、pickSaveTarget、writeChunk、seal、release 及权限、通知监听。启动恢复页独立可用 |

**验收**　分别覆盖无桥浏览器、原生取消、拒读、后台恢复、通知跨账号和无服务启动。390×844 → 844×390 → 390×844 来回两次，草稿及阅读锚点不丢。浏览器模拟不替代 Android 真实键盘与系统选择器。关联 02、04–06、23。


## 6　业务全量归属与子页拆分

### 6.1 十五个业务领域

将跨入口业务归到一个维护方。表中“负责”指数据和行为的维护归属，区域编号指显示位置。独立认证和启动流程不塞入聊天窗口。

| 业务 | 负责的模块与拆分 | 桌面与手机使用方 | 关键边界 |
| --- | --- | --- | --- |
| F01 启动恢复 | AccessFlow、ServiceCheck、RetryView | 独立页、D10、M8 | 区分服务未配置、不可达、登录过期、连接中断 |
| F02 登录认证 | AuthFrame、LoginMode、QrSignIn、PasswordForm、EmailCode、LoginStep、ResetFlow | 独立认证页、系统返回 | 保留 Django 表单、校验和回跳。扫码登录与设备配对分开 |
| F03 账号资料 | AccountSummary、ProfileForm、AvatarEditor、BirthdayPicker、AccountQr | D1、D2、D9、M1、M3、M7 | 账号资料统一更新，编辑预览不提前覆盖正式资料 |
| F04 会话组织 | ConversationList、ConversationRow、FolderFilter、ConversationActions | D2、D3、M1、M3、M6 | 排序与未读由一处派生，同一事件不重复计数 |
| F05 搜索定位 | DirectorySearch、HistoryQuery、ResultSnippet、JumpToMessage | D2、D4、D9、M2、M3、M7 | 搜索范围与结果来源成对，AI 索引独立 |
| F06 消息阅读 | Timeline、HistoryPager、MessageRow、MessageMeta、DetailView | D4、D5、D9、M3、M4、M7 | 先合并历史和实时事件，再形成稳定消息行 |
| F07 编辑操作 | Composer、SelectionActions、MessageActions、ForwardPicker | D3、D6、D9、M1、M5、M7 | 引用、选择、多选转发保留原权限和确认语义 |
| F08 文件媒体 | TransferTask、AttachmentCard、ImageViewer、FileAdapter | D4、D6、D7、D9、D10、M3、M5、M7、M8 | 统一任务状态，平台负责文件访问，视图不直接操作分块 |
| F09 联系人 | ContactList、RequestRow、ContactDetails、BlockAction | D2、D4、D7、M2、M3 | 联系申请与群邀请各自拥有状态，不混用目标 ID |
| F10 群组 | GroupCreateFlow、GroupProfile、MemberPicker、GroupManageView | D2、D4、D7、D8、M2、M3、M5 | 建群选人、已有群邀请、角色变更分别提交 |
| F11 AI 助手 | AiSessionList、AssistantView、AiHistory、AiComposer、ProviderForm | D2–D6、D8、M1–M5 | 模型配置、历史清空、数据提示不触发普通会话逻辑 |
| F12 隐私安全 | PrivacyRule、VisibilityPicker、TimerSetting、BlockList、LoginStepSetting | D2、D7、M3、M5 | 个人阅读后计时和群自动删除明确区分作用对象 |
| F13 设备密钥 | SessionList、DeviceList、VaultFlow、PairFlow、TrustSummary | D2、D5、D7–D9、M3、M4、M7 | 保留解锁、配对、备份、重置的原始条件和错误分支 |
| F14 个性偏好 | PreferencePage、NotificationRules、StorageRules、Appearance、LocalePicker | D2、M3、M5 | 分辨账号、设备、本地偏好。全局主题切换不重建会话 |
| F15 全局交互 | OverlayHost、BackPolicy、NotificationRouter、PlatformServices | D9、D10、M4、M7、M8 | 一次操作由一个入口消费，平台能力缺失走现有回退 |

### 6.2 侧栏设置与独立表单

以下文件均在 `templates/pages/`。桌面保留设置侧栏，手机保留原有子页。共用字段行、选择器、错误和反馈，不强行把所有保存操作改成同一种模式。

| 模板与入口 | 推荐拆分 | 必须分别验证 |
| --- | --- | --- |
| settings_home、profile_edit_sidebar、profile_edit | ProfileSummary、ProfileFields、AvatarEditButton、AccountQr、SaveFeedback | 侧栏与独立表单都能保存。编辑取消、头像版本与返回位置一致 |
| avatar_editor、birthday_settings | CropViewport、CropControls、AvatarSubmit、BirthdayFields、VisibilityPicker | 裁剪前后的方向、提交失败、取消、生日权限；现有例外占位不扩展 |
| notifications | NotificationScope、PreviewToggle、SoundChoice、PermissionState | 用户偏好、单会话静音、系统权限分别显示，权限拒绝不假装已开通 |
| data_storage 与 auto_download_row | AutoDownloadRule、MediaKindRow、ResetPreferences | 图片和文件独立，恢复默认按现有范围执行，不取消正在传输的任务 |
| general_settings、language_settings | ThemeChoice、WallpaperPreview、FontSize、TimeFormat、LocaleList | 浅深与跟随系统、壁纸、预览和取消、语言切换后动态菜单刷新 |
| chat_folders、stickers_emoji | FolderList、FolderEditor、EmojiPreferences | 文件夹操作不改变会话身份。设置页与聊天表情面板共享配置，不共用打开状态 |
| privacy_security、sessions_shortcuts | PrivacySection、VisibilityPicker、ReadTimer、BlockedList、SessionRow、ShortcutList | 终止其他会话、当前会话保护、快捷键入口与实际功能分别核对 |
| contacts_sidebar、groups_sidebar、profile_detail_sidebar | RequestSection、ContactRow、GroupRow、ProfileFieldsView | 侧栏和独立访问使用相同允许字段，隐藏字段不因换入口而泄露 |
| group_invite_sidebar、group_manage_sidebar | InviteCandidates、MemberActions、AnnouncementEditor、GroupDangerActions | 权限变化、重复提交、已离群、取消解散、返回后刷新成员 |
| login、register、password_reset、verify_account_email | AuthFrame、CredentialFields、CodeField、ResendTimer、ServerErrors | 首屏错误可见，验证码倒计时不重复，提交中防止双击，保留回跳 |
| qr_login_confirm、login_step | QrApproval、ChallengeForm、ExpiredState、CancelAction | 登录二维码过期或取消后无迟到跳转，登录二次验证不复用密钥配对动作 |

**入口盘点规则**　频道、应用和动态搜索、群组助力、扬声器与相机等占位保留原反馈。账号切换、收藏、帮助和部分快捷键按实际路由复核。组件表列出维护范围，不说明所有功能已上线。

### 6.3 密钥流程必须单独迁移

保留 `templates/components/key_vault_dialog.html` 中 14 个 data-vault-view 标识。继续由 key-vault-ui、key-manager 及现有加密模块决定流程；公共弹窗负责显示与焦点，不能自行决定下一步。

| 现有视图 | 专用内容组件 | 不可丢失的行为 |
| --- | --- | --- |
| online、retry | SyncStatus、SyncRetry | 账号切换后忽略旧同步结果，重试不重复订阅 |
| setup、unlock | VaultSetup、VaultUnlock | 保留原校验、错误、锁定及取消行为 |
| backup、reminder | BackupPresentation、BackupReminder | 备份确认只由明确动作触发，敏感内容不进入通用提示 |
| pair、pin、pair-error | PairChallenge、PairCode、PairFailure | 核对设备与挑战，超时、取消、重试清理旧监听 |
| manage、revoke | DeviceManager、RevokeConfirmation | 核实目标设备，失败不先从列表删除 |
| tier2、root-warning、root | RecoveryStep、RootWarning、RootConfirmation | 保留警告、身份确认和不可恢复提示，系统返回不能触发确认 |

## 7　跨区协作与状态契约

### 7.1 单一状态来源

下列字段是拟议的 UI 契约，可由现有服务映射，不要求增加接口或持久化字段。

| 状态归属 | 关键字段或作用域 | 写入与订阅规则 | 生命周期 |
| --- | --- | --- | --- |
| 账号与身份 | accountId、kind、subjectId、avatarVersion、displayName | 资料保存成功或 handleProfileUpdatedEvent 更新资料。C01、C09、C14 订阅同一主体 | 切账号解除订阅，图片延迟返回须核对版本 |
| 导航 | 一级入口、子页、来源、当前对象、焦点返回点 | D1、M6 发起，导航协调器处理。D7 子页和 D9 浮层独立记录 | 返回只弹出一层，直达链接没有来源时回对应一级页 |
| 会话与消息 | accountId、kind、conversationId、选择版本、消息 ID、客户端发送标识 | selectChat 负责切换。补收、历史、实时、确认按现有标识合并后通知 C08 和 C10 | 旧响应可回到原记录，不得覆盖新会话 |
| 阅读与定位 | anchorMessageId、offset、following、pendingJump | 只有 Timeline 写滚动位置。D5、M4、搜索只发出请求 | 按会话隔离，锚点已删除时选择相邻可见消息 |
| 草稿与选择 | 会话键、正文、引用 ID、选区、选中消息 ID | Composer 维护草稿；选择控制器单独更新选择。标题、底栏仅订阅 | 草稿沿用现有保存策略，选择集不跨会话，AI 独立 |
| 搜索 | source、scope、query、requestId、cursor | 每个搜索实例独立发起、取消、分页。以最新请求为准 | 退出后释放监听和临时结果，明确跳转时才变更锚点 |
| 附件 | accountId、conversationId、taskId、fileId、阶段、进度、允许操作 | 传输服务写入。列表、编辑区和预览共同读取，不各自启动上传 | 离开视图解除订阅，显式取消才终止任务，按原策略释放句柄 |
| 设置与平台 | 设置键、作用范围、已保存值、编辑值、平台可用性 | 页面提交后按实际响应更新，主题、标签、通知订阅相应键 | 失败保留可修改输入，账号切换重取相应偏好 |
| 敏感流程 | 目标、步骤、结果状态 | 公共层仅接收可展示摘要，凭据、配对材料和恢复内容由原专用模块管理 | 退出清理临时引用，不写入通用缓存、历史、调试日志或评审截图 |

### 7.2 六条端到端协作路径

**A　头像更新与回退（26）**

1. 账号菜单、设置、资料编辑、会话标题和消息头像分别提供主体键与尺寸。首屏 Django 字段和动态更新都映射为同一个展示对象。
2. 图片存在时加载对应版本。图片为空或加载失败时读取同一主体的底色和首字母。不要让各入口各自生成随机颜色。群、联系人、本人、AI 分别采用正确的身份来源。
3. 裁剪预览只属于本次编辑。服务确认后发布新版本，所有匹配头像刷新，迟到的旧图片事件不得覆盖。取消或失败保留原显示。
4. 先验证原样迁移，再单独验证小头像、大头像、编辑遮罩的比例修复。移除图片、重登、跨入口和群头像并排检查。

**B　阅读位置、输入区和旋转（01–03、06、23）**

1. 记录布局变化前是否贴底。阅读历史时记录第一条完整可见消息及其相对位置。搜索定位期间以明确跳转为先。
2. M8 汇总实际可视高度和安全区，D6 或 M5 报告整个页脚的占用。区分已占据布局空间的普通页脚和悬浮覆盖的页脚，避免重复扣减。附属内容、回复、密钥提示都计入实际占用。
3. D4 或 M3 在布局稳定后统一执行一次定位。原先贴底则显示末条，正在读历史则恢复锚点。图片晚到、补收、折叠输入、历史前插都复用这一规则。
4. 用原测量复现。390×844 八行草稿时末条曾低于页脚顶边 120 px，1280×800 曾离底 124 px，旋转后曾离底 489 px。修复验收以末条不被遮挡、历史锚点保持为准，这些数值不能写成布局常量。

**C　更多菜单、表情和系统返回（04–05、07）**

触发点提供来源矩形与当前操作，浮层读取可视区、键盘、顶栏和输入区边界。优先保留原方向，空间不足时在现有容器内调整位置和可滚动范围。记录触发焦点，关闭一次只消费一个返回动作。验证菜单末项可见、可点且不穿透输入区；表情插入回到原选区。

**D　群管理与邀请（08、26）**

群资料打开管理子页时传入群 ID 与来源。候选人过滤不清空已选成员。提交前核对当前群与操作能力，服务确认后同步资料摘要、成员列表和待处理邀请。切换会话、权限变化、退群和请求失败都不得把旧结果渲染到新群。返回资料页后恢复原成员锚点。

**E　文件选择、传输与查看（09、19–20）**

系统选择器返回前记录目标会话。取消、拒绝读取、空文件、超过限制和传输失败分别反馈。进度只来自原任务服务。解密后能获得的名称可供展示，无法获得时明确占位，不能为显示名称而增加明文上传。完成提示、附件可读与消息投递是不同结果，重试不能创建重复消息。验证长中文名、同大小文件、断网续传及保存取消。

**F　搜索结果与跳转（10、12）**

侧栏搜索、历史搜索和 AI 搜索共用输入与高亮表现，各有查询范围和数据来源。当前私聊按上下文去除冗余名称，跨会话保留来源，群聊保留发送人。先切换到正确会话，再加载目标页、定位和高亮。已撤回、已删除或无权访问时显示对应的不可用状态，不展示旧正文。

### 7.3 生命周期与样式

- **进入**　加载当前入口必需的数据并绑定一次。保留 Django 首屏、原 DOM 标识、语言属性和 data-ichat 动作入口。不要让静态模板和动态渲染同时拥有同一子树。
- **更新**　按稳定 ID 只更新变化部分，保留输入法组合、焦点、光标、选中项和滚动锚点。语言或主题改变时更新文案和样式，不重新登录或重新拉取会话。
- **隐藏与退出**　隐藏时停止不可见的测量和动效，保留必要业务状态。销毁时解除监听、观察器、计时器和页面级请求，释放预览资源。共享连接和传输由对应服务管理。
- **样式**　先记录每个入口的计算样式及覆盖顺序，再提取现有颜色、字号、尺寸、圆角、阴影、模糊和动效值。容器控制位置与可用空间，组件控制内部排版。保留主题与移动端已有差异，避免新增跨页面全局选择器。
- **可操作性**　保留 Tab 顺序、键盘激活、焦点返回、按钮名称和触控反馈。禁用或隐藏不能留下可触发的透明控件。只有当前可见的操作层接受快捷键。


## 8　迁移计划、验证和回退

### 8.1 建议执行顺序

每批可以独立评审。第一批先用头像检验复用方法，消息与输入成对联调。平台与密钥边界在第一批就要明确，替换其内部视图安排在后段。

| 批次 | 范围与依赖 | 本批交付与通过条件 | 回退点 |
| --- | --- | --- | --- |
| 0 基线 | 全部区域 | 记录现有入口、模板、样式、事件绑定、截图、测试与工作区差异。区分已知缺陷和正常状态 | 不替换任何入口 |
| 1 身份与基础件 | D1、D2、D3、D7、M1、M3，依赖 0 | 先接一处 C01，再覆盖菜单、设置、编辑和标题。初始与动态更新匹配，群头像不受个人编辑影响 | 按入口恢复原渲染，资料服务保持不变 |
| 2 导航与列表 | D1、D2、D9、M1、M2、M6、M7、M8，依赖 1 | 统一列表行、搜索、菜单、导航与返回。四个标签、侧栏子页、历史弹窗和独立链接可往返 | 按原容器恢复事件绑定，避免新旧同时监听 |
| 3 会话主路径 | D3–D6、M1、M3–M5，依赖 1–2 | 标题、时间线、正文、提示、编辑与选择。覆盖阅读、发送、回执、重连、旋转和历史定位 | 以一个会话容器整体回退，沿用相同草稿与消息服务 |
| 4 媒体与平台 | D4、D6、D9、D10、M3、M5、M7、M8，依赖 3 | 卡片、任务进度、预览、原生选择与通知。恢复、取消和失败结果可区分 | 仅恢复旧展示和桥接调用方，不清除传输记录 |
| 5 资料、关系与 AI | D2、D4、D7、D8、M2、M3、M5，依赖 2–4 | 联系人申请、群建管、成员权限、AI 历史与配置。验证多入口返回及数据隔离 | 按资料类型恢复旧子页，保留直达 URL |
| 6 设置、认证和密钥 | D2、D5、D7–D10、M3–M5、M7–M8、独立页，依赖前面共用件 | 分别迁移偏好、认证、设备及密钥视图，核对每个原流程及异常退出 | 独立回退相应视图，禁止通过清空账号或密钥恢复 UI |
| 7 收尾 | 全域 | 检索旧模板、选择器、全局函数、缓存版本和测试依赖。确认零调用并通过全量对照后再移除旧实现 | 保留每批可还原的提交边界和验收记录 |

### 8.2 将 26 项反馈转成验证用例

反馈编号沿用《聊天主界面与移动端适配评审》。旧图为复现依据，不代表所有建议都要实施。表中缺陷修复目标与纯迁移的等价检查分开记录。

| 反馈号 | 主责与协作 | 复测场景 | 观察点 |
| --- | --- | --- | --- |
| 01、06 | D4、M3、M4、M8 | 读历史时来信、从底部旋转、搜索跳转 | 保持原锚点或贴底，显式定位优先 |
| 02、03、23 | D4、D6、M3、M5、M8 | 单行到八行再清空，键盘开合 | 输入和安全提示不遮末条，不重复留白 |
| 04、05、07 | D9、M7、M5 | 短横屏菜单、长草稿打开表情 | 末项可操作，草稿和光标可见 |
| 08、10、12 | D2、D3、D9、M1、M2 | 切语言、切私群聊、跨会话搜索 | 语义正确，来源明确，动态文字同步 |
| 09、19、20 | D4、D6、M3、M7 | 同大小附件、长文件名、横竖图 | 名称遵守解密边界，操作清晰，图片不裁主体 |
| 11、21、22 | D2、D3、D10、M1 | 分界宽度、长昵称、拖窄栏宽 | 正常布局保留，标题和操作不互相遮挡 |
| 13、14、15 | D4、M3 | 短句、长文、连续与交替发言 | 气泡、回执和分组以原截图为准，候选样式另评 |
| 16、17、25 | D3、D5、M1、M4 | 深浅主题、不同壁纸、滑动和安全警告 | 玻璃效果和提示位置不变，重要文字可读 |
| 18、24 | D6、D9、M5、M7 | 输入变高、表情选择、关闭返回 | 不改默认按钮排列，不擅自增加表情分类 |
| 26 | D1、D2、D3、D7、M1、M3 | 无头像、上传、更换、移除、刷新、切账号 | 同主体来源一致，尺寸按入口，编辑覆层可辨 |

### 8.3 验收环境与已有测试入口

| 验证层 | 已有入口或建议工具 | 需要补齐的记录 |
| --- | --- | --- |
| 单元与契约 | chat/tests/js 下的 history_search、message_accepted、chat_connection、notification_integration 等测试 | 同一输入的首屏与动态渲染结果、重复挂载、过期回调、清理验证 |
| 桌面与移动布局 | landscape_workspace、mobile_portrait_liquid_glass、android_chat 测试及浏览器截图 | 320×568、390×844、390×380、740×320、740×360、768×320、844×390、820×1000、1280×800；加测 767／768／769 px 相同高度 |
| 两账号真实交互 | scripts/demo_stage.py 的隔离演示流程，结合浏览器操作 | 文字、引用、多选、图片、文件、历史、群变更、断线及恢复。固定演示数据和相同主题比较 |
| 文件与通知 | desktop_file_io、upload_resume、download_resume、desktop_notifications、chat_notifications | Windows 安装版和 Android 真机的系统对话框、取消、权限、切网、前后台、通知直达 |
| 认证与加密 | private_chat_e2ee、group_chat_e2ee、key_vault_m3、key_manager_m3、key_trust_decline、e2ee_details 等 | 登录与扫码确认分开测；设备配对、撤销、指纹变化、旧内容不可用、密钥错误和取消 |
| 可访问性与风格 | 键盘、触控、字体缩放与主题对照 | 同一浏览器与字体环境对照正常、选中、长文、空态、失败、加载、禁用和只读。抽查中文、英文、繁中和日文 |

既有测试名称仅作为入口，覆盖范围以实际断言为准。含源码字符串或旧选择器的测试需要先补行为对照，再更新断言。不能用删除失败断言、静态检查通过或浏览器模拟代替实机验收。

**每批评审记录**　注明基线与变更版本、区域和组件、设备与视口、前后截图、预期差异、操作步骤、实际结果、遗留问题、回退方式。使用演示账号，隐藏邮箱、令牌、配对码和恢复材料。所有新的业务修改另行实施。

## 9　实施时的源码定位

| 任务 | 优先查看 |
| --- | --- |
| 分区和问题基线 | docs/frontend-functional-zones.md、docs/testing/chat-ui-review-20261218/README.md |
| 页面挂载 | templates/pages/chat.html、templates/components/sidebar.html、drawer_menu.html、chat_window.html、ai_assistant_window.html、right_panel.html |
| 模板首屏与资源 | templates/base.html、base_auth.html、templates/pages/ 下的设置和认证模板、static/js/base-init.js、event-dispatcher.js、translations_data.js |
| 动态行为 | static/js/chat.js 内的 selectChat、navigateSidebar、handleMobileNavigation、renderMessages、handleProfileUpdatedEvent、setupEventListeners |
| 连接与动作 | static/js/chat-connection.js、chat-conversation-actions.js、chat-message-actions.js、history-search.js、context-menu.js |
| 样式与动效 | static/css/base.css、chat.css、auth.css、key-vault.css、e2ee-details.css、tailwind-input.css；static/js/theme.js、liquid-glass.js |
| 传输和系统 | static/js/file-transfer.js、upload-resume.js、download-resume.js、android-chat.js、chat-notifications.js；desktop/preload.js、main.js、file-io.js；mobile/www/index.html |
| 认证与密钥 | accounts/urls.py、static/js/qr-login.js、email-code.js、key-manager.js、key-vault-ui.js、binding-qr.js、authenticated-e2ee.js、private-chat-e2ee.js、group-chat-e2ee.js |

**评审范围**　本稿只定义组件边界、复用关系与验证路径。没有实施组件迁移、处理 26 项问题或变更线上版本。外部仓库用于核对层级，桌面见第 3 节，竖屏见第 5 节。

