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
// 裁判默认模型与生成端保持一致，统一用 lite；需要更强模型时用 DOUBAO_JUDGE_MODEL 显式覆盖。
const DEFAULT_MODEL = 'doubao-seed-2-1-lite-260915';
const IN_FILE = path.join(__dirname, 'daily.json');
const OUT_FILE = path.join(__dirname, 'eval-report.json');
const TMP_FILE = path.join(__dirname, '.eval-report.tmp.json');

/** 评分维度清单（顺序即报告 dimensions 的顺序，前端与旧报告都依赖这 9 个键）。 */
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

/** 裁判模型只评语义维度（需要读懂内容才能判断）。 */
const SEMANTIC_KEYS = [
  'sentence_valid',
  'exercise_accuracy',
  'difficulty_match',
  'human_tone',
  'exam_alignment'
];

/** 客观维度一律由代码计算（词数 / 句长 / 模板占比 / 词汇命中 / 生词超量 / 破折号 / 违禁词）。 */
const OBJECTIVE_KEYS = [
  'vocabulary_match',
  'word_count',
  'template_ratio',
  'vocab_coverage'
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

/** 裁判输出只有 5 个维度 + 每维一句短证据，480 token 足够，避免为无用解释付费。 */
const JUDGE_MAX_TOKENS = 480;

/**
 * 句长口径（放松版）：以自然节奏为主，不再强制“短句 ≥60% / 最多 1 句 >30 词”。
 * 只有明显失控才判 styleViolation：超长句总量过多、连续多句超长、几乎没有短句。
 */
const SHORT_SENTENCE_WORDS = 15;
const LONG_SENTENCE_WORDS = 30;
const MAX_LONG_SENTENCES = 3;
const MAX_CONSECUTIVE_LONG = 2;
const MIN_SHORT_RATIO_FLOOR = 0.2;
const TEMPLATE_RATIO_LIMIT = 0.3;

/** 明显属于初中级基础词、不该进核心词汇表（与生成端提示一致）。 */
const BASIC_VOCAB_WORDS = ['skip', 'ban', 'good', 'big', 'bad', 'very', 'nice', 'thing', 'get', 'make'];

/**
 * 估算“超纲生词”用的常见长词白名单：这些词长度 ≥9 但属于四级常见词，不计入候选。
 * 没有内置四级词表，只能用“长度 ≥9 且不在当天 vocabulary 中”的候选量做下限估算。
 */
const COMMON_LONG_WORDS = [
  'education', 'educational', 'technology', 'technologies', 'government', 'governments',
  'environment', 'environmental', 'information', 'important', 'difference', 'different',
  'difficult', 'difficulty', 'understand', 'understanding', 'experience', 'experiences',
  'generation', 'generations', 'population', 'production', 'professional', 'opportunity',
  'opportunities', 'development', 'developments', 'management', 'performance', 'investment',
  'investments', 'researchers', 'scientists', 'scientific', 'countries', 'community',
  'communities', 'activities', 'traditional', 'traditionally', 'international', 'national',
  'increasing', 'increasingly', 'decreasing', 'companies', 'businesses', 'employees',
  'employers', 'consumers', 'customers', 'materials', 'resources', 'conditions', 'situations',
  'questions', 'problems', 'solutions', 'attention', 'connection', 'connections', 'knowledge',
  'behaviour', 'behavior', 'communication', 'communications', 'psychology', 'psychological',
  'financial', 'economics', 'political', 'politician', 'politicians', 'president',
  'presidential', 'minister', 'ministers', 'officials', 'authorities', 'regulation',
  'regulations', 'legislation', 'parliament', 'university', 'universities', 'everything',
  'something', 'sometimes', 'therefore', 'meanwhile', 'furthermore', 'nevertheless',
  'nonetheless', 'themselves', 'ourselves', 'yourselves', 'classroom', 'individual',
  'individuals', 'particular', 'especially', 'generally', 'typically', 'completely',
  'definitely', 'seriously', 'obviously', 'basically', 'literally', 'background',
  'throughout', 'everything', 'publishing', 'published', 'publishes', 'reporting',
  'reported', 'reports', 'continues', 'continued', 'continuing', 'remaining', 'beginning',
  'concerned', 'concerning', 'considered', 'considering', 'expected', 'expecting',
  'supporting', 'supported', 'supporters', 'providing', 'provided', 'provides'
];

/**
 * 紧凑评分卡：裁判只评 5 个语义维度 + 每项最多 1 句短证据（≤20 词）。
 * 客观项（词数 / 句长 / 模板占比 / 词汇命中 / 生词超量 / 破折号 / 违禁词）由代码计算，
 * 模型不算总分、也不要复述客观项。
 */
const JUDGE_PROMPT = `你是资深大学英语四级教研主任，给「每日精读」内容质检。
只评下面 5 个语义维度，各打 1–5 的整数分（1=差，3=合格，5=优秀），每维只给 1 句短证据（≤20 词）。
证据不足时给保守分（3 或更低），不要猜测、不要拔高；不要计算总分。
词数、句长统计、模板句占比、生词量、词汇是否命中、破折号等客观指标已由程序计算，你不要评，也不要写进证据。

1. sentence_valid：长难句主谓宾（含第二分句）拆解与中文翻译是否准确。
2. exercise_accuracy：细节题与主旨题答案是否唯一、解析是否成立；主旨题干扰项不能只是局部细节。
3. difficulty_match：语言难度是否四级偏上、节奏是否自然（只看语言，不看选题）；通篇都是超长复合句、读起来费劲时 ≤2。
4. human_tone：只看结构性 AI 腔（not X but Y、强行三段式、句尾 -ing 堆叠、pivotal/crucial/vital/significant/testament/underscores/evolving landscape、copula avoidance、filler phrases）；套话句占比不归这里，不重复扣分。命中 not X but Y 或空洞拔高词时 ≤3。
5. exam_alignment：只看选题与讨论层次像不像四六级真题（不看语言难度）。5=典型四六级题材且有机制/数据/政策视角；4=方向对但略浅；3=能学但像校园随笔；≤2=偏门或纯校园小事。

只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释：
{
  "scores": { "sentence_valid": 1-5, "exercise_accuracy": 1-5, "difficulty_match": 1-5, "human_tone": 1-5, "exam_alignment": 1-5 },
  "evidence": { "sentence_valid": "≤20 词", "exercise_accuracy": "≤20 词", "difficulty_match": "≤20 词", "human_tone": "≤20 词", "exam_alignment": "≤20 词" },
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
 * 句长/句式客观指标：给报告提供事实，也供重写判定做确定性判断。
 * 口径已放松：短句比例不再硬性要求（自然节奏优先），只有“超长句太多 / 连续多句超长 /
 * 几乎没有短句 / 模板句超量 / 段首重复或违禁开头”才算 styleViolation。
 */
function sentenceStats(data) {
  const sentences = essaySentences(data);
  const lengths = sentences.map(countWords);
  const total = sentences.length;
  const short15 = lengths.filter(function (n) { return n <= SHORT_SENTENCE_WORDS; }).length;
  const long30 = lengths.filter(function (n) { return n > LONG_SENTENCE_WORDS; }).length;
  const shortRatio = total ? short15 / total : 0;
  const avgWords = total ? lengths.reduce(function (a, b) { return a + b; }, 0) / total : 0;

  // 连续超长句的最长游程：自然节奏下偶尔出现长句没问题，连续多句才是硬伤。
  let longRun = 0;
  let longRunMax = 0;
  lengths.forEach(function (n) {
    if (n > LONG_SENTENCE_WORDS) {
      longRun += 1;
      if (longRun > longRunMax) longRunMax = longRun;
    } else {
      longRun = 0;
    }
  });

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

  const styleViolation = long30 > MAX_LONG_SENTENCES
    || longRunMax > MAX_CONSECUTIVE_LONG
    || (total >= 4 && shortRatio < MIN_SHORT_RATIO_FLOOR)
    || (total > 0 && templateRatio > TEMPLATE_RATIO_LIMIT)
    || duplicateOpenings.length > 0
    || banned.length > 0;

  return {
    sentenceCount: total,
    short15: short15,
    long30: long30,
    longRunMax: longRunMax,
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

/**
 * 超纲生词的确定性估算：没有内置四级词表，只能取“长度 ≥9、不在当天 vocabulary、
 * 也不在常见长词白名单里”的去重词作为候选。它是下限估算，用于生词超量的闸门。
 */
function beyondSyllabusCandidates(data) {
  const essay = essayText(data).toLowerCase();
  const vocab = new Set();
  (Array.isArray(data && data.vocabulary) ? data.vocabulary : []).forEach(function (item) {
    const word = String((item && item.word) || '').toLowerCase().trim();
    if (word) vocab.add(word);
  });
  const whitelist = new Set(COMMON_LONG_WORDS);
  const seen = new Set();
  const tokens = essay.match(/[a-z']+/g) || [];
  tokens.forEach(function (token) {
    const word = token.replace(/^'+|'+$/g, '');
    if (word.length < 9) return;
    if (vocab.has(word) || whitelist.has(word)) return;
    seen.add(word);
  });
  return Array.from(seen);
}

/** 核心词汇表里混入的初中级基础词（生成端提示已禁止，代码侧做确定性兜底）。 */
function basicVocabHits(data) {
  const basic = new Set(BASIC_VOCAB_WORDS);
  const hits = [];
  (Array.isArray(data && data.vocabulary) ? data.vocabulary : []).forEach(function (item) {
    const word = String((item && item.word) || '').toLowerCase().trim();
    if (word && basic.has(word)) hits.push(word);
  });
  return hits;
}

/** 先做客观检测，给报告提供事实依据；这些指标全部由代码确定性计算，不交给裁判模型。 */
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
  const beyond = beyondSyllabusCandidates(data);
  return {
    essayWordCount: essayWords,
    wordCountRange: [WORD_MIN, WORD_MAX],
    wordCountDelta: overLimit,
    vocabularyCount: words.length,
    missingWords: missing,
    basicVocabHits: basicVocabHits(data),
    beyondSyllabusCandidates: beyond,
    beyondSyllabusCount: beyond.length,
    vocabHardLimit: VOCAB_HARD_LIMIT,
    vocabOverLimit: beyond.length > VOCAB_HARD_LIMIT,
    detailQuestionCount: details.length,
    mainIdeaQuestionCount: mainIdeaCount,
    badAnswerIndexes: badAnswers,
    wordCountOutOfRange: overLimit > 0,
    sentenceStats: sentenceStats(data),
    humanTone: humanToneSignals(data)
  };
}

/**
 * 裁判输入：只送内容本体 + 一句分工说明。
 * 客观指标不再整包塞给模型（避免它复述客观项、也省 prompt token）。
 */
function buildJudgeInput(data) {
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
    '【今日内容】',
    JSON.stringify(compact),
    '',
    '只评系统消息里的 5 个语义维度；客观指标已由程序计算，不要评、也不要写进证据。'
  ].join('\n');
}

/**
 * 客观维度打分（1–5 整数）：词数、模板占比、词汇命中、生词超量全部由代码计算，
 * 不再依赖裁判模型，避免同一份内容两次评测分数飘。
 */
function objectiveScores(checks) {
  const c = checks || {};
  const stats = c.sentenceStats || {};
  const out = {};

  // vocabulary_match：10 个核心词是否都出现在范文（词形变化算命中）。
  const missing = Array.isArray(c.missingWords) ? c.missingWords.length : 0;
  let vocabularyMatch = 5 - Math.min(4, missing);
  if (Array.isArray(c.basicVocabHits) && c.basicVocabHits.length) {
    vocabularyMatch = Math.min(vocabularyMatch, 4);
  }
  out.vocabulary_match = Math.max(1, vocabularyMatch);

  // word_count：230–270 内 5 分；偏差 ≤20 词 4 分；≤40 词 3 分；再远 2 分。
  const delta = Number(c.wordCountDelta) || 0;
  out.word_count = delta === 0 ? 5 : (delta <= WORD_TOLERANCE ? 4 : (delta <= WORD_TOLERANCE * 2 ? 3 : 2));

  // template_ratio：套话句占比；出现违禁开头直接压到 2。
  const ratio = Number(stats.templateRatio) || 0;
  let templateRatio = ratio < 0.1 ? 5 : (ratio <= 0.2 ? 4 : (ratio <= TEMPLATE_RATIO_LIMIT ? 3 : 2));
  if (Array.isArray(stats.bannedOpenings) && stats.bannedOpenings.length) {
    templateRatio = Math.min(templateRatio, 2);
  }
  out.template_ratio = templateRatio;

  // vocab_coverage：估算超纲生词量是否 ≤20–22（估算值，只在明显超量时压分）。
  const beyond = Number(c.beyondSyllabusCount) || 0;
  out.vocab_coverage = beyond <= Math.round(VOCAB_HARD_LIMIT * 0.6)
    ? 5
    : (beyond <= VOCAB_HARD_LIMIT ? 4 : (beyond <= Math.round(VOCAB_HARD_LIMIT * 1.5) ? 3 : 2));

  return out;
}

/** 客观维度的一句话证据（代码生成，≤20 词量级），保持 dimension_evidence 字段形状不变。 */
function objectiveEvidence(checks) {
  const c = checks || {};
  const stats = c.sentenceStats || {};
  const out = {};
  const missing = Array.isArray(c.missingWords) ? c.missingWords : [];
  out.vocabulary_match = missing.length
    ? '缺失 ' + missing.length + ' 词：' + missing.slice(0, 5).join(', ')
    : (c.vocabularyCount || 0) + ' 个核心词全部命中';
  out.word_count = '全文 ' + (c.essayWordCount || 0) + ' 词（区间 ' + WORD_MIN + '–' + WORD_MAX + '）';
  out.template_ratio = '模板句 ' + (stats.templateSentences || 0) + '/' + (stats.sentenceCount || 0) +
    '（' + Math.round((Number(stats.templateRatio) || 0) * 100) + '%）';
  out.vocab_coverage = '估算超纲长词 ' + (c.beyondSyllabusCount || 0) + ' 个（上限 ' + VOCAB_HARD_LIMIT + '）';
  return out;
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

/** 裁判只回 5 个语义维度：缺失补保守分 3，越界数值直接抛错暴露问题。 */
function normalizeJudgeScores(scores) {
  const out = {};
  const src = scores && typeof scores === 'object' ? scores : {};
  SEMANTIC_KEYS.forEach(function (key) {
    const raw = src[key];
    const missing = raw == null || raw === '' || typeof raw === 'boolean';
    if (missing) {
      out[key] = 3;
      return;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 1 || value > 5) {
      throw new Error('裁判评分字段非法：' + key + '=' + raw);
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
  if (checks && checks.sentenceStats && checks.sentenceStats.templateRatio > TEMPLATE_RATIO_LIMIT) {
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
  // 破折号滥用（>1 处）同样属于表达层硬伤，human_tone 不得高于 3。
  if (out.human_tone != null && checks && checks.humanTone && checks.humanTone.emDashOverLimit) {
    out.human_tone = Math.min(out.human_tone, 3);
  }
  return out;
}

/** usage 累加器：每次调用都记 prompt/completion token，报告里落盘、日志里打印总量。 */
function emptyUsage() {
  return { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function addUsage(acc, usage) {
  if (!usage) return acc;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  const total = Number(usage.total_tokens) || (prompt + completion);
  acc.calls += 1;
  acc.prompt_tokens += prompt;
  acc.completion_tokens += completion;
  acc.total_tokens += total;
  return acc;
}

function buildReport(data, scores, suggestions, model, checks, humanToneEvidence, dimensionEvidence, usage) {
  const total = Object.keys(scores).reduce(function (sum, key) { return sum + scores[key]; }, 0);
  const styleViolation = !!(checks && checks.sentenceStats && checks.sentenceStats.styleViolation);
  const weakNewDimensions = scores.template_ratio <= 2
    || scores.vocab_coverage <= 2
    || scores.human_tone <= 2
    || scores.exam_alignment <= 2;
  const evidenceText = String(humanToneEvidence || '').trim().slice(0, 160);
  // 客观维度证据由代码生成，语义维度证据来自裁判；字段形状与旧报告保持一致。
  const dimEvidence = Object.assign({}, objectiveEvidence(checks), normalizeEvidence(dimensionEvidence));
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
    score_sources: { objective: OBJECTIVE_KEYS.slice(), judge: SEMANTIC_KEYS.slice() },
    usage: { judge: usage || emptyUsage() },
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
    max_tokens: JUDGE_MAX_TOKENS,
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
  return { content: content, usage: json.usage || null };
}

/** 单次裁判请求：SDK 优先，连接类错误用 curl 兜底；统一返回 { content, usage }。 */
async function callJudgeModel(client, apiKey, model, messages) {
  try {
    const completion = await client.chat.completions.create({
      model: model,
      temperature: JUDGE_TEMPERATURE,
      max_tokens: JUDGE_MAX_TOKENS,
      messages: messages
    });
    const content = completion
      && completion.choices
      && completion.choices[0]
      && completion.choices[0].message
      && completion.choices[0].message.content;
    if (!content) throw new Error('裁判模型没有返回内容');
    return { content: content, usage: (completion && completion.usage) || null };
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (!/Connection error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|EAI_AGAIN/i.test(msg)) throw err;
    // 与 generate.js 相同：runner 上 SDK 会被间歇性重置，curl 兜底。
    console.log('[eval] SDK 连接失败，改用 curl 兜底…');
    return requestViaCurl(apiKey, model, messages);
  }
}

/**
 * 裁判打分：只请求 5 个语义维度。
 * 输出不合法时不重发整段系统提示，而是在同一对话里追加一句短 follow-up 要 JSON。
 */
async function judge(apiKey, model, data) {
  const client = new OpenAI({
    apiKey: apiKey,
    baseURL: BASE_URL,
    timeout: 180000,
    maxRetries: 2
  });

  const usage = emptyUsage();
  let messages = [
    { role: 'system', content: JUDGE_PROMPT },
    { role: 'user', content: buildJudgeInput(data) }
  ];

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await callJudgeModel(client, apiKey, model, messages);
    addUsage(usage, response.usage);
    const raw = response.content;
    try {
      const parsed = JSON.parse(extractJsonObject(raw));
      return {
        scores: normalizeJudgeScores(parsed.scores),
        suggestions: parsed.suggestions,
        humanToneEvidence: parsed.human_tone_evidence,
        dimensionEvidence: parsed.evidence,
        usage: usage
      };
    } catch (err) {
      lastErr = new Error('裁判 JSON 解析失败：' + err.message + '；片段：' + String(raw).slice(0, 200));
      if (attempt === 2) break;
      console.log('[eval] 裁判输出不合法，追加短 follow-up 重试…');
      messages = messages.concat([
        { role: 'assistant', content: String(raw).slice(0, 1200) },
        {
          role: 'user',
          content: '上一版输出无法解析或缺维度。只重发一个 JSON 对象：scores 与 evidence 各含 sentence_valid / ' +
            'exercise_accuracy / difficulty_match / human_tone / exam_alignment 五个键，scores 为 1–5 整数，' +
            'evidence 每项 ≤20 词；不要解释、不要代码块。'
        }
      ]);
    }
  }

  const err = lastErr || new Error('裁判输出不可用');
  err.usage = usage;
  throw err;
}
/**
 * 完整评测：客观检测 → 代码给客观维度打分 → 裁判只评语义维度 → 确定性闸门压分 → 报告。
 * 最终 scores 仍是 9 维、每项 1–5，total / max / low_quality 字段形状不变。
 */
async function evaluate(data, apiKey, model) {
  const checks = objectiveChecks(data);
  const objective = objectiveScores(checks);
  const result = await judge(apiKey, model, data);
  const merged = normalizeScores(Object.assign({}, objective, result.scores));
  const scores = applyStyleGate(merged, checks);
  return buildReport(data, scores, result.suggestions, model, checks, result.humanToneEvidence, result.dimensionEvidence, result.usage);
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
    usage: { judge: (err && err.usage) || emptyUsage() },
    low_quality: false
  };
}

async function main() {
  const apiKey = process.env.DOUBAO_API_KEY;
  // 裁判默认走 lite；DOUBAO_JUDGE_MODEL > DOUBAO_MODEL > 内置默认。
  const model = process.env.DOUBAO_JUDGE_MODEL || process.env.DOUBAO_MODEL || DEFAULT_MODEL;
  const startedAt = Date.now();

  try {
    const data = readDaily();

    if (!apiKey) throw new Error('缺少环境变量 DOUBAO_API_KEY');

    const report = await evaluate(data, apiKey, model);
    writeReport(report);

    console.log('[eval] 评分：' + JSON.stringify(report.scores));
    console.log('[eval] 总分：' + report.total + '/' + MAX_SCORE + (report.low_quality ? '（偏低）' : ''));
    console.log('[eval] 建议：' + report.suggestions);
    console.log('[eval] token 用量：prompt ' + report.usage.judge.prompt_tokens +
      ' + completion ' + report.usage.judge.completion_tokens +
      ' = ' + report.usage.judge.total_tokens + '（' + report.usage.judge.calls + ' 次调用）');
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
  normalizeJudgeScores: normalizeJudgeScores,
  normalizeEvidence: normalizeEvidence,
  objectiveChecks: objectiveChecks,
  objectiveScores: objectiveScores,
  objectiveEvidence: objectiveEvidence,
  sentenceStats: sentenceStats,
  humanToneSignals: humanToneSignals,
  applyStyleGate: applyStyleGate,
  buildReport: buildReport,
  buildFailureReport: buildFailureReport,
  evaluate: evaluate,
  writeReport: writeReport,
  wordAppears: wordAppears,
  countWords: countWords,
  emptyUsage: emptyUsage,
  addUsage: addUsage,
  SCORE_KEYS: SCORE_KEYS,
  SEMANTIC_KEYS: SEMANTIC_KEYS,
  OBJECTIVE_KEYS: OBJECTIVE_KEYS,
  LOW_SCORE_THRESHOLD: LOW_SCORE_THRESHOLD,
  MAX_SCORE: MAX_SCORE,
  WORD_MIN: WORD_MIN,
  WORD_MAX: WORD_MAX,
  VOCAB_HARD_LIMIT: VOCAB_HARD_LIMIT,
  JUDGE_TEMPERATURE: JUDGE_TEMPERATURE,
  JUDGE_MAX_TOKENS: JUDGE_MAX_TOKENS,
  JUDGE_PROMPT: JUDGE_PROMPT,
  DEFAULT_MODEL: DEFAULT_MODEL
};
