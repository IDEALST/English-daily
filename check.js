'use strict';

/**
 * 改动审核（review gate）
 * 无第三方依赖，检查语法、数据结构、评测契约和前端结构。
 * 用法：npm run check
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
let failed = false;

function ok(msg) { console.log('[check] OK   ' + msg); }
function warn(msg) { console.log('[check] WARN ' + msg); }
function fail(msg) { console.error('[check] FAIL ' + msg); failed = true; }

function checkSyntax(file) {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
    ok(file + ' 语法');
  } catch (err) {
    fail(file + ' 语法：' + String(err.stderr || err.message).slice(0, 200));
  }
}

checkSyntax('generate.js');
checkSyntax('eval.js');

/* 1. daily.json 结构：新结构直接校验；旧结构给出警告（前端已兼容） */
try {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'daily.json'), 'utf8'));
  if (data.article && Array.isArray(data.article.paragraphs)) {
    const generate = require('./generate.js');
    generate.validatePayload(data);
    ok('daily.json 段落结构（' + data.article.paragraphs.length + ' 段 / ' + data.vocabulary.length + ' 词）');
  } else if (data.article && data.article.essay) {
    warn('daily.json 仍是旧 essay 结构，等下次生成切换；前端已兼容');
  } else {
    fail('daily.json 结构无法识别');
  }
} catch (err) {
  fail('daily.json：' + String(err.message).slice(0, 200));
}

/* 2. eval 评分契约：必须 9 维（含 exam_alignment），满分/阈值动态计算，且拦截非法分数 */
try {
  const evalMod = require('./eval.js');
  const nine = evalMod.normalizeScores({
    vocabulary_match: 5,
    sentence_valid: 4,
    exercise_accuracy: 4,
    word_count: 4,
    difficulty_match: 5,
    template_ratio: 5,
    vocab_coverage: 4,
    human_tone: 5,
    exam_alignment: 4
  });
  if (evalMod.SCORE_KEYS.length === 9
    && Object.keys(nine).length === 9
    && nine.difficulty_match === 5
    && nine.template_ratio === 5
    && nine.human_tone === 5
    && nine.exam_alignment === 4) {
    ok('eval 九维评分契约');
  } else {
    fail('eval 维度不是 9 项');
  }

  const expectMax = evalMod.SCORE_KEYS.length * 5;
  const expectThreshold = Math.round(expectMax * 0.82);
  if (evalMod.MAX_SCORE === expectMax
    && evalMod.LOW_SCORE_THRESHOLD === expectThreshold
    && expectMax === 45
    && expectThreshold === 37) {
    ok('eval 满分/阈值动态计算（' + evalMod.MAX_SCORE + ' / ' + evalMod.LOW_SCORE_THRESHOLD + '）');
  } else {
    fail('eval 分值契约异常：实际 ' + evalMod.MAX_SCORE + ' / ' + evalMod.LOW_SCORE_THRESHOLD +
      '，期望 ' + expectMax + ' / ' + expectThreshold);
  }

  // human_tone 校准：出现 not X but Y / 空洞拔高词时不得高于 3 分
  const gated = evalMod.applyStyleGate(
    { human_tone: 5, vocabulary_match: 5, sentence_valid: 5, exercise_accuracy: 5, word_count: 5, difficulty_match: 5, template_ratio: 5, vocab_coverage: 5, exam_alignment: 5 },
    { humanTone: { calibrationHit: true } }
  );
  if (gated.human_tone <= 3) ok('human_tone 校准兜底'); else fail('human_tone 未被校准到 ≤3');

  // 主旨题缺席：exercise_accuracy 不得高于 3
  const noMainIdea = evalMod.applyStyleGate(
    { human_tone: 5, vocabulary_match: 5, sentence_valid: 5, exercise_accuracy: 5, word_count: 5, difficulty_match: 5, template_ratio: 5, vocab_coverage: 5, exam_alignment: 5 },
    { mainIdeaQuestionCount: 0 }
  );
  if (noMainIdea.exercise_accuracy <= 3) ok('主旨题缺席时 exercise_accuracy 封顶 3'); else fail('主旨题缺席未压低 exercise_accuracy');

  let rejected = false;
  try { evalMod.normalizeScores({ vocabulary_match: 9 }); } catch (err) { rejected = true; }
  if (rejected) ok('eval 非法分数拦截'); else fail('eval 未拦截非法分数');

  // 裁判 Prompt：只评 5 个语义维度，客观项交给代码，不要求算总分
  const prompt = String(evalMod.JUDGE_PROMPT || '');
  if (prompt.indexOf('exam_alignment') === -1) fail('裁判 Prompt 缺少 exam_alignment');
  else if (prompt.indexOf('150-170') !== -1 || prompt.indexOf('150–170') !== -1) fail('裁判 Prompt 仍是旧词数区间');
  else if (['word_count', 'template_ratio', 'vocab_coverage', 'vocabulary_match'].some(function (k) {
    return prompt.indexOf('"' + k + '"') !== -1;
  })) fail('裁判 Prompt 仍在给客观维度打分（应由代码计算）');
  else if (/总分/.test(prompt) && !/不要计算总分/.test(prompt)) fail('裁判 Prompt 不应要求模型计算总分');
  else if (prompt.indexOf('≤20 词') === -1) fail('裁判 Prompt 未限制每维证据长度');
  else ok('裁判 Prompt 只评 5 个语义维度（证据 ≤20 词 / 不算总分）');

  // 维度分工：语义 5 维 + 客观 4 维 = 9 维，且互不重叠
  const sem = evalMod.SEMANTIC_KEYS || [];
  const obj = evalMod.OBJECTIVE_KEYS || [];
  const union = sem.concat(obj);
  if (sem.length === 5 && obj.length === 4
    && union.length === evalMod.SCORE_KEYS.length
    && evalMod.SCORE_KEYS.every(function (k) { return union.indexOf(k) !== -1; })) {
    ok('裁判/代码维度分工（语义 ' + sem.length + ' + 客观 ' + obj.length + '）');
  } else {
    fail('维度分工异常：语义 ' + sem.length + ' / 客观 ' + obj.length);
  }

  // 客观维度必须由代码打分，且仍是 1–5 整数
  const objective = evalMod.objectiveScores({
    essayWordCount: 250,
    wordCountDelta: 0,
    vocabularyCount: 10,
    missingWords: [],
    basicVocabHits: [],
    beyondSyllabusCount: 5,
    sentenceStats: { templateRatio: 0, templateSentences: 0, sentenceCount: 14, bannedOpenings: [] }
  });
  const objectiveOk = obj.every(function (k) {
    const v = objective[k];
    return Number.isInteger(v) && v >= 1 && v <= 5;
  });
  if (objectiveOk && objective.word_count === 5 && objective.vocabulary_match === 5) {
    ok('客观维度由代码打分（每项 1–5 整数）');
  } else {
    fail('客观维度打分异常：' + JSON.stringify(objective));
  }

  // 词数契约：230–270（目标 250），不允许与旧区间并存
  if (evalMod.WORD_MIN === 230 && evalMod.WORD_MAX === 270 && evalMod.VOCAB_HARD_LIMIT === 22) {
    ok('词数 230–270 / 生词上限 22');
  } else {
    fail('词数或生词上限异常：' + evalMod.WORD_MIN + '–' + evalMod.WORD_MAX + ' / ' + evalMod.VOCAB_HARD_LIMIT);
  }

  // 默认模型统一为 lite（生成与裁判）
  const generate = require('./generate.js');
  if (/lite/.test(String(evalMod.DEFAULT_MODEL)) && /lite/.test(String(generate.DEFAULT_MODEL))) {
    ok('生成/裁判默认模型均为 lite');
  } else {
    fail('默认模型不是 lite：eval=' + evalMod.DEFAULT_MODEL + ' / generate=' + generate.DEFAULT_MODEL);
  }

  // token 预算：生成 2200–2500、裁判 400–500
  if (generate.GEN_MAX_TOKENS >= 2200 && generate.GEN_MAX_TOKENS <= 2500
    && evalMod.JUDGE_MAX_TOKENS >= 400 && evalMod.JUDGE_MAX_TOKENS <= 500) {
    ok('max_tokens 预算（生成 ' + generate.GEN_MAX_TOKENS + ' / 裁判 ' + evalMod.JUDGE_MAX_TOKENS + '）');
  } else {
    fail('max_tokens 超出预算：生成 ' + generate.GEN_MAX_TOKENS + ' / 裁判 ' + evalMod.JUDGE_MAX_TOKENS);
  }

  if (evalMod.JUDGE_TEMPERATURE >= 0.1 && evalMod.JUDGE_TEMPERATURE <= 0.2) {
    ok('裁判 temperature 在 0.1–0.2（实际 ' + evalMod.JUDGE_TEMPERATURE + '）');
  } else {
    fail('裁判 temperature 超出 0.1–0.2：' + evalMod.JUDGE_TEMPERATURE);
  }
} catch (err) {
  fail('eval.js 加载：' + String(err.message).slice(0, 200));
}

/* 3. index.html 结构与单文件约束 */
try {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  if (/<title>English Daily<\/title>/.test(html)) ok('标题 English Daily');
  else fail('标题不是 English Daily');

  ['essay-en', 'vocab-list', 'quality-chip', 'checkin', 'wrong-list', 'sec-article', 'sec-vocab'].forEach(function (id) {
    if (html.indexOf('id="' + id + '"') === -1) fail('缺少 id=' + id);
  });

  const inlineScripts = (html.match(/<script(?![^>]*\bsrc=)/g) || []).length;
  if (inlineScripts === 1) ok('单文件内联脚本（1 个 inline script）'); else fail('内联 script 数量异常：' + inlineScripts);
  if (/<script[^>]+src="https?:/i.test(html)) fail('出现远程外链脚本');
  else ok('无远程外链脚本');
  if (/<script[^>]+src="\.\/daily\.js"/.test(html)) ok('已接入 daily.js（file:// 兜底）');
  else warn('未接入 daily.js，file:// 双击可能仍是空态');
  if (/<link[^>]+href="https?:/i.test(html)) fail('出现外部样式'); else ok('无外部样式');
  if (/\.vocab-card\s*\{/.test(html)) ok('新词汇卡样式存在'); else fail('缺少 .vocab-card 样式');
  if (/\.para-zh\s*\{/.test(html)) ok('分段译文折叠样式存在'); else fail('缺少 .para-zh 样式');
  if (/\.detail-tag/.test(html) && html.indexOf('主旨题') !== -1) ok('主旨题/细节题标签存在');
  else fail('缺少主旨题标签（.detail-tag）');
  if (/report\.max/.test(html) && !/\/\s*40\b/.test(html)) ok('质检徽章读取 report.max，未写死满分');
  else fail('质检徽章未读取 report.max 或存在写死的满分');
} catch (err) {
  fail('index.html：' + String(err.message));
}

if (failed) {
  console.error('[check] 未通过');
  process.exit(1);
}
console.log('[check] 全部通过');
process.exit(0);
