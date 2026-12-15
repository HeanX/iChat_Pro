# -*- coding: utf-8 -*-
"""Generate 缺陷跟踪清单.docx from the curated defect data (course submission material)."""
import os
from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "缺陷跟踪清单.docx")

EA_BODY = "宋体"
EA_HEAD = "黑体"
ASCII_BODY = "Times New Roman"


def set_run(run, size=10.5, bold=False, ea=EA_BODY, ascii_f=ASCII_BODY, color=None):
    run.font.name = ascii_f
    run.font.size = Pt(size)
    run.font.bold = bold
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), ea)
    if color is not None:
        run.font.color.rgb = color


def style_heading(doc, name, size, ea=EA_HEAD):
    st = doc.styles[name]
    st.font.name = ASCII_BODY
    st.font.size = Pt(size)
    st.font.bold = True
    st.font.color.rgb = RGBColor(0, 0, 0)
    rpr = st.element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), ea)


def para(doc, text, size=10.5, bold=False, align=None, ea=EA_BODY, space_after=6, first_indent=None):
    p = doc.add_paragraph()
    r = p.add_run(text)
    set_run(r, size=size, bold=bold, ea=ea)
    if align is not None:
        p.alignment = align
    p.paragraph_format.space_after = Pt(space_after)
    if first_indent is not None:
        p.paragraph_format.first_line_indent = Pt(first_indent)
    return p


def fill_table(doc, rows, widths=None, header=True, size=9.5):
    t = doc.add_table(rows=len(rows), cols=len(rows[0]))
    t.style = "Table Grid"
    for i, row in enumerate(rows):
        properties = t.rows[i]._tr.get_or_add_trPr()
        properties.append(OxmlElement("w:cantSplit"))
        if header and i == 0:
            properties.append(OxmlElement("w:tblHeader"))
        for j, text in enumerate(row):
            cell = t.cell(i, j)
            cell.text = ""
            p = cell.paragraphs[0]
            r = p.add_run(str(text))
            set_run(r, size=size, bold=(header and i == 0))
            if widths:
                cell.width = Cm(widths[j])
    if widths:
        for j, w in enumerate(widths):
            for row in t.rows:
                row.cells[j].width = Cm(w)
    return t


doc = Document()

# Page setup: A4
sec = doc.sections[0]
sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
sec.top_margin = sec.bottom_margin = Cm(2.4)
sec.left_margin = sec.right_margin = Cm(2.6)

# Normal style
st = doc.styles["Normal"]
st.font.name = ASCII_BODY
st.font.size = Pt(10.5)
rpr = st.element.get_or_add_rPr()
rfonts = rpr.find(qn("w:rFonts"))
if rfonts is None:
    rfonts = rpr.makeelement(qn("w:rFonts"), {})
    rpr.append(rfonts)
rfonts.set(qn("w:eastAsia"), EA_BODY)
style_heading(doc, "Heading 1", 15)
style_heading(doc, "Heading 2", 12.5)
style_heading(doc, "Heading 3", 11)

# ---------- Title ----------
tp = doc.add_paragraph()
tp.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = tp.add_run("iChat Pro 项目缺陷跟踪清单")
set_run(r, size=18, bold=True, ea=EA_HEAD)
sub = doc.add_paragraph()
sub.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = sub.add_run("（课程上交材料 · 小组项目跟踪）")
set_run(r, size=11, ea=EA_HEAD)
sub.paragraph_format.space_after = Pt(12)

para(doc, "编制日期：2026-10-29；数据核对基线：f2f60ec（当时生产基线）。2026-12-15 更新 #145 复验结果。", size=10)
para(doc, "依据《软件需求规格说明书》NEW-TST-024（缺陷记录环境、步骤、预期、实际、严重程度、证据和状态）与 NEW-TST-025（修复后复跑原失败用例和相关模块自动化测试）编制。", size=10)
para(doc, "来源材料：《项目中期完成情况报告》第五节、《第四次实验-单元测试与代码评审报告》§4.5、《AI 实践记录》第 9 节、GitHub Issues #142/#145/#147 及对应 PR 证据。", size=10, space_after=12)

# ---------- 1. 工具与流程 ----------
doc.add_heading("一、缺陷管理工具与流程", level=1)
para(doc, "项目使用 GitHub Issues 作为缺陷与任务跟踪工具（与课程允许的 Jira、PingCode 等同类），配合 GitHub Pull Request、CI（GitHub Actions 四个 job）形成“发现 → 登记 → 修复 → 回归 → 关闭”的闭环：")
for line in [
    "1. 登记：缺陷在 GitHub Issue 中记录现象、复现步骤、影响面与优先级（如 #142、#145、#147）；",
    "2. 修复：使用 fix/ 前缀分支，提交信息含 fix 类型与 Issue 编号，PR 写明改动边界与测试结果；",
    "3. 回归：每个缺陷必须附带可复现的回归用例，接入 CI 后防止复发；",
    "4. 关闭：修复合并部署后，以真实环境复验证据（截图、测试输出、用户确认评论）关闭 Issue；",
    "5. 纪律：禁止删除或跳过失败测试来“修复”流水线；禁止伪造测试记录与验收截图。",
]:
    para(doc, line, space_after=3)

# ---------- 2. 汇总表 ----------
doc.add_heading("二、缺陷汇总表", level=1)
fill_table(
    doc,
    [
        ["编号", "缺陷标题", "模块", "严重程度", "状态", "关联 Issue / PR"],
        ["BUG-001", "晚 ACK 错行：按新数组下标改旧 DOM，替换无关行", "Web/桌面端消息时间线", "高", "已关闭", "#147 / PR #304"],
        ["BUG-002", "显式指定公钥版本被最新缓存版本替代", "E2EE 公钥缓存", "高（加密边界）", "已关闭", "#147 / PR #304"],
        ["BUG-003", "卸载登记仅按目录前缀匹配，可能误删相似安装", "Windows 桌面安装卸载（NSIS）", "高（涉及用户数据）", "已关闭", "#142 / PR #314"],
        ["BUG-004", "通知设置未就绪时泄露消息预览；未知会话未查静音", "系统通知（T18）", "中（隐私）", "已关闭", "#145 / PR #326"],
        ["BUG-005", "通知预览开关引起侧栏滚动约 695px，样式泄漏", "前端设置中心/侧栏布局", "中", "已关闭", "#145 / PR #328"],
        ["BUG-006", "头像测试向仓库 media/avatars/ 写入真实文件（测试自身缺陷）", "后端测试套件", "中", "已关闭", "第四次实验修复"],
    ],
    widths=[2.0, 5.4, 3.0, 2.2, 2.6, 2.4],
)
doc.add_paragraph()
para(doc, "严重度分布：高 3 项、中 3 项；6 项均已修复并完成回归。", size=10)

# ---------- 3. 缺陷明细 ----------
doc.add_heading("三、缺陷明细", level=1)

defects = [
    ("BUG-001 晚 ACK 错行（严重度：高）", [
        ("发现日期", "2026-10-03（T33/T20 多轮代码评审 + AI 辅助分析，Issue #147）"),
        ("所属模块", "Web 与桌面端消息时间线渲染（static/js/chat.js ACK 处理）"),
        ("测试环境", "真实 Windows 桌面客户端 + 第二浏览器；延迟发送与断网恢复场景"),
        ("复现步骤", "1. 桌面端断网后发送消息（消息延迟发出）；2. 第二浏览器补取插入两条新消息；3. 桌面端恢复网络后延迟约 3 秒重发并收到 ACK。基线复现：数组 ID [43,44,45] 而 DOM 为 [45,44,45]"),
        ("预期结果", "ACK 后按消息身份定位原临时行，数组与 DOM 顺序一致，不替换无关行"),
        ("实际结果", "补取插入后按新数组下标去改旧 DOM 顺序，替换掉一条无关的行，消息显示错乱、丢行"),
        ("修复方案", "PR #304：ACK 处理改为定位并重标原临时行，用服务端时间更新数组，移动完整行后再按新旧两个位置重建分组；找不到行或后继行时整体重渲染"),
        ("回归验证", "message_accepted.test.js 12 条（尾部/前部/中部、时间戳并列、重复 ACK、选中身份、缺失行/旧行/系统行、AI 容器隔离）；真实双客户端断网 9.241 秒恢复，数组与 DOM 均为 [46,47,48,49]，刷新无重复"),
        ("状态", "已关闭（用户生产复验闭环，见 Issue #147 评论）"),
    ]),
    ("BUG-002 公钥版本被最新缓存版本替代（严重度：高，加密边界）", [
        ("发现日期", "2026-10-03（密钥轮换后既有加密测试暴露回归，随 #147 一并分析）"),
        ("所属模块", "E2EE 公钥缓存（public_key_cache）"),
        ("测试环境", "前端 E2EE 自动化测试（私聊与群聊两个模块）"),
        ("复现步骤", "密钥轮换后，发送方在请求中显式指定旧公钥版本加密"),
        ("预期结果", "显式指定的公钥版本必须精确命中缓存版本，不得被最新缓存版本替代"),
        ("实际结果", "显式指定的版本被最新缓存版本替代，导致加密边界错误"),
        ("修复方案", "PR #304：显式版本必须精确命中缓存；无版本号的离线发送保留最新密钥回退"),
        ("回归验证", "public_key_cache.test.js 2 条，覆盖私聊与群聊两个模块，接入 CI"),
        ("状态", "已关闭"),
    ]),
    ("BUG-003 卸载登记前缀匹配误删（严重度：高，涉及用户数据）", [
        ("发现日期", "2026-10-04（Issue #142 卸载登记归属与默认数据保留分析）"),
        ("所属模块", "Windows 桌面安装/卸载（Electron + NSIS）"),
        ("测试环境", "Windows 真实安装/卸载流程 + 24 项真实 NSIS 宏隔离断言"),
        ("复现步骤", "1. 在两个路径相似的目录先后安装；2. 卸载其中一次安装；3. 观察另一目录的卸载登记与用户数据目录归属。原实现仅按安装目录前缀匹配登记"),
        ("预期结果", "卸载仅精确匹配本次安装的登记，按 UninstallString 位置限定清理范围，不误删路径相似的另一次安装"),
        ("实际结果", "前缀匹配可能误删相似路径的另一次安装；全机卸载可能选错用户数据目录"),
        ("修复方案", "PR #314：改为引号感知的精确匹配，按 UninstallString 位置限定清理范围；默认按钮改为“否”（保留数据），显式提示后才删除"),
        ("回归验证", "24 项真实 NSIS 宏隔离断言（路径/参数边界、独立登记、是/否/静默分支和安装模式）；用户完成“选否保留数据”与“选是删除数据”两项实测后关闭 #142"),
        ("状态", "已关闭"),
    ]),
    ("BUG-004 通知设置未就绪时泄露预览（严重度：中，隐私）", [
        ("发现日期", "2026-10-05（Issue #145 系统通知隐私/设置评审复核）"),
        ("所属模块", "系统通知（P4 T18，Windows/Web）"),
        ("测试环境", "Windows 安装版客户端 + 通知三套自动化回归（接入 CI）"),
        ("复现步骤", "1. 启动客户端，在通知设置未完成初始化时接收消息；2. 接收来自未知（元数据未加载）会话的消息"),
        ("预期结果", "通知设置未就绪时默认不显示消息预览；未知会话先读取元数据判断静音再通知"),
        ("实际结果", "设置未就绪时可泄露消息预览；未知会话未查明静音即弹出通知"),
        ("修复方案", "PR #326：通知门控改为“设置未就绪即关闭”；未知会话先读元数据查静音"),
        ("回归验证", "通知三套回归接入 CI；安装版通知四项获用户确认。12 月 15 日在已登录的 NSIS 解包程序中切换私聊和群聊预览，四次请求均返回 200，返回聊天后侧栏滚动为 0，顶部控件对齐。详见 docs/testing/stage-20261215.md"),
        ("状态", "已关闭（2026-12-15）"),
    ]),
    ("BUG-005 通知预览开关布局回归（严重度：中）", [
        ("发现日期", "2026-10-05（T18 评审复核 + 真实 Chromium 布局测试）"),
        ("所属模块", "前端设置中心/侧栏布局"),
        ("测试环境", "Chromium 布局回归套件（3 种窗口尺寸 × 2 种主题，36 项）"),
        ("复现步骤", "打开设置中心，切换“通知预览”开关并内嵌设置面板"),
        ("预期结果", "侧栏与聊天顶部布局不受设置面板样式影响"),
        ("实际结果", "内嵌设置开关引起侧栏滚动约 695px、挤压搜索头部；内嵌设置样式泄漏到聊天区（功能正确但布局被破坏）"),
        ("修复方案", "PR #328：重新约束侧栏 flex 尺寸与聊天顶部定位；合并为 c23127f 并部署生产（health/live、health/ready、login 均 200）"),
        ("回归验证", "同一套 36 项布局用例在修复前基线失败、修复后通过；2026-10-07 生产复跑 36/36"),
        ("状态", "已关闭"),
    ]),
    ("BUG-006 头像测试污染仓库目录（严重度：中，测试自身缺陷）", [
        ("发现日期", "2026-10-12/13（第四次实验复核测试套件时发现）"),
        ("所属模块", "后端测试套件（accounts 头像上传测试）"),
        ("测试环境", "本地 Windows 开发环境 + CI；完整套件 404 条"),
        ("复现步骤", "运行完整测试套件后检查仓库 media/avatars/ 目录"),
        ("预期结果", "测试不向仓库工作区写入任何真实文件"),
        ("实际结果", "头像测试向仓库 media/avatars/ 写入真实文件，累计 82 个可证明的测试产物；测试“全绿”但每次运行都在污染工作区"),
        ("修复方案", "测试类级临时 MEDIA_ROOT 隔离 + 类清理删除，并清理已累积的 82 个产物"),
        ("回归验证", "跑完整套件前后仓库 media/ 均为 6 个文件，临时目录无残留"),
        ("状态", "已关闭"),
    ]),
]

for title, fields in defects:
    doc.add_heading(title, level=2)
    fill_table(doc, [[k, v] for k, v in fields], widths=[2.6, 13.0], header=False)

# ---------- 4. 风险整改 ----------
doc.add_heading("四、风险整改记录（R-01–R-07，已全部闭环）", level=1)
para(doc, "项目初期通过静态代码取证确认 7 项风险，全部进入整改并闭环，登记于《项目中期完成情况报告》§5.1：")
fill_table(
    doc,
    [
        ["编号", "问题", "严重程度", "处置结果", "状态"],
        ["R-01", "私聊幂等命中先于会话/权限校验", "高", "权限先于幂等，跨会话 ID 返回 409", "已闭环"],
        ["R-02", "群聊幂等查询在成员版本校验之后", "高", "合法重放先于当前成员版本处理", "已闭环"],
        ["R-03", "HTTP 与 WS 私聊序列化路径漂移", "高", "两条路径共用 chat/services/messaging.py 服务与 viewer 投影", "已闭环"],
        ["R-04", "幂等重放仍重复广播、无 created 区分", "高", "created/replayed 区分，重放零副作用", "已闭环"],
        ["R-05", "在线状态依赖非标准接口、异常被吞", "中", "改用缓存连接计数", "已闭环"],
        ["R-06", "API 认证失效返回 HTML 重定向", "中", "改为 401 JSON / WS 4401 关闭码", "已闭环"],
        ["R-07", "生产配置缺口（代理信任/CSRF/静态收集/URL 静默回退）", "中", "非法 DATABASE_URL 启动失败，补代理与静态配置", "已闭环"],
    ],
    widths=[1.6, 5.2, 1.8, 6.4, 1.6],
)

# ---------- 5. 统计与结论 ----------
doc.add_heading("五、统计与结论", level=1)
fill_table(
    doc,
    [
        ["指标", "数值"],
        ["已登记缺陷", "6 项（产品 5、测试 1）"],
        ["已修复并回归", "6 项"],
        ["完全闭环", "6 项"],
        ["修复验证中（遗留最终复验）", "0 项"],
        ["风险整改（R 系列）", "7 项，全部闭环"],
        ["测试自身缺陷", "1 项（BUG-006），已修复并清理污染"],
    ],
    widths=[7.0, 8.6],
)
doc.add_paragraph()
para(doc, "结论：6 项缺陷均已有修复与回归记录，全部闭环。各项证据见下表。", size=10)

# ---------- 6. 证据索引 ----------
doc.add_heading("六、证据索引", level=1)
fill_table(
    doc,
    [
        ["证据", "位置"],
        ["缺陷 1/2 分析与修复过程", "《AI 实践记录》第 9 节（2026-10-03 行）；GitHub Issue #147；PR #304"],
        ["晚 ACK 真实环境验证", "《Phase4》T20 验证记录（docs/phase4/t20-late-ack-validation.md）：12 条 ACK/DOM 回归 + 2 条缓存回归 + 9.241s 恢复记录"],
        ["卸载缺陷修复与验证", "GitHub Issue #142；PR #314；24 项 NSIS 隔离断言"],
        ["通知与布局缺陷修复", "GitHub Issue #145；PR #326、PR #328；Chromium 布局套件 36 项"],
        ["测试污染缺陷", "《第四次实验-单元测试与代码评审报告》§4.6 与结论第 4 条"],
        ["缺陷汇总原始出处", "《项目中期完成情况报告》第五节“发现的 Bug 与修复”"],
        ["风险整改原始出处", "《项目中期完成情况报告》§5.1（R-01–R-07）"],
        ["缺陷管理与回归流程约定", "《代码规范、版本管理与测试工具说明》§3.4；《GitHub 协作开发指南》"],
        ["回归测试要求字段定义", "《软件需求规格说明书》NEW-TST-025、NEW-TST-024"],
    ],
    widths=[5.0, 10.6],
)
doc.add_paragraph()
para(doc, "备注：P3 T01 回归报告（2026-06-16）中确认的“拉取代码后需手动执行 python manage.py migrate”属于开发环境标准操作流程，非代码缺陷，不列入本清单。", size=9.5)

doc.save(OUT)
print("saved:", os.path.abspath(OUT))
