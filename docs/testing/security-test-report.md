# 安全测试报告（P4 Test T17 / Issue #198）

> 日期：2026-12-21 · 基线：`main`（PR #357 `0d56e99`）+ PR #358（`sqlparse==0.6.1`）+ `feat/phase4-ci-security-e2e-20261221`。

## 1. 测试范围与执行方法

| 安全维度 | 工具/测试套件 | 结果 |
| --- | --- | --- |
| 运行时 Python 依赖 CVE | `pip-audit -r requirements.txt --strict`（`.github/workflows/security-scan.yml`） | 升级 `sqlparse 0.5.5 -> 0.6.1`（PR #358）后清除全部 10 条 Python 告警（6 high / 4 medium） |
| 运行时 Node/Mobile 依赖 | `npm --prefix mobile audit --omit=dev --audit-level=high` | **0 high/critical 漏洞** |
| Desktop/Electron 依赖 | JSON 过滤高危/严重漏洞并追溯 `via` 根依赖（仅排除构建期 `node-tar`） | **0 阻断性运行时漏洞**（`blocking: []`） |
| 静态秘密扫描 | `gitleaks 8.24.2`（SHA-256 校验安装，`.gitleaks.toml` 收窄白名单） | CI 门禁已接入（`--exit-code 1`） |
| 服务端密文边界审计 | `manage.py test chat.tests.test_ciphertext_boundary` | **19/19 通过** |
| 后端安全/可靠性审计回归 | `manage.py test chat.tests.test_backend_audit_fixes` | **14/14 通过**（合计 **33/33**） |
| 客户端 E2EE / CSP / 防篡改 | `npm run test:e2ee`（含 `m0_e2ee_security`、`authenticated_e2ee`、`e2ee_details`、`key_trust_decline`、`e2ee_vault_vectors`） | **457/457 通过** |
| 独立代码审核（两轮） | 独立只读审查子 Agent（覆盖 PR #357 全量 25 文件 + Step 3 全量 6 文件） | PR #357：**APPROVE**；Step 3 全部 P1/P2 已修复 |

## 2. 本轮发现与修复闭环

| 编号 | 级别 | 发现摘要 | 修复与验证 |
| --- | :---: | --- | --- |
| SEC-01 | High | `sqlparse==0.5.5` 存在 6 条 high / 4 条 medium Dependabot 告警 | PR #358 升级至 `sqlparse==0.6.1` |
| SEC-02 | High | 改密/停用用户后旧会话 E2EE 访问凭证未立即吊销 | `accounts/e2ee_access.py` 增加 `is_active` + `constant_time_compare` 校验，PR #357 合入 |
| SEC-03 | High | Nginx `/media/uploads/` 前缀规则保护收紧、`Host` 保留端口 | `deploy/nginx/ichat.conf` 改为 `location ^~ /media/uploads/` 与 `$http_host`，PR #357 合入 |
| SEC-04 | Medium | `ENFORCED` V3 账号在设置页终止会话缺少 `X-iChat-E2EE-Cap: v3` 请求头 | `sessions-shortcuts-page.js` 合并 `capabilityHeaders`，PR #357 合入 |
| SEC-05 | Medium | 生产态 CSP `connect-src` 应限定 `wss://` | `ichat_pro/csp_middleware.py` 已在 `DEBUG=False` 时限定 `wss://{host}`，PR #357 合入 |
| SEC-06 | Medium | `delete_account_view` 锁序不一致（潜在死锁）且未清理当前会话设备绑定 | 固定 `Conversation -> ConversationMember` 锁序、显式 `Case/When` 继承序、`end_device_session` 清理，PR #357 合入 |
| SEC-07 | Medium | `gitleaks` 初始配置无校验和且 `tests/` 白名单过宽 | 增加官方 SHA-256 校验并收窄 `.gitleaks.toml` |
| SEC-08 | Medium | `desktop` `npm audit` `--omit=dev` 跳过 Electron 本体且 JSON 解析 fail-open | 改为 fail-closed + 追溯 `via` 链路仅豁免构建期 `node-tar` |
| SEC-09 | Low | `desktop/package-lock.json` 与 `mobile/package-lock.json` 含构建期 `node-tar` 告警 | 仅存在于 `electron-builder` / `@capacitor/cli` 构建工具链，不打包进入运行时产物；待上游升级至 `tar@8.x` |

## 3. 明文边界与已知限制（如实披露）

- 端到端加密保护**私聊/群聊正文及加密附件内容**；服务器仍需读取路由元数据（收发账号、会话、时间、投递状态、文件体积）。
- 群公告（`GroupAnnouncement.content`）与举报说明（`ChatReport.details`）按设计为明文记录，不属于 E2EE 消息通道。
- `UserLLMConfig.api_key` 使用基于 `SECRET_KEY` 派生的 Fernet 服务端加密（迁移 `0027` 扩容为 `TextField`），AI 助手对话内容与近期上下文按产品提示发送到服务端及配置的上游模型。
- **结论**：运行时高危/严重安全漏洞清零，中低危项均有明确修复或处置结论。
