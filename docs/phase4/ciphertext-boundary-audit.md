# 服务端密文边界审计

2026-12-01 · Web 候选 · [P4 Test T07 / #188](https://github.com/HeanX/iChat_Pro/issues/188)

本轮从审计分支 `7aa0a50` 和移植提交 `99482c6` 接续回归用例。检查消息密文、按接收者包装的文件密钥、API 响应、日志和 Django 开发态媒体路由。测试使用本地 SQLite、独立 PostgreSQL 16.15、合成聊天数据和替身模型服务。

| 边界 | 本轮证据 |
| --- | --- |
| 数据库模型 | 核对声明字段名、消息密文列与每个接收者的密钥包装。群公告、举报和后台操作记录包含明文元数据，见威胁模型。 |
| API | 核对私聊密文历史、文件密钥持有者权限和选定的身份公钥接口。身份公钥上传验证 P-256 SPKI。新文件密钥写入验证 32 字节包装值。AI 配置应用接口对新输入加密保存。 |
| 日志 | 消息校验和模型服务的普通请求、流式请求都检查采集记录。模型传输异常保留状态码，应用视图记录异常类型。 |
| 媒体 | 开启 Django 调试时仅公开头像目录。关闭调试时由部署层处理公开头像，私有附件走带鉴权的文件接口。两种 Django URL 配置都有回归。 |

复跑命令

```powershell
.\.venv\Scripts\python.exe manage.py test chat.tests.test_ciphertext_boundary
```

当前回归模块包含 19 条用例。测试结果覆盖模型、应用接口、选定日志路径和 Django URL 配置。

包装值的格式检查覆盖新写入。客户端负责实际加密，历史记录通过原有读取路径处理。

## 本地验证记录

- 应用提交 `b480527` 在独立 PostgreSQL 16.15 上通过 537 条 Django 测试。迁移后的 7 张目标表共 106 列，与模型声明一致。核对了文件与持有者的联合唯一约束。
- Chromium 使用 Web Crypto 生成 P-256 密钥，导出 SPKI 公钥，并通过当前上传接口写入合成账号。
- 非作者对 `b84968d` 的复审发现应用日志及密钥写入校验缺口。本轮修复提交已通过本地验证，修订版本的非作者复审结论待补。

## 剩余验收

- 群公告和举报是独立于消息通道的明文记录。群公告编辑器已标明其存储方式。产品边界见 [E2EE 威胁模型](e2ee-threat-model.md)。
- 历史服务商密钥仍有兼容读取路径。历史数据检查需要在获授权的代表性环境中执行。
- 生产数据库、反向代理媒体配置和日志平台仍待核验。

## 2026-12-21 复核更新（PR #357 / `0d56e99`）

- 复跑 `manage.py test chat.tests.test_ciphertext_boundary`（**19/19 通过**）与新增 `chat.tests.test_backend_audit_fixes`（**14/14 通过**，合计 **33/33 通过**）。
- 加固项：`deploy/nginx/ichat.conf` 使用 `location ^~ /media/uploads/` 拦截整个上传前缀并保留 `$http_host`；`ichat_pro/csp_middleware.py` 在 `DEBUG=False` 时将 `connect-src` 限制为 `wss://{host}`；`accounts/e2ee_access.py` 在改密/停用/损坏会话时立即吊销；`chat/admin.py` 后台表单排除密文/nonce/auth_tag/signature/sender_copy 字段。
- 明确边界：群公告正文（`GroupAnnouncement.content`）与举报正文（`ChatReport.details`）按产品设计为明文元数据，不属于端到端加密消息通道；`UserLLMConfig.api_key` 为基于 `SECRET_KEY` 派生 Fernet 的服务端加密（迁移 `0027` 扩容为 `TextField`）。
- 注：仓库已于 2026-12-14 调整评审规则，非作者成员评审为可选项；本次审计修复仍已通过独立只读子 Agent 复审并给出 **APPROVE**。
