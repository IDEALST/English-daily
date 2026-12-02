'use strict';

/**
 * 每日英文作文精读训练生成脚本
 * 由 GitHub Actions 每天北京时间 08:00 触发，也可本地手动运行：
 *   DOUBAO_API_KEY=xxx node generate.js
 *
 * 依赖：openai（兼容 Ark / 火山方舟的 OpenAI 协议）
 * 输出：daily.json（根目录）
 */

const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260628';
const OUT_FILE = path.join(__dirname, 'daily.json');
const TMP_FILE = path.join(__dirname, '.daily.json.tmp');

const SYSTEM_PROMPT = `你是一位精通英语写作与四级教学的精读教练。请为当代大学生生成一份“每日英文作文精读训练”。

要求：
1. 主题：贴近大学生真实生活（宿舍、内卷、短视频、考研、AI等）。请根据今天的日期随机生成一个，严格去重。
2. 思辨：范文需体现深度（对立观点->合理性与盲区->有条件立场，禁止和稀泥），中英双语。
3. 结构与内容：
   - 范文：150词左右，四级偏上难度。
   - 精讲：提炼2个核心短语和1个可迁移句型。
   - 练习：只出 1道单选题（带解析）和 1道汉译英（带参考翻译），必须与今日所学相关。
   - 结尾：给一句可复用的思辨写作技巧。
4. 输出限制：必须严格返回纯 JSON 格式，绝对不要包含任何 Markdown 代码块（如 \`\`\`json ），不要输出 JSON 以外的任何解释。

必须严格遵循以下 JSON 结构（这就是前端用来渲染的数据格式，缺一不可）：
{
  "topic": {
    "zh": "今日主题的中文",
    "en": "今日主题的英文",
    "question": "一个引发思考的辩证提问"
  },
  "essay": {
    "en": "完整的英文范文",
    "zh": "范文的中文翻译"
  },
  "analysis": {
    "logic": "用一两句话拆解范文的论证脉络",
    "phrases": [
      { "word": "核心短语1", "meaning": "释义", "example": "例句" },
      { "word": "核心短语2", "meaning": "释义", "example": "例句" }
    ],
    "pattern": { "sentence": "可迁移句型", "meaning": "释义", "replacement": "替换表达" }
  },
  "exercise": {
    "multipleChoice": {
      "question": "单选题干",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "正确答案",
      "explanation": "为什么对，其他为什么错"
    },
    "translation": {
      "zh": "中文句子",
      "en": "参考英文翻译",
      "explanation": "考点解析"
    }
  },
  "tip": "今日可复用的思辨写作技巧一句话总结"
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
    const en = prev && prev.topic && prev.topic.en;
    return typeof en === 'string' ? en : '';
  } catch (err) {
    return '';
  }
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

  if (!data.topic || typeof data.topic !== 'object') throw new Error('缺少 topic');
  assertString(data.topic.zh, 'topic.zh');
  assertString(data.topic.en, 'topic.en');
  assertString(data.topic.question, 'topic.question');

  if (!data.essay || typeof data.essay !== 'object') throw new Error('缺少 essay');
  assertString(data.essay.en, 'essay.en');
  assertString(data.essay.zh, 'essay.zh');

  if (!data.analysis || typeof data.analysis !== 'object') throw new Error('缺少 analysis');
  assertString(data.analysis.logic, 'analysis.logic');
  if (!Array.isArray(data.analysis.phrases) || data.analysis.phrases.length < 2) {
    throw new Error('analysis.phrases 至少需要 2 个短语');
  }
  data.analysis.phrases.forEach(function (phrase, index) {
    if (!phrase || typeof phrase !== 'object') throw new Error('analysis.phrases[' + index + '] 不是对象');
    assertString(phrase.word, 'analysis.phrases[' + index + '].word');
    assertString(phrase.meaning, 'analysis.phrases[' + index + '].meaning');
    assertString(phrase.example, 'analysis.phrases[' + index + '].example');
  });
  if (!data.analysis.pattern || typeof data.analysis.pattern !== 'object') {
    throw new Error('缺少 analysis.pattern');
  }
  assertString(data.analysis.pattern.sentence, 'analysis.pattern.sentence');
  assertString(data.analysis.pattern.meaning, 'analysis.pattern.meaning');
  assertString(data.analysis.pattern.replacement, 'analysis.pattern.replacement');

  if (!data.exercise || typeof data.exercise !== 'object') throw new Error('缺少 exercise');
  if (!data.exercise.multipleChoice || typeof data.exercise.multipleChoice !== 'object') {
    throw new Error('缺少 exercise.multipleChoice');
  }
  const mc = data.exercise.multipleChoice;
  assertString(mc.question, 'exercise.multipleChoice.question');
  assertStringArray(mc.options, 'exercise.multipleChoice.options', 4);
  assertString(mc.answer, 'exercise.multipleChoice.answer');
  assertString(mc.explanation, 'exercise.multipleChoice.explanation');

  if (!data.exercise.translation || typeof data.exercise.translation !== 'object') {
    throw new Error('缺少 exercise.translation');
  }
  assertString(data.exercise.translation.zh, 'exercise.translation.zh');
  assertString(data.exercise.translation.en, 'exercise.translation.en');
  assertString(data.exercise.translation.explanation, 'exercise.translation.explanation');

  assertString(data.tip, 'tip');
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

  const completion = await client.chat.completions.create({
    model: model,
    temperature: 0.9,
    max_tokens: 3000,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]
  });

  const raw = completion && completion.choices && completion.choices[0]
    && completion.choices[0].message && completion.choices[0].message.content;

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

  validatePayload(data);

  // 先写临时文件再原子改名，避免生成到一半时 daily.json 被写坏。
  fs.writeFileSync(TMP_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(TMP_FILE, OUT_FILE);

  return data;
}

async function run() {
  const startedAt = Date.now();
  try {
    console.log('[daily] 开始生成，时间是 ' + todayInChina() + '（北京时间）');
    const data = await generate();
    console.log('[daily] 主题：' + data.topic.zh + ' / ' + data.topic.en);
    console.log('[daily] 范文长度：' + data.essay.en.split(/\s+/).length + ' 词');
    console.log('[daily] 已写入：' + OUT_FILE);
    console.log('[daily] 耗时：' + Math.round((Date.now() - startedAt) / 1000) + ' 秒');
    process.exit(0);
  } catch (err) {
    // 这里只打印可读信息，不抛未捕获异常；以非 0 退出码让 Actions 标红，方便重跑。
    console.error('[daily] 生成失败：' + (err && err.message ? err.message : err));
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
  SYSTEM_PROMPT: SYSTEM_PROMPT,
  DEFAULT_MODEL: DEFAULT_MODEL
};
