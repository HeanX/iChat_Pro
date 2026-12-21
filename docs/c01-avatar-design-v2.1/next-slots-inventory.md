# C01 第 1 批后续入口盘点

本文只盘点 `docs/frontend-component-refactor-v2.1.md` §8.1 第 1 批在账号菜单 V011 之后的设置、个人编辑和会话标题入口。它是源码与 C01 风险记录的实施前清单，不代表已经迁移、授权或放行。群头像预览列为保护对象，不能因同名 class 纳入个人头像写入。

## 1. 批次边界和共同规则

第 1 批范围为 D1、D2、D3、D7、M1、M3。顺序是先解除 §7.4 的写入交接阻塞，再以 V011 账号菜单试点，最后按设置、编辑、标题逐入口覆盖。每个入口必须有唯一主体键（查看者账号、主体类型、主体 ID）、资料版本和尺寸变体。C01 Avatar 只负责身份展示，编辑按钮、裁剪和上传仍归资料流程。组件迁移和已知问题修复分开验收。

当前 C01 仍暂停写入交接。`C01.md` 已确认 V011（菜单）、V013（设置）、V012/T0795–T0796（个人编辑）、T0411–T0414（建群保护）、T0493–T0496（裁剪提交）及 T0122（旧抽屉）各自需要追踪。选择器相似或首屏同值不能证明是同一主体，也不能证明写入次数。

## 2. 入口清单

| 试点顺序 | 入口和现有节点 | 当前来源、写入者与尺寸 | 切换前风险和保护条件 | 通过后切换 |
| --- | --- | --- | --- | --- |
| V011 后续 1 | 设置首页 `templates/pages/settings_home.html`，`[data-profile-slot="settings"]` / `.settings-template-avatar-wrap` | 首屏 Django `settings_avatar_url`、`settings_initials`、`settings_avatar_color`；动态由 `profile_edit_sidebar.html` 的 `personalAvatarTargets` → `renderPersonalAvatar` 更新。桌面约 96/44，移动约 88/34（问题 26 基线） | 必须只匹配一个 settings root 和当前 `data-profile-owner`。不能同时由新组件和 `syncProfileUi` 写同一节点。设置页返回、重挂载、迟到图片和切账号需使旧请求失效 | 先保留 `navigateSidebar('settings-profile')` 和原返回。Avatar 接管显示节点，保存结果仍经资料服务和版本校验。失败时恢复原 `renderPersonalAvatar`，不清缓存或账号状态 |
| V011 后续 2 | 个人编辑 `templates/pages/profile_edit_sidebar.html`，`.profile-edit-avatar[data-profile-slot="editor"]` 和 `#profile-avatar-input` | 首屏同一资料字段；`renderPersonalAvatar` 更新 editor，按钮触发 `openAvatarEditor`，文件 change 进入 `avatar-edit-flow.js` / `avatar_editor.html`。编辑头像约 110/46，现有相机层会遮住首字母 | 裁剪前临时值 `ae_pending_image`（profile_edit_sidebar 第 109 行写、avatar_editor 第 797 行读、第 1353/1428 行清理）；确认写入 `ae_updated_avatar`（avatar_editor 第 1427 行）。跨页 pageshow、后退缓存、重复返回、切账号不能直接应用裸 URL。全局选择器会误匹配建群 `.profile-edit-avatar` | 先单独验证主体和消费 ticket，再接 Avatar 的显示部分。编辑动作仍只发起原流程。验证有图、无图、取消、过期、重复返回后，才允许该节点单写入 |
| V011 后续 3 | 会话标题桌面 `templates/components/chat_window.html#chat-header-avatar`、标题文字及 `static/js/chat.js` `selectChat` 附近（3681–3690）；移动 `#mobile-chat-title-bar/#mobile-chat-title-text` | 标题头像由会话 `conv` 渲染，群有 `conv.avatar_url`，普通对话按 initials/color；移动标题文字由 `selectChat`/`syncMobileDockState` 更新。标题头像约 40/小字号，不能套用设置或编辑直径。AI 标题 `#ai-header-avatar` 走独立 `applyAiAvatarToElement`，不并入个人 C01 | D3/M1 同时有会话主体、在线/输入状态、搜索、资料和更多动作。会话切换时旧异步头像不能写新标题；个人资料事件不能改群头像或 AI 头像。标题只在原入口出现，不能因抽取增加资料打开行为 | 先定义 ConversationIdentity 的主体 kind/ID，再仅替换展示片段。保持 `selectChat`、标题动作和移动返回不变。桌面私聊、群、AI、长名/多选、旋转各自验收；回退整个标题头像片段和原更新调用 |

### 2.1 必须单独标记的同名或邻近节点

* `templates/components/drawer_menu.html:12–16` 的 `.drawer-avatar-wrap` 是旧抽屉入口 T0122，实际入口尚未核查，禁止删除或接入个人组件。
* `templates/components/sidebar.html:616–621` 的群创建 `.profile-edit-avatar`、`#group-avatar-preview` 是 T0411–T0414 保护对象。个人资料的全局查询曾覆盖它，导致有图/无图分支可能移除群预览图片或占位字符。该路径必须保持独立。
* 群详情、成员、消息和搜索结果头像使用群/成员/发送者主体。它们属于 D7/M3 或后续批次，不能由本清单的个人 editor 写入。
* `#ai-header-avatar` 和 AI 消息头像有独立模型状态。它们只共享外观规则，不共享个人资料对象或缓存。

## 3. 现状写入路径和风险核对

1. `profile_edit_sidebar.html` 的 `syncProfileUi` 先校验当前登录、`profile.user_id`、字段完整性和 generation，然后循环 `personalAvatarTargets`。设置和编辑目标调用 `renderPersonalAvatar`，V011 菜单目标调用 `window.iChatAccountAvatar.apply`。
2. `account-avatar.js` 已具备 owner、avatar_revision、generation、lease 和迟到图片失效检查，但仅当菜单 root 的 `data-avatar-component="v011"` 时启用。它不能推导设置、编辑或标题的安全边界。
3. `profile_edit_sidebar.html:118–134` 的个人编辑返回仍消费未绑定主体的裸地址，再调用 `syncProfileUi`。该事实是 R1 阻塞项，不能作为等价迁移行为。
4. `chat.js:3556–3580` 处理资料事件并清理 peer 图引用。`chat.js:3681–3690` 直接重绘会话标题头像。需记录事件到达时的 conversation ID、主体类型和版本，不能只以 DOM 选择器命中计数。

## 4. 推荐切换门槛、回退和证据

### 门槛

* 先完成 C01 旧写入路径盘点，给每个 root 建立主体、版本、写入者、读取者和清理者表。未知调用者或同一节点多写入者即暂停。
* 先修复或隔离跨页消费与群预览误写，再做 V011 后续入口。该修复须独立提交、独立截图和独立回退记录，不能混在组件迁移中。
* 每个新入口一次资料更新只能有一次渲染。新旧实现并存期间必须明确哪一个是写入方，另一方只读或停用。
* 头像有图、无图、旧图迟到、版本倒退、换号、登出、页面后退缓存和重挂载均通过后，才可扩大到下一个入口。群和 AI 保护对象全程零次跨主体写入。

### 回退

停止新订阅并使未完成请求失效，恢复对应原节点和原事件绑定，保留 owner、权限和版本检查。不得用清空账号、删除草稿或清除群预览来“恢复”界面。V011 菜单可独立回退，设置、编辑、标题也必须各自有边界。

### 最小测试矩阵

| 场景 | 设置 | 编辑 | 标题 | 证据 |
| --- | --- | --- | --- | --- |
| 同一账号无图/有图 | ✓ | ✓（含裁剪取消） | ✓（私聊/群） | root 内容、背景色、尺寸截图和渲染计数 |
| 资料保存后实时更新 | ✓ | ✓ | ✓（个人对话） | profile event、主体 ID、revision、写入次数 |
| 旧图迟到、版本倒退、网络失败 | ✓ | ✓ | ✓ | 旧图不得恢复，fallback 稳定，错误不重复写 |
| 切账号、登出、pageshow/后退缓存 | ✓ | ✓ | ✓ | owner/generation 变化、旧请求失效、无串图 |
| 群创建有图/无图与个人编辑交错 | 保护 | 保护 | 群标题保护 | `#group-avatar-preview` 不变，个人写入为零 |
| 320 px/旋转/多选/长名/AI | 移动设置 | 编辑面板 | 标题与动作按钮 | 返回、搜索、详情、更多仍可用，AI 不读个人缓存 |

测试只使用合成头像和合成账号标识，不记录真实头像地址、凭据或账号 ID。截图需与批次 0 基线同尺寸对照，日志保留合成主体键、版本和调用次数。通过条件是功能等价和风险隔离同时成立，视觉问题 26（字母比例、相机遮挡、取色策略）另立修复，不作为组件迁移默许项。

## 5. 交付顺序

1. 盘点并冻结四类写入者：首屏模板、个人资料同步、裁剪返回/消费、实时资料事件。
2. 解除 R1 阻塞并复验群预览保护，失败则停在原路径。
3. 以 V011 作为唯一已启用组件试点，记录独立回退证据。
4. 依次接管设置、个人编辑、会话标题的展示片段，每步完成上表矩阵后再进入下一步。
5. 最后检索旧选择器、全局函数和重复监听，确认未迁移入口仍可独立工作，再提交批次 1 审查。
