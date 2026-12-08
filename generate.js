'use strict';

/**
 * 每日英文作文精读训练生成脚本
 * 由 GitHub Actions 每天北京时间 00:00 触发，也可本地手动运行：
 *   DOUBAO_API_KEY=xxx node generate.js
 *
 * 依赖：openai（兼容 Ark / 火山方舟的 OpenAI 协议）
 * 输出：daily.json（根目录）
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const OpenAI = require('openai');

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260628';
const OUT_FILE = path.join(__dirname, 'daily.json');
const TMP_FILE = path.join(__dirname, '.daily.json.tmp');

const SYSTEM_PROMPT = `你是一位精通英语写作与四级教学的精读教练。请为当代大学生生成一份“每日英文精读”。

要求：
1. 主题：贴近大学生真实生活与思辨场景（宿舍、内卷、短视频、考研、AI、消费、社交等）。请根据今天的日期随机生成一个，严格去重。
2. 范文：
   - 全文 150–170 词，四级偏上难度，不要少于 150 词。
   - 拆成 3–4 个自然段，每段 2–4 句；每段都要有对应的中文翻译，段落一一对应。
   - 结构要有真正的辩证交锋：对立观点 → 对方最强理由 → 盲区与反驳 → 有条件立场，禁止和稀泥。
   - 中间要正面回应一次反方观点（“对方会说……，但……”），不能只一句带过。
3. 从同一篇范文中提取：
   - vocabulary：10 个四级核心词汇/短语，必须来自范文。
     * 避开 skip、ban、good、big 这类初中级基础词；优先选范文里可迁移的搭配与中高阶表达。
     * 至少包含 1 个形容词/副词或短语搭配；词性别全一样。
     * 每个词必须给出 6 个字段：word（单词，小写）、meaning（词性 + 中文核心意思）、phrase（该词在文中或常用的核心短语/搭配）、phrase_zh（该短语的准确中文翻译）、example（脱离原文自造的例句，不要照抄原句）、example_zh（例句的准确中文翻译）。短语与例句的中文必须一一对应，不要意译跑偏。
   - longSentence：从范文中挑 1 个典型长难句，给出主句主干拆解（subject / verb / object / rest）和中文翻译；如果句子是并列或带从句的第二分句，再补 secondClause（subject / verb / adverbial）单独拆第二块。
   - grammar：从范文中提炼 1 个语法点，用一句大白话讲清楚（避免老师腔），例句要换成与原文主题不同的新句子。
   - detailQuestions：紧扣原文出 2 道细节题（单选，每道 4 个选项），覆盖不同段落；answer 用 A/B/C/D 字母；explanation 说明为什么对、其他为什么错，并点出常见脑补陷阱。
   - translation：从范文中挑 1 句（不要挑最长最难的），给出中文和英文参考答案。
4. 输出限制：必须严格返回纯 JSON；绝对不要包含 Markdown 代码块（如 \`\`\`json）；不要输出 JSON 以外的任何解释。

必须严格遵循以下 JSON 结构（前端按此渲染，缺一不可）：
{
  "article": {
    "topic": { "zh": "今日主题的中文", "en": "今日主题的英文" },
    "paragraphs": [
      { "en": "第一段英文", "zh": "第一段中文" },
      { "en": "第二段英文", "zh": "第二段中文" },
      { "en": "第三段英文", "zh": "第三段中文" }
    ]
  },
  "vocabulary": [
    {
      "word": "word1",
      "meaning": "adj. 中文核心意思",
      "phrase": "核心短语/搭配",
      "phrase_zh": "短语的中文翻译",
      "example": "脱离原文自造的例句",
      "example_zh": "例句的中文翻译"
    }
  ],
  "longSentence": {
    "sentence": "原文中的长难句",
    "breakdown": { "subject": "主语", "verb": "谓语", "object": "宾语", "rest": "其他成分" },
    "secondClause": { "subject": "第二分句主语", "verb": "第二分句谓语", "adverbial": "第二分句状语/补充" },
    "zh": "中文翻译"
  },
  "grammar": {
    "point": "语法点名称",
    "explanation": "一句大白话讲解",
    "example": "与原文主题不同的新例句"
  },
  "detailQuestions": [
    {
      "question": "针对原文细节的单选题",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "B",
      "explanation": "为什么对、其他为什么错"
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

/** 严格校验前端渲染依赖的结构，避免坏数据写进 daily.json。 */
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
  if (data.article.paragraphs.length > 4) {
    throw new Error('article.paragraphs 最多 4 段');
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
  });

  if (!data.longSentence || typeof data.longSentence !== 'object') throw new Error('缺少 longSentence');
  assertString(data.longSentence.sentence, 'longSentence.sentence');
  if (!data.longSentence.breakdown || typeof data.longSentence.breakdown !== 'object') {
    throw new Error('缺少 longSentence.breakdown');
  }
  assertString(data.longSentence.breakdown.subject, 'longSentence.breakdown.subject');
  assertString(data.longSentence.breakdown.verb, 'longSentence.breakdown.verb');
  assertString(data.longSentence.breakdown.object, 'longSentence.breakdown.object');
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
    assertString(item.question, 'detailQuestions[' + index + '].question');
    assertStringArray(item.options, 'detailQuestions[' + index + '].options', 4);
    assertString(item.answer, 'detailQuestions[' + index + '].answer');
    assertString(item.explanation, 'detailQuestions[' + index + '].explanation');
  });

  if (!data.translation || typeof data.translation !== 'object') throw new Error('缺少 translation');
  assertString(data.translation.zh, 'translation.zh');
  assertString(data.translation.en, 'translation.en');
}

function extractContent(payload) {
  const msg = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
  return msg && msg.content;
}

/**
 * 直连 curl 兜底：GitHub runner 上 node-fetch 的 POST 会间歇性被对端重置，
 * 而同一台机器上 curl 是通的（实测 HTTP 200），所以 SDK 失败时用 curl 再发一次。
 */
function requestViaCurl(apiKey, model, messages) {
  const body = JSON.stringify({
    model: model,
    temperature: 0.9,
    max_tokens: 3000,
    messages: messages
  });
  const out = execFileSync('curl', [
    '-sS', '--max-time', '150',
    '-H', 'Authorization: Bearer ' + apiKey,
    '-H', 'Content-Type: application/json',
    '--data-binary', body,
    BASE_URL + '/chat/completions'
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 160000 });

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
  return content;
}

/** 重试 + curl 兜底：返回模型输出的原始文本。 */
async function requestWithFallback(client, apiKey, model, messages) {
  const delays = [0, 5000, 15000, 30000];
  let lastErr = null;

  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt]) {
      await new Promise(function (resolve) { setTimeout(resolve, delays[attempt]); });
    }
    try {
      const completion = await client.chat.completions.create({
        model: model,
        temperature: 0.9,
        max_tokens: 3000,
        messages: messages
      });
      const content = extractContent(completion);
      if (!content) throw new Error('模型没有返回内容');
      return content;
    } catch (err) {
      lastErr = err;
      const msg = String((err && err.message) || err);
      const isConnection = /Connection error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|EAI_AGAIN/i.test(msg);
      console.log('[daily] 第 ' + (attempt + 1) + ' 次 SDK 请求失败：' + msg.slice(0, 120));
      if (!isConnection) throw err;
      console.log('[daily] 改用 curl 兜底…');
      try {
        return requestViaCurl(apiKey, model, messages);
      } catch (curlErr) {
        lastErr = curlErr;
        console.log('[daily] curl 兜底失败：' + String(curlErr.message).slice(0, 120));
      }
    }
  }
  throw lastErr || new Error('请求模型失败');
}

async function generate() {
  const apiKey = process.env.DOUBAO_API_KEY;
  if (!apiKey) {
    throw new Error('缺少环境变量 DOUBAO_API_KEY');
  }
  const model = process.env.DOUBAO_MODEL || DEFAULT_MODEL;

  const client = new OpenAI({
    apiKey: apiKey,
    baseURL: BASE_URL,
    timeout: 180000,
    maxRetries: 2
  });

  const date = todayInChina();
  const previousTopic = readPreviousTopic();
  const userPrompt = [
    '今天是 ' + date + '。',
    '请生成今天的精读训练，严格按系统消息里的 JSON 结构返回。',
    previousTopic ? '昨天的主题是「' + previousTopic + '」，今天必须换一个完全不同的主题。' : '这是第一天，请直接选一个主题。',
    '再次强调：只输出 JSON 本身，不要任何说明文字，不要 Markdown 代码块。'
  ].join('\n');

  const completion = await requestWithFallback(client, apiKey, model, [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userPrompt }
  ]);

  const raw = completion;

  if (!raw) {
    throw new Error('模型没有返回内容');
  }

  let data;
  try {
    data = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    const snippet = String(raw).slice(0, 300).replace(/\s+/g, ' ');
    throw new Error('JSON 解析失败（' + err.message + '）。原始输出片段：' + snippet);
  }

  // 单词卡展示规范：word 一律转小写（模型偶尔会输出 Abandon / ABANDON）。
  if (Array.isArray(data.vocabulary)) {
    data.vocabulary.forEach(function (item) {
      if (item && typeof item.word === 'string') {
        item.word = item.word.trim().toLowerCase();
      }
    });
  }

  validatePayload(data);

  // 给前端一个「这份内容是哪天生成的」，用于提示过期。
  data.date = todayInChina();
  data.generatedAt = new Date().toISOString();

  // 先写临时文件再原子改名，避免生成到一半时 daily.json 被写坏。
  fs.writeFileSync(TMP_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(TMP_FILE, OUT_FILE);

  // file:// 双击打开时 fetch 会被 CORS 拦；额外产出一份脚本版数据，供前端兜底。
  fs.writeFileSync(
    path.join(__dirname, 'daily.js'),
    'window.__DAILY__ = ' + JSON.stringify(data) + ';\n',
    'utf8'
  );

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
  requestViaCurl: requestViaCurl,
  SYSTEM_PROMPT: SYSTEM_PROMPT,
  DEFAULT_MODEL: DEFAULT_MODEL
};
