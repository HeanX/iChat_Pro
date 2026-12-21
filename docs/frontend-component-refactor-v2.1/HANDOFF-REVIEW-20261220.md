# 前端组件化长阶段交接与独立审核说明

日期：2026-12-20  
项目：iChat Pro  
基线规范：[`docs/frontend-component-refactor-v2.1.md`](../frontend-component-refactor-v2.1.md)

## 1. 交接目标

请独立审核者只读检查当前前端组件化工作是否符合 V2.1。审核范围包括已经完成的第 1 批和第 2 批改动，以及第 3 批只读盘点。审核不要求继续扩展范围，也不允许把静态盘点、Node 单元测试或隔离试点写成桌面、移动真机或生产验收。

主要约束如下。

- 保留桌面横屏、移动竖屏的主要布局、导航层级和 Liquid Glass 风格
- 不修改工作区中已有的无关用户改动
- 不使用 `git add .` 或 `git add -A`
- 不部署、不推送、不操作生产账号或生产数据
- 使用隔离账号、临时数据库和合成数据进行动态验证
- 每个结论区分源码盘点、单元测试、浏览器证据、Android 真机证据和生产验收
- 每约三个可回滚版本形成一次 Git 记录

## 2. 当前阶段结论

| 阶段 | 状态 | 证据 |
| --- | --- | --- |
| 前期调研 | 完成 | 第 0 批基线目录 `docs/testing/frontend-baseline-v2.1-20261218` |
| 架构设计与 V2.1 定稿 | 完成 | `docs/frontend-component-refactor-v2.1.md` 及历史审核材料 |
| 第 0 批入口基线 | 已归档 | 桌面、移动、Windows、Android 证据与登记表，部分危险入口仍按边界保留待验收 |
| 第 1 批 C01 | R1-A 至 R1-G 完成 | `docs/c01-avatar-design-v2.1/joint-acceptance-20261219.md` |
| V011 菜单头像 | 隔离试点通过 | `V011-pilot-20261220.md`、`V011-rollback-20261220.md`，尚未正式交接 |
| 第 2 批导航与菜单 | 关键边界已修复，独立审核通过 | 下方提交和 phase2 文档 |
| 第 3 批聊天工作区 | 只读盘点完成，正在审核 | `phase3-chat-inventory-20261220.md` |

## 3. 本轮提交和变更范围

以下提交属于本轮组件化工作，按时间倒序排列。

| 提交 | 内容 |
| --- | --- |
| `6cac5f2` | 第 3 批会话、草稿、发送、outbox、附件和宿主边界只读盘点 |
| `7947643` | 联系人顶部入口与底部 FAB 共享状态测试 |
| `34030fd` | 记录主菜单 More 子菜单共享清理状态 |
| `eccdc1c` | 统一主菜单 More 子菜单清理函数，覆盖 Escape、返回、外部点击和动作入口 |
| `27f185c` | 移动返回清理 body re-parent 的 More 子菜单位置和按钮状态 |
| `a29dd2d` | 主菜单、设置 More、联系人 FAB 盘点 |
| `ff76459` | AI 搜索返回和 AI 右侧面板盘点措辞校正 |
| `89bc8e0` | AI 面板模型摘要、requestId 竞态和返回顺序记录校正 |
| `ffbc6a6` | AI 搜索在移动返回中优先于通用菜单消费一次返回 |
| `374c0b6` | AI 助手入口、历史、搜索、右侧面板隔离盘点 |
| `352ddec` | 明确 Liquid Glass 底栏 `data-lg-mounted` 单实例标记测试 |
| `8a643f2` | 记录底栏单实例和 glow 监听证据 |
| `185cc36` | 防止 Liquid Glass 全局 glow pointermove 监听重复绑定 |
| `dc40f3a` | 历史搜索无法关闭时返回 `unhandled`，交给宿主后退 |
| `5846092` | 历史搜索接入移动返回优先级 |

## 4. 当前代码验证

已运行的定向 Node 测试覆盖如下。

```powershell
node --test chat/tests/js/account_avatar.test.js `
  chat/tests/js/history_search_back.test.js `
  chat/tests/js/history_search.test.js `
  chat/tests/js/menu_cleanup.test.js `
  chat/tests/js/contacts_fab.test.js `
  chat/tests/js/mobile_dock_instance.test.js `
  chat/tests/js/mobile_portrait_liquid_glass.test.js
node --check static/js/chat.js
node --check static/js/liquid-glass.js
git diff --check
```

最近一次组合结果为 46 项通过。后续审核者应重新执行命令，不要只引用这份文字。

## 5. 已确认的实现边界

### 第 2 批

- `handleMobileBack()` 当前顺序包含上下文菜单、历史搜索、AI 搜索、通用菜单、聊天搜索、模态层、抽屉或右侧面板，再处理聊天窗口
- AI 搜索关闭会清理高亮、结果、索引和输入值，并返回 `handled`
- AI 搜索没有关闭函数时不会吞掉历史返回
- Liquid Glass 底栏用 `data-lg-mounted` 防止同一导航根重复挂载
- `bindInteractiveGlow()` 有脚本实例级幂等保护
- 主菜单 More 子菜单 body re-parent 后，返回、Escape、外部点击和已盘点的动作入口会清理 hidden、位置和 `is-open`
- 联系人头部加号和底部 FAB 使用同一菜单节点和切换函数，底部按钮承担 `expanded` 状态

### V011

- V011 只接管菜单头像根，设置、编辑器和抽屉仍由旧路径更新
- 默认开关关闭，只有 `ICHAT_V011_ACCOUNT_AVATAR=1|true|yes|on` 才启用
- 已完成隔离桌面和触控试点、回退演练与单元验证
- 尚未完成正式交接、真实账号切换、热切换、旧节点销毁重挂和负责人批准

## 6. 第 3 批盘点的重点

第 3 批只读盘点覆盖：

- `selectChat()` 的会话切换、密钥派生、composer `readOnly` 和 `draftOwner`
- encrypted KV 草稿与会话预览
- `sendMessage()` 的单聊/群聊 E2EE、outbox 先落盘、WebSocket/HTTP fallback 和 retry
- optimistic 消息、失败状态、回复、消息操作和已读回执
- 文件选择、paste/drop、上传恢复和 Android picker
- 桌面横屏、移动竖屏、Android WebView 返回与宿主桥接

## 7. 审核时必须重点复核的已知疑点

上一轮只读复核已经指出以下事项，交接后的独立审核应确认它们是否需要修正文档或进入下一批修复。不要自动把它们当成已修复。

1. `#chat-file-input` 与纸夹按钮目前可能没有实际 change/click 绑定。当前可确认的入口主要是 paste/drop 和 Android `pickSource` 流程。请用源码搜索和浏览器行为确认，不能把隐藏 input 当成可用上传入口。
2. Android `NativeChatBridge` 负责通知权限、通知、SAF picker/read/write 等能力。安全 VMK 由 `VmkKeystoreBridge` 提供，不能把安全存储笼统归到 `NativeChatBridge`。
3. 发送失败行的动态图标目前没有可靠的 retry handler。`message_bubble.html` 中的 retry 视觉按钮也不能直接证明可重试。解密失败占位的指纹核验和恢复按钮需要与发送失败分开记录。
4. Android 返回是网页 `handleMobileBack()` 与 `MainActivity` 宿主两层协调。网页顺序还包括头像编辑器和 `dismissImageUpload()`，不能简化为菜单、dialog、指纹、图片、drawer、right panel 的单一路径。
5. Android 宿主还注册 VMK 和 QR 相关 bridge。需要确认它们是否属于本批入口登记，不能遗漏后直接宣称宿主边界完整。
6. 菜单清理测试中的 action handler 目前有源码正则探针，尚未逐个执行真实 DOM 状态流。联系人测试覆盖共享节点与 FAB 状态，尚未覆盖真实头部触控、外部点击和三种 action 的完整浏览器路径。

## 8. 独立审核输出格式

请按以下表格逐项回复，并引用文件、行号、测试命令或运行证据。

| 编号 | 结论 | 证据 | 是否需要修正 |
| --- | --- | --- | --- |
| H1 | 第 1 批 C01 与 V011 状态是否准确 |  |  |
| H2 | 第 2 批返回优先级和 Android 双层返回是否准确 |  |  |
| H3 | Liquid Glass 底栏是否真正单实例 |  |  |
| H4 | 主菜单 More 生命周期是否无残留路径 |  |  |
| H5 | 联系人双入口与 FAB 状态是否一致 |  |  |
| H6 | 第 3 批会话、草稿、发送和 outbox 盘点是否完整 |  |  |
| H7 | 上传入口、失败占位、VMK/QR 宿主边界是否准确 |  |  |
| H8 | 测试证据是否被正确标为单元、浏览器、Android 或生产级别 |  |  |

审核者不得修改业务代码。若发现问题，先在报告中列出最小修正建议，再由主工作流决定是否进入修复循环。所有新增文档和测试必须精确 pathspec 提交，避免带入工作区其他改动。

## 9. 明确未完成事项

- 第 3 批尚未开始业务组件抽取或发送链路改造
- V011 尚未正式交接
- 未完成 Android 真机对第 2/3 批所有矩阵的重新验收
- 未完成生产 Redis、生产账号和生产环境验收
- 未宣称上传纸夹入口、失败消息重试或所有宿主 bridge 已可用
- 工作区存在其他用户改动，审核和后续修复必须保持隔离
