# C01 R1 联合验收记录

日期 2026-12-19。范围为 R1-A、R1-B、R1-C、R1-D、R1-E、R1-F、R1-G。未进行 V011 交接，也未改变桌面横屏、移动竖屏布局或 Liquid Glass 风格。

## 结果

| 验收面 | 证据 | 结果 |
|---|---|---|
| 头像授权、撤权、历史查看者 | `manage.py test accounts.test_avatar_policy chat.tests.test_avatar_visibility` | 22/22 通过 |
| 资料写入契约与账号归属 | `accounts.test_avatar_policy`、`chat.tests.test_avatar_visibility`、`chat.tests.test_group_commands`、`chat.tests.test_privacy_policy_enforcement`、`accounts.test_profile_commands` | 命令实际运行 90 项，90/90 通过，1 项 PostgreSQL 专项按原规则跳过 |
| 群草稿与本人表单保护 | `group_draft_protection.test.js` | 3/3 通过 |
| 前端跨端回归 | `npm run test:e2ee` | 455/455 通过 |
| 桌面与触控头像撤权流程 | `scripts/check_peer_avatars.py --check` | WebSocket 授权、延迟读取、撤权、重新授权、旧渲染清理和重连通过 |
| 桌面与触控资料/群头像流程 | `scripts/check_profile_avatar.py --check` | owner/group 组合、迟到响应、草稿恢复、建群状态和独立页面流程通过 |

本轮命令尾部输出、退出码和运行口径保存在 [R1 证据摘要](joint-acceptance-evidence-20261219.txt)。脚本使用隔离 demo_stage、本地临时数据库和 Chromium，证据属于本轮主环境实测，不代表生产或 Android 真机。

## 已确认的实现边界

- 历史授权查看者以短期 audience 记录参与失效通知，关系删除或隐私收紧后不依赖当前联系人图重新计算。
- audience 记录使用缓存短锁串行化读改写。锁获取、读取、写入异常和显式 `cache.set(False)` 均 fail closed，授权头像接口不会继续返回文件 URL。
- `/api/profile/peers/<id>/avatar/` 与其他头像展示路径统一经过受权读取函数。
- 个人头像和群头像使用独立失效代次，迟到事件按主体和代次丢弃。
- 资料、建群和群草稿的写入仍由原有受保护流程承载。C01 没有接管 V011 菜单头像写入。

## 未覆盖边界

- 没有连接生产 Redis、生产账号或真实外部消息服务。
- 未把一次本地 Chromium 触控模拟提升为 Android 真机验收。Windows 安装包和 Android 真机证据仍按第 0 批单列。
- 未覆盖自定义缓存后端静默超时超过 2 秒锁 TTL 的极端故障，也未宣称生产部署完成。
- `V011`、V012、V013 和标题试点保持未交接，后续需要单独审批、基线和回退演练。

## Git 记录

- `b8d5f8c` 修复历史 audience 撤权、缓存并发、fail-closed 和直接 peer API 绕过。
- `ee6c6dc` 更新历史 peer 撤权测试预期，覆盖已授权后关系删除的查看者。

结论是 R1-A 到 R1-G 的本地联合验收达到进入 V011 评审前置条件。该结论不等于 V011 已交接，也不等于生产发布批准。
