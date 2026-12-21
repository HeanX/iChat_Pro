# iChat Pro 前端组件化重构方案 · V2.1

**V2.1 · 设计定稿 · 2026-12-19**　桌面横屏 D1–D10 · 移动竖屏 M1–M8 · 共用业务 F01–F15

本方案沿用《前端功能分区方案》和 26 项界面评审编号。核对基线为本地 main 47a49e8 加当时的工作区改动。文中英文组件名是设计建议，已有文件、函数和选择器另行标明。所有验收项均为后续实施目标。

## 0　第二版决策与复审索引

**本次决定**　锁定分区、组件职责、复用边界和批次顺序。保留现行布局、风格与兼容入口。第 0 批的隔离渲染可用于审查结构，不能替代操作基线。C01 仅可开展旧写入路径盘点，完成 §7.4 的风险隔离和单独验收后，才可评审账号菜单试点。未授权修改产品、迁移或发布。

[设计与证据边界](testing/frontend-baseline-v2.1-20261218/DESIGN-FREEZE.md) · [原运行登记表](testing/frontend-baseline-v2.1-20261218/register.csv) · [C01 专项风险与分工](testing/frontend-baseline-v2.1-20261218/C01.md) · [213 行补充对照](testing/frontend-baseline-v2.1-20261218/rendered/index.html)

**实施边界**　保留原有区域、交互入口与 Liquid Glass 风格。批次 0 已形成逐项基线，仍有未实测入口。每一批的组件迁移与既有缺陷修复分成两条记录、两个可独立回退的变更。本文描述设计，不表示已实施、已跑通或获准发布。

| 评审项 | 涉及区域与责任方 | 第二版决策 | 实施前检查 |
| --- | --- | --- | --- |
| R1 头像写入冲突 | D1、D2、D3、D7、M1、M3，资料服务 | 单节点单写入方，跨页结果按账号与请求消费 | 批次 1，§7.4。已发现误写路径，暂停 C01 写入交接 |
| R2 已读与到期 | D4、D5、M3、M4，会话服务 | 视口、回执、已读进度、到期分开 | 批次 3，7.5 |
| R3 返回分发 | D9、M7、M8，导航协调器 | 关闭、阻止、交还历史三种决定，原生仍接收两个值 | 批次 2，7.6 |
| R4 转发至 AI | D6、D9、D8、M5、M7，转发服务 | 显式选择、固定目标、就绪与结果契约 | 批次 3 接入，批次 5 替换，7.7 |
| R5 底栏与样式 | M6、M8，原液态玻璃模块 | 保留单实例、唯一可交互层与 DOM 关系 | 批次 2，7.8 |
| R6 滚动控制 | D4、M3、M8，时间线 | 按容器交接所有写入点，支持超长行与取消 | 批次 3，7.9 |
| R7 验收分账 | 全区，变更负责人 | 迁移对照当前基线，修复对照获准差异 | 批次 0 起，8.2、8.4 |
| A 历史搜索返回 | D9、M7、M8，搜索弹窗 | 真实弹窗登记退出回调，保留旧搜索回退分支 | 批次 2，7.6 |
| B 输入法候选 | D6、M5，输入控制器 | 组合输入不执行快捷动作，区分正常提交 | 批次 3，7.10 |

**本次增补**　安卓扫码登录的原生菜单注入涉及 D1、M1、M8、F02。批次 2 先验证主菜单与原生桥兼容，批次 6 验证从扫描到确认的完整路径。见 7.11。转发到 AI 时来源文本与目标上下文分别验收。先核对共享存储中的账号归属，再选择目标助手，见 7.7。

**如何使用**　第 1–6 节为结构与责任归属，第 7 节规定跨区行为，第 8 节定义分批迁移门槛，第 9 节用于定位源码。各区“验收”描述最终目标。凡与当前行为不一致的目标，按 8.2 另立修复记录；新增交互或视觉改版须另行决定。A、B 仅确认浏览器事件处理现象，独立于原 26 项编号。

## 1　设计决策与边界

**用户看到的布局和风格保持原样。** 组件化解决相同内容由多处绘制、状态各自更新、入口行为不一致的问题。先锁定现状基线，再验证头像从账号菜单到编辑页的完整路径，随后处理消息列表、输入区和浮层协作。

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
| C02 IconButton、ActionButton、BusyIndicator | 图标、可访问名称、按下／禁用／忙碌、危险操作样式 | 各区直接复用，M6 只沿用语义和视觉规则。一次激活只产生一个动作，焦点样式沿用当前主题 |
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
- **相同控件、不同数据路径**　普通对话与 AI 共享可视结构、Markdown 排版和输入基础件。发送、历史、搜索、数据说明和配置各自独立。用户明确选择 AI 目标的既有转发路径按 7.7 处理。
- **相同对象、不同布局**　头像的主体和回退规则相同，直径取自当前入口。行、标题、资料大图、编辑按钮的交互范围分别定义，不能直接套用同一字号。


## 3　桌面横屏以 Telegram Web K 为参考

对照用户指定的 [Telegram Web K 仓库](https://github.com/morethanwords/tweb)，以下链接固定在所查提交 [e37907d](https://github.com/morethanwords/tweb/commit/e37907d1a27e39f07743571e68fbf13aa803f7c7)。借鉴组件层级、职责划分和清理机制。本稿没有移植上游代码、资源或样式。

| 上游源码与观察 | iChat Pro 对应设计 | 保留项目差异 |
| --- | --- | --- |
| [左侧栏](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/index.ts) 与 [右侧栏](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/index.ts) 都通过 SidebarSlider 组织子视图 | D1、D2 与 D7、D8 共用子页进入、退出、销毁规则，左右各保留自己的历史 | 继续使用原侧栏和资料栏。手机四项导航不换成桌面抽屉 |
| [设置](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/settings.tsx)、[编辑资料](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/editProfile.tsx)、[联系人](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/contacts.tsx)、[新建群](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarLeft/tabs/newGroup.tsx) 分属不同子页 | D2、M3 以独立内容模块挂载，页面间通过资料和选择结果通信 | 个人编辑与群头像编辑不能依赖同一全局选择器 |
| [会话装配](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/chat.ts) 分别创建 [标题](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/topbar.ts)、[消息区](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/bubbles.ts)、[输入](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/input.ts) 与 [菜单](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/contextMenu.ts) | 以 ConversationView 协调 D3–D6、D9 和 M1、M3–M5、M7。选中会话一次，子区各自更新 | 沿用现有消息渲染、加密协议和 AI 独立窗口，不引入 Telegram 数据模型 |
| [选择](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/selection.ts)、[会话搜索](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/search.ts)、[引用](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/chat/replyContainer.ts) 具有各自职责 | 选择集合、搜索定位和引用目标分别拥有生命周期。多选标题与底栏读同一份选择 | 历史搜索仍在原弹窗，保留跨会话范围和 AI 自有检索 |
| [头像](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/avatarNew.tsx) 响应主体变化并清理订阅，[头像编辑](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/avatarEdit.ts) 独立 | C01 只做身份展示，编辑按钮负责发起操作，裁剪与上传归资料流程 | 继续使用现有账号首字母、底色、图片版本和群头像规则。写入交接见 7.4 |
| [成员](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/chatMembers.tsx)、[权限](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/chatUserPermissions.tsx)、[群编辑](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/sidebarRight/tabs/editChat.tsx) 分离 | 将 D7 成员摘要与 D8 管理分开，M3 复用成员和授权动作 | 仅展示本项目已经支持的角色与权限 |
| [导航控制器](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/appNavigationController.ts) 处理浏览器历史与逐项退出，[弹窗](https://github.com/morethanwords/tweb/blob/e37907d1a27e39f07743571e68fbf13aa803f7c7/src/components/popups/indexTsx.tsx) 单独组织 | D9、M7 登记关闭方式，M8 依照 7.6 分发系统返回，允许拒绝退出，关闭后恢复焦点 | Django 直达链接、Android 返回事件和桌面快捷键仍由本项目接入 |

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
| Android 扫码插入点 | D1 仅保留首屏菜单锚点和已有原生按钮，禁止列表重绘清空它 | M1 显示，M8 管理桥，见 7.11 |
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

**状态与验收**　一次 Esc 只请求关闭顶层，专用流程可拒绝，焦点返回原触发点或原列表。检查 740×320、768×320、844×390 的最后一个菜单项。打开多行草稿的表情面板、缩放预览、取消转发和敏感确认时，底层不能收到误点击。关联 04–05、07–08、10、12、24。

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
| Android 主菜单扫一扫 | 沿用 D1 菜单内的原生注入节点 | 只在有桥的 Android 主菜单出现，不新增顶栏按钮 |
| HeaderMenuTrigger | D3 动作、D9 菜单内容 | 把触控锚点交给 M7，设置可访问名称 |

**验收**　320 px 下检查返回、昵称、搜索、详情和更多按钮。开启多选、切换 AI、旋转再返回，标题内容与当前任务一致，不额外增加按钮。关联 08、16、22、26。

### M2　检索与筛选

**现有入口**　侧栏搜索、联系人查询、群列表搜索、建群选人、群邀请搜索以及历史弹窗的输入区域。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| MobileSearchHost、ScopeTabs | D2 DirectorySearch、C05 | 保留原搜索入口。管理触控聚焦、取消和键盘时的可视空间 |
| CandidateFilter、SelectedMembers | D2 建群、D8 邀请，C14 | 选择项独立于筛选结果，键盘收起时不清空选择 |
| HistoryQuery、AiQuery | D9 历史搜索或 C17 的 AI 查询 | 普通历史仍在弹窗，AI 仍走原窗口。未发起跳转时取消回来源；成功保留目标，失败按 7.6 处理 |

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

**验收**　单行增至八行再清空，输入法候选、表情、粘贴、文件选择取消、旋转时验证光标和草稿。输入法事件按 7.10 处理。进入多选后隐藏普通提交，退出恢复草稿。关联 02、07、18、23–24。

### M6　底部主导航

**现有入口**　`#mobile-liquid-dock-nav`、MOBILE_DOCK_TABS、syncMobileDockState、syncMobileDockUnread、`liquid-glass.js`。

| 拆分 | 复用内容 | 手机专属责任 |
| --- | --- | --- |
| DockHost、DockItem、DockIndicator | 仅引用 C02、C03 的语义和样式值，D2 提供未读汇总。由现有 liquid-glass.js 独占底栏节点 | 沿用聊天、联系人、群组、设置的顺序及玻璃效果。外部同步选中状态，底栏内部继续按指针坐标驱动跟手动画及回弹 |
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
| MobileBackCoordinator、ResumeHandler | D9 退出顺序、M6 当前入口 | 区分浏览器历史与原生返回，处理前后台和通知直达。一次返回只消费一次 |
| Android 登录扫码 | 只复用 F02 确认与取消流程 | MainActivity 注入按钮，IChatQrLogin 处理扫描。与设备配对、个人二维码隔离 |
| AndroidFiles、AndroidNotifications、MobileShell | 与 D10 共用结果语义 | 保留 pickSource、readChunk、closeSource、pickSaveTarget、writeChunk、seal、release 及权限、通知监听。启动恢复页独立可用 |

**验收**　分别覆盖无桥浏览器、原生取消、拒读、后台恢复、通知跨账号和无服务启动。390×844 → 844×390 → 390×844 来回两次，草稿及阅读锚点不丢。浏览器模拟不替代 Android 真实键盘与系统选择器。关联 02、04–06、23。


## 6　业务全量归属与子页拆分

### 6.1 十五个业务领域

将跨入口业务归到一个维护方。表中“负责”指数据和行为的维护归属，区域编号指显示位置。独立认证和启动流程不塞入聊天窗口。

| 业务 | 负责的模块与拆分 | 桌面与手机使用方 | 关键边界 |
| --- | --- | --- | --- |
| F01 启动恢复 | AccessFlow、ServiceCheck、RetryView | 独立页、D10、M8 | 区分服务未配置、不可达、登录过期、连接中断 |
| F02 登录认证 | AuthFrame、LoginMode、QrSignIn、PasswordForm、EmailCode、LoginStep、ResetFlow | 独立认证页、D1/M1 菜单、M8 扫码及系统返回 | 保留 Django 表单、校验和回跳。扫码登录与设备配对分开 |
| F03 账号资料 | AccountSummary、ProfileForm、AvatarEditor、BirthdayPicker、AccountQr | D1、D2、D9、M1、M3、M7 | 账号资料统一更新，编辑预览不提前覆盖正式资料 |
| F04 会话组织 | ConversationList、ConversationRow、FolderFilter、ConversationActions | D2、D3、M1、M3、M6 | 排序与未读由一处派生，同一事件不重复计数 |
| F05 搜索定位 | DirectorySearch、HistoryQuery、ResultSnippet、JumpToMessage | D2、D4、D9、M2、M3、M7 | 搜索范围与结果来源成对，AI 索引独立 |
| F06 消息阅读 | Timeline、HistoryPager、MessageRow、MessageMeta、DetailView | D4、D5、D9、M3、M4、M7 | 先合并历史和实时事件，再形成稳定消息行 |
| F07 编辑操作 | Composer、SelectionActions、MessageActions、ForwardPicker | D3、D6、D9、M1、M5、M7 | 引用、选择、多选转发保留原权限和确认语义 |
| F08 文件媒体 | TransferTask、AttachmentCard、ImageViewer、FileAdapter | D4、D6、D7、D9、D10、M3、M5、M7、M8 | 统一任务状态，平台负责文件访问，视图不直接操作分块 |
| F09 联系人 | ContactList、RequestRow、ContactDetails、BlockAction | D2、D4、D7、M2、M3 | 联系申请与群邀请各自拥有状态，不混用目标 ID |
| F10 群组 | GroupCreateFlow、GroupProfile、MemberPicker、GroupManageView | D2、D4、D7、D8、M2、M3、M5 | 建群选人、已有群邀请、角色变更分别提交 |
| F11 AI 助手 | AiSessionList、AssistantView、AiHistory、AiComposer、ProviderForm | D2–D6、D8、M1–M5 | 先确认账号及助手归属（7.7）；模型配置、历史清空、数据提示不触发普通会话逻辑 |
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
| 账号与身份 | 查看者 accountId、主体 kind、subjectId、资料版本、displayName | 资料保存成功或 handleProfileUpdatedEvent 更新资料。C01、C09、C14 订阅同一主体 | 切账号解除订阅，图片延迟返回须核对版本 |
| 导航 | 一级入口、子页、来源、当前对象、焦点返回点 | D1、M6 发起，导航协调器处理。D7 子页和 D9 浮层独立记录 | 页面内返回按现有来源处理，无来源时沿用该入口已有回退。原生和浏览器行为分别见 7.6 |
| 会话与消息 | accountId、kind、conversationId、选择版本、消息 ID、客户端发送标识 | selectChat 负责切换。补收、历史、实时、确认按现有标识合并后通知 C08 和 C10 | 旧响应可回到原记录，不得覆盖新会话 |
| 阅读与定位 | anchorMessageId、offset、following、pendingJump | 完成 7.9 交接后，每个列表只有所属 Timeline 写滚动位置。D5、M4、搜索只发出请求 | 按会话隔离，锚点已删除时选择相邻可见消息 |
| 草稿与选择 | 会话键、正文、引用 ID、选区、选中消息 ID | Composer 维护草稿；选择控制器单独更新选择。标题、底栏仅订阅 | 草稿沿用现有保存策略，选择集不跨会话，AI 独立 |
| 搜索 | source、scope、query、requestId、cursor | 每个搜索实例独立发起、取消、分页。以最新请求为准 | 退出后释放监听和临时结果，明确跳转时才变更锚点 |
| 附件 | accountId、conversationId、taskId、fileId、阶段、进度、允许操作 | 传输服务写入。列表、编辑区和预览共同读取，不各自启动上传 | 离开视图解除订阅，显式取消才终止任务，按原策略释放句柄 |
| 设置与平台 | 设置键、作用范围、已保存值、编辑值、平台可用性 | 页面提交后按实际响应更新，主题、标签、通知订阅相应键 | 失败保留可修改输入，账号切换重取相应偏好 |
| AI 资料和上下文 | 服务来源、已验证账号、助手 ID、登录实例版本 | 先按账号隔离助手列表和端点记录，再按助手隔离配置、历史和草稿。来源未明的记录不得自动纳入 | 登录切换时作废旧请求和快照，清理当前视图，不删除归属不明的持久记录 |
| 敏感流程 | 目标、步骤、结果状态 | 公共层仅接收可展示摘要，凭据、配对材料和恢复内容由原专用模块管理 | 退出清理临时引用，不写入通用缓存、历史、调试日志或评审截图 |

### 7.2 六条端到端协作路径（目标场景）

**A　头像更新与回退（26）**

1. 账号菜单、设置、资料编辑、会话标题和消息头像分别提供主体键与尺寸。首屏 Django 字段和动态更新都映射为同一个展示对象。
2. 图片存在时加载对应版本。图片为空或加载失败时读取同一主体的底色和首字母。不要让各入口各自生成随机颜色。群、联系人、本人、AI 分别采用正确的身份来源。
3. 裁剪预览只属于本次编辑。服务确认后发布新版本，所有匹配头像刷新，迟到的旧图片事件不得覆盖。取消或失败保留原显示。
4. 先验证原样迁移，再单独验证小头像、大头像、编辑遮罩的比例修复。以空头像测试数据、重登、跨入口和群头像并排检查。未确认有个人头像移除入口，不能据此新增按钮。

**B　阅读位置、输入区和旋转（01–03、06、23）**

1. 记录布局变化前是否贴底。阅读历史时记录第一条完整可见消息及其相对位置，无完整行时按 7.9 选择相交行。搜索定位期间以明确跳转为先。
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

侧栏搜索、历史搜索和 AI 搜索共用输入与高亮表现，各有查询范围和数据来源。迁移保留现有标题。若单独批准 12 的修复，当前私聊按上下文去除冗余名称，跨会话保留来源，群聊保留发送人。先切换到正确会话，再加载目标页、定位和高亮。已撤回、已删除或无权访问时显示对应的不可用状态，不展示旧正文。

### 7.3 生命周期与样式

- **进入**　加载当前入口必需的数据并绑定一次。保留 Django 首屏、原 DOM 标识、语言属性和 data-ichat 动作入口。不要让静态模板和动态渲染同时拥有同一子树。
- **更新**　按稳定 ID 只更新变化部分，保留输入法组合、焦点、光标、选中项和滚动锚点。语言或主题改变时更新文案和样式，不重新登录或重新拉取会话。
- **隐藏与退出**　隐藏时停止不可见的测量和动效，保留服务级到期任务及页面级底栏实例，保留必要业务状态。销毁时解除监听、观察器、组件私有计时器和页面级请求，释放预览资源。共享连接和传输由对应服务管理。
- **样式**　先记录每个入口的计算样式及覆盖顺序，再提取现有颜色、字号、尺寸、圆角、阴影、模糊和动效值。容器控制位置与可用空间，组件控制内部排版。保留主题与移动端已有差异，避免新增跨页面全局选择器。
- **可操作性**　保留 Tab 顺序、键盘激活、焦点返回、按钮名称和触控反馈。禁用或隐藏不能留下可触发的透明控件。只有当前可见的操作层接受快捷键。


### 7.4 R1　头像渲染交接与跨页结果

**基线**　profile_edit_sidebar.html 109–133、273–338 使用 ae_updated_avatar 和全局选择器，sidebar.html 624 的建群预览也有 profile-edit-avatar。avatar_editor.html 1427–1431 跨页返回，chat.js 3556–3580 接收资料事件。accounts/views.py 911、992 分别涉及头像可见性与按显示名取色。首批覆盖以上四类路径。

**已确认的源码风险 R1**　个人编辑返回时，templates/pages/profile_edit_sidebar.html 第 118–134 行直接消费未绑定主体的裸地址，再调用 syncProfileUi。第 273–338 行的全局选择器也覆盖 templates/components/sidebar.html 第 624–631 行的建群按钮。有图分支可能移除群预览图片与首个占位字符，空图分支也会移除图片。static/js/chat.js 第 5765、5960 行附近仍按原 ID 取得这些节点。已核实选择器重叠及删除路径，尚未实测触发时序、用户影响和写入次数。禁止将误写行为纳入等价迁移目标。

**试点分工**　Codex 任 C01 试点执行负责人，维护写入清单、采样、变更拆分和回退证据。独立审核者复核证据，项目负责人决定修复及实施授权。试点限 V011，V012、V013、T0795–T0796、T0844 为本人资料对照，T0411–T0414 为建群保护对象。T0493–T0496 和旧抽屉 T0122 的相关写入另查。打开菜单的 T0306.click×1 不能计为渲染调用。逐项跟踪见 [C01 记录](testing/frontend-baseline-v2.1-20261218/C01.md)。

| 阶段 | 控制规则 | 可观察结果 |
| --- | --- | --- |
| 识别主体 | 缓存按查看者账号、主体类型、主体 ID 隔离。本人和联系人都是用户主体，群、助手、临时建群预览各自隔离。缺少可靠主体时只展示当前授权数据 | 同名不同用户不串图，个人更新不触碰正在编辑的群预览 |
| 交接节点 | 批次 1 首先登记入口、状态和写入方。首屏复用现有节点，旧选择器、实时更新及裁剪回调统一检查归属。先停止该节点所有旧写入，再接入 Avatar；未迁移入口只由旧路径更新 | 同一节点对一次资料更新只执行一次渲染。新旧入口可以并存，不能同时写同一节点 |
| 跨页编辑 | 裁剪前创建与当前标签页、查看者、主体和本次编辑绑定的请求标识。返回及 pageshow 共用一次消费逻辑，检查请求仍有效并先标记已消费。旧裸值仅触发当前账号重新取资料，不直接应用 URL | 浏览器后退缓存恢复、重复返回、切账号、取消或请求过期均不重复写图。无新协议时只重新获取当前有权限的资料 |
| 并发和权限 | 展示版本随有效资料更新递增。图片回调先比对主体、版本和当前挂载。权限收紧、空地址和登出立即清除旧图及相关缓存，迟到事件不得恢复。无权展示时只用获准字段 | 旧图晚到、改名、网络失败及空图片均不泄露先前内容。缺少可比较版本时重取，不以到达顺序认定最新 |
| 回退 | 停止新订阅、使未完成请求失效，再恢复原节点写入路径。回退仍保留主体与权限校验，缺少有效状态时从服务重取 | 旧入口与新入口均可独立回退，已消费结果不再应用 |

**变更拆分**　当前只登记旧路径，不切换写入方。获准后先单独修复主体隔离与跨页消费，验证群预览有图、无图两种状态和账号切换。验证失败则暂停写入交接，回退到受保护路径。通过后以新基线试点 V011，单写入、旧图迟到、返回缓存和双端一致性作为试点放行证据。保留现有按显示名计算底色。稳定 ID 取色、字母比例与编辑图标位置归 26 的候选变更，需单独核准。

### 7.5 R2　阅读、已读与阅后到期

| 独立状态 | 现有入口与迁移规则 | 验证依据 |
| --- | --- | --- |
| 阅读锚点 | D4、M3 管理位置。当前会话可见与单条消息进入视口是两个条件。保持历史位置不能自动改变回执或计时规则 | 记录贴底标志、首条可见消息、滚动偏移和可视范围 |
| 单条回执 | chat.js 3323–3340 的 sendReadReceipts。保留窗口可见、选中会话、对方消息、解密状态与原消息状态条件 | 记录 message.receipt.update 的 message_id、conversation_type、status 和 message_only。自己、已删除、解密失败不新增该回执 |
| 会话进度 | chat.js 3668–3699 的 markRenderedConversationRead。保持原判断，不能套用另一路的可见性条件。消息缺失或解密失败按原规则跳过。409 重新取历史，在同一选择版本下最多追加一次提交 | 比对 POST 的 through_message_id、响应、会话未读与底栏总数。旧会话响应、二次 409 或更新的消息到达时不能误清新未读 |
| 到期终态 | chat.js 2999–3026 对应清理归会话服务。保留原起算、服务器时间依据及已有到期结果，不因组件隐藏或重建重置。恢复前台先核对到期，再渲染 | 时间线、引用、搜索摘要、侧栏预览同步失效。旧历史、重复推送、晚到解密不得恢复内容，原锚点消失按 7.9 回退 |

**对照用例**　停在历史时连收三条，再切后台、回前台、切账号。按同一事件顺序比对两条回执路径、未读计数、到期结果及锚点。另测 409 后切会话、解密失败、到期后旧响应重入。日志只留合成标识和状态，不记录正文。

**决策**　01 的滚动修复只影响阅读位置，不改已读时机。若要等消息真实进入视口才标已读，另立产品和协议评审，先明确多端、计时与无障碍行为，不能在组件迁移里顺带改变。

### 7.6 R3 与实验 A　唯一返回分发入口

**三条入口分开验收。** 分区草案第 02 节的“无站内来源回对应一级页”只作另案体验目标。迁移遵循本节的实际路径，不新增系统后退拦截。 当前行为记录与拟议的统一退出规则分开。已有位置和入口保持不变，改变返回顺序或新增拦截均作为独立行为修复处理。

- **页面按钮、遮罩与 Esc**　仅对当前入口本来支持的事件执行退出。交给界面最上层判断，取消后按来源恢复焦点。没有来源沿用原页面的明确回退，不能凭空增加浏览器历史。
- **Android 系统返回**　MainActivity.java 357–390 在服务同源页面异步调用脚本，脚本内 window.handleMobileBack() 必须同步给出 handled 或 unhandled。已由输入法消费的返回不再派发。交还后仅在 canGoBackWithinServer 为真时由 WebView 后退，否则应用退到后台。原生启动壳无同源业务历史时保持退后台。网页不能同时后退。
- **浏览器工具栏后退、手势与前进**　沿用原有浏览器历史及 chat.js 的 hashchange 行为。history-search.js 打开弹窗没有压入独立历史，单纯登记关闭函数不能拦截浏览器后退。此版不新增 pushState，不承诺浏览器后退先关搜索。分别记录有哈希、直达页、无站内来源时的原始目的地、历史长度与前进结果。若要统一浏览器返回体验，另案设计和批准。

以下为可由应用处理的页面内或 Android 返回的目标顺序。浏览器原生导航不套用此表。

| 优先关系 | 当前对象和处理方式 | 外部结果 |
| --- | --- | --- |
| 先保护强制流程 | 强制 Vault 打开且专用关闭按钮不可用时阻止退出。可关闭时调用专用动作，不能直接隐藏节点 | 拒绝或关闭均为 handled |
| 再处理最上层临时对象 | 原生对话框、图片预览、转发、历史搜索、AI 搜索、确认框、菜单、表情等按实际展示顺序登记。关闭最上层并恢复来源焦点。嵌套菜单先于父菜单 | 已关闭为 handled，异步确认未结束也同步返回 handled |
| 再处理当前页面模式 | 无上层时退出多选或内嵌检索。转发选择器关闭后仍保持原多选，下一次才退出 | handled |
| 再处理子页和抽屉 | 群管理或邀请 → 资料 → 原会话。设置子页按来源返回。已有未保存确认时保留编辑副本，等待期间重复返回不重复打开确认 | 关闭或拒绝为 handled。未提供确认的页面不能在纯迁移中擅自新增交互 |
| 最后交还历史 | 无本地层消费时，独立链接及 #chat-open、#ai-assistant-open 沿用原生历史。没有有效哈希且本地已切回列表时不再调用后退 | 交给原生为 unhandled，本地已切换为 handled。网页不再同时 history.back |

**实验 A**　390×844 触控模拟，打开搜索、输入失焦后，旧处理函数返回 unhandled，HistorySearch.isOpen() 仍为真。chat.js 4256–4266 优先打开 history-search-overlay，原返回路径 4651–4656 检查 chat-search-overlay。不能只改旧元素的 hidden 类。

**拟单独修复**　history-search.js 806–807、1019–1048 的真实弹窗打开后登记对应实例，关闭调用 HistorySearch.close()，注销并取消未完成结果，保留已确认跳转。旧搜索仅在真实模块不可用且旧视图打开时处理。在 Android 同源业务页且键盘已收起时，第一下返回关闭搜索并保持哈希；仅当没有其他可消费层且已到历史边界时，第二下才交还原生一次。跨会话结果分测三条路径。未跳转取消时保持来源和焦点；成功时定位目标并关闭搜索，不恢复来源；目标失效时按 history-search.js 633–657 区分未切换和已切换两种状态，记录实际会话、提示及弹窗显隐，沿用原失败分支，不主动强制切回、不显示已失效正文。再覆盖动态转发框、强制 Vault、设置取消、群资料、AI 和独立页。浏览器与真机分别留证。

### 7.7 R4　明确选择 AI 的转发例外

**现状**　chat-message-actions.js 553–556、603–606 都可调用 forwardMessagesToAiAssistant。chat.js 12721–12750 用 30 ms 等待、直接改写文本框并发送。sendAiMessage 内部可能提前返回或自行捕获错误，单靠 Promise 正常结束不能判定成功。

**先决条件 · 先确认账号归属，再确认助手。** 该条件同时约束普通 AI 对话、转发、侧栏摘要、助手检索、历史恢复、配置读写和清除操作。chat.js 158–203、11583–11656、12002–12019 中，历史扫描使用共享前缀，默认助手 ai-assistant 没有独立账号后缀，列表及端点历史使用全局键。仅凭当前助手 ID、浏览器同源或桌面本地解密成功不能推定旧数据属于当前用户。这是静态识别的风险，尚未在真实账号间复现。

| 环节 | 接管与放行规则 |
| --- | --- |
| 首次加载 | 在读取本地 AI 数据、显示摘要及自动写回前取得服务来源和当前已验证用户 ID。助手目录、端点历史按来源与账号隔离，历史、模型配置和草稿进一步按助手 ID 隔离。持久记录的归属由可信写入路径或当前账号的服务端记录确认，禁止用同名助手或默认 ID 自动认领 |
| 旧数据 | 未标明归属、归属冲突或无法验证的旧记录在读取、搜索、自动迁移及请求前排除，不展示、不混入 history 或配置、不覆盖、不删除原件。缺少可信隔离时暂停受影响入口并单独修复。仅当当前身份与所选助手均已确认，才允许使用独立的新记录；不能把来源不明等同于已确认空历史 |
| 会话变化 | 退出、换号、同一浏览器重新登录、标签页恢复或返回缓存恢复时重新校验身份并更新登录实例版本。隔离旧内存和待处理请求。异步读取、写回、发送及流式结果在应用前检查同一账号、助手和版本；失效操作不得进入新会话或改写新账号数据 |
| 放行与回退 | 批次 0 盘点共享键及所有读写者；批次 2 涉及助手列表和搜索时先验证展示隔离；批次 3 发起转发前验证目标与上下文归属；批次 5 复测。必要的存储隔离属于单独修复，保留原有本地保护。回退只切换界面，保留隔离检查，不能重新启用不区分账号的缓存回退；无法保证时停用该入口 |

**共享存储对照**　用隔离数据在同一浏览器配置内让 A 写入独有历史、模型和端点标识，退出后由 B 登录同一默认助手 ID。另测相同自建助手 ID、未归属旧键、A 的延迟读取以及恢复旧标签页。在 B 的列表、搜索、配置和模拟请求中均不得出现 A 的标识。先验证归属未知时受影响请求为零、原件未变，再以已确认的 B 数据验证正常发送；回退后重做同组测试。

1. **发起**　仅用户在现有转发选择器主动选择 AI 且保留现有数据提示时允许。固定来源账号、会话、按下表复核的来源消息 ID、允许转发的文本快照、目标助手、操作 ID。转发临时快照限于本次操作的内存。message 不附加未选消息、其他历史、附件原件或凭据。目标助手原有上下文按下列请求契约保留。
2. **等待与复核**　按操作 ID 等待目标实例就绪，禁止固定延时。提交前再查源消息是否撤回、过期或失去权限，核对账号、目标和挂载版本。来源不再有效、切换目标、取消或就绪超时均终止，不能自动改投默认助手。
3. **发送与草稿**　不借用用户正在编辑的文本框作为数据通道。用明确的目标与载荷调用既有 AI 发送路径。普通聊天多选按 chat.js 10938–10943 的 messages.filter 结果保留源时间线顺序，排除系统消息与解密失败项。不得按勾选先后重排；保留现有批量合并语义。输入草稿、光标、引用不被覆盖。过渡适配器无法保护草稿时阻止该次发送并给出可恢复结果。
4. **结果**　单条与批量调用方均显式识别成功、取消、失败、结果未知。只有目标匹配且确认完成才提示成功和退出选择。重复触发复用同一进行中的操作，外发后无法确认的结果不得自动重发。迟到回调只落回原目标，清理快照和监听。客户端不能承诺服务器只执行一次。
5. **交接**　批次 3 保留旧函数入口及两个调用方，先建立可观测的结果契约。涉及误报成功、草稿覆盖和等待机制的行为变化先作为独立修复，在批次 5 实现替换前验收。新旧发送器互斥。回退时保留目标校验与去重，不能恢复不安全的自动重投。

**按来源和目标确定转发路径**　对照 chat-message-actions.js 406–417、603–639、828–838 与 chat.js 11813–11846、11964。普通目标的同会话过滤不应用到助手列表。下表中 A、B 为同一已验证账号下的不同助手。

| 路径 | 复核来源与选中内容 | 请求断言 |
| --- | --- | --- |
| 普通聊天 → 助手 B | 单条锁定选中的消息，多选按当前源时间线过滤，跳过系统项及解密失败项 | message 只取获准选中的文本并保留原有拼接规则，history 只来自 B |
| 助手 A 单条 → 助手 B | 在打开选择器时固定 A，取 aiMessages 选中项，提交前按 getAiHistory(A) 复核角色、内容与消息标识。旧消息只有索引生成的临时 ID 时，历史变更后若无法可靠匹配则取消 | 预置 A 私有未选标识、B 独有上下文。message 只取 A 的选中项，history 只含 B 的原上下文，A 的未选标识不得出现。主动按计划进入 B 不算意外切换 |
| 助手 A 单条 → 助手 A | 按同一助手源历史复核，保留当前助手作为原本可选目标，不用普通会话 messages 数组 | A 中先放入 12 条记录，选第 6 条。message 只含第 6 条转发文本；history 仍为 A 原第 3–12 条，允许原有第 6 条和未选邻项，不能附加本次新增行 |
| 助手 A 单条 → 普通私聊或群聊 | 保留普通加密转发路径和原角色格式处理，原消息与原会话字段沿用空值 | 只向选定普通目标发起转发，不额外请求 AI 服务，不附带其他助手历史 |

**目标助手请求契约**　对照 chat.js 12550–12582、12721–12750 和 getAiRequestConfigForSend。向 /api/ai/chat/ 提交时，message 只包含选中内容按原规则组成的文本。history 由目标助手在本次消息之前的最近最多 10 条记录组成，按原顺序只传 role 与 content，等价于本次追加后的 slice(-11, -1)。不将本次新增行再放进 history。保留 mode 为 chat、stream 为 true。model_config.assistant_id 必须匹配锁定目标，endpoint、model 沿用其有效配置，API 密钥由服务端解析。组装时再次确认配置所属目标，禁止从已切换的全局会话读取其他助手配置。

**验收**　普通聊天转发到助手时，在源会话放入未选标识、目标助手预置 12 条独有历史、另一助手放入不同标识。模拟请求核对 message、history、mode、stream、model_config，目标历史只能是第 3–12 条，未选标识和其他助手标识均不出现。另测目标无历史和不足 10 条的情况。对源时间线甲、乙逆序先选乙再选甲，核对合并载荷仍为甲、乙。单条与多选各产生一次预期提交。请求发出前取消、切账号、意外切换目标、消息过期、未就绪为零次。发出后不自动补发。测试已有草稿、重复点击、流式中断、显式重试和未知结果，验证无虚假成功、无泄漏。不使用生产模型。

### 7.8 R5　底栏及布局节点的所有权

M6 保留 mobile-liquid-dock-nav 根节点和 liquid-glass.js 436–439、585–604、956–1094、1152–1172 的页面级挂载逻辑。该模块独占两层视觉内容、可访问按钮、指针交互、动效和观察器。C02、C03 仅描述外观与语义，不再创建按钮。chat.js 4478–4500 的 syncMobileDockState 管理显隐、选中项和几何刷新。未读由 syncMobileDockUnread 对接 setUnreadCount，标签通过 updateLabels 更新，见 liquid-glass.js 1120–1128、1170–1172。

- **挂载**　同一文档内切换标签、子页、主题、语言、键盘或旋转不替换根节点，不重新挂载。导航标记仅对原节点有效。若将来确需更换根节点，必须先能完整解除窗口监听、观察器、动画和旧实例引用，否则保留原实现。
- **样式**　迁移前记录 chat.css 10393–10395、10558–10566 等依赖的菜单后代、页脚直接子元素及相邻关系。不得因新的包装节点改变层叠、点击区域、毛玻璃裁切或安全提示位置。
- **验收**　连续切换四个标签、旋转、开合键盘、切换语言和主题，再恢复前台。根节点不变，只有一套可操作按钮。按 liquid-glass.js 956–1048 的 finishPointer 判定。拖动途中只更新动画，不提交导航。水平移动相对按下位置超过 6 CSS px 后进入拖动态，拖动态按最后一次 pointermove 写入的 phys.targetPos 判断；未进入拖动态才用 pointerup.clientX 计算位置。位置按现有规则取整并限制在有效索引。仅当计算的目标 ID 不等于提交前 activeId 时调用 navigateSidebar 一次；同项、取消手势或已结束的重复抬手均为零次。隐藏时 Tab 和触控均不能激活，未读不翻倍。恢复旧适配时不重新创建导航。

**边界样例**　起始标签为聊天，最后一次移动指向联系人且已经进入拖动，抬手坐标回到聊天，中间没有新的移动事件。预期仍只导航联系人一次。对照组在抬手前再发一次移动到聊天，预期零次。另测横移恰为 6 px 且未曾越界时仍按点击处理；取消后抬手不补发。键盘和可访问按钮按各自原处理路径单独记录，不套用指针规则。

### 7.9 R6　滚动控制权原子交接

| 需要清点的原写入点 | 统一后的意图 |
| --- | --- |
| chat.js 4411、8275，history-search.js 625–626、chat-message-actions.js 198 | 搜索或引用显式跳转，目标可用后定位一次。不能由多个回调重复滚动 |
| chat.js 4756–4822 | Android 旋转、输入区 ResizeObserver、图片加载，报告布局变化 |
| chat.js 7401 | 历史前插，请求恢复原锚点 |
| chat.js 8922–8925 及 scrollToBottom 调用方 | 区分初始进入、主动发送、接收消息与被动重排，保留原有语义 |
| chat.js 12455、12950 | AI 底部跟随与搜索属于独立实例，不写普通会话容器 |

**交接**　先记录所有 scrollTop、scrollIntoView、平滑滚动及观察器的实际来源。按容器开关一次性接管，旧调用只提交意图或停用。每个会话选择版本只允许当前控制器提交最终位置。回退时先使待执行帧失效，取消平滑动画和旧回调，解除新监听，再整体恢复原路径。禁止拆成多个同时写入的开关。

**计算**　以扣除实际遮挡后的可见矩形为准。有完整行选首个完整行，否则取首个相交行，保留行顶减有效顶端的有符号偏移，可为负。无相交行时保留上次有效锚点，空列表等待首批数据。锚点删除后优先取原顺序下一行，再取上一行。隐藏或高度为零不覆盖有效记录。可滚距离暂时不足时先限制到边界，保留原偏移供下次布局恢复。

**仲裁**　会话切换或用户新滚动先取消旧定位。有效显式定位优先于贴底和恢复，不能让旧图片或旧请求抢回位置。每轮记录请求来源、实际写入者、前后偏移。验收覆盖视口只剩 80 px 的超长行、图片迟到、搜索期间旋转、同时前插和新消息。布局稳定且边界可达时，锚点偏移变化建议不超过 1 CSS px。原本已知跳动按 R7 分账。

### 7.10 实验 B　输入法确认与发送分离

**基线**　chat.js 8422–8455 的普通聊天输入，模拟 isComposing 为真和假的 Enter，均调用发送计数器一次并阻止默认行为。未实际发消息。AI 输入 12425、会话搜索 8384、8869 和 history-search.js 993 为同类核查点，尚未逐项复现。

| 输入序列 | 独立修复的预期 | 验证 |
| --- | --- | --- |
| compositionstart 至 compositionend，或事件表明正在组合 | 不触发发送、格式快捷键、搜索提交或结果跳转，不阻止输入法确认 | 统计发送、搜索、默认行为和草稿，组合期间均不误提交 |
| 候选确认与组合结束相邻 | 按实际事件序列识别同一次确认，不靠固定毫秒延迟，不在 compositionend 自动发送 | 记录按键、组合和输入顺序，不记录真实输入内容。首个独立的正常 Enter 仍可发送 |
| 普通 Enter、Shift+Enter、按钮触摸 | 沿用各入口原有发送、换行、按钮语义。一次逻辑激活只提交一次 | 草稿与引用不因候选确认被清空。触控后无重复键盘提交 |
| 切会话、失焦、销毁、Android 键盘动作 | 状态按输入实例隔离，旧输入事件不能发往新目标 | 普通聊天、AI、历史搜索分别覆盖。真实中文输入法与 WebView 另测，不靠合成事件放行 |

### 7.11　Android 菜单注入与登录扫码

**现有入口**　templates/components/sidebar.html 的 #main-menu-dropdown 含 .main-menu-item-custom。mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java 57–80、201–212、306–334、518–522 定义扫码入口、结果处理、桥注册和注入时机。

1. **挂载顺序**　服务页 onPageFinished 执行注入时，菜单和首个匹配项须已存在。保留首屏模板、类名与锚点位置，不把菜单整体延迟到用户首次点击。原生脚本在第一项后创建 #menu-scan-qr-btn，沿用现有图标与标签。该节点和点击处理只由原生脚本创建；组件不得复制、替换、再绑定或清空菜单父节点。
2. **能力判断**　保持 IChatQrLogin 和现有 WebView 消息能力检测。无桥浏览器不新增入口。主框架、来源、当前地址与服务同源校验及 OriginPolicy 对登录确认链接的判断保持原样。扫码仅进入登录确认，不直接代替用户授权，不共用密钥配对或个人二维码的动作。
3. **结果与恢复**　点击一次只打开一次扫描。取消、无相机、拒绝权限、无效码、非目标来源均不得误入确认。有效登录码只打开对应确认页，取消确认仍按原路径返回。不得记录真实二维码内容和登录令牌。
4. **迁移与回退**　批次 2 先确认菜单首开、重开、主题和语言切换、旋转、进出子页及完整重载后，在支持该桥的已登录页面仅有一个可操作入口；批次 6 用隔离账号和 Android 真机复验扫码、权限及确认分支。回退保留旧首屏模板与注入锚点，重载后重新检查按钮数量和触发次数。chat/tests/js/mobile_portrait_liquid_glass.test.js 522–526 只验证模板字符串，不能替代运行时注入检查。无桥浏览器不得出现扫码按钮。

## 8　迁移计划、验证和回退

### 8.1 建议执行顺序

每批开始前确认已有基线、拟执行的断言和回退路径，完成后按 8.4 核验实际证据，回退不得撤销已经单独验收的安全修复。每批可以独立评审。第一批先用头像检验复用方法，消息与输入成对联调。平台与密钥边界在第一批就要明确，替换其内部视图安排在后段。

| 批次 | 范围与依赖 | 本批交付与通过条件 | 回退点 |
| --- | --- | --- | --- |
| 0 基线 | 全部区域 | 记录现有入口、模板、样式、事件绑定、截图、测试与工作区差异。区分已知缺陷和正常状态 | 不替换任何入口 |
| 1 身份与基础件 | D1、D2、D3、D7、M1、M3，依赖 0 | 先盘点并解除 §7.4 的交接阻塞，再试点账号菜单 V011，通过后逐个覆盖设置、编辑和标题。初始与动态更新匹配，群头像不受个人编辑影响 | 按入口恢复原渲染，资料服务保持不变 |
| 2 导航与列表 | D1、D2、D9、M1、M2、M6、M7、M8，依赖 1 | 统一列表行、搜索、菜单、导航与返回。四个标签、侧栏子页、历史弹窗和独立链接可往返 | 按原容器恢复事件绑定，避免新旧同时监听 |
| 3 会话主路径 | D3–D6、M1、M3–M5，依赖 1–2 | 标题、时间线、正文、提示、编辑与选择。覆盖阅读、发送、回执、重连、旋转和历史定位 | 以一个会话容器整体回退，沿用相同草稿与消息服务 |
| 4 媒体与平台 | D4、D6、D9、D10、M3、M5、M7、M8，依赖 3 | 卡片、任务进度、预览、原生选择与通知。恢复、取消和失败结果可区分 | 仅恢复旧展示和桥接调用方，不清除传输记录 |
| 5 资料、关系与 AI | D2、D4、D7、D8、M2、M3、M5，依赖 2–4 | 联系人申请、群建管、成员权限、AI 历史与配置。验证多入口返回及数据隔离 | 按资料类型恢复旧子页，保留直达 URL |
| 6 设置、认证和密钥 | D2、D5、D7–D10、M3–M5、M7–M8、独立页，依赖前面共用件 | 分别迁移偏好、认证、设备及密钥视图，核对每个原流程及异常退出 | 独立回退相应视图，禁止通过清空账号或密钥恢复 UI |
| 7 收尾 | 全域 | 检索旧模板、选择器、全局函数、缓存版本和测试依赖。确认零调用并通过全量对照后再移除旧实现 | 保留每批可还原的提交边界和验收记录 |

### 8.2 R7　迁移与修复分别验收

**三个状态**　01–12 已有浏览器复现记录，13–25 仅为体验候选，26 在浏览器 D83–85、M83–85 及 Android A34–36 已复现比例差异和编辑图标遮字，同一测试账号未复现随机换色。下表第二列记录应在批次 0 确认的现状；同一输入下新旧行为、非目标区域和数据副作用必须可比较。第三列仅在单独批准后使用。发现隐私边界失守、误投或数据丢失风险应暂停受影响入口，不能为了截图相等保留危险路径。

| 项目与主责 | 迁移对照基线 | 独立修复或候选验收 |
| --- | --- | --- |
| 01 D4/M3 | 停在历史连收三条，记录原滚动及两种回执 | 保持原锚点；回执和计时遵守 7.5 |
| 02 M5/M3 | 390×844 八行草稿，记录原末条和页脚交叠 | 末条正文与时间可完整滚出 |
| 03 D4/D6 | 1280×800 输入八行，记录距底变化 | 原贴底仍贴底，读历史不跳走 |
| 04 M7 | 740×320 菜单末项超出范围 | 不转屏即可滚到末项并看清 |
| 05 D9/M7 | 768×320、844×390 记录实际命中元素 | 点击末项只到删除确认，取消后内容不变 |
| 06 M8 | 390×844 转横屏，记录锚点与草稿 | 来回两轮仍是原消息或贴底 |
| 07 D6/M5 | 多行草稿打开表情，记录覆盖和光标 | 不盖光标，插入后位置正确 |
| 08 D3 | 中文私聊出现 Group Info | 私聊、群聊名称和目标分别正确 |
| 09 D4/M3 | 文件仅显示类型与大小 | 本地可用名称区分同大小文件，未解密不外传 |
| 10 D9/M7 | 文件与表情标题混用英文 | 语言切换后菜单与已有卡片同步 |
| 11 D2 | 768 px 标题截断 | 767、768、769、820 px 检查标签与标题 |
| 12 D9/M2 | 当前私聊重复姓名 | 仅消除重复，保留跨会话来源和群发送人 |
| 13 D4 | 短句气泡宽度与留白 | 单字、表情和回执无重叠 |
| 14 D4 | 记录时间字号与颜色 | 两种主题下时间和状态可辨 |
| 15 M3 | 连续和交替发言原间隔 | 分组后仍可识别发送者 |
| 16 M1 | 滑动时顶栏与背景叠加 | 标题清楚且首条完整可读 |
| 17 D5/M4 | 保留原安全说明位置与高度 | 安全状态可查，异常明确可见，不默认搬迁 |
| 18 M5 | 原按钮随输入区高度变化 | 记录一至八行时点击位置与可达性 |
| 19 D4 | 记录附件卡片各阶段 | 进度、失败、重试和完成可辨 |
| 20 M3 | 原图片内边距和圆角 | 横竖图主体及时间完整 |
| 21 D10 | 记录原侧栏与内容区宽度关系 | 拖动后对齐，不移动主要区域 |
| 22 M1 | 小屏保留全部入口 | 长昵称和字体放大不串触 |
| 23 M5 | 740×360 八行时剩余可读高度 | 低高度仍能对照最近消息与光标 |
| 24 M7 | 保留原十个快捷表情 | 插入和关闭不丢草稿，新增分类另审 |
| 25 M4 | 保留原玻璃、壁纸和纹理 | 浅深模式滚动时文字可读 |
| 26 C01 | 同一无图账号，Android 菜单、设置、编辑的直径与字号依次为 40/44、88/34、110/46，底色相同。保留原取色输入 | 同主体一致、圆形内留白合适、编辑图标不遮字母 |

### 8.3 验收环境与已有测试入口

| 验证层 | 已有入口或建议工具 | 需要补齐的记录 |
| --- | --- | --- |
| 单元与契约 | chat/tests/js 下的 history_search、message_accepted、chat_connection、notification_integration 等测试 | 同一输入的首屏与动态渲染结果、重复挂载、过期回调、清理验证 |
| 桌面与移动布局 | landscape_workspace、mobile_portrait_liquid_glass、android_chat 测试及浏览器截图 | 320×568、390×844、390×380、740×320、740×360、768×320、844×390、820×1000、1280×800；加测 767／768／769 px 相同高度 |
| 两账号真实交互 | scripts/demo_stage.py 的隔离演示流程，结合浏览器操作 | 文字、引用、多选、图片、文件、历史、群变更、断线及恢复。固定演示数据和相同主题比较 |
| 文件与通知 | desktop_file_io、upload_resume、download_resume、desktop_notifications、chat_notifications | Windows 安装版和 Android 真机的系统对话框、取消、权限、切网、前后台、通知直达 |
| 认证与加密 | private_chat_e2ee、group_chat_e2ee、key_vault_m3、key_manager_m3、key_trust_decline、e2ee_details 等 | 登录页展示二维码、Android 主菜单扫码、确认页授权分开测；设备配对、撤销、指纹变化、旧内容不可用、密钥错误和取消 |
| 可访问性与风格 | 键盘、触控、字体缩放与主题对照 | 同一浏览器与字体环境对照正常、选中、长文、空态、失败、加载、禁用和只读。抽查中文、英文、繁中和日文 |

既有测试名称仅作为入口，覆盖范围以实际断言为准。含源码字符串或旧选择器的测试需要先补行为对照，再更新断言。不能用删除失败断言、静态检查通过或浏览器模拟代替实机验收。

**每批评审记录**　注明基线与变更版本、区域和组件、设备与视口、前后截图、预期差异、操作步骤、实际结果、遗留问题、回退方式。使用演示账号，隐藏邮箱、令牌、配对码和恢复材料。所有新的业务修改另行实施。

### 8.4 每批放行记录与回退

**开始条件**　批次 0 只需锁定工作区快照、范围和安全测试数据。后续批次在各自入口先有基线、预期断言、负责人和回退路径，不提前要求实施后结果。**放行条件**　下表列的是完成迁移后应提交的证据。A、B 和其他已知问题未获修复批准时记录原行为、风险与范围，不能把“已修复”列为纯迁移通过条件。涉及误发、越权或丢失数据的路径保持暂停或隔离；不受影响的入口可独立评审。获准修复后单独验收，以新结果替换该项基线。

| 批次 | 迁移放行时核对的证据 | 失败时的处理 |
| --- | --- | --- |
| 0 | 为每个入口登记实际文件、选择器、版本、主题、数据样例、操作顺序和调用计数。旧版可复现项与尚未复测项分别标注 | 基线不完整的入口保持待盘点，不推断通过 |
| 1 | R1 单写入、授权清空、跨页消费、返回缓存与空图样例。26 的视觉目标单独登记 | 恢复原模板与入口适配，保留权限保护 |
| 2 | 7.7 的助手展示与检索账号隔离，R3、A 各入口与所属基线的返回行为对照，及 R5 的单实例、7.11 原生菜单注入。普通浏览器、触控模拟、Android 真机分栏记录 | 整组恢复原返回分发和事件绑定，复查哈希与底栏 |
| 3 | R2 双回执与到期覆盖，R4 同存储换号、目标配置、单条和批量兼容，R6 写入点清单，B 的真实输入法基线与迁移后序列；误发送风险未解除前不放行该入口 | 恢复整个会话控制器，保留安全保护及传输服务，核查无重复发送 |
| 4–5 | 传输状态与平台对照，AI 兼容入口与账号隔离回退复测，回归群组与资料入口 | 不清传输记录，撤销新适配并重新验证正确目标 |
| 6–7 | 密钥不可退出分支、设备撤销、Android 真机扫码至登录确认全流程（7.11）、全部入口零旧调用记录以及回退复测 | 保留旧入口直至验证通过，不清账号、密钥或草稿 |

**第 0 批证据口径**　原运行登记表 929 行中 716 行仅有表内限定基线，213 行仍待实测。原暂停 68 行，与缺证重叠 6 行，去重 275 行。其余 654 行只供单项复核，仍受新增 R1 专项约束。R1 按跨入口写入路径另立风险记录，不能用表内“基线完成”解除暂停。全量暂缓。

[补充图册](testing/frontend-baseline-v2.1-20261218/rendered/index.html) 分为模板展开 190 行、合成片段 8 行和非可见结构 15 行。其中 23 个空容器只核对容器存在，不确定内容和尺寸。合成图仅表示源结构中的相对位置。R54 分开展示 V057 引用文字与 V058 关闭按钮，实际同属引用条，父级点击需排除关闭按钮，见 static/js/chat-message-actions.js 第 157–170 行。US002、US003 仅观测到命中测试穿透到消息列表，未触发点击，不能推断消息列表收到了点击。保留两项待测。

**逐入口登记表样例**　以下展示登记格式，实时状态按运行登记表及专项风险记录核对。复制到每个实际挂载点，保持一行一个入口。独立示例使用合成资料，测试记录要有断言、截图或调用轨迹。

| 入口与状态 | 旧路径 → 目标 | 独立样例与断言 | 回退复测 |
| --- | --- | --- | --- |
| 账号菜单 V011 · 展示已采，写入待测 | .main-menu-avatar-wrap → C01 | 空图、迟到旧图、跨账号；仅本人节点写一次 | 恢复原入口后群预览不变 |
| 历史搜索 · 待盘点 | history-search-overlay → D9/M7 | 原基线与修复分开。仅 7.6 获准修复后验证 Android 一次返回只关闭搜索 | 原窗口、哈希及焦点按基线恢复 |
| 输入框 · 待盘点 | chat-input-textarea → D6/M5 | 组合 Enter 和普通 Enter；分别记录调用次数 | 重挂载无额外发送 |
| 底栏 · 待盘点 | mobile-liquid-dock-nav → M6 适配 | 旋转后交互层数量和触发次数 | 原根节点仍在；按 7.8 的计算目标判断，异项一次，同项或取消零次 |

每行另填执行人、版本、基线编号、当前状态、测试路径、预期差异、结果和回退证据。状态依次为待盘点、基线完成、单入口试点、双端复核、可移除旧入口。未验证平台保留待验证。允许回退到上一状态。错误修复先单独验收再形成新基线，后续同入口的等价迁移以该基线比较。

## 9　实施时的源码定位

| 任务 | 优先查看 |
| --- | --- |
| 分区和问题基线 | docs/frontend-functional-zones.md、docs/testing/chat-ui-review-20261218/README.md |
| 页面挂载 | templates/pages/chat.html、templates/components/sidebar.html、drawer_menu.html、chat_window.html、ai_assistant_window.html、right_panel.html |
| 模板首屏与资源 | templates/base.html、base_auth.html、templates/pages/ 下的设置和认证模板、static/js/base-init.js、event-dispatcher.js、translations_data.js |
| 动态行为 | static/js/chat.js 内的 selectChat、navigateSidebar、handleMobileNavigation、renderMessages、handleProfileUpdatedEvent、setupEventListeners |
| 连接与动作 | static/js/chat-connection.js、chat-conversation-actions.js、chat-message-actions.js、history-search.js、context-menu.js |
| 样式与动效 | static/css/base.css、chat.css、auth.css、key-vault.css、e2ee-details.css、tailwind-input.css；static/js/theme.js、liquid-glass.js |
| 传输和系统 | static/js/file-transfer.js、upload-resume.js、download-resume.js、android-chat.js、chat-notifications.js；desktop/preload.js、main.js、file-io.js；mobile/www/index.html、mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java |
| 认证与密钥 | accounts/urls.py、static/js/qr-login.js、email-code.js、key-manager.js、key-vault-ui.js、binding-qr.js、authenticated-e2ee.js、private-chat-e2ee.js、group-chat-e2ee.js |

**评审范围**　本稿只定义组件边界、复用关系与验证路径。没有实施组件迁移、处理 26 项问题或变更线上版本。外部仓库用于核对层级，桌面见第 3 节，竖屏见第 5 节。

