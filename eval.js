'use strict';

/**
 * 每日内容质检（Evals）
 * 读取 daily.json，调用豆包模型扮演「四级教研主任」按 Rubric 打分，
 * 输出 eval-report.json（满分 20）。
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

const MAX_SCORE = 25;

const JUDGE_PROMPT = `你是一位资深的大学英语四级教研主任，负责给「每日精读」内容做质检。
请严格按下面的 Rubric 给内容打分，每项 1-5 分（1=差，3=合格，5=优秀）：

1. vocabulary_match：给出的 10 个核心词是否全部出现在范文原文中（词形变化可视为命中），且是否属于四级高频词而非初中基础词。
2. sentence_valid：长难句的主谓宾拆解（含第二分句，如有）是否准确，中文翻译是否与句子对应。
3. exercise_accuracy：细节题的答案是否唯一，解析是否正确，干扰项是否合理（有没有“原文没提”的脑补项）。
4. word_count：全文词数是否在 150-170 之间（参考给出的客观词数，容忍连字符/缩写的差异）。
5. difficulty_match：整体难度是否符合“大学英语四级偏上”。如果大量出现六级/考研超纲词、长难句过于晦涩，或反过来通篇初中词汇，都要打低分。

只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释：
{
  "scores": {
    "vocabulary_match": 1-5,
    "sentence_valid": 1-5,
    "exercise_accuracy": 1-5,
    "word_count": 1-5,
    "difficulty_match": 1-5
  },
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

/** 词形命中：允许 -s/-es/-ed/-ing/-ly 等简单变形，按词干前缀匹配。 */
function wordAppears(word, text) {
  const w = String(word || '').toLowerCase().trim();
  if (!w) return false;
  const haystack = String(text || '').toLowerCase();
  if (haystack.indexOf(w) !== -1) return true;
  const stem = w.replace(/(ies|ing|ed|es|s|ly)$/i, '');
  return stem.length >= 4 && haystack.indexOf(stem) !== -1;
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

  return {
    essayWordCount: countWords(essay),
    vocabularyCount: words.length,
    missingWords: missing,
    detailQuestionCount: details.length,
    badAnswerIndexes: badAnswers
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
  const keys = ['vocabulary_match', 'sentence_valid', 'exercise_accuracy', 'word_count', 'difficulty_match'];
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

function buildReport(data, scores, suggestions, model, checks) {
  const total = Object.keys(scores).reduce(function (sum, key) { return sum + scores[key]; }, 0);
  return {
    ok: true,
    date: data.date || todayInChina(),
    generatedAt: new Date().toISOString(),
    model: model,
    scores: scores,
    total: total,
    max: MAX_SCORE,
    suggestions: String(suggestions || '').trim().slice(0, 120),
    evidence: checks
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
    suggestions: parsed.suggestions
  };
}

async function main() {
  const apiKey = process.env.DOUBAO_API_KEY;
  const model = process.env.DOUBAO_MODEL || DEFAULT_MODEL;
  const startedAt = Date.now();

  try {
    const data = readDaily();
    const checks = objectiveChecks(data);

    if (!apiKey) throw new Error('缺少环境变量 DOUBAO_API_KEY');

    const result = await judge(apiKey, model, data, checks);
    const report = buildReport(data, result.scores, result.suggestions, model, checks);
    writeReport(report);

    console.log('[eval] 评分：' + JSON.stringify(report.scores));
    console.log('[eval] 总分：' + report.total + '/' + MAX_SCORE);
    console.log('[eval] 建议：' + report.suggestions);
    console.log('[eval] 已写入：' + OUT_FILE + '（耗时 ' + Math.round((Date.now() - startedAt) / 1000) + 's）');
    process.exit(0);
  } catch (err) {
    // 评测失败不阻塞内容发布：写一份 ok:false 的报告，前端会显示“质检暂不可用”。
    const message = err && err.message ? err.message : String(err);
    console.error('[eval] 评测失败：' + message);
    try {
      let date = todayInChina();
      try { date = readDaily().date || date; } catch (e) { /* ignore */ }
      writeReport({
        ok: false,
        date: date,
        generatedAt: new Date().toISOString(),
        model: model,
        error: message.slice(0, 300),
        scores: null,
        total: null,
        max: MAX_SCORE,
        suggestions: ''
      });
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
  wordAppears: wordAppears,
  countWords: countWords
};
