'use strict'

// 内置模板（M2b / 计划 1.5）：教学模型 8 / 论文体裁 8 / 演示叙事 8 / 总结模板 10 / 研究设计 5 + 模块默认
// 结构对齐设计文档 §1.5：{id,module,kind,role,name,version,builtin,description,blueprint,styleTokens,promptFragment,rendererHints}

function mk(id, module, kind, role, name, description, blueprint, promptFragment, rendererHints) {
  return {
    id,
    module,
    kind,
    role: role || 'both',
    name,
    version: 1,
    builtin: true,
    description: description || '',
    blueprint: blueprint.map((b) => ({ key: b[0], title: b[1], promptHint: b[2] || '', required: b[3] !== false })),
    styleTokens: { palette: 'default', brandId: null },
    promptFragment: promptFragment || '',
    rendererHints: rendererHints || {},
  }
}

const COURSEWARE_TEMPLATES = [
  mk('courseware-boppps', 'courseware', 'teaching-model', 'teacher', 'BOPPPS 教学模式', '导入-目标-前测-参与式学习-后测-总结六段式', [
    ['bridge', '导入（Bridge-in）', '用问题/案例/现象引发兴趣'],
    ['objective', '学习目标（Objective）', '可测量的 Bloom 动词目标'],
    ['pre', '前测（Pre-assessment）', '诊断已有基础'],
    ['participatory', '参与式学习（Participatory Learning）', '核心活动与互动'],
    ['post', '后测（Post-assessment）', '检验目标达成'],
    ['summary', '总结（Summary）', '回顾与迁移'],
  ], '按 BOPPPS 六段组织每一页：导入→目标→前测→参与式学习→后测→总结，目标须使用可测量动词。'),
  mk('courseware-5e', 'courseware', 'teaching-model', 'teacher', '5E 探究教学模式', '吸引-探究-解释-迁移-评价', [
    ['engage', '吸引（Engage）', '真实情境与驱动问题'],
    ['explore', '探究（Explore）', '学生动手/讨论/观察'],
    ['explain', '解释（Explain）', '概念澄清与教师精讲'],
    ['elaborate', '迁移（Elaborate）', '新情境应用'],
    ['evaluate', '评价（Evaluate）', '形成性与总结性评价'],
  ], '按 5E 组织：吸引→探究→解释→迁移→评价，突出学生探究活动。'),
  mk('courseware-flipped', 'courseware', 'teaching-model', 'teacher', '翻转课堂', '课前自学任务 + 课内协作深化', [
    ['preview', '课前自学', '微课/阅读与自测任务'],
    ['check', '课前检测', '用短测确认掌握情况'],
    ['deepen', '课内深化', '重难点精讲与答疑'],
    ['collab', '协作任务', '小组讨论/项目'],
    ['reflect', '课后反思', '迁移作业与复盘'],
  ], '按翻转课堂设计：课前自学任务与检测、课内重难点精讲、协作任务、课后迁移。'),
  mk('courseware-pbl', 'courseware', 'teaching-model', 'teacher', '项目式学习（PBL）', '驱动问题 + 项目里程碑 + 成果展示', [
    ['driving', '驱动问题', '真实且开放的核心问题'],
    ['goals', '项目目标与量规', '成果标准与评价量规'],
    ['milestones', '里程碑任务', '分阶段任务与产出'],
    ['scaffold', '脚手架与资源', '工具、模板、提示'],
    ['showcase', '成果展示与评价', '展示、互评与反思'],
  ], '按 PBL 组织：驱动问题→目标与量规→里程碑→脚手架→成果展示。'),
  mk('courseware-case', 'courseware', 'teaching-model', 'teacher', '案例教学', '案例呈现-问题分析-理论归纳-迁移应用', [
    ['case', '案例呈现', '真实案例与背景材料'],
    ['analyze', '问题分析', '小组讨论与关键问题'],
    ['theory', '理论归纳', '提炼概念与原理'],
    ['apply', '迁移应用', '新案例/新问题应用'],
    ['reflect', '反思总结', '经验与误区'],
  ], '按案例教学法组织：案例→分析→理论→迁移→反思。'),
  mk('courseware-inquiry', 'courseware', 'teaching-model', 'teacher', '探究式教学', '提出问题-猜想-方案-证据-结论', [
    ['question', '提出问题', '可探究的问题'],
    ['hypothesis', '作出猜想', '假设与依据'],
    ['plan', '设计探究方案', '变量、步骤、安全'],
    ['evidence', '收集证据', '观察、数据、记录'],
    ['conclusion', '得出结论与交流', '结论、误差与改进'],
  ], '按探究式学习组织：问题→猜想→方案→证据→结论。'),
  mk('courseware-review', 'courseware', 'teaching-model', 'both', '复习课', '知识框架-易错点-典型题-变式训练', [
    ['framework', '知识框架', '结构化梳理与思维导图'],
    ['keypoints', '重难点回顾', '高频考点与易错点'],
    ['examples', '典型例题', '解题思路与规范步骤'],
    ['variants', '变式训练', '分层练习'],
    ['summary', '总结与自测', '当堂检测与作业'],
  ], '按复习课组织：框架→重难点→典型例题→变式训练→总结自测。'),
  mk('courseware-lab', 'courseware', 'teaching-model', 'teacher', '实验课', '实验目标-原理-器材-步骤-安全-数据-结论', [
    ['objective', '实验目标', '知识与技能目标'],
    ['principle', '实验原理', '核心公式/原理'],
    ['materials', '器材与安全', '器材清单与安全注意'],
    ['procedure', '实验步骤', '可操作步骤与记录表'],
    ['data', '数据处理', '记录、计算、误差分析'],
    ['conclusion', '结论与思考', '结论、讨论题'],
  ], '按实验课组织：目标→原理→器材与安全→步骤→数据处理→结论。'),
]

const PAPER_TEMPLATES = [
  mk('paper-course', 'paper', 'paper-genre', 'student', '课程论文', '课程论文结构与论证要求', [
    ['title', '题目与摘要', '研究问题、方法、结论'],
    ['intro', '引言', '背景、问题、意义'],
    ['lit', '文献综述', '已有研究与不足'],
    ['method', '研究设计/方法', '对象、材料、分析方法'],
    ['analysis', '分析与讨论', '论证与证据'],
    ['conclusion', '结论与参考文献', '结论、局限、规范引用'],
  ], '按课程论文体裁组织：摘要→引言→文献综述→研究设计→分析讨论→结论与参考文献。'),
  mk('paper-thesis', 'paper', 'paper-genre', 'student', '毕业论文', '学位论文完整章节结构', [
    ['abstract', '中英文摘要与关键词', '摘要 300-500 字'],
    ['intro', '绪论', '研究背景、问题、意义、方法'],
    ['lit', '文献综述', '理论基础与研究现状'],
    ['design', '研究设计', '对象、工具、数据、伦理'],
    ['results', '结果与分析', '数据呈现与解释'],
    ['discussion', '讨论与结论', '贡献、局限、建议'],
    ['refs', '参考文献与附录', 'GB/T 7714 规范'],
  ], '按学位论文结构组织：摘要→绪论→文献综述→研究设计→结果→讨论→参考文献。'),
  mk('paper-journal', 'paper', 'paper-genre', 'both', '期刊论文', 'IMRaD 结构 + 投稿要求', [
    ['title', '标题与摘要', '结构化摘要'],
    ['intro', '引言', '研究空白与贡献'],
    ['methods', '方法', '可复现细节'],
    ['results', '结果', '图表与统计'],
    ['discussion', '讨论', '机制、比较、局限'],
    ['refs', '参考文献与声明', '利益冲突、AI 使用声明'],
  ], '按 IMRaD 组织期刊论文：引言→方法→结果→讨论→参考文献与声明。'),
  mk('paper-conference', 'paper', 'paper-genre', 'both', '会议论文', '会议短文/长文结构', [
    ['abstract', '摘要', '问题-方法-结果'],
    ['intro', '引言', '动机与贡献列表'],
    ['related', '相关工作', '对比与定位'],
    ['approach', '方法', '模型/算法/系统'],
    ['eval', '实验评估', '基线、指标、消融'],
    ['conclusion', '结论与展望', '总结与未来工作'],
  ], '按会议论文结构组织：摘要→引言→相关工作→方法→实验→结论。'),
  mk('paper-proposal', 'paper', 'paper-genre', 'student', '开题报告', '选题依据-方案-计划-预期成果', [
    ['background', '选题背景与意义', '问题来源与价值'],
    ['status', '国内外研究现状', '文献综述与不足'],
    ['content', '研究内容与目标', '研究问题与假设'],
    ['method', '研究方法与技术路线', '方案与可行性'],
    ['plan', '进度安排', '里程碑与时间表'],
    ['expected', '预期成果与参考文献', '成果形式与文献'],
  ], '按开题报告结构组织：背景意义→研究现状→研究内容→方法路线→进度→预期成果。'),
  mk('paper-review', 'paper', 'paper-genre', 'both', '文献综述', '主题-检索-综合-空白-展望', [
    ['scope', '综述范围与检索策略', '数据库、关键词、纳入标准'],
    ['themes', '主题综合', '按主题归纳而非罗列'],
    ['debate', '争议与分歧', '并列不同观点'],
    ['gap', '研究空白', '证据不足处'],
    ['future', '未来方向', '可检验的建议'],
  ], '按文献综述结构组织：范围与检索→主题综合→争议→研究空白→未来方向。'),
  mk('paper-case', 'paper', 'paper-genre', 'both', '案例分析报告', '案例背景-问题诊断-方案-启示', [
    ['background', '案例背景', '对象与情境'],
    ['diagnosis', '问题诊断', '现象、数据、原因'],
    ['analysis', '理论分析', '框架与证据'],
    ['solution', '对策建议', '可执行方案'],
    ['implication', '结论与启示', '推广边界'],
  ], '按案例分析结构组织：背景→诊断→理论分析→对策→启示。'),
  mk('paper-lab', 'paper', 'paper-genre', 'student', '实验报告', '目的-原理-步骤-数据-结论', [
    ['purpose', '实验目的', '知识/技能目标'],
    ['principle', '实验原理', '公式与依据'],
    ['procedure', '实验步骤', '可复现步骤'],
    ['data', '数据记录与处理', '表格、计算、误差'],
    ['conclusion', '结论与讨论', '结论、误差分析、思考题'],
  ], '按实验报告结构组织：目的→原理→步骤→数据处理→结论讨论。'),
]

const SLIDES_TEMPLATES = [
  mk('slides-lecture', 'slides', 'narrative', 'teacher', '课堂讲授', '导入-概念-例证-练习-小结', [
    ['cover', '封面', '标题/课程/教师'],
    ['hook', '导入', '问题或情境'],
    ['concepts', '核心概念', '分点讲解'],
    ['examples', '例证与演示', '例题/案例/图表'],
    ['practice', '课堂练习', '互动提问'],
    ['summary', '小结与作业', '要点回顾'],
  ], '按课堂讲授叙事组织：封面→导入→核心概念→例证→练习→小结。'),
  mk('slides-defense', 'slides', 'narrative', 'student', '答辩汇报', '背景-方法-结果-创新-不足-展望', [
    ['cover', '封面', '题目/姓名/导师'],
    ['background', '研究背景与问题', '为什么做'],
    ['method', '方法与设计', '怎么做'],
    ['results', '主要结果', '数据与图表'],
    ['innovation', '创新点与贡献', '亮点'],
    ['limitation', '不足与展望', '诚实说明局限'],
    ['thanks', '致谢与问答', 'Q&A'],
  ], '按答辩汇报叙事组织：背景→方法→结果→创新→不足→致谢。'),
  mk('slides-proposal', 'slides', 'narrative', 'student', '开题汇报', '选题-现状-内容-方法-计划-预期', [
    ['cover', '封面', '题目/汇报人'],
    ['why', '选题依据', '背景与意义'],
    ['status', '研究现状', '文献与空白'],
    ['plan', '研究内容与方法', '问题、假设、路线'],
    ['schedule', '进度安排', '时间表'],
    ['expected', '预期成果', '成果与风险'],
  ], '按开题汇报叙事组织：选题依据→现状→内容方法→进度→预期成果。'),
  mk('slides-conclusion', 'slides', 'narrative', 'both', '结题汇报', '任务-完成情况-成果-经费/问题-下一步', [
    ['cover', '封面', '项目名称'],
    ['tasks', '任务与目标', '原定目标'],
    ['done', '完成情况', '对照目标的完成度'],
    ['outputs', '成果与影响', '论文/专利/应用'],
    ['issues', '问题与反思', '未完成原因'],
    ['next', '下一步计划', '后续工作'],
  ], '按结题汇报叙事组织：任务→完成情况→成果→问题→下一步。'),
  mk('slides-bookreport', 'slides', 'narrative', 'student', '读书报告', '书目-主旨-结构-亮点-评价', [
    ['cover', '封面', '书名/作者/汇报人'],
    ['intro', '书目信息与主旨', '作者与核心观点'],
    ['structure', '内容结构', '章节脉络'],
    ['highlights', '精彩片段与观点', '引用与解读'],
    ['critique', '评价与启示', '优点、局限、启发'],
  ], '按读书报告叙事组织：书目主旨→结构→亮点→评价启示。'),
  mk('slides-research', 'slides', 'narrative', 'both', '研究报告', '背景-方法-发现-讨论-建议', [
    ['cover', '封面', '报告标题'],
    ['background', '背景与问题', '研究缘起'],
    ['method', '数据与方法', '样本与分析'],
    ['findings', '主要发现', '图表与证据'],
    ['discussion', '讨论与建议', '解释与对策'],
  ], '按研究报告叙事组织：背景→方法→发现→讨论建议。'),
  mk('slides-project', 'slides', 'narrative', 'both', '项目汇报', '目标-进展-问题-计划-资源', [
    ['cover', '封面', '项目名称/周期'],
    ['goals', '目标与范围', '里程碑'],
    ['progress', '当前进展', '完成度与数据'],
    ['risks', '问题与风险', '阻塞与应对'],
    ['next', '下一步计划与资源需求', '所需支持'],
  ], '按项目汇报叙事组织：目标→进展→问题风险→下一步。'),
  mk('slides-pitch', 'slides', 'narrative', 'both', '路演', '痛点-方案-产品-市场-商业模式-团队-融资', [
    ['cover', '封面', '一句话定位'],
    ['pain', '痛点与机会', '用户问题'],
    ['solution', '解决方案', '产品与差异'],
    ['market', '市场与竞争', '规模与壁垒'],
    ['model', '商业模式', '收入与增长'],
    ['team', '团队与融资计划', '团队与资金用途'],
  ], '按路演叙事组织：痛点→方案→市场→商业模式→团队与计划。'),
]

const SUMMARY_TEMPLATES = [
  mk('summary-onepage', 'summary', 'summary', 'student', '一页纸复习卡', '主旨/框架/概念/强调/易错', [
    ['main', '核心主旨', '3-5 句话概括'],
    ['framework', '知识框架', '结构大纲'],
    ['concepts', '关键概念', '定义+例子'],
    ['emphasis', '重点强调', '老师反复强调'],
    ['pitfalls', '易错点', '常见误区'],
  ], '按一页纸复习卡组织：主旨→框架→关键概念→重点强调→易错点。'),
  mk('summary-cornell', 'summary', 'summary', 'student', '康奈尔笔记', '线索-笔记-总结', [
    ['cues', '线索问题', '左栏关键词/问题'],
    ['notes', '课堂笔记', '右栏要点'],
    ['summary', '课后总结', '底部 3-5 句'],
  ], '按康奈尔笔记法组织：线索问题→课堂笔记→课后总结。'),
  mk('summary-feynman', 'summary', 'summary', 'student', '费曼卡', '概念-白话解释-类比-漏洞', [
    ['concept', '概念', '要理解的概念'],
    ['plain', '白话解释', '讲给外行听'],
    ['analogy', '类比', '生活化类比'],
    ['gaps', '回看漏洞', '卡壳处与补漏'],
  ], '按费曼技巧组织：概念→白话解释→类比→漏洞回看。'),
  mk('summary-exam', 'summary', 'summary', 'student', '考前速记', '高频考点-公式-易错-口诀', [
    ['must', '必背考点', '高频'],
    ['formulas', '公式与结论', '可直接套用'],
    ['traps', '易错陷阱', '命题点'],
    ['mnemonics', '记忆口诀', '助记'],
  ], '按考前速记组织：必背考点→公式→易错陷阱→记忆口诀。'),
  mk('summary-chapter', 'summary', 'summary', 'both', '章节摘要', '按章节小节归纳', [
    ['overview', '本章概览', '章节目标'],
    ['sections', '小节摘要', '逐节要点'],
    ['takeaways', '本章小结', '关键结论'],
  ], '按章节摘要组织：概览→小节摘要→本章小结。'),
  mk('summary-glossary', 'summary', 'summary', 'both', '术语表', '术语-释义-示例', [
    ['terms', '术语清单', '术语、释义、示例'],
    ['confusions', '易混术语', '对比辨析'],
  ], '按术语表组织：术语-释义-示例，并单列易混术语对比。'),
  mk('summary-formula', 'summary', 'summary', 'student', '公式表', '公式-变量-适用条件', [
    ['formulas', '核心公式', '公式与变量含义'],
    ['conditions', '适用条件', '前提与边界'],
    ['examples', '典型用法', '例题'],
  ], '按公式表组织：公式与变量→适用条件→典型用法。'),
  mk('summary-timeline', 'summary', 'summary', 'both', '时间线', '按时间梳理事件/发展', [
    ['events', '时间线', '时间+事件+意义'],
    ['phases', '阶段划分', '阶段特征'],
  ], '按时间线组织：时间+事件+意义，并归纳阶段特征。'),
  mk('summary-compare', 'summary', 'summary', 'both', '对比表', '多维对比异同', [
    ['table', '对比表', '对象×维度'],
    ['conclusion', '对比结论', '相同点/不同点/适用场景'],
  ], '按对比表组织：对象×维度的表格 + 结论。'),
  mk('summary-people', 'summary', 'summary', 'both', '人物关系', '人物-观点-关系', [
    ['people', '人物清单', '人物与身份'],
    ['relations', '关系网络', '合作/对立/传承'],
    ['views', '核心观点', '每人一句话'],
  ], '按人物关系组织：人物清单→关系网络→核心观点。'),
]

const RESEARCH_TEMPLATES = [
  mk('research-pico', 'research', 'research-design', 'both', 'PICO 选题打磨', '人群-干预-对照-结局', [
    ['population', 'P 人群', '研究对象'],
    ['intervention', 'I 干预/暴露', '核心变量'],
    ['comparison', 'C 对照', '比较对象'],
    ['outcome', 'O 结局', '可测量指标'],
  ], '用 PICO 框架界定研究问题。'),
  mk('research-finer', 'research', 'research-design', 'both', 'FINER 可行性评估', '可行-有趣-新颖-伦理-相关', [
    ['feasible', 'F 可行性', '样本、资源、时间'],
    ['interesting', 'I 有趣', '读者/实践价值'],
    ['novel', 'N 新颖', '与已有研究差异'],
    ['ethical', 'E 伦理', '风险与知情同意'],
    ['relevant', 'R 相关', '政策/实践/理论意义'],
  ], '用 FINER 评估选题质量。'),
  mk('research-question', 'research', 'research-design', 'both', '研究问题与假设', '问题-假设-变量-操作性定义', [
    ['question', '研究问题', '清晰可回答'],
    ['hypothesis', '研究假设', '可检验'],
    ['variables', '变量与操作性定义', '自变量/因变量/控制变量'],
  ], '明确研究问题、假设与变量操作性定义。'),
  mk('research-scope', 'research', 'research-design', 'both', '范围界定', '纳入/排除/边界', [
    ['include', '纳入标准', '对象与文献'],
    ['exclude', '排除标准', '排除理由'],
    ['boundary', '研究边界', '不涉及的范围'],
  ], '界定研究范围与纳排标准。'),
  mk('research-method', 'research', 'research-design', 'both', '方法论与数据计划', '设计-数据-分析-伦理', [
    ['design', '研究设计', '类型与流程'],
    ['data', '数据计划', '来源、采集、质量'],
    ['analysis', '分析方法', '统计/质性方法'],
    ['ethics', '伦理声明', '知情同意与隐私'],
  ], '给出研究方法、数据计划、分析方法与伦理声明。'),
]

const DEFAULT_TEMPLATES = [
  mk('outline-default', 'outline', 'default', 'both', '知识导图（默认）', '主题-分支-要点', [
    ['root', '中心主题', '课程/章节主题'],
    ['branches', '主分支', '3-7 个主题'],
    ['leaves', '要点', '每支 2-5 个要点'],
  ], '按主题→主分支→要点的层级组织知识导图。'),
  mk('advice-default', 'advice', 'default', 'both', '学习建议（默认）', '诊断-易错-路线-自测', [
    ['diagnosis', '难度诊断', '整体难度与基础判断'],
    ['pitfalls', '易错点', '典型误区'],
    ['route', '复习路线', '分阶段安排'],
    ['quiz', '自测题', '多题型练习'],
  ], '按诊断→易错点→复习路线→自测题组织学习建议。'),
  mk('booknotes-default', 'booknotes', 'default', 'both', '读书笔记（默认）', '章节-要点-摘录-思考', [
    ['sections', '章节笔记', '按章节'],
    ['highlights', '重点摘录', '原文摘录'],
    ['reflection', '思考与行动', '个人思考'],
  ], '按章节笔记→重点摘录→思考行动组织读书笔记。'),
]

const BUILTIN_TEMPLATES = [
  ...COURSEWARE_TEMPLATES,
  ...PAPER_TEMPLATES,
  ...SLIDES_TEMPLATES,
  ...SUMMARY_TEMPLATES,
  ...RESEARCH_TEMPLATES,
  ...DEFAULT_TEMPLATES,
]

const DEFAULT_BY_MODULE = {
  outline: 'outline-default',
  summary: 'summary-onepage',
  advice: 'advice-default',
  courseware: 'courseware-boppps',
  slides: 'slides-lecture',
  research: 'research-method',
  paper: 'paper-course',
  booknotes: 'booknotes-default',
}

module.exports = {
  BUILTIN_TEMPLATES,
  DEFAULT_BY_MODULE,
  COURSEWARE_TEMPLATES,
  PAPER_TEMPLATES,
  SLIDES_TEMPLATES,
  SUMMARY_TEMPLATES,
  RESEARCH_TEMPLATES,
  DEFAULT_TEMPLATES,
}
