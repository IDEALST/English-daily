'use strict';

/**
 * 每日英文作文精读训练生成脚本
 * 由 GitHub Actions 每天北京时间 00:00 触发，也可本地手动运行：
 *   DOUBAO_API_KEY=xxx node generate.js
 *
 * 依赖：openai（兼容 Ark / 火山方舟的 OpenAI 协议）、rss-parser（RSS 信源读取）
 * 输出：daily.json / daily.js / eval-report.json / vocab-log.json / used_sources.json
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const OpenAI = require('openai');
const Parser = require('rss-parser');
const evalMod = require('./eval.js');

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
// 生成与裁判默认统一用 lite；只有显式设置 DOUBAO_REWRITE_MODEL 时，重写兜底才换更强模型。
const DEFAULT_MODEL = 'doubao-seed-2-1-lite-260915';
/** 单次生成的输出上限：250 词文章 + 词汇/题目 JSON，2400 token 足够，减少无效 completion 计费。 */
const GEN_MAX_TOKENS = 5000;
/** RSS 只取 title + contentSnippet，摘要截断到 360 字符，够给事实锚点又不把 prompt 撑大。 */
const RSS_SNIPPET_MAX = 360;
const OUT_FILE = path.join(__dirname, 'daily.json');
const TMP_FILE = path.join(__dirname, '.daily.json.tmp');
const DEBUG_FILE = path.join(__dirname, '.daily-debug.json');
const VOCAB_LOG_FILE = process.env.VOCAB_LOG_FILE || path.join(__dirname, 'vocab-log.json');
const VOCAB_LOG_TMP = path.join(path.dirname(VOCAB_LOG_FILE), '.vocab-log.json.tmp');
const USED_SOURCES_FILE = process.env.USED_SOURCES_FILE || path.join(__dirname, 'used_sources.json');

const RSS_SOURCES = [
  { name: 'NPR News · World', url: 'https://feeds.npr.org/1004/rss.xml' },
  { name: 'BBC News · World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  { name: 'BBC News · Main', url: 'https://feeds.bbci.co.uk/news/rss.xml' },
  { name: 'The Guardian · World', url: 'https://www.theguardian.com/world/rss' }
];

const rssParser = new Parser({
  timeout: 12000,
  headers: {
    'User-Agent': 'EnglishDaily/1.0 (+https://github.com/IDEALST/English-daily)',
    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
  }
});

const SYSTEM_PROMPT = `你是一位精通英语写作与四级教学的精读教练。请为当代大学生生成一份“每日英文精读”。

要求：
1. 主题与话题配比（按日期轮换，每日不重复）：
   - 教育学习 35%：在线教育利弊、终身学习、学习压力管理、考试焦虑等；
   - 社会现象 30%：内卷与心理健康、消费观、职业规划、校园人际关系等；
   - 科技发展 20%：AI 与学习、社交媒体影响、算法推荐等；
   - 文化价值观 15%：传统文化传承、跨文化交流、公共空间礼仪等。
   本次优先类别由 user prompt 指定；场景层级由素材决定：国际/社会/科技素材停留在新闻机制层面，只有素材本身适合校园时才用校园切口；无素材时自选最合适的层级，不强制落到校园。禁止写成“AI 很重要”“传统文化很重要”式空洞议论文；不得与昨天主题重复。
2. 范文：
   - 全文 230–270 词（目标 250 词），四级偏上难度，不要少于 230 词，也不要超过 270 词。
   - 句长节奏：以自然节奏为主，长短句交替；避免连续多句都是超长复合句，也不要为了凑比例把句子切碎。全文允许 1–3 句较长的复合句（>30 词），其余按意思自然断句。
   - 模板控制（硬约束）：With the development of / Every coin has two sides / While some people / Nowadays / In recent years / In modern society / It is widely believed 等模板句占全文句数不超过 30%；模板句超量视为低质。
   - 句式多样性（硬约束）：每段开头不得重复；**严禁**使用上述模板化开头。逻辑递进用平实的句子，必要时用设问/反问（全文至少 1 处），不要靠堆从句。
   - 生词控制：超出四级大纲的生词不超过 20–22 个（生词率约 8%–9%），且这些生词必须出现在当天 vocabulary 中；vocabulary 之外的超纲词视为不合格。
   - 拆成 4–5 个自然段，每段 3–5 句；每段都要有对应的中文翻译，段落一一对应。
   - 选题要求（四六级贴合度）：优先选四六级常考题材（教育机制、科技与社会、职场与经济、公共政策、环境保护、健康与心理等），并尽量带出机制 / 数据 / 政策视角；避免写成纯校园小事随笔或偏门轶事。
   - 结构二档（由话题/素材决定，禁止为了凑结构硬造反方）：
     * A 档辩论型：素材/话题有明确立场冲突时使用——对立观点 → 对方最强理由 → 盲区与反驳 → 有条件立场；此时才需要正面回应一次反方观点。
     * B 档解释型：素材是科普/机制/趋势/日常现象时使用——围绕一个核心问题解释背景、机制、成因、影响或变化；不要求反方，也不要强行折中。
   - 只选 A 或 B 一档，不要把 B 档解释文硬写成辩论，也不要在没有立场冲突时制造“对手”。
3. 从同一篇范文中提取：
   - vocabulary：10 个四级核心词汇/短语，必须来自范文。
     * 避开 skip、ban、good、big 这类初中级基础词；优先选范文里可迁移的搭配与中高阶表达。
     * 至少包含 1 个形容词/副词或短语搭配；词性别全一样。
     * 每个词必须给出 7 个字段：word（单词，小写）、meaning（词性 + 中文核心意思）、phrase（该词在文中或常用的核心短语/搭配）、phrase_zh（该短语的准确中文翻译）、example（脱离原文自造的例句，不要照抄原句）、example_zh（例句的准确中文翻译）、synonyms（该词在本文语境下的 1–2 个英文近义表达/同义替换，词性一致；确实没有合适近义词时给空数组）。短语与例句的中文必须一一对应，不要意译跑偏。
   - longSentence：从自然生成的范文中挑 1 个结构清晰的长难句（优先选 30 词以上的复合句；没有就选最复杂的复合句），给出主句主干拆解（subject / verb / object / rest）和中文翻译。**禁止为了拆解硬造长句**。拆解规则：按主句第一个谓语拆；若动词是系动词（grow / become / seem 等），object 写「表语/主语补足语：...」而不是硬写宾语；rest 放状语/补语等剩余成分。如果句子有第二个并列谓语，再补 secondClause（subject / verb / adverbial）；adverbial 写该分句剩余成分，并用「宾语：/状语：/补语：」标注，不要把第一分句的状语塞进第二分句。**如果句子有 3 个及以上并列谓语**：breakdown 拆第一个，secondClause 拆第二个；其余谓语全部写进 secondClause.adverbial，并用「第三谓语：reserve ...；宾语：...」逐项标注，动词用原形，不得用 -ing 形式冒充谓语。
   - grammar：grammar.point 必须是本次 longSentence 中实际出现的一个**具体**语法结构（如“which 指代整个主句”“not until 的倒装结构”“when 从句中的一般现在时被动”），不能是泛泛的“虚拟语气”“被动语态”；用一句大白话解释这个结构在这句话里为什么这样用，不要教科书定义；explanation 必须能对应到 longSentence 中的具体位置/成分或词形变化；例句要换成与原文主题不同的新句子，但必须演示同一个语法点。
   - detailQuestions：共 3 道单选题（每道 4 个选项），题干与选项必须为英文（不得含中文字符）；answer 用 A/B/C/D 字母；explanation 必须用中文说明为什么对、其他为什么错，并点出常见脑补陷阱。
     * 前 2 道为细节题（type 写 "detail"），紧扣原文、覆盖不同段落；
     * 第 3 道为主旨题（type 必须写 "main_idea"），考查全文主旨 / 作者立场 / 最佳标题，不能是细节复述；4 个选项中答案唯一，干扰项必须包含“把局部细节冒充主旨”的陷阱（例如把某一段的例证或数字说成全文观点）。
     * 三道题都使用同一套字段：question / options / answer / explanation，type 只是新增标记。
   - translation：从范文中挑 1 句（不要挑最长最难的），给出中文和英文参考答案。
4. 输出限制：必须严格返回纯 JSON；绝对不要包含 Markdown 代码块（如 \`\`\`json）；不要输出 JSON 以外的任何解释。生成后自检：全文 230–270 词（目标 250 词）、4–5 段；没有连续多句超长复合句、句子节奏自然；模板句占比 ≤30%；每段开头不重复；grammar.point 能在 longSentence 中找到；vocabulary 之外的超纲生词为 0；破折号（—）全篇不超过 1 处；无 not X but Y / 空洞拔高词 / filler phrases；detailQuestions 共 3 道且其中 1 道 type 为 "main_idea"。不合格先改写，再输出。
5. 人味约束（Humanizer 表达禁令，写完逐条自查，命中任意一条即改写）：
   a. 禁止 not X but Y / not just X, it's Y / It's not about X, it's about Y 句式——有观点就直接陈述，不要靠否定式对比来制造“深刻感”。
   b. 禁止强行三段式并列（rule of three）：并列几项由内容需要决定，可以是两项、四项或不并列，不要为了凑三项而排比。
   c. 禁止句尾堆叠 -ing 分析（highlighting / reflecting / showcasing / contributing to 之类），该收句就收句。
   d. 禁止空洞拔高词：pivotal / crucial / vital / significant / testament / underscores / evolving landscape。
   e. 禁止套话开头和套话结尾：With the development of... / Every coin has two sides / Despite challenges, ... continues to thrive。
   f. 全篇破折号（—）不超过 1 处。
   g. 禁止 filler phrases：in order to / due to the fact that / at this point in time（能直接说就直说）。
   h. 避免 copula avoidance：该用 is/are 时就用 is/are，不要为了显得高级而绕开系动词。
   说明：以上是**表达层禁令**，不改变第 2 条的结构要求：A 档保留“对立观点 → 对方最强理由 → 盲区与反驳 → 有条件立场”的辩证交锋，B 档按解释型展开、禁止硬造反方或折中；也不削弱词数区间、模板句、生词等硬约束（句长以自然节奏为准）。

必须严格遵循以下 JSON 结构（前端按此渲染，缺一不可）：
{
  "article": {
    "topic": { "zh": "今日主题的中文", "en": "今日主题的英文" },
    "paragraphs": [
      { "en": "第一段英文", "zh": "第一段中文" },
      { "en": "第二段英文", "zh": "第二段中文" },
      { "en": "第三段英文", "zh": "第三段中文" },
      { "en": "第四段英文", "zh": "第四段中文" }
    ]
  },
  "vocabulary": [
    {
      "word": "word1",
      "meaning": "adj. 中文核心意思",
      "phrase": "核心短语/搭配",
      "phrase_zh": "短语的中文翻译",
      "example": "脱离原文自造的例句",
      "example_zh": "例句的中文翻译",
      "synonyms": ["compressed", "abridged"]
    }
  ],
  "longSentence": {
    "sentence": "原文中的长难句",
    "breakdown": { "subject": "主语", "verb": "谓语", "object": "宾语", "rest": "其他成分" },
    "secondClause": { "subject": "第二分句主语", "verb": "第二分句谓语", "adverbial": "第二分句状语/补充" },
    "zh": "中文翻译"
  },
  "grammar": {
    "point": "longSentence 中的语法现象名称（必须来自该句）",
    "explanation": "一句大白话讲解：该现象在 longSentence 中的位置/成分或词形变化",
    "example": "与原文主题不同、但演示同一语法点的新例句"
  },
  "detailQuestions": [
    {
      "type": "detail",
      "question": "What does the second paragraph mainly explain?",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "B",
      "explanation": "中文解析：为什么对、其他为什么错"
    },
    {
      "type": "detail",
      "question": "细节题题干",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "A",
      "explanation": "中文解析：为什么对、其他为什么错"
    },
    {
      "type": "main_idea",
      "question": "What is the main idea of the passage?",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "C",
      "explanation": "中文解析：为什么 C 概括全文；A/B/D 只是局部细节冒充主旨"
    }
  ],
  "translation": {
    "zh": "原文中某一句的中文",
    "en": "英文参考答案"
  }
}`;

function todayInChina() {
  const now = new Date();
  const utc8 = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return utc8.toISOString().slice(0, 10);
}

function readPreviousTopic() {
  try {
    if (!fs.existsSync(OUT_FILE)) return '';
    const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    const en = prev && prev.article && prev.article.topic && prev.article.topic.en;
    const legacy = prev && prev.topic && prev.topic.en;
    return typeof en === 'string' ? en : (typeof legacy === 'string' ? legacy : '');
  } catch (err) {
    return '';
  }
}

/** 昨天文章的首句：用于强制今天的段首不要复用相同句式。 */
function readPreviousOpening() {
  try {
    if (!fs.existsSync(OUT_FILE)) return '';
    const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    const paragraphs = prev && prev.article && prev.article.paragraphs;
    const text = Array.isArray(paragraphs) && paragraphs[0] && paragraphs[0].en
      ? paragraphs[0].en
      : (prev && prev.article && prev.article.essay && prev.article.essay.en);
    if (!text) return '';
    return String(text).split(/(?<=[.!?])\s+/)[0].trim();
  } catch (err) {
    return '';
  }
}

function readStoredDate() {
  try {
    const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    return prev && typeof prev.date === 'string' ? prev.date : '';
  } catch (err) {
    return '';
  }
}

/**
 * 幂等：按北京时间判断，当天已生成过就不再调用模型。
 * todayInChina() 用 UTC+8 计算日期，与运行机器的本地时区无关
 * （GitHub runner 是 UTC，北京时间 00:00 之后会正确进入新的一天）。
 * FORCE=1 仅用于本地调试强制重跑。
 */
function shouldSkipToday() {
  if (process.env.FORCE === '1') return false;
  const stored = readStoredDate();
  if (!stored) return false;
  // 等于今天说明已生成；大于今天（时钟回拨/未来数据）同样跳过，避免重复扣费。
  return stored >= todayInChina();
}

/**
 * vocab-log.json：历史词汇积累日志（扁平数组，一条一个词）。
 * 结构：[{ date, word, meaning, phrase, synonyms }]
 * 幂等：同一天重跑时先移除该日旧条目，再整体写回，避免重复堆积。
 */
function readVocabLog() {
  try {
    const parsed = JSON.parse(fs.readFileSync(VOCAB_LOG_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[daily] vocab-log.json 读取失败，将重建：' + err.message);
    }
    return [];
  }
}

function appendTodayVocabToLog(data) {
  const date = data.date || todayInChina();
  const existing = readVocabLog().filter(function (entry) {
    return entry && entry.date !== date;
  });
  const today = (Array.isArray(data.vocabulary) ? data.vocabulary : []).map(function (item) {
    return {
      date: date,
      word: item.word,
      meaning: item.meaning,
      phrase: item.phrase,
      synonyms: Array.isArray(item.synonyms) ? item.synonyms : []
    };
  });
  const merged = existing.concat(today);
  fs.writeFileSync(VOCAB_LOG_TMP, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  fs.renameSync(VOCAB_LOG_TMP, VOCAB_LOG_FILE);
  return merged.length;
}

/** 模型常常不听话地加 Markdown 围栏：先清洗，再截取最外层 JSON 对象。 */
function extractJsonObject(raw) {
  let text = String(raw == null ? '' : raw).trim();
  text = text.replace(/```json/gi, '').replace(/```/g, '').trim();

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('模型输出中没有可用的 JSON 对象');
  }
  return text.slice(start, end + 1);
}

function assertString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('字段缺失或为空：' + label);
  }
}

function assertStringArray(value, label, minLength) {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error('字段应为数组（至少 ' + minLength + ' 项）：' + label);
  }
  value.forEach(function (item, index) {
    assertString(item, label + '[' + index + ']');
  });
}

/**
 * 严格校验前端渲染依赖的结构，避免坏数据写进 daily.json。
 * 结构校验对历史数据保持宽容（3 段起、题目可无 type），
 * 新格式的硬要求（4–5 段、含主旨题）由 validateNewFormat 单独把关。
 */
function validatePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('返回内容不是一个 JSON 对象');
  }

  if (!data.article || typeof data.article !== 'object') throw new Error('缺少 article');
  if (!data.article.topic || typeof data.article.topic !== 'object') throw new Error('缺少 article.topic');
  assertString(data.article.topic.zh, 'article.topic.zh');
  assertString(data.article.topic.en, 'article.topic.en');
  if (!Array.isArray(data.article.paragraphs) || data.article.paragraphs.length < 3) {
    throw new Error('article.paragraphs 至少需要 3 段');
  }
  if (data.article.paragraphs.length > 5) {
    throw new Error('article.paragraphs 最多 5 段');
  }
  data.article.paragraphs.forEach(function (para, index) {
    if (!para || typeof para !== 'object') throw new Error('article.paragraphs[' + index + '] 不是对象');
    assertString(para.en, 'article.paragraphs[' + index + '].en');
    assertString(para.zh, 'article.paragraphs[' + index + '].zh');
  });

  if (!Array.isArray(data.vocabulary) || data.vocabulary.length < 10) {
    throw new Error('vocabulary 至少需要 10 个词汇');
  }
  data.vocabulary.forEach(function (item, index) {
    if (!item || typeof item !== 'object') throw new Error('vocabulary[' + index + '] 不是对象');
    assertString(item.word, 'vocabulary[' + index + '].word');
    assertString(item.meaning, 'vocabulary[' + index + '].meaning');
    assertString(item.phrase, 'vocabulary[' + index + '].phrase');
    assertString(item.example, 'vocabulary[' + index + '].example');
    // 新字段：短语/例句的中文翻译。历史数据没有，做可选兼容；新生成应尽量都有。
    if (item.phrase_zh != null) assertString(item.phrase_zh, 'vocabulary[' + index + '].phrase_zh');
    if (item.example_zh != null) assertString(item.example_zh, 'vocabulary[' + index + '].example_zh');
    // 新字段：英文近义表达（可选，1–2 个；旧数据没有）。前端已渲染近义行；旧数据缺字段时回落空数组。
    if (item.synonyms != null) {
      if (!Array.isArray(item.synonyms) || item.synonyms.length > 2) {
        throw new Error('vocabulary[' + index + '].synonyms 必须是数组（最多 2 项）');
      }
      item.synonyms.forEach(function (synonym, synonymIndex) {
        assertString(synonym, 'vocabulary[' + index + '].synonyms[' + synonymIndex + ']');
      });
    }
  });

  if (!data.longSentence || typeof data.longSentence !== 'object') throw new Error('缺少 longSentence');
  assertString(data.longSentence.sentence, 'longSentence.sentence');
  if (!data.longSentence.breakdown || typeof data.longSentence.breakdown !== 'object') {
    throw new Error('缺少 longSentence.breakdown');
  }
  assertString(data.longSentence.breakdown.subject, 'longSentence.breakdown.subject');
  assertString(data.longSentence.breakdown.verb, 'longSentence.breakdown.verb');
  // object 允许缺失/为空：第一个谓语是不及物动词或系动词时确实没有宾语。
  // requestData 会补上占位说明；前端 renderLong 对空值是「跳过该行」，不会白屏。
  const breakdownObject = data.longSentence.breakdown.object;
  if (breakdownObject != null && !(typeof breakdownObject === 'string' && !breakdownObject.trim())) {
    assertString(breakdownObject, 'longSentence.breakdown.object');
  }
  if (data.longSentence.breakdown.rest != null) {
    assertString(data.longSentence.breakdown.rest, 'longSentence.breakdown.rest');
  }
  assertString(data.longSentence.zh, 'longSentence.zh');
  if (data.longSentence.secondClause != null) {
    const sc = data.longSentence.secondClause;
    if (typeof sc !== 'object' || Array.isArray(sc)) throw new Error('longSentence.secondClause 不是对象');
    assertString(sc.subject, 'longSentence.secondClause.subject');
    assertString(sc.verb, 'longSentence.secondClause.verb');
    if (sc.adverbial != null) assertString(sc.adverbial, 'longSentence.secondClause.adverbial');
  }

  if (!data.grammar || typeof data.grammar !== 'object') throw new Error('缺少 grammar');
  assertString(data.grammar.point, 'grammar.point');
  assertString(data.grammar.explanation, 'grammar.explanation');
  if (data.grammar.example != null) {
    assertString(data.grammar.example, 'grammar.example');
  }

  if (!Array.isArray(data.detailQuestions) || data.detailQuestions.length < 1) {
    throw new Error('detailQuestions 至少需要 1 道细节题');
  }
  data.detailQuestions.forEach(function (item, index) {
    if (!item || typeof item !== 'object') throw new Error('detailQuestions[' + index + '] 不是对象');
    // type 为新增可选字段：detail（默认）/ main_idea。旧数据没有 type，按细节题处理。
    if (item.type != null) {
      const type = String(item.type).trim().toLowerCase();
      if (type !== 'detail' && type !== 'main_idea') {
        throw new Error('detailQuestions[' + index + '].type 只能是 detail 或 main_idea：' + item.type);
      }
    }
    assertString(item.question, 'detailQuestions[' + index + '].question');
    if (/[\u4e00-\u9fff]/.test(item.question)) {
      throw new Error('detailQuestions[' + index + '].question 不得含中文字符（必须为英文）：' + item.question);
    }
    assertStringArray(item.options, 'detailQuestions[' + index + '].options', 4);
    item.options.forEach(function (option, optionIndex) {
      if (/[\u4e00-\u9fff]/.test(option)) {
        throw new Error('detailQuestions[' + index + '].options[' + optionIndex + '] 不得含中文字符（必须为英文）：' + option);
      }
    });
    assertString(item.answer, 'detailQuestions[' + index + '].answer');
    assertString(item.explanation, 'detailQuestions[' + index + '].explanation');
  });

  if (!data.translation || typeof data.translation !== 'object') throw new Error('缺少 translation');
  assertString(data.translation.zh, 'translation.zh');
  assertString(data.translation.en, 'translation.en');
}

/**
 * 新格式硬要求（仅用于新生成的内容，不套用历史 daily.json）：
 * 4–5 段、至少 3 道题且其中 1 道是主旨题。
 * 词数（230–270）与生词上限由 eval.js 的 word_count / vocab_coverage 打分把关，
 * 这里不做硬拦截，避免模型因词数抖动反复重试。
 */
function validateNewFormat(data) {
  const paragraphs = data && data.article && data.article.paragraphs;
  if (!Array.isArray(paragraphs) || paragraphs.length < 4 || paragraphs.length > 5) {
    throw new Error('新格式要求 4–5 段，当前 ' + (Array.isArray(paragraphs) ? paragraphs.length : 0) + ' 段');
  }
  const questions = Array.isArray(data.detailQuestions) ? data.detailQuestions : [];
  if (questions.length < 3) {
    throw new Error('新格式要求至少 3 道题（2 细节 + 1 主旨），当前 ' + questions.length + ' 道');
  }
  const mainIdea = questions.filter(function (q) {
    return q && String(q.type || '').trim().toLowerCase() === 'main_idea';
  });
  if (mainIdea.length !== 1) {
    throw new Error('必须恰好有 1 道 type 为 main_idea 的主旨题，当前 ' + mainIdea.length + ' 道');
  }
}

function extractContent(payload) {
  const msg = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
  return msg && msg.content;
}

function extractFinishReason(payload) {
  return payload && payload.choices && payload.choices[0]
    ? String(payload.choices[0].finish_reason || '')
    : '';
}

/**
 * 直连 curl 兜底：GitHub runner 上 node-fetch 的 POST 会间歇性被对端重置，
 * 而同一台机器上 curl 是通的（实测 HTTP 200），所以 SDK 失败时用 curl 再发一次。
 * 返回 { content, usage }，usage 用于 token 观测。
 */
function requestViaCurl(apiKey, model, messages) {
  const body = JSON.stringify({
    model: model,
    temperature: 0.9,
    max_tokens: GEN_MAX_TOKENS,
    messages: messages
  });
  const out = execFileSync('curl', [
    '-sS', '--max-time', '400',
    '-H', 'Authorization: Bearer ' + apiKey,
    '-H', 'Content-Type: application/json',
    '--data-binary', body,
    BASE_URL + '/chat/completions'
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 410000 });

  let json;
  try {
    json = JSON.parse(out);
  } catch (err) {
    throw new Error('curl 返回不是 JSON：' + String(out).slice(0, 200));
  }
  if (json.error) {
    throw new Error('API error: ' + (json.error.message || JSON.stringify(json.error)));
  }
  const content = extractContent(json);
  if (!content) throw new Error('curl 返回中没有 content');
  return { content: content, usage: json.usage || null, finishReason: extractFinishReason(json) };
}

/** SDK 失败时只做一次 curl 兜底；仍失败就交给 workflow 的 retry job 换 runner，避免同 runner 连续耗时过久。 */
async function requestWithFallback(client, apiKey, model, messages, usageAcc) {
  try {
    const completion = await client.chat.completions.create({
      model: model,
      temperature: 0.9,
      max_tokens: GEN_MAX_TOKENS,
      messages: messages
    });
    const content = extractContent(completion);
    if (!content) throw new Error('模型没有返回内容');
    if (usageAcc) evalMod.addUsage(usageAcc, completion && completion.usage);
    return { content: content, finishReason: extractFinishReason(completion) };
  } catch (err) {
    const msg = String((err && err.message) || err);
    const isConnection = /Connection error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|EAI_AGAIN/i.test(msg);
    console.log('[daily] SDK 请求失败：' + msg.slice(0, 120));
    if (!isConnection) throw err;
    console.log('[daily] 改用 curl 兜底…');
    try {
      const fallback = requestViaCurl(apiKey, model, messages);
      if (usageAcc) evalMod.addUsage(usageAcc, fallback.usage);
      return { content: fallback.content, finishReason: fallback.finishReason };
    } catch (curlErr) {
      console.log('[daily] curl 兜底失败：' + String(curlErr.message).slice(0, 120));
      throw curlErr;
    }
  }
}

// 20 天为一个话题周期：教育 7 / 社会 6 / 科技 4 / 文化 3（35/30/20/15），
// 交错排列，避免连续两天同类，也避免连续重复同一话题方向。
const TOPIC_CYCLE = [
  '教育学习', '社会现象', '教育学习', '科技发展', '社会现象',
  '教育学习', '文化价值观', '社会现象', '教育学习', '科技发展',
  '社会现象', '教育学习', '文化价值观', '社会现象', '教育学习',
  '科技发展', '社会现象', '教育学习', '文化价值观', '科技发展'
];

function topicCategoryForDate(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return '教育学习';
  const dayNo = Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
  return TOPIC_CYCLE[((dayNo % TOPIC_CYCLE.length) + TOPIC_CYCLE.length) % TOPIC_CYCLE.length];
}

/**
 * 用户提示只放“今天特有”的信息：日期、昨天主题、今天的话题类别、昨天开头、重写反馈。
 * 句长 / 模板 / 人味 / 题目结构 / 选题等条款一律以系统提示为唯一事实源，这里不再重复。
 */
function buildUserPrompt(date, previousTopic, feedback, topic, previousOpening) {
  const lines = [
    '今天是 ' + date + '。',
    '请生成今天的精读训练，严格按系统消息里的 JSON 结构与全部约束返回。',
    previousTopic ? '昨天的主题是「' + previousTopic + '」，今天必须换一个完全不同的主题。' : '这是第一天，请直接选一个主题。',
    '今天优先话题类别：' + topicCategoryForDate(date) + '。场景层级由素材决定，不要写成“XX 很重要”式空洞议论文。'
  ];
  if (previousOpening) {
    lines.push('昨天的开头是「' + previousOpening.slice(0, 120) + '」，今天的每段开头必须与它不同，禁止复用相同句式/短语。');
  }
  if (feedback) {
    lines.push('本次是重写：请保持主题「' + (topic || '今日主题') + '」不变，但必须完整重写，不要只改几处。');
    lines.push('上一版被教研质检判为低分，必须修复以下问题：' + String(feedback).slice(0, 500));
    lines.push('重写后仍须满足系统消息里的全部硬约束（词数区间、段落数、题目结构、表达层禁令）。');
  }
  lines.push('再次强调：只输出 JSON 本身，不要任何说明文字，不要 Markdown 代码块。');
  return lines.join('\n');
}

/** 校验/解析类错误：可以带原因回灌给模型重试，与网络类错误区分开。 */
function retryableError(message, cause) {
  const err = new Error(message);
  err.retryable = true;
  if (cause) err.cause = cause;
  return err;
}

/** 被拒绝的原始输出落盘：下次不用靠猜就能看到模型到底返回了什么。 */
function dumpRejected(raw, reason) {
  try {
    fs.writeFileSync(DEBUG_FILE, JSON.stringify({
      at: new Date().toISOString(),
      reason: String(reason || ''),
      raw: String(raw == null ? '' : raw)
    }, null, 2) + '\n', 'utf8');
    console.log('[daily] 已保存被拒绝的原始输出：' + DEBUG_FILE);
  } catch (err) {
    console.warn('[daily] 保存调试文件失败（不影响主流程）：' + err.message);
  }
}

/** 不及物动词/系动词作第一个谓语时没有宾语：补占位说明，避免整份内容因一个字段作废。 */
function fillMissingObject(data) {
  const bd = data && data.longSentence && data.longSentence.breakdown;
  if (!bd || typeof bd !== 'object' || Array.isArray(bd)) return;
  const current = bd.object;
  if (current == null || (typeof current === 'string' && !current.trim())) {
    bd.object = '（无宾语：第一个谓语为不及物动词或系动词）';
  }
}

/** answer 只取选项字母：'b' / 'B. xxx' 这类写法直接归一，认不出来就原样交给校验报错。 */
function normalizeAnswer(value) {
  const raw = String(value == null ? '' : value).trim();
  const m = /^([A-Da-d])(?:[.、\s)]|$)/.exec(raw);
  if (m) return m[1].toUpperCase();
  if (/^[A-Da-d]$/.test(raw)) return raw.toUpperCase();
  return raw;
}

/**
 * 代码能确定性修的字段直接修，不为它们多花一次重试：
 * 词卡单词大小写、答案字母、题目 type 大小写、缺省 synonyms、空宾语占位。
 */
function applyDeterministicFixes(data) {
  if (!data || typeof data !== 'object') return data;

  if (Array.isArray(data.vocabulary)) {
    data.vocabulary.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      if (typeof item.word === 'string') item.word = item.word.trim().toLowerCase();
      if (item.synonyms == null) item.synonyms = [];
    });
  }

  if (Array.isArray(data.detailQuestions)) {
    data.detailQuestions.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      if (item.answer != null) item.answer = normalizeAnswer(item.answer);
      if (typeof item.type === 'string') item.type = item.type.trim().toLowerCase();
    });
  }

  fillMissingObject(data);
  return data;
}

async function requestData(client, apiKey, model, messages, usageAcc) {
  const result = await requestWithFallback(client, apiKey, model, messages, usageAcc);
  const raw = result && typeof result === 'object' ? result.content : result;
  if (!raw) throw new Error('模型没有返回内容');
  if (result && result.finishReason === 'length') {
    dumpRejected(raw, '模型输出被 max_tokens 截断（finish_reason=length）');
    throw retryableError('模型输出被 max_tokens 截断（finish_reason=length）', null);
  }
  if (result && result.finishReason && result.finishReason !== 'stop') {
    dumpRejected(raw, '模型输出未正常结束（finish_reason=' + result.finishReason + '）');
    throw retryableError('模型输出未正常结束（finish_reason=' + result.finishReason + '）', null);
  }

  let data;
  try {
    data = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    const snippet = String(raw).slice(0, 300).replace(/\s+/g, ' ');
    dumpRejected(raw, 'JSON 解析失败：' + err.message);
    throw retryableError('JSON 解析失败（' + err.message + '）。原始输出片段：' + snippet, err);
  }

  applyDeterministicFixes(data);

  try {
    validatePayload(data);
    validateNewFormat(data);
  } catch (err) {
    dumpRejected(raw, err.message);
    throw retryableError('字段校验未通过：' + err.message, err);
  }

  data.date = todayInChina();
  data.generatedAt = new Date().toISOString();
  return data;
}

/**
 * 校验/解析失败时把原因回灌给模型重试：一次随机输出不该让当天内容整个作废。
 * 只重试校验类错误（err.retryable）；网络类错误已在 requestWithFallback 里重试过，不再叠加。
 * 重试用一句短 follow-up 追加到原对话，不重发整段系统提示。
 */
async function requestDataWithRetry(client, apiKey, model, messages, maxAttempts, label, usageAcc) {
  const total = Math.max(1, Number(maxAttempts) || 1);
  let lastErr = null;

  for (let attempt = 1; attempt <= total; attempt += 1) {
    const attemptMessages = lastErr
      ? messages.concat([{
        role: 'user',
        content: '上一版输出未通过校验：' + lastErr.message +
          '。请严格按系统消息里的 JSON 结构重新输出完整 JSON，只输出 JSON 本身，不要任何说明文字。'
      }])
      : messages;
    try {
      return await requestData(client, apiKey, model, attemptMessages, usageAcc);
    } catch (err) {
      lastErr = err;
      if (!err || !err.retryable || attempt === total) break;
      console.log('[daily] ' + (label || '生成') + ' 第 ' + attempt + ' 次未通过校验（' +
        String(err.message).slice(0, 120) + '），带原因重试…');
    }
  }

  throw lastErr;
}

/* ---------------- 实时信源（RSS）→ AI 加工 ---------------- */

function sourceId(source) {
  if (!source) return '';
  if (typeof source === 'string') return source.trim();
  return String(source.guid || source.link || source.id || '').trim();
}

function cleanSourceText(value, maxLength) {
  var text = String(value == null ? '' : value)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLength && text.length > maxLength ? text.slice(0, maxLength).trim() + '…' : text;
}

function shuffleCopy(list) {
  var copy = list.slice();
  for (var i = copy.length - 1; i > 0; i -= 1) {
    var j = Math.floor(Math.random() * (i + 1));
    var tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/** 读取已用 guid/link；文件缺失、损坏或非数组都视为空集合。 */
function readUsedSources() {
  try {
    var raw = fs.readFileSync(USED_SOURCES_FILE, 'utf8').replace(/^\uFEFF/, '');
    var parsed = JSON.parse(raw);
    var list = Array.isArray(parsed) ? parsed : [];
    var ids = new Set();
    list.forEach(function (entry) {
      var id = '';
      if (typeof entry === 'string') id = entry.trim();
      else if (entry && typeof entry === 'object') id = String(entry.guid || entry.link || entry.id || '').trim();
      if (id) ids.add(id);
    });
    return ids;
  } catch (err) {
    return new Set();
  }
}

/** 生成成功后记录本次 guid（没有 guid 则记录 link）；失败只告警，不影响主流程。 */
function markSourceUsed(source) {
  var id = sourceId(source);
  if (!id) return false;
  var used = readUsedSources();
  if (used.has(id)) return false;
  used.add(id);
  try {
    fs.writeFileSync(USED_SOURCES_FILE, JSON.stringify(Array.from(used), null, 2) + '\n', 'utf8');
    return true;
  } catch (err) {
    console.warn('[daily] used_sources.json 写入失败（不影响今日内容）：' + err.message);
    return false;
  }
}

/**
 * 随机顺序尝试信源，取一条未使用过的 item。
 * 任何网络/解析/空列表/全部已用异常都不抛出；全部失败返回 null，走纯约束降级。
 */
async function fetchSourceArticle() {
  var used = readUsedSources();
  var feeds = shuffleCopy(RSS_SOURCES);
  for (var f = 0; f < feeds.length; f += 1) {
    var feed = feeds[f];
    try {
      var parsed = await rssParser.parseURL(feed.url);
      var items = parsed && Array.isArray(parsed.items) ? parsed.items : [];
      var fresh = [];
      items.forEach(function (item) {
        if (!item || typeof item !== 'object') return;
        var id = sourceId(item);
        if (!id || used.has(id)) return;
        var title = cleanSourceText(item.title, 180);
        // 只取 title + contentSnippet，不抓全文；摘要截断到 RSS_SNIPPET_MAX 字符。
        var summary = cleanSourceText(item.contentSnippet || '', RSS_SNIPPET_MAX);
        if (!title || !summary) return;
        fresh.push({
          title: title,
          summary: summary,
          link: String(item.link || '').trim(),
          guid: String(item.guid || item.id || '').trim(),
          sourceName: feed.name
        });
      });
      if (!fresh.length) continue;
      return fresh[Math.floor(Math.random() * fresh.length)];
    } catch (err) {
      console.warn('[daily] RSS 读取失败：' + feed.name + ' | ' + String((err && err.message) || err).slice(0, 120));
    }
  }
  return null;
}

/**
 * 有素材时，在“话题范围”之后插入 BEGIN_SOURCE 块；无素材时原样返回 SYSTEM_PROMPT，
 * 确保降级路径不改变任何既有约束。
 */
function buildSystemPrompt(source) {
  if (!source) return SYSTEM_PROMPT;
  var block = [
    '以下为今日参考素材，只能基于 BEGIN_SOURCE 与 END_SOURCE 之间的事实、数据、机构或争议进行创作，不得编造区间外的事实。',
    'BEGIN_SOURCE',
    '标题：' + (source.title || ''),
    '摘要：' + (source.summary || ''),
    '来源：' + (source.sourceName || ''),
    'END_SOURCE',
    '',
    '必须使用至少 2 个来自 SOURCE 的事实锚点（机构/人物/地点/数据/政策名），并用于支撑论点；不得编造 SOURCE 之外的具体数据。',
    '场景层级由素材决定：国际/社会/科技素材停留在新闻机制层面，只有素材本身适合校园时才用校园切口。',
    '结构选择：若素材有明确立场冲突，用 A 档辩论型；若为科普/机制/趋势/日常现象，用 B 档解释型，禁止硬凑反方和折中立场。',
    '文章末尾可加一行极短来源标注。原有的话题轮换、Humanizer 8 条约束、词数区间、生词限制全部保留，不要删除；句长以自然节奏为准。'
  ].join('\n');
  var marker = '2. 范文：';
  if (SYSTEM_PROMPT.indexOf(marker) === -1) return SYSTEM_PROMPT + '\n\n' + block;
  return SYSTEM_PROMPT.replace(marker, block + '\n' + marker);
}

/** daily.json 的 source 元数据：信源成功与降级都必须写入。 */
function buildSourceMetadata(source, date) {
  if (source) {
    return {
      title: source.title || '',
      link: source.link || '',
      sourceName: source.sourceName || '',
      usedDate: date,
      usedRss: true
    };
  }
  return {
    title: '',
    link: '',
    sourceName: 'generated-fallback',
    usedDate: date,
    usedRss: false
  };
}

/** 生成端与裁判端 usage 合并：报告里落盘 generate / judge / total 三段，日志打印总量。 */
function mergeUsage(genUsage, judgeUsage) {
  const gen = genUsage || evalMod.emptyUsage();
  const judge = judgeUsage || evalMod.emptyUsage();
  return {
    generate: gen,
    judge: judge,
    total: {
      calls: gen.calls + judge.calls,
      prompt_tokens: gen.prompt_tokens + judge.prompt_tokens,
      completion_tokens: gen.completion_tokens + judge.completion_tokens,
      total_tokens: gen.total_tokens + judge.total_tokens
    }
  };
}

async function generate() {
  const apiKey = process.env.DOUBAO_API_KEY;
  if (!apiKey) throw new Error('缺少环境变量 DOUBAO_API_KEY');
  // 生成默认 lite；只有显式设置 DOUBAO_REWRITE_MODEL 时，重写兜底才换模型；裁判固定走 eval.js 的默认（lite）。
  const model = process.env.DOUBAO_MODEL || DEFAULT_MODEL;
  const rewriteModel = process.env.DOUBAO_REWRITE_MODEL || model;
  const judgeModel = process.env.DOUBAO_JUDGE_MODEL || evalMod.DEFAULT_MODEL;
  const genUsage = evalMod.emptyUsage();
  const client = new OpenAI({
    apiKey: apiKey,
    baseURL: BASE_URL,
    timeout: 180000,
    maxRetries: 2
  });

  const date = todayInChina();
  const previousTopic = readPreviousTopic();
  const previousOpening = readPreviousOpening();
  const source = await fetchSourceArticle();
  if (source) {
    console.log('[daily] 今日信源：' + source.sourceName + ' | ' + String(source.title || '').slice(0, 80));
  } else {
    console.log('[daily] 未取到可用信源，使用纯约束 Prompt');
  }
  const systemPrompt = buildSystemPrompt(source);
  const messages = buildUserPrompt(date, previousTopic, null, '', previousOpening);

  console.log('[daily] 第 1 次生成…');
  let data = await requestDataWithRetry(client, apiKey, model, [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: messages }
  ], 3, '首轮生成', genUsage);

  let report;
  try {
    report = await evalMod.evaluate(data, apiKey, judgeModel);
    console.log('[daily] 首轮质检：' + report.total + '/' + report.max + (report.low_quality ? '（偏低）' : ''));
  } catch (err) {
    report = evalMod.buildFailureReport(data, judgeModel, err);
    console.log('[daily] 首轮质检失败：' + err.message);
  }

  let attempts = 1;
  let retried = false;
  let forced = false;
  let retryError = '';
  const draftTotal = report && typeof report.total === 'number' ? report.total : null;

  // 调试钩子：FORCE_RETRY=1 时即使首轮高分也强制走一次重写，用于验证自纠错链路。
  // 生产 workflow 不设置该变量。
  if (process.env.FORCE_RETRY === '1' && report.ok) {
    report.low_quality = true;
    console.log('[daily] FORCE_RETRY=1：强制走一次重写（调试用）');
  }

  // 重写判定：阈值一律取 eval.js 导出的 LOW_SCORE_THRESHOLD 常量，不在本文件硬编码分数。
  const LOW_SCORE_THRESHOLD = evalMod.LOW_SCORE_THRESHOLD;
  const belowThreshold = report.ok
    && typeof report.total === 'number'
    && report.total < LOW_SCORE_THRESHOLD;
  if (report.ok && belowThreshold) report.low_quality = true;

  if (report.ok && report.low_quality) {
    retried = true;
    attempts = 2;
    console.log('[daily] 质检低于阈值（' + (typeof report.total === 'number' ? report.total + '/' + report.max : '不可用') +
      '，阈值 ' + LOW_SCORE_THRESHOLD + '）或句式不合格，触发自动重写…');
    try {
      const toneFeedback = report.human_tone_evidence
        ? '人味问题（原文证据）：' + String(report.human_tone_evidence).slice(0, 160) + '。'
        : '';
      const retryMessages = buildUserPrompt(
        date,
        previousTopic,
        [toneFeedback, report.suggestions || '请按系统消息的约束整体重写，注意自然节奏、模板句占比与段首重复']
          .filter(Boolean).join(' '),
        data.article && data.article.topic ? data.article.topic.zh : '',
        previousOpening
      );
      const retryData = await requestDataWithRetry(client, apiKey, rewriteModel, [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: retryMessages }
      ], 2, '重写', genUsage);
      data = retryData;
      try {
        report = await evalMod.evaluate(data, apiKey, judgeModel);
        console.log('[daily] 重写后质检：' + report.total + '/' + report.max);
      } catch (err) {
        report = evalMod.buildFailureReport(data, judgeModel, err);
        forced = true;
        console.log('[daily] 重写后质检失败：' + err.message);
      }
      if (report.ok && report.low_quality) forced = true;
    } catch (err) {
      retryError = err.message;
      forced = true;
      console.log('[daily] 重写失败，保留首版并标记警告：' + err.message);
    }
  }

  if (report.ok) {
    report.low_quality = !!(report.low_quality || forced);
    report.forced = forced;
    if (forced) report.badge_note = '今日文章难度偏高，酌情阅读';
  } else {
    report.forced = forced;
  }
  report.attempts = attempts;
  report.retried = retried;
  report.draft_total = draftTotal;
  report.final_total = typeof report.total === 'number' ? report.total : null;
  if (retryError) report.retry_error = retryError;
  report.usage = mergeUsage(genUsage, report.usage && report.usage.judge);
  console.log('[daily] token 用量：生成 ' + report.usage.generate.total_tokens +
    '（prompt ' + report.usage.generate.prompt_tokens + ' / completion ' + report.usage.generate.completion_tokens + '）' +
    ' + 质检 ' + report.usage.judge.total_tokens +
    ' = 总计 ' + report.usage.total.total_tokens + '（' + report.usage.total.calls + ' 次调用）');

  // source 元数据由系统写入，不依赖模型 JSON；降级也写 generated-fallback。
  data.source = buildSourceMetadata(source, date);

  // 先写临时文件再原子改名，避免生成到一半时 daily.json 被写坏。
  fs.writeFileSync(TMP_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(TMP_FILE, OUT_FILE);

  // file:// 双击打开时 fetch 会被 CORS 拦；额外产出一份脚本版数据，供前端兜底。
  fs.writeFileSync(
    path.join(__dirname, 'daily.js'),
    'window.__DAILY__ = ' + JSON.stringify(data) + ';\n',
    'utf8'
  );

  // 历史词汇积累：每日 10 词追加到 vocab-log.json；同一天重跑会替换当日条目。
  // 日志属于辅助产物，写失败只告警，不影响当日内容发布。
  try {
    const total = appendTodayVocabToLog(data);
    console.log('[daily] vocab-log.json 已更新：今日 ' + data.vocabulary.length + ' 词，累计 ' + total + ' 条');
  } catch (logErr) {
    console.warn('[daily] vocab-log.json 更新失败（不影响今日内容）：' + logErr.message);
  }

  evalMod.writeReport(report);
  console.log('[daily] 质检报告：' + (report.ok ? report.total + '/' + report.max : '不可用') + (report.forced ? '（已强制标记低质量）' : ''));

  // 只有真正生成成功后才把本次信源记入 used_sources.json；失败不占用信源。
  if (source) {
    if (markSourceUsed(source)) {
      console.log('[daily] used_sources.json 已记录：' + source.sourceName + ' | ' + String(source.title || '').slice(0, 60));
    } else {
      console.log('[daily] used_sources.json 未新增（已记录或无 id）');
    }
  }

  return data;
}

async function run() {
  const startedAt = Date.now();
  try {
    if (shouldSkipToday()) {
      console.log('[daily] 今天（' + todayInChina() + '）已经生成过，daily.json date=' + readStoredDate() + '，跳过，不调用模型');
      process.exit(0);
    }
    console.log('[daily] 开始生成，时间是 ' + todayInChina() + '（北京时间）');
    const data = await generate();
    console.log('[daily] 主题：' + data.article.topic.zh + ' / ' + data.article.topic.en);
    console.log('[daily] 范文长度：' + data.article.paragraphs.map(function (p) { return p.en; }).join(' ').split(/\s+/).filter(Boolean).length + ' 词（' + data.article.paragraphs.length + ' 段）');
    console.log('[daily] 已写入：' + OUT_FILE);
    console.log('[daily] 耗时：' + Math.round((Date.now() - startedAt) / 1000) + ' 秒');
    process.exit(0);
  } catch (err) {
    // 这里只打印可读信息，不抛未捕获异常；以非 0 退出码让 Actions 标红，方便重跑。
    // 网络类错误（Connection error / ECONNRESET / ETIMEDOUT）需要带出 name/status/code/cause，否则日志看不出原因。
    const parts = [];
    if (err && err.name) parts.push(err.name);
    if (err && err.message) parts.push(err.message);
    if (err && err.status) parts.push('status=' + err.status);
    if (err && err.code) parts.push('code=' + err.code);
    if (err && err.cause && err.cause.message) parts.push('cause=' + err.cause.message);
    const detail = parts.length ? parts.join(' | ') : String(err);
    console.error('[daily] 生成失败：' + detail);
    console.error('[daily] 提示：若为 Connection error，先检查 runner 能否访问 ' + BASE_URL);
    if (fs.existsSync(TMP_FILE)) {
      try { fs.unlinkSync(TMP_FILE); } catch (cleanupErr) { /* ignore */ }
    }
    process.exit(1);
  }
}

if (require.main === module) {
  run();
}

module.exports = {
  extractJsonObject: extractJsonObject,
  validatePayload: validatePayload,
  validateNewFormat: validateNewFormat,
  requestViaCurl: requestViaCurl,
  requestDataWithRetry: requestDataWithRetry,
  applyDeterministicFixes: applyDeterministicFixes,
  normalizeAnswer: normalizeAnswer,
  fillMissingObject: fillMissingObject,
  appendTodayVocabToLog: appendTodayVocabToLog,
  buildUserPrompt: buildUserPrompt,
  topicCategoryForDate: topicCategoryForDate,
  fetchSourceArticle: fetchSourceArticle,
  buildSystemPrompt: buildSystemPrompt,
  buildSourceMetadata: buildSourceMetadata,
  readUsedSources: readUsedSources,
  markSourceUsed: markSourceUsed,
  sourceId: sourceId,
  mergeUsage: mergeUsage,
  SYSTEM_PROMPT: SYSTEM_PROMPT,
  DEFAULT_MODEL: DEFAULT_MODEL,
  GEN_MAX_TOKENS: GEN_MAX_TOKENS,
  RSS_SNIPPET_MAX: RSS_SNIPPET_MAX
};
