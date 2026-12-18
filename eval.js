'use strict';

/**
 * 每日内容质检（Evals）
 * 读取 daily.json，调用豆包模型扮演「四级教研主任」按 Rubric 打分，
 * 输出 eval-report.json（8 维、满分 40）；由 generate.js 调用，也可手动运行。
 *
 * 本地运行：
 *   DOUBAO_API_KEY=xxx node eval.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const OpenAI = require('openai');

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260628';
const IN_FILE = path.join(__dirname, 'daily.json');
const OUT_FILE = path.join(__dirname, 'eval-report.json');
const TMP_FILE = path.join(__dirname, '.eval-report.tmp.json');

const MAX_SCORE = 40;
const LOW_SCORE_THRESHOLD = 33;

/** 评分维度清单（顺序即裁判 Prompt 与报告 dimensions 的顺序）。 */
const SCORE_KEYS = [
  'vocabulary_match',
  'sentence_valid',
  'exercise_accuracy',
  'word_count',
  'difficulty_match',
  'template_ratio',
  'vocab_coverage',
  'human_tone'
];

const JUDGE_PROMPT = `你是一位资深的大学英语四级教研主任，负责给「每日精读」内容做质检。
请严格按下面的 Rubric 给内容打分，每项 1-5 分（1=差，3=合格，5=优秀）：

1. vocabulary_match：给出的 10 个核心词是否全部出现在范文原文中（词形变化可视为命中），且是否属于四级高频词而非初中基础词。
2. sentence_valid：长难句的主谓宾拆解（含第二分句，如有）是否准确，中文翻译是否与句子对应。
3. exercise_accuracy：细节题的答案是否唯一，解析是否正确，干扰项是否合理（有没有“原文没提”的脑补项）。
4. word_count：全文词数是否在 150-170 之间（参考给出的客观词数，容忍连字符/缩写的差异）。
5. difficulty_match：整体难度是否符合“大学英语四级偏上”。如果大量出现六级/考研超纲词、长难句过于晦涩，或反过来通篇初中词汇，都要打低分。
   同时必须看客观句长统计：如果超过 30 词的句子多于 1 句、短句（≤15 词）比例低于 60%、出现模板化开头或段首重复，difficulty_match 必须 ≤2；如果通篇长难句、几乎没有短句，给 1 分。
6. template_ratio：模板句占比。模板句指 With the development of / Every coin has two sides / While some people / Nowadays / In recent years / In modern society / It is widely believed 等开头或整句模板。模板句占比 >30% 必须 ≤2；10%–30% 可 3–4；<10% 可 4–5。
7. vocab_coverage：生词率 5%–10%。150–170 词中超出四级大纲的生词不超过 15 个，且这些生词必须出现在当天 vocabulary 中；vocabulary 之外的超纲词越多分越低；大量超纲词给 1–2。
8. human_tone：读起来像不像真人写的。
   - 5 分 = 读起来像真人写的，节奏自然，无明显模板感；
   - 4 分 = 整体自然，有一两处轻微 AI 腔；
   - 3 分 = 能看出 AI 痕迹，但信息有效；
   - 2 分 = 明显 AI 腔；
   - 1 分 = 高度模板化。
   只看**结构性 AI 腔**：not X but Y / not just X, it's Y / It's not about X, it's about Y 句式；强行三段式并列（rule of three）；句尾堆叠 -ing 分析（highlighting / reflecting / showcasing / contributing to）；空洞拔高词（pivotal / crucial / vital / significant / testament / underscores / evolving landscape）；copula avoidance（该用 is/are 时为了显得高级而绕开）；filler phrases（in order to / due to the fact that / at this point in time）；破折号（—）滥用。
   **边界（避免重复扣分）**：套话句占比（With the development of / Every coin has two sides / While some people / Nowadays / In recent years / In modern society / It is widely believed 等）由 template_ratio 负责，human_tone 不再因同一句套话重复扣分。
   **校准规则**：只要文章出现 not X but Y、pivotal、crucial、testament、underscores 等结构性 AI 腔，human_tone 不得高于 3 分。
   **证据要求**：human_tone ≤4 时，必须在 human_tone_evidence 中引用**至少一句原文**（≤80 字符）作为扣分证据；human_tone = 5 时给空字符串。

只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释：
{
  "scores": {
    "vocabulary_match": 1-5,
    "sentence_valid": 1-5,
    "exercise_accuracy": 1-5,
    "word_count": 1-5,
    "difficulty_match": 1-5,
    "template_ratio": 1-5,
    "vocab_coverage": 1-5,
    "human_tone": 1-5
  },
  "human_tone_evidence": "human_tone ≤4 时引用的一句原文证据，否则空字符串",
  "suggestions": "一句到两句可执行的改进建议（不超过 60 字）"
}`;

function todayInChina() {
  const now = new Date();
  const utc8 = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return utc8.toISOString().slice(0, 10);
}

function readDaily() {
  if (!fs.existsSync(IN_FILE)) {
    throw new Error('找不到 daily.json，请先生成内容');
  }
  return JSON.parse(fs.readFileSync(IN_FILE, 'utf8'));
}

function essayText(data) {
  const paragraphs = data && data.article && data.article.paragraphs;
  if (Array.isArray(paragraphs)) {
    return paragraphs.map(function (p) { return (p && p.en) || ''; }).join(' ');
  }
  // 兼容旧结构
  return (data && data.article && data.article.essay && data.article.essay.en) || '';
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function essaySentences(data) {
  const text = essayText(data).replace(/\s+/g, ' ').trim();
  if (!text) return [];
  return text.split(/(?<=[.!?])\s+/).map(function (s) { return s.trim(); }).filter(Boolean);
}

/**
 * 句长/句式硬指标：给裁判提供事实，也供 generate 的自纠错做确定性判断。
 * 约束：约 60% 短句；最多 1 句 >30 词；段首不重复；禁止模板化开头。
 */
function sentenceStats(data) {
  const sentences = essaySentences(data);
  const lengths = sentences.map(countWords);
  const total = sentences.length;
  const short15 = lengths.filter(function (n) { return n <= 15; }).length;
  const long30 = lengths.filter(function (n) { return n > 30; }).length;
  const shortRatio = total ? short15 / total : 0;
  const avgWords = total ? lengths.reduce(function (a, b) { return a + b; }, 0) / total : 0;

  const paragraphs = data && data.article && Array.isArray(data.article.paragraphs)
    ? data.article.paragraphs
    : [];
  const counts = {};
  const banned = [];
  paragraphs.forEach(function (p) {
    const text = String((p && p.en) || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const words = text.split(' ');
    const two = words.slice(0, 2).join(' ').toLowerCase();
    if (two) counts[two] = (counts[two] || 0) + 1;
    const four = words.slice(0, 4).join(' ').toLowerCase().replace(/^[^a-z]+/, '');
    if (/^(with the development|while some people|nowadays|in recent years|in modern society)/.test(four)) {
      banned.push(four);
    }
  });
  const duplicateOpenings = Object.keys(counts).filter(function (key) { return counts[key] > 1; });

  // 模板句占比：按“句子”统计，而不是只看段首。
  const templatePattern = /^(with the development|while some people|nowadays|in recent years|in modern society|every coin has two sides|it is widely believed)/i;
  let templateSentences = 0;
  sentences.forEach(function (sentence) {
    const head = sentence.replace(/^[^a-zA-Z]+/, '').split(/\s+/).slice(0, 5).join(' ').toLowerCase();
    if (templatePattern.test(head)) templateSentences += 1;
  });
  const templateRatio = total ? templateSentences / total : 0;

  const styleViolation = long30 > 1
    || (total >= 4 && shortRatio < 0.6)
    || (total > 0 && templateRatio > 0.3)
    || duplicateOpenings.length > 0
    || banned.length > 0;

  return {
    sentenceCount: total,
    short15: short15,
    long30: long30,
    shortRatio: Math.round(shortRatio * 100) / 100,
    avgWords: Math.round(avgWords * 10) / 10,
    templateSentences: templateSentences,
    templateRatio: Math.round(templateRatio * 100) / 100,
    bannedOpenings: banned,
    duplicateOpenings: duplicateOpenings,
    styleViolation: styleViolation
  };
}

/** 词形命中：允许 -s/-es/-ed/-ing/-ly 等简单变形，按词干前缀匹配。 */
function wordAppears(word, text) {
  const w = String(word || '').toLowerCase().trim();
  if (!w) return false;
  const haystack = String(text || '').toLowerCase();
  if (haystack.indexOf(w) !== -1) return true;
  const stem = w.replace(/(ies|ing|ed|es|s|ly)$/i, '');
  return stem.length >= 4 && haystack.indexOf(stem) !== -1;
}

/**
 * 结构性 AI 腔的客观探测：给裁判提供事实，也用于 human_tone 的校准兜底。
 * 只查「表达层」问题，不碰 template_ratio 负责的套话句占比，避免重复扣分。
 */
function humanToneSignals(data) {
  const text = essayText(data);
  const collect = function (pattern) {
    const out = [];
    const re = new RegExp(pattern.source, pattern.flags.indexOf('g') === -1 ? pattern.flags + 'g' : pattern.flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push(m[0]);
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
    return out;
  };

  const notXButY = collect(/\bnot\s+(?:just\s+|merely\s+|simply\s+)?[a-z][^,.;:!?]{0,60}?\s+but\b/i)
    .concat(collect(/\bit(?:'s|\s+is)\s+not\s+(?:about|just)\b/i));
  const inflated = collect(/\b(?:pivotal|crucial|vital|significant|testament|underscores?|evolving landscape)\b/i);
  const ingTail = collect(/\b(?:highlighting|reflecting|showcasing|contributing to)\b/i);
  const filler = collect(/\b(?:in order to|due to the fact that|at this point in time)\b/i);
  const emDashCount = (text.match(/—/g) || []).length;

  return {
    notXButY: notXButY,
    inflatedWords: inflated,
    ingTail: ingTail,
    fillerPhrases: filler,
    emDashCount: emDashCount,
    emDashOverLimit: emDashCount > 1,
    // 任务规定的校准触发项：not X but Y + 空洞拔高词
    calibrationHit: notXButY.length > 0 || inflated.length > 0
  };
}

/** 先做客观检测，给裁判模型提供事实依据，减少“拍脑袋打分”。 */
function objectiveChecks(data) {
  const essay = essayText(data);
  const words = Array.isArray(data.vocabulary) ? data.vocabulary : [];
  const missing = [];
  words.forEach(function (item) {
    if (!item || !item.word) return;
    if (!wordAppears(item.word, essay)) missing.push(item.word);
  });

  const details = Array.isArray(data.detailQuestions) ? data.detailQuestions : [];
  const badAnswers = [];
  details.forEach(function (q, idx) {
    const answer = String((q && q.answer) || '').trim().charAt(0).toUpperCase();
    const options = Array.isArray(q && q.options) ? q.options : [];
    if (options.length < 4 || 'ABCD'.indexOf(answer) === -1) badAnswers.push(idx + 1);
  });

  const essayWords = countWords(essay);
  return {
    essayWordCount: essayWords,
    vocabularyCount: words.length,
    missingWords: missing,
    detailQuestionCount: details.length,
    badAnswerIndexes: badAnswers,
    wordCountOutOfRange: essayWords < 150 || essayWords > 170,
    sentenceStats: sentenceStats(data),
    humanTone: humanToneSignals(data)
  };
}

function buildJudgeInput(data, checks) {
  const compact = {
    topic: data.article && data.article.topic,
    paragraphs: data.article && data.article.paragraphs,
    vocabulary: data.vocabulary,
    longSentence: data.longSentence,
    grammar: data.grammar,
    detailQuestions: data.detailQuestions,
    translation: data.translation
  };
  return [
    '【客观检测（供参考，不直接决定分数）】',
    JSON.stringify(checks),
    '',
    '【今日内容】',
    JSON.stringify(compact)
  ].join('\n');
}

function extractJsonObject(raw) {
  let text = String(raw == null ? '' : raw).trim();
  text = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('裁判输出中没有 JSON 对象');
  }
  return text.slice(start, end + 1);
}

function normalizeScores(scores) {
  const keys = SCORE_KEYS;
  const out = {};
  keys.forEach(function (key) {
    const value = Number(scores && scores[key]);
    if (!Number.isFinite(value) || value < 1 || value > 5) {
      throw new Error('评分字段非法：' + key + '=' + (scores ? scores[key] : undefined));
    }
    out[key] = Math.round(value);
  });
  return out;
}

/** 确定性兜底：句式硬伤/词数越界/模板句超量/结构性 AI 腔时，主动压低对应维度。 */
function applyStyleGate(scores, checks) {
  const out = Object.assign({}, scores);
  if (checks && checks.sentenceStats && checks.sentenceStats.styleViolation) {
    out.difficulty_match = Math.min(out.difficulty_match, 2);
  }
  if (checks && checks.sentenceStats && checks.sentenceStats.templateRatio > 0.3) {
    out.template_ratio = Math.min(out.template_ratio, 2);
  }
  if (checks && checks.wordCountOutOfRange) {
    out.word_count = Math.min(out.word_count, 2);
  }
  // 校准规则：出现 not X but Y / pivotal / crucial / testament / underscores 等，human_tone 不得高于 3。
  if (out.human_tone != null && checks && checks.humanTone && checks.humanTone.calibrationHit) {
    out.human_tone = Math.min(out.human_tone, 3);
  }
  return out;
}

function buildReport(data, scores, suggestions, model, checks, humanToneEvidence) {
  const total = Object.keys(scores).reduce(function (sum, key) { return sum + scores[key]; }, 0);
  const styleViolation = !!(checks && checks.sentenceStats && checks.sentenceStats.styleViolation);
  const weakNewDimensions = scores.template_ratio <= 2 || scores.vocab_coverage <= 2 || scores.human_tone <= 2;
  const evidenceText = String(humanToneEvidence || '').trim().slice(0, 160);
  return {
    ok: true,
    date: data.date || todayInChina(),
    generatedAt: new Date().toISOString(),
    model: model,
    dimensions: SCORE_KEYS.slice(),
    scores: scores,
    total: total,
    max: MAX_SCORE,
    suggestions: String(suggestions || '').trim().slice(0, 120),
    human_tone_evidence: evidenceText || (scores.human_tone <= 4 ? '（裁判未提供原文证据）' : ''),
    evidence: checks,
    low_quality: total < LOW_SCORE_THRESHOLD || styleViolation || weakNewDimensions,
    style_violation: styleViolation
  };
}

function writeReport(report) {
  fs.writeFileSync(TMP_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.renameSync(TMP_FILE, OUT_FILE);
}

function requestViaCurl(apiKey, model, messages) {
  const body = JSON.stringify({
    model: model,
    temperature: 0.2,
    max_tokens: 800,
    messages: messages
  });
  const out = execFileSync('curl', [
    '-sS', '--max-time', '120',
    '-H', 'Authorization: Bearer ' + apiKey,
    '-H', 'Content-Type: application/json',
    '--data-binary', body,
    BASE_URL + '/chat/completions'
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 130000 });

  let json;
  try {
    json = JSON.parse(out);
  } catch (err) {
    throw new Error('curl 返回不是 JSON：' + String(out).slice(0, 200));
  }
  if (json.error) throw new Error('API error: ' + (json.error.message || JSON.stringify(json.error)));
  const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!content) throw new Error('curl 返回中没有 content');
  return content;
}

async function judge(apiKey, model, data, checks) {
  const client = new OpenAI({
    apiKey: apiKey,
    baseURL: BASE_URL,
    timeout: 180000,
    maxRetries: 2
  });

  const messages = [
    { role: 'system', content: JUDGE_PROMPT },
    { role: 'user', content: buildJudgeInput(data, checks) }
  ];

  let raw;
  try {
    const completion = await client.chat.completions.create({
      model: model,
      temperature: 0.2,
      max_tokens: 800,
      messages: messages
    });
    raw = completion
      && completion.choices
      && completion.choices[0]
      && completion.choices[0].message
      && completion.choices[0].message.content;
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (!/Connection error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|EAI_AGAIN/i.test(msg)) throw err;
    // 与 generate.js 相同：runner 上 SDK 会被间歇性重置，curl 兜底。
    console.log('[eval] SDK 连接失败，改用 curl 兜底…');
    raw = requestViaCurl(apiKey, model, messages);
  }

  if (!raw) throw new Error('裁判模型没有返回内容');

  let parsed;
  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    throw new Error('裁判 JSON 解析失败：' + err.message + '；片段：' + String(raw).slice(0, 200));
  }

  return {
    scores: normalizeScores(parsed.scores),
    suggestions: parsed.suggestions,
    humanToneEvidence: parsed.human_tone_evidence
  };
}

/** 完整评测：客观检测 → 裁判打分 → 确定性风格/词数/人味压低 → 报告。 */
async function evaluate(data, apiKey, model) {
  const checks = objectiveChecks(data);
  const result = await judge(apiKey, model, data, checks);
  const scores = applyStyleGate(result.scores, checks);
  return buildReport(data, scores, result.suggestions, model, checks, result.humanToneEvidence);
}

function buildFailureReport(data, model, err) {
  let checks = null;
  try { checks = data ? objectiveChecks(data) : null; } catch (e) { checks = null; }
  return {
    ok: false,
    date: (data && data.date) || todayInChina(),
    generatedAt: new Date().toISOString(),
    model: model,
    error: String(err && err.message ? err.message : err).slice(0, 300),
    scores: null,
    dimensions: SCORE_KEYS.slice(),
    total: null,
    max: MAX_SCORE,
    suggestions: '',
    human_tone_evidence: '',
    evidence: checks,
    low_quality: false
  };
}

async function main() {
  const apiKey = process.env.DOUBAO_API_KEY;
  const model = process.env.DOUBAO_MODEL || DEFAULT_MODEL;
  const startedAt = Date.now();

  try {
    const data = readDaily();

    if (!apiKey) throw new Error('缺少环境变量 DOUBAO_API_KEY');

    const report = await evaluate(data, apiKey, model);
    writeReport(report);

    console.log('[eval] 评分：' + JSON.stringify(report.scores));
    console.log('[eval] 总分：' + report.total + '/' + MAX_SCORE + (report.low_quality ? '（偏低）' : ''));
    console.log('[eval] 建议：' + report.suggestions);
    console.log('[eval] 已写入：' + OUT_FILE + '（耗时 ' + Math.round((Date.now() - startedAt) / 1000) + 's）');
    process.exit(0);
  } catch (err) {
    // 评测失败不阻塞内容发布：写一份 ok:false 的报告，前端会显示“质检暂不可用”。
    const message = err && err.message ? err.message : String(err);
    console.error('[eval] 评测失败：' + message);
    try {
      let data = null;
      try { data = readDaily(); } catch (e) { data = null; }
      writeReport(buildFailureReport(data, model, err));
      console.log('[eval] 已写入失败报告：' + OUT_FILE);
    } catch (writeErr) {
      console.error('[eval] 写报告也失败：' + (writeErr && writeErr.message));
      process.exit(1);
    }
    process.exit(0);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  extractJsonObject: extractJsonObject,
  normalizeScores: normalizeScores,
  objectiveChecks: objectiveChecks,
  sentenceStats: sentenceStats,
  humanToneSignals: humanToneSignals,
  applyStyleGate: applyStyleGate,
  buildReport: buildReport,
  buildFailureReport: buildFailureReport,
  evaluate: evaluate,
  writeReport: writeReport,
  wordAppears: wordAppears,
  countWords: countWords,
  SCORE_KEYS: SCORE_KEYS,
  LOW_SCORE_THRESHOLD: LOW_SCORE_THRESHOLD,
  MAX_SCORE: MAX_SCORE
};
