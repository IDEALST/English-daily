'use strict';

/**
 * 每日内容质检（Evals）
 * 读取 daily.json，调用豆包模型扮演「四级教研主任」按 Rubric 打分，
 * 输出 eval-report.json（9 维、满分 = 维度数 × 5）；由 generate.js 调用，也可手动运行。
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

/** 评分维度清单（顺序即裁判 Prompt 与报告 dimensions 的顺序）。 */
const SCORE_KEYS = [
  'vocabulary_match',
  'sentence_valid',
  'exercise_accuracy',
  'word_count',
  'difficulty_match',
  'template_ratio',
  'vocab_coverage',
  'human_tone',
  'exam_alignment'
];

/** 满分与重写阈值一律动态计算：新增/删除维度时不需要再改数字。 */
const MAX_SCORE = SCORE_KEYS.length * 5;
const LOW_SCORE_THRESHOLD = Math.round(MAX_SCORE * 0.82);

/** 词数区间（目标 250 词）：区间内 5 分，偏差 ≤20 词 4 分，明显超出 ≤3 分。 */
const WORD_MIN = 230;
const WORD_MAX = 270;
const WORD_TOLERANCE = 20;

/** 生词上限（250 词下生词率约 8%–9%）。 */
const VOCAB_HARD_LIMIT = 22;

/** 裁判采样温度：低温防幻觉，固定在 0.1–0.2 区间。 */
const JUDGE_TEMPERATURE = 0.15;

/**
 * 紧凑评分卡：只列维度 + 1–5 整数分 + 每项最多 1 句短证据（≤20 词）。
 * 不要求模型算总分（总分由 eval.js 确定性累加），证据不足时要求给保守分。
 */
const JUDGE_PROMPT = `你是资深大学英语四级教研主任，给「每日精读」内容质检。
按下面 9 个维度各打 1–5 的整数分（1=差，3=合格，5=优秀），每维只给 1 句短证据（≤20 词）。
证据不足时给保守分（3 或更低），不要猜测、不要拔高；不要计算总分。

1. vocabulary_match：10 个核心词是否全部出现在范文（词形变化算命中），且属四级高频词。
2. sentence_valid：长难句主谓宾（含第二分句）拆解与中文翻译是否准确。
3. exercise_accuracy：细节题与主旨题答案是否唯一、解析是否成立；主旨题干扰项不能只是局部细节。
4. word_count：全文 230–270 词得 5；偏差 ≤20 词得 4；明显超出得 ≤3。
5. difficulty_match：语言难度是否四级偏上（只看语言，不看选题）；>30 词长句多于 1 句、短句 ≤15 词占比 <60%、段首重复或模板开头时 ≤2。
6. template_ratio：套话句（With the development of / Every coin has two sides / While some people / Nowadays / In recent years / In modern society / It is widely believed）占比 >30% 得 ≤2；10%–30% 得 3–4；<10% 得 4–5。
7. vocab_coverage：超四级大纲生词 ≤20–22 个且都落在当天 vocabulary 中；vocabulary 之外超纲词越多分越低。
8. human_tone：只看结构性 AI 腔（not X but Y、强行三段式、句尾 -ing 堆叠、pivotal/crucial/vital/significant/testament/underscores/evolving landscape、copula avoidance、filler phrases、破折号滥用）；套话句占比归 template_ratio，不重复扣分。命中 not X but Y 或空洞拔高词时 ≤3。
9. exam_alignment：只看选题与讨论层次像不像四六级真题（不看语言难度）。5=典型四六级题材且有机制/数据/政策视角；4=方向对但略浅；3=能学但像校园随笔；≤2=偏门或纯校园小事。

只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释：
{
  "scores": { "vocabulary_match": 1-5, "sentence_valid": 1-5, "exercise_accuracy": 1-5, "word_count": 1-5, "difficulty_match": 1-5, "template_ratio": 1-5, "vocab_coverage": 1-5, "human_tone": 1-5, "exam_alignment": 1-5 },
  "evidence": { "vocabulary_match": "≤20 词", "sentence_valid": "≤20 词", "exercise_accuracy": "≤20 词", "word_count": "≤20 词", "difficulty_match": "≤20 词", "template_ratio": "≤20 词", "vocab_coverage": "≤20 词", "human_tone": "≤20 词", "exam_alignment": "≤20 词" },
  "suggestions": "一到两句可执行建议（不超过 60 字）"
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
  let mainIdeaCount = 0;
  details.forEach(function (q, idx) {
    const answer = String((q && q.answer) || '').trim().charAt(0).toUpperCase();
    const options = Array.isArray(q && q.options) ? q.options : [];
    if (options.length < 4 || 'ABCD'.indexOf(answer) === -1) badAnswers.push(idx + 1);
    if (String((q && q.type) || '').trim().toLowerCase() === 'main_idea') mainIdeaCount += 1;
  });

  const essayWords = countWords(essay);
  const overLimit = essayWords < WORD_MIN ? WORD_MIN - essayWords : (essayWords > WORD_MAX ? essayWords - WORD_MAX : 0);
  return {
    essayWordCount: essayWords,
    wordCountRange: [WORD_MIN, WORD_MAX],
    wordCountDelta: overLimit,
    vocabularyCount: words.length,
    missingWords: missing,
    detailQuestionCount: details.length,
    mainIdeaQuestionCount: mainIdeaCount,
    badAnswerIndexes: badAnswers,
    wordCountOutOfRange: overLimit > 0,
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

/** 每维一句短证据（≤20 词）：只做长度裁剪，缺失不报错（旧报告/保守输出都能吃）。 */
function normalizeEvidence(evidence) {
  const out = {};
  if (!evidence || typeof evidence !== 'object') return out;
  SCORE_KEYS.forEach(function (key) {
    const raw = typeof evidence[key] === 'string' ? evidence[key].trim() : '';
    if (!raw) return;
    const words = raw.split(/\s+/).filter(Boolean);
    out[key] = (words.length > 20 ? words.slice(0, 20).join(' ') : raw).slice(0, 160);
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
  // 词数：230–270 内 5 分；偏差 ≤20 词封顶 4；明显超出封顶 3。
  if (checks && checks.wordCountOutOfRange && out.word_count != null) {
    const delta = Number(checks.wordCountDelta) || 0;
    out.word_count = Math.min(out.word_count, delta > WORD_TOLERANCE ? 3 : 4);
  }
  // 主旨题缺席：exercise_accuracy 不得高于 3（题目体系不完整）。
  if (out.exercise_accuracy != null && checks && checks.mainIdeaQuestionCount === 0) {
    out.exercise_accuracy = Math.min(out.exercise_accuracy, 3);
  }
  // 校准规则：出现 not X but Y / pivotal / crucial / testament / underscores 等，human_tone 不得高于 3。
  if (out.human_tone != null && checks && checks.humanTone && checks.humanTone.calibrationHit) {
    out.human_tone = Math.min(out.human_tone, 3);
  }
  return out;
}

function buildReport(data, scores, suggestions, model, checks, humanToneEvidence, dimensionEvidence) {
  const total = Object.keys(scores).reduce(function (sum, key) { return sum + scores[key]; }, 0);
  const styleViolation = !!(checks && checks.sentenceStats && checks.sentenceStats.styleViolation);
  const weakNewDimensions = scores.template_ratio <= 2
    || scores.vocab_coverage <= 2
    || scores.human_tone <= 2
    || scores.exam_alignment <= 2;
  const evidenceText = String(humanToneEvidence || '').trim().slice(0, 160);
  const dimEvidence = normalizeEvidence(dimensionEvidence);
  return {
    ok: true,
    date: data.date || todayInChina(),
    generatedAt: new Date().toISOString(),
    model: model,
    dimensions: SCORE_KEYS.slice(),
    scores: scores,
    total: total,
    max: MAX_SCORE,
    low_score_threshold: LOW_SCORE_THRESHOLD,
    suggestions: String(suggestions || '').trim().slice(0, 120),
    human_tone_evidence: evidenceText || dimEvidence.human_tone || (scores.human_tone <= 4 ? '（裁判未提供原文证据）' : ''),
    dimension_evidence: dimEvidence,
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
    temperature: JUDGE_TEMPERATURE,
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
      temperature: JUDGE_TEMPERATURE,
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
    scores: normalizeScores(fillConservativeScores(parsed.scores)),
    suggestions: parsed.suggestions,
    humanToneEvidence: parsed.human_tone_evidence,
    dimensionEvidence: parsed.evidence
  };
}

/**
 * 裁判漏维度（尤其新加的 exam_alignment）时补保守分 3，而不是让整份评测失败。
 * 只补「缺失 / 非数字」，越界数值（<1 或 >5）仍交给 normalizeScores 抛错暴露问题。
 */
function fillConservativeScores(scores) {
  const out = {};
  const src = scores && typeof scores === 'object' ? scores : {};
  SCORE_KEYS.forEach(function (key) {
    const raw = src[key];
    const missing = raw == null || raw === '' || typeof raw === 'boolean';
    out[key] = !missing && Number.isFinite(Number(raw)) ? raw : 3;
  });
  return out;
}

/** 完整评测：客观检测 → 裁判打分 → 确定性风格/词数/人味压低 → 报告。 */
async function evaluate(data, apiKey, model) {
  const checks = objectiveChecks(data);
  const result = await judge(apiKey, model, data, checks);
  const scores = applyStyleGate(result.scores, checks);
  return buildReport(data, scores, result.suggestions, model, checks, result.humanToneEvidence, result.dimensionEvidence);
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
  normalizeEvidence: normalizeEvidence,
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
  MAX_SCORE: MAX_SCORE,
  WORD_MIN: WORD_MIN,
  WORD_MAX: WORD_MAX,
  VOCAB_HARD_LIMIT: VOCAB_HARD_LIMIT,
  JUDGE_TEMPERATURE: JUDGE_TEMPERATURE,
  JUDGE_PROMPT: JUDGE_PROMPT
};
