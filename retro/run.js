'use strict';

/**
 * 每周复盘生成器
 *
 * 只回答一个问题：这周哪次修得最冤？根因是什么？下次什么信号能提前发现？
 *
 * 输入：最近 N 天的 git 提交（含每个提交改了哪些文件、增删行数）+ Actions 失败记录
 * 输出：retro/weeks/YYYY-Www.md，并把模型提议的新规则追加到 retro/LESSONS.md 的待定区
 *
 * 本地运行：DOUBAO_API_KEY=xxx node retro/run.js
 * 可选环境变量：RETRO_DAYS（默认 7）、DOUBAO_MODEL、ARK_BASE_URL、GITHUB_TOKEN、GITHUB_REPOSITORY
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE_URL = process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3';
const MODEL = process.env.DOUBAO_MODEL || 'doubao-seed-2-1-pro-260628';
const DAYS = Number(process.env.RETRO_DAYS || 7);
const ROOT = path.resolve(__dirname, '..');
const WEEK_DIR = path.join(ROOT, 'retro', 'weeks');
const LESSONS_FILE = path.join(ROOT, 'retro', 'LESSONS.md');

/** 自动生成的数据提交，对复盘没有信息量，直接过滤。 */
const NOISE = /^chore: update daily essay data$/;

const MARKER = '===NEW_LESSONS===';

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  }).trim();
}

function isoWeek(date) {
  const t = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return t.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

/**
 * --numstat 一次性拿到每个提交的文件清单和增删行数，避免 N 次 git show。
 * 用 RS(\x1e) 分隔提交记录、US(\x1f) 分隔字段：commit body 里可能有换行，
 * 按行解析会被冲垮，按记录符切才稳。
 */
function readCommits(sinceDate) {
  let raw = '';
  try {
    raw = git([
      'log', '--since=' + sinceDate, '--no-merges', '--numstat',
      '--pretty=format:%x1e%h%x1f%ad%x1f%s%x1f%b', '--date=short'
    ]);
  } catch (err) {
    return [];
  }

  const commits = [];

  raw.split('\x1e').forEach(function (block) {
    if (!block.trim()) return;

    const lines = block.split(/\r?\n/);
    const head = lines.shift().split('\x1f');

    const commit = {
      hash: (head[0] || '').trim(),
      date: (head[1] || '').trim(),
      subject: (head[2] || '').trim(),
      body: [],
      files: [],
      added: 0,
      deleted: 0
    };
    if (head[3]) commit.body.push(head[3]);

    lines.forEach(function (line) {
      if (!line.trim()) return;
      if (/^\d+\t\d+\t/.test(line) || /^-\t-\t/.test(line)) {
        const cols = line.split('\t');
        const add = Number(cols[0]) || 0;
        const del = Number(cols[1]) || 0;
        commit.files.push(cols[2]);
        commit.added += add;
        commit.deleted += del;
        return;
      }
      commit.body.push(line);
    });

    commit.body = commit.body.join('\n').trim();
    commits.push(commit);
  });

  return commits.filter(function (c) {
    return c.subject && !NOISE.test(c.subject);
  });
}

/** 哪个文件在本周被反复改 —— 返工最直接的信号。 */
function fileChurn(commits) {
  const map = new Map();
  commits.forEach(function (c) {
    c.files.forEach(function (f) {
      const hit = map.get(f) || { count: 0, added: 0, deleted: 0 };
      hit.count += 1;
      hit.added += c.added;
      hit.deleted += c.deleted;
      map.set(f, hit);
    });
  });
  return Array.from(map.entries())
    .sort(function (a, b) { return b[1].count - a[1].count; })
    .slice(0, 8);
}

/** Actions 失败记录：拿不到就跳过，不能让复盘因为 API 挂了而失败。 */
async function readFailedRuns(sinceDate) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo || typeof fetch !== 'function') return [];

  try {
    const url = 'https://api.github.com/repos/' + repo +
      '/actions/runs?per_page=50&created=%3E%3D' + sinceDate;
    const res = await fetch(url, {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.workflow_runs || [])
      .filter(function (r) { return r.conclusion === 'failure'; })
      .map(function (r) {
        return {
          name: r.name,
          branch: r.head_branch,
          at: String(r.created_at).slice(0, 16).replace('T', ' '),
          url: r.html_url
        };
      });
  } catch (err) {
    console.log('[retro] 读取 Actions 记录失败，跳过：' + String(err.message).slice(0, 120));
    return [];
  }
}

function buildPrompt(commits, churn, failures, week) {
  const lines = [];
  lines.push('这是 ' + week + ' 这一周的开发记录。仓库：英语微习惯网页，' +
    '纯静态单页 + 一个定时生成脚本 + GitHub Actions，作者是一个人，重度使用 AI 辅助编码。');
  lines.push('');
  lines.push('## 本周提交（已过滤自动生成的数据提交）');
  if (!commits.length) {
    lines.push('（无）');
  } else {
    commits.forEach(function (c) {
      lines.push('- ' + c.date + ' `' + c.hash + '` ' + c.subject +
        '（' + c.files.length + ' 个文件，+' + c.added + '/-' + c.deleted + '）');
      if (c.body) {
        lines.push('  > ' + c.body.split(/\r?\n/).slice(0, 3).join(' / '));
      }
      if (c.files.length && c.files.length <= 6) {
        lines.push('  文件：' + c.files.join(', '));
      }
    });
  }

  lines.push('');
  lines.push('## 改动最频繁的文件');
  if (!churn.length) {
    lines.push('（无）');
  } else {
    churn.forEach(function (item) {
      lines.push('- ' + item[0] + '：被 ' + item[1].count + ' 个提交触碰');
    });
  }

  lines.push('');
  lines.push('## 本周失败的 Actions 运行');
  if (!failures.length) {
    lines.push('（无记录，或未配置 GITHUB_TOKEN）');
  } else {
    failures.forEach(function (f) {
      lines.push('- ' + f.at + ' ' + f.name + ' @ ' + f.branch);
    });
  }

  lines.push('');
  lines.push('请据此写一份周复盘。要求：');
  lines.push('1. 用中文，第二人称"你"，直接、不客套、不许鼓励。');
  lines.push('2. 不要复述提交列表。读者刚写完这些代码，复述等于噪音。');
  lines.push('3. 重点找"返工"：同一个文件被反复改、同一个问题分几次提交才修好、临时方案没删干净。');
  lines.push('4. 如果本周没有明显返工，就直说"这周没有值得记的坑"，不要硬编。');
  lines.push('');
  lines.push('严格按以下格式输出：');
  lines.push('');
  lines.push('## 本周实际发生了什么');
  lines.push('（3-5 句。讲清楚主线，不要逐条列提交）');
  lines.push('');
  lines.push('## 修得最冤的一次');
  lines.push('（挑一次，写清：当时在试什么 → 真正的根因 → 绕了几圈。如果本周没有，写"无"）');
  lines.push('');
  lines.push('## 一个可以提前发现的信号');
  lines.push('（一句话。必须具体到"下次看到什么现象就该停下来查什么"，不要写"要注意测试"这种正确的废话）');
  lines.push('');
  lines.push('## 下周的一道护栏');
  lines.push('（一句话。能落成一条 AGENTS.md 规则、一条 lint、一个 workflow 判断，三者选一）');
  lines.push('');
  lines.push(MARKER);
  lines.push('（如果没有值得沉淀的新规则，这一段留空。有的话按下面的格式写，最多 2 条）');
  lines.push('### 标题（一句话说清是什么坑）');
  lines.push('- **现象**：');
  lines.push('- **处理**：');
  lines.push('- **下次**：');

  return lines.join('\n');
}

async function postJson(url, apiKey, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error('HTTP ' + res.status + '：' + text.slice(0, 200));
  }
  return JSON.parse(text);
}

/** 抄 L001：runner 上 SDK/fetch 会间歇被重置，curl 往往还是通的。 */
function postJsonViaCurl(url, apiKey, body) {
  const out = execFileSync('curl', [
    '-sS', '--max-time', '120',
    '-H', 'Authorization: Bearer ' + apiKey,
    '-H', 'Content-Type: application/json',
    '--data-binary', JSON.stringify(body),
    url
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 130000 });

  const json = JSON.parse(out);
  if (json.error) throw new Error('API error: ' + (json.error.message || ''));
  return json;
}

async function ask(apiKey, prompt) {
  const body = {
    model: MODEL,
    temperature: 0.4,
    max_tokens: 2500,
    messages: [
      { role: 'system', content: '你是一位严格但务实的工程复盘教练。你只关心一件事：这个人下次怎么少绕一圈。你不夸人，不写总结陈词，不给泛泛而谈的建议。' },
      { role: 'user', content: prompt }
    ]
  };
  const url = BASE_URL + '/chat/completions';

  let lastErr = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      const json = await postJson(url, apiKey, body);
      const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
      if (!content) throw new Error('模型没有返回内容');
      return content;
    } catch (err) {
      lastErr = err;
      console.log('[retro] 第 ' + (i + 1) + ' 次请求失败：' + String(err.message).slice(0, 120));
      await new Promise(function (r) { setTimeout(r, 3000 * (i + 1)); });
    }
  }

  console.log('[retro] 改用 curl 兜底');
  const json = postJsonViaCurl(url, apiKey, body);
  const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!content) throw new Error('curl 兜底也没有拿到内容：' + String(lastErr && lastErr.message));
  return content;
}

/** 抽出待定区已有的标题，避免同一句话每周重复追加。 */
function existingTitles(text) {
  const set = new Set();
  text.split(/\r?\n/).forEach(function (line) {
    const m = /^###\s+(.+)$/.exec(line.trim());
    if (m) set.add(m[1].replace(/^L\d+\s*·?\s*/, '').trim());
  });
  return set;
}

function appendLessons(proposed, markdown) {
  const newLessons = proposed.trim();
  if (!newLessons) return 0;

  const current = fs.existsSync(LESSONS_FILE) ? fs.readFileSync(LESSONS_FILE, 'utf8') : '';
  const known = existingTitles(current);

  const blocks = newLessons.split(/\n(?=###\s)/).map(function (b) { return b.trim(); }).filter(Boolean);
  const fresh = blocks.filter(function (block) {
    const m = /^###\s+(.+)$/.exec(block.split(/\r?\n/)[0]);
    if (!m) return false;
    const title = m[1].replace(/^L\d+\s*·?\s*/, '').trim();
    if (!title || title.length < 6) return false;
    return !known.has(title);
  });

  if (!fresh.length) return 0;

  const today = new Date().toISOString().slice(0, 10);
  const payload = fresh.map(function (block) {
    return block + '\n- **收录**：' + today + '（待验证）\n';
  }).join('\n');

  const anchorId = '<!-- 待定区开始 -->';
  const anchor = current.indexOf(anchorId);
  let next;
  if (anchor !== -1) {
    const insertAt = anchor + anchorId.length;
    next = current.slice(0, insertAt) + '\n\n' + payload + current.slice(insertAt);
  } else {
    next = current + '\n\n' + payload;
  }

  fs.writeFileSync(LESSONS_FILE, next, 'utf8');
  return fresh.length;
}

function splitOutput(output) {
  const idx = output.indexOf(MARKER);
  if (idx === -1) return { report: output.trim(), lessons: '' };
  return {
    report: output.slice(0, idx).trim(),
    lessons: output.slice(idx + MARKER.length).trim()
  };
}

async function run() {
  const apiKey = process.env.DOUBAO_API_KEY;
  if (!apiKey) {
    console.error('[retro] 缺少环境变量 DOUBAO_API_KEY');
    process.exit(1);
  }

  const now = new Date();
  const since = new Date(now.getTime() - DAYS * 86400000);
  const sinceDate = since.toISOString().slice(0, 10);
  const week = isoWeek(now);

  console.log('[retro] 统计区间：' + sinceDate + ' 至 ' + now.toISOString().slice(0, 10));

  const commits = readCommits(sinceDate);
  console.log('[retro] 有效提交：' + commits.length + ' 个');

  if (!commits.length) {
    console.log('[retro] 这周没有值得复盘的人工提交，跳过');
    process.exit(0);
  }

  const churn = fileChurn(commits);
  const failures = await readFailedRuns(sinceDate);
  console.log('[retro] 失败运行：' + failures.length + ' 次');

  const prompt = buildPrompt(commits, churn, failures, week);
  const output = await ask(apiKey, prompt);
  const split = splitOutput(output);

  fs.mkdirSync(WEEK_DIR, { recursive: true });
  const target = path.join(WEEK_DIR, week + '.md');

  const header = [
    '# 复盘 ' + week,
    '',
    '> 区间：' + sinceDate + ' → ' + now.toISOString().slice(0, 10) +
      ' ｜ 有效提交 ' + commits.length + ' 个 ｜ 失败运行 ' + failures.length + ' 次',
    '> 自动生成，人只做一步：把「待定区」里验证过的规则整理成 LESSON。',
    '',
    ''
  ].join('\n');

  fs.writeFileSync(target, header + split.report + '\n', 'utf8');
  console.log('[retro] 已写入：retro/weeks/' + week + '.md');

  const added = appendLessons(split.lessons, split.report);
  console.log('[retro] 新增待定规则：' + added + ' 条');
}

if (require.main === module) {
  run().catch(function (err) {
    console.error('[retro] 生成失败：' + String(err && err.message ? err.message : err));
    process.exit(1);
  });
}
