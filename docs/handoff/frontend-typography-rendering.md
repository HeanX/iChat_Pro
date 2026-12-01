# 前端字体清晰度与渲染防糊规范（所有前端 Agent 必读）

> 编写日期：2026-12-01（北京时间）
> 适用范围：全站所有 Web 前端与混合壳页面——主聊天工作区（`chat.css` / `templates/components/*`）、登录认证页（`auth.css` / `templates/base_auth.html`）、公共基础样式（`base.css`），以及独立开发的竖屏/移动端界面（`<= 767px`）的新增/重构代码。
> 现状边界说明：当前 `base.css`、`auth.css`、`chat.css` 已完成全局字体栈、非整数 `px`/`rem`、非原生字重及桌面端（`>= 768px`）不透明卡片 `backdrop-filter` 清理；为保持 `< 768px` 竖屏隔离，旧版 `< 768px` 顶栏/下拉毛玻璃及全屏暗底图片缩放滑块（`.image-preview-zoom-panel`）暂保持原样，由后续竖屏改造分支统一收口。
> 适用对象：任何修改 `static/css/*`、`templates/**/*.html` 或动态生成 DOM 样式的开发者与 AI Agent。

---

## 1. 为什么要定这条硬规范

在 Windows（100% / 125% DPI、Chromium / Electron DirectWrite 渲染引擎）下，中文界面极易因为几个常见的 CSS 写法出现“肉眼发糊、笔画粘连、边缘发虚”的问题。在主聊天工作区与搜索侧栏的实际排查中，我们通过 2× 逐像素对比 Telegram Web 确认了 6 类直接诱因，并已对 `base.css`、`auth.css`、`chat.css` 完成全局清理。

**后续所有 Agent 在新增样式、重构竖屏页面或调整组件时，必须严格遵守以下 6 条红线，禁止把发糊写法重新带回仓库。**

---

## 2. 六条前端渲染红线

### 红线 1：字体栈禁止包含 `Microsoft YaHei UI`，统一继承 `var(--font-family)`

- **正确写法**（已定义在 `static/css/base.css`）：
  ```css
  --font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
  ```
- **禁止写法**：
  - 禁止在字体栈中写入 `"Microsoft YaHei UI"`（尤其是排在 `"Microsoft YaHei"` 之前）。它是为窄空间 Win32 控件设计的横向压缩字体，在 Chromium DirectWrite 下中文笔画明显比标准 `"Microsoft YaHei"` 更挤、更虚。
  - 禁止在子组件里随意覆盖回裸 `system-ui` / `sans-serif` 绕开 `var(--font-family)`（等宽代码/指纹块除外）。

### 红线 2：字号一律使用整数 `px`（或折算为精确整数的 `rem`）

- **禁止写法**：
  - 禁止小数像素：`12.5px`、`13.5px`、`14.5px` 等。
  - 禁止折算为非整数像素的 `rem`：如 `0.68rem`（`10.88px`）、`0.72rem`（`11.52px`）、`0.78rem`（`12.48px`）、`0.82rem`（`13.12px`）、`0.84rem`（`13.44px`）、`0.95rem`（`15.20px`）、`1.05rem`（`16.80px`）。
- **推荐标准阶梯**：`12px`、`13px`、`14px`、`15px`、`16px`、`18px`、`20px`、`22px`（若必须用 `rem`，仅允许 `0.75rem`=12px、`0.875rem`=14px、`1rem`=16px、`1.125rem`=18px、`1.25rem`=20px）。

### 红线 3：字重只用原生档位（`400` / `600` / `700`），且 `<= 13px` 中文禁止加粗

- Windows 标准 `Microsoft YaHei` 只有 `300` / `400` / `700` 三个原生字重，**没有 `500` / `550` / `600` / `650` / `800`**：
  - 写 `500` / `550` / `650` 容易在不同缩放比例下触发不一致的字重回退或合成加粗，**全站禁止使用 `450` / `500` / `550` / `650` / `750` / `800`**（Tailwind 模板里也优先避免对中文字段滥用 `font-medium`）。
  - 写 `600` 会直接映射到 `700`（Bold）。在 **`<= 13px`** 的中文标签、Tab、分组标题、时间、小按钮上使用 `600` / `700` 会让汉字笔画糊成一团（典型反例：13px Bold 的「最近聊天」「全部聊天」「聊天」Tab）。
- **正确做法（对齐 Telegram Web）**：
  - `12px`–`13px` 中文文案（时间戳、副文案、分组标签、小按钮、状态提示）一律用 **`font-weight: 400`**。
  - 搜索 Tab（含选中态）、区块标题（如「最近聊天 / 全部聊天」「消息」）：使用 **`15px / font-weight: 400`**，通过浅蓝胶囊背景 + 主题蓝文字区分激活态，不靠加粗糊字。
  - 仅在 **`>= 14px`** 的主标题/用户名/主提交按钮上使用 `font-weight: 600`（超大标题或头像首字母可用 `700`）。

### 红线 4：禁止关闭 Windows ClearType 子像素抗锯齿

- **禁止**在 `html`、`body` 或文本容器上设置：
  - `-webkit-font-smoothing: antialiased;`
  - `-moz-osx-font-smoothing: grayscale;`
  - Tailwind 的 `antialiased` 类。
- 这些属性在非 Retina 的 Windows 屏幕上会强制关闭 ClearType 子像素渲染，使细笔画整体发灰、发糊。

### 红线 5：禁止在含文字的卡片/浮层上制造不必要的 GPU 模糊合成层

1. **禁止给不透明或高不透明度（`>= 0.9`）的文字卡片/菜单/工具栏挂 `backdrop-filter: blur(...)`**：
   - 如顶栏胶囊、下拉菜单（`#main-menu-dropdown`、`#contacts-fab-menu`、`.ai-endpoint-menu`）、站内搜索栏（`.chat-search-bar`）、格式工具栏、提示条、Toast、空白状态卡、独立页卡片，一律使用纯实色背景（`#ffffff` / `#17212b`）且不挂 `backdrop-filter`。
   - `backdrop-filter: blur(1–2px)` **仅允许**用于不含文字的纯背景遮罩层（如 `.modal-backdrop`、`.image-preview-scrim`）。
2. **禁止用 `left: 50%; transform: translateX(-50%)` 居中含文字的悬浮层**：
   - 当悬浮层宽度为奇数像素时，`translateX(-50%)` 会产生 `0.5px` 子像素偏移，导致整块卡片文字发虚。
   - **正确替代**：使用 `left: 0; right: 0; margin: 0 auto;` 或外层 Flex 居中（如 `.chat-search-overlay`、`.file-upload-progress-layer`、`.auth-toast-container` 已全部改用此法）。
3. **禁止在静止的桌面主栏容器上残留无用的 `transition: transform` 或 `will-change: transform`**：
   - 在 `@media (min-width: 768px)` 下，静态三栏容器（`#sidebar-container`、`#chat-window-container`、`.chat-area`）保持 `transition: none`，避免分数视口宽度下被提前提升为模糊合成层。

### 红线 6：缓存号、选择器优先级与视口隔离

1. **改完样式必须同步升级版本号**，避免浏览器/WebView 继续吃旧缓存导致“以为没修好”：
   - `templates/base.html`：`base.css?v=...`
   - `templates/base_auth.html`：`auth.css?v=...`
   - `templates/pages/chat.html`：`chat.css?v=2026YYYY-t19-<slug>` 与 `chat.js?v=2026YYYY-t19-<slug>` **必须完全一致**（受 `chat/tests/js/desktop_file_io.test.js` T19 契约测试强校验）。
2. **注意 `chat.css` 历史高优先级选择器**：
   - 修改聊天列表或搜索视图字体时，务必检查是否被 `.sidebar-telegram-list .telegram-chat-*`、`#sidebar-container > .sidebar-view` 或带 `!important` 的历史规则覆盖。
   - 横屏/桌面专属规则严格写在 `@media (min-width: 768px)` 内，不得污染竖屏 `<= 767px`。

---

## 3. 标准字号与字重参考表（对齐 Telegram Web）

| 区域 / 元素 | 推荐字号 | 推荐字重 | 备注 |
| --- | --- | --- | --- |
| 左侧会话列表：标题 / 预览 / 时间 | `15px` / `14px` / `12px` | `600` / `400` / `400` | 整数像素，高对比清晰 |
| 搜索栏输入 / 搜索 Tab（含激活态） | `15px` / `15px` | `400` / `400` | 激活态用浅蓝胶囊+蓝字，不加粗 |
| 搜索卡片分组标题 / 范围下拉 | `15px` | `400` | 对应 TG Web「消息 / 所有聊天」 |
| 搜索结果项：名称 / 副标题 / 时间 | `15px` / `14px` / `12px` | `600` / `400` / `400` | 头像 `46px` |
| 聊天顶栏：会话名 / 状态副标题 | `15px` / `13px` | `600` / `400` | 顶栏胶囊与消息列等宽对齐 |
| 聊天消息：正文 / 发送者名 / 时间戳 | `15px` / `14px` / `12px` | `400` / `600` / `400` | 正文默认 `var(--message-font-size, 15px)` |
| 底部输入框 | `15px` | `400` | 单层纯白胶囊，无灰底嵌套 |
| 菜单项 / 右键菜单 / 设置行标题 | `14px`–`15px` | `400` | 纯实色背景，无 `backdrop-filter` |
| 右侧详情栏：区块标题 / 动作按钮 / 成员名 | `14px` / `13px` / `15px` | `600` / `400` / `400` | 禁止 `12px/13px + 700/800` |
| 认证页：表单标签 / 输入框 / 主按钮 | `13px` / `14px` / `15px` | `400` / `400` / `600` | 统一整数 `px`，无小数 `rem` |

---

## 4. 提交前一键自检命令

改完任意 CSS 后，在仓库根目录执行下面命令即可快速扫描是否引入新的发糊写法：

```powershell
.\.venv\Scripts\python.exe -c "
import re, glob
for path in [p for p in sorted(glob.glob('static/css/*.css')) if not p.endswith('tailwind.css')]:
    lines = open(path, encoding='utf-8').read().splitlines()
    issues = []
    for i, line in enumerate(lines, 1):
        s = line.strip()
        if re.search(r'font-smoothing|YaHei UI', s, re.I): issues.append(f'L{i} font/smoothing: {s}')
        if re.search(r'font-size\s*:\s*\d+\.\d+px', s, re.I): issues.append(f'L{i} frac-px: {s}')
        m_rem = re.search(r'font-size\s*:\s*(\d+\.\d+)rem', s, re.I)
        if m_rem and abs(float(m_rem.group(1)) * 16 - round(float(m_rem.group(1)) * 16)) > 0.01:
            issues.append(f'L{i} frac-rem: {s}')
        if re.search(r'font-weight\s*:\s*(450|500|550|650|750|800)\b', s, re.I): issues.append(f'L{i} non-native-weight: {s}')
    print(path, 'OK' if not issues else f'{len(issues)} issue(s)')
    for item in issues: print('  ', item)
"
```

配合常规回归验证：
- `.\.venv\Scripts\python.exe manage.py check`
- `npm.cmd run test:e2ee`
- `Push-Location desktop; npm.cmd run test:layout; Pop-Location`
