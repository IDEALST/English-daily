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

/* 2. eval 评分契约：必须 7 维（含 template_ratio / vocab_coverage），且拦截非法分数 */
try {
  const evalMod = require('./eval.js');
  const seven = evalMod.normalizeScores({
    vocabulary_match: 5,
    sentence_valid: 4,
    exercise_accuracy: 4,
    word_count: 4,
    difficulty_match: 5,
    template_ratio: 5,
    vocab_coverage: 4
  });
  if (Object.keys(seven).length === 7 && seven.difficulty_match === 5 && seven.template_ratio === 5) {
    ok('eval 七维评分契约');
  } else {
    fail('eval 维度不是 7 项');
  }

  let rejected = false;
  try { evalMod.normalizeScores({ vocabulary_match: 9 }); } catch (err) { rejected = true; }
  if (rejected) ok('eval 非法分数拦截'); else fail('eval 未拦截非法分数');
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
} catch (err) {
  fail('index.html：' + String(err.message));
}

if (failed) {
  console.error('[check] 未通过');
  process.exit(1);
}
console.log('[check] 全部通过');
process.exit(0);
