# DEVLOG · English Daily

> 版本演进记录：只写"能讲清楚为什么"的节点，不逐条搬运 commit。
> 维护规则：每次完成大的 Feature / Bugfix / Refactor，在 `git commit` 之前先更新本文件，并与代码放在同一次 commit（见 `AGENTS.md` 硬性规则 7）。
> 详细交接见 `HANDOFF.md`；踩坑见 `retro/LESSONS.md`；数据契约见 `HANDOFF.md` §3。

## [v0.7.2] - 2026-12-28

- Bugfix: 生成输出被 `max_tokens=2400` 截断导致 JSON 解析失败；`GEN_MAX_TOKENS` 提到 5000，并新增 `finish_reason=length` 检测，截断时落 `.daily-debug.json` 并带原因重试，日志不再把截断伪装成格式错。
- Bugfix: curl 兜底 `--max-time` 150 → 400 秒（exec timeout 410 秒）；SDK 连接失败时只做一次 curl 兜底，仍失败交给 workflow 的 retry job 换 runner，避免同 runner 长时间空转。
- CI: Generate 步骤 `timeout-minutes` 12 → 25；失败 artifact 上传加 `include-hidden-files: true`，`.daily-debug.json` / `.daily.json.tmp` 终于能带走。
- Check: `check.js` 的生成 token 预算断言改为 4000–6000；README 同步 5000 tokens / 25 分钟。
- Test: 手动 force run `52319105509` 成功；12-28 日报 242 词 / 4 段 / 3 题（含 main_idea），41/45；首轮 39/45 触发重写后 41/45；生成 460 秒，未触发截断或 curl 兜底；usage 总计 40,550 tokens。

## [v0.7.1] - 2026-12-24

- Contract: 词数区间统一为 230–270（目标 250）、生词上限 ≤22（`VOCAB_HARD_LIMIT`），`generate.js` / `eval.js` / `README.md` 三处一致；旧 150–170 只剩归档 PRD 与历史 DEVLOG 记录。
- Prompt: 用户提示去重——删掉与系统提示重复的句长 / 模板 / 人味 / 题目结构 / 选题 5 条条款，系统提示成为唯一事实源；句长硬约束改软（自然节奏、避免连续多句超长复合句、不为凑比例切碎句子、允许 1–3 句 >30 词、长难句从自然文本里挑、禁止为拆解硬造长句）；场景规则改为“素材决定层级”，取消“必须落到校园”。
- Evals: 裁判只评 5 个语义维度（`sentence_valid` / `exercise_accuracy` / `difficulty_match` / `human_tone` / `exam_alignment`），词数 / 模板占比 / 词汇命中 / 生词超量改由 `objectiveScores()` 代码计算后合并；`sentenceStats` / `styleViolation` 同步放松（>30 词句超过 3 句、连续 3 句超长、短句占比 <20% 才算硬伤），不再因短句比例误触发重写；裁判输出不合法时追加一句短 follow-up，不重发整段系统提示。
- Compat: `scores` 仍是 9 维、每项 1–5，`total` / `max` / `low_score_threshold` / `low_quality` 字段形状不变；报告新增 `score_sources` 与 `usage`（前端不读，旧报告照常渲染）；`dimension_evidence` 里客观维度的证据改由代码生成。
- Cost: 生成与裁判默认模型统一 lite（`doubao-seed-2-1-lite-260915`），`DOUBAO_JUDGE_MODEL` / `DOUBAO_REWRITE_MODEL` 可分别覆盖（重写兜底默认仍 lite）；`max_tokens` 3000 → 2400、裁判 800 → 480；RSS `contentSnippet` 截断 900 → 360；每次调用的 `usage.prompt_tokens` / `completion_tokens` 累加写入 `eval-report.json` 的 `usage`（generate / judge / total）并在日志打印总 token。
- Fix: 新增 `applyDeterministicFixes()`——词卡单词大小写、答案字母归一、题目 `type` 小写、缺省 `synonyms`、空宾语占位都由代码直接修，不为它们多花一次重试。
- Check: `check.js` 新增维度分工 / 客观打分 1–5 / 词数 230–270 / lite 默认模型 / max_tokens 预算断言，裁判 Prompt 断言改为“只评 5 个语义维度”。
- Note: 本次未跑真实 API（无 key），`node check.js` 全部通过；仓库里 `daily.json` 仍是旧 163 词、`eval-report.json` 仍是旧 8 维/40 分报告，下次生成后才是新契约。

## [v0.7.0] - 2026-12-24

- Feature: 范文扩到 230–270 词（目标 250，4–5 段），生词上限 20–22；`detailQuestions` 增第 3 道主旨题（`type: "main_idea"`），前端标注“主旨题/细节题”。
- Evals: 新增第 9 维 `exam_alignment`；满分/阈值改为动态 `SCORE_KEYS.length * 5` 与 `Math.round(MAX_SCORE * 0.82)`（当前 45 / 37）；裁判 Prompt 精简为紧凑评分卡。
- Docs: README 同步 250 词、九维、动态满分与主旨题；`check.js` 同步 9 维/45/37 断言。
- Note: T29/T30 的 WorkBuddy 回执文本曾串台，但代码已通过 `node check.js`；当前 12-24 日报仍是旧 163 词，明天自动生成会使用新契约。

## [v0.6.9] - 2026-12-24

- RSS: 删除 China Daily（world_rss 与 china_rss 均 404）；保留 NPR World / BBC World，新增 BBC News Main / Guardian World；每个源只取 `title` + `contentSnippet`，不抓全文。
- Prompt: 删除“不要复述或翻译报道”的丢事实指令，改为至少 2 个 SOURCE 事实锚点并用于支撑论点；增加“国际/社会/科技素材不强行校园化”的场景规则；结构改为 A 档辩论型 / B 档解释型，取消每篇强制辩证。
- Schema: `daily.json` 新增 top-level `source`（title/link/sourceName/usedDate/usedRss）；RSS 失败时写 `sourceName: 'generated-fallback'`、`usedRss: false`。
- CI: `daily.yml` 加回原生 schedule `17 16 * * *`；`FORCE` 仅在 workflow_dispatch 生效，保留 concurrency 与幂等。
- Test: 手动 force run `51574118133` 成功；`source` 为 The Guardian · World、`usedRss=true`；新日报 3 段 163 词，38/40，`human_tone=5`；B 档解释型，未硬凑反方；SOURCE 事实锚点包括 Al Carns、UK Labour MP、11 medals、Dorset、£50,000 reward；`used_sources.json` 5 → 6。

## [v0.6.8] - 2026-12-19

- Feature: 双轨选材——`generate.js` 新增 `fetchSourceArticle()`：从 RSS 信源池随机取未使用 item，生成前注入 BEGIN_SOURCE 素材块；无可用素材时原样使用既有 `SYSTEM_PROMPT` 降级，不改变原有话题/句式/生词/Humanizer 约束。
- Data: 新增 `used_sources.json`，生成成功后记录本次 `guid`（无则 link）并按去重追加；`.github/workflows/daily.yml` 的两个提交步骤都加入该文件。
- Deps: 新增 `rss-parser` 3.13.0（package.json / package-lock）。
- Optimization: 保留用户给的 3 个源，另加 NPR World 作为备用；本地探测 China Daily 指定 RSS 为 404、BBC 超时，NPR 可用。
- Test: `node generate.js` 占位 key 本地跑，走到“今日信源：NPR News · World”后因 401 停止；未写 daily/used_sources。

## [v0.6.7] - 2026-12-18

- Feature: 接入 Humanizer 写作约束（not X but Y、rule of three、-ing 堆叠、空洞拔高词、套话开头/结尾、破折号 ≤1、filler、copula avoidance），保留原有辩证结构与生成硬约束。
- Evals: 新增第 8 维 `human_tone`（1–5，扣分需引用原文证据）；`MAX_SCORE` 35 → 40，`LOW_SCORE_THRESHOLD` 29 → 33；新增 `human_tone_evidence` / 客观信号 / 校准兜底（命中时 ≤3）。
- Fix: `index.html` 质检徽章不再硬编码 `/35`，改读 `report.max`，旧报告缺 `max` / `human_tone` 时安全降级；`check.js` 同步八维契约与 40/33 断言。
- QA: WorkBuddy T28 回执；`node check.js` 14 项通过；语法通过；当前 12-18 `eval-report` 仍是旧 7 维/35 分，下次生成产出 8 维/40 分。

## [v0.6.6] - 2026-12-17

- Feature: 单词卡右上角星标收藏（独立 `english_daily_fav_v1`，7 字段快照 + 可选中文翻译字段，按 word 小写去重）；复习区改为“复习收藏单词”，按 0 / 1–10 / >10 联动，支持往期补位、`⭐ 收藏 / 往期` 标签、换一批、取消收藏、复制 Markdown、导出/导入 JSON。
- QA: 豆包 T27 复审通过（无 P0/P1）；修复 P2 去重边界：`favRead` / `normalizePastWords` / `composeReviewItems` / `favDayCount` 使用 `Object.create(null)`，避免 `constructor/toString` 等原型键误判。
- Note: 0 收藏时同时显示精确空状态文案与往期 10 词（兼容“维持现状”和“空状态”两条要求）；当前代码没有“记住了 / 有点混”控件，本次未新增。

## [v0.6.5] - 2026-12-14

- Docs: 删除 `PROJECT_SUMMARY.md`（内容已合并进 README，git 历史可找回）；将 v0.2 PRD 归档到 `docs/archive/PRD-v0.2.md`，文件头标注旧的 5 维 / 25 分口径；README 链接同步。

## [v0.6.4] - 2026-12-14

- Docs: 重写仓库主页 README，按当前架构补充功能、七维质检、CI 自动补跑、本地开发、数据不变量、已知边界与 AI 内容声明；合并多 Agent 协作说明。
- Chore: `.gitignore` 忽略本地 `HANDOFF.md`，避免本机路径/协作细节误推到公开仓库。
- Note: 原 `docs/PRD.md` 是 v0.2 历史稿（旧的 5 维 / 25 分口径），README 已明确标注；v0.6.5 已归档到 `docs/archive/PRD-v0.2.md`。

## [v0.6.3] - 2026-12-14

- CI: `generate` 失败后自动补跑一次。`daily.yml` 新增 `retry` job（`needs: generate`、`if: failure()`），等待 90 秒后换一台 runner 重新预检/生成/提交；只补一次，不递归、不循环。
- Why: 12-14 00:50 的 run `49136571269` 是 runner → Ark 瞬时网络超时，旧流程直接丢掉当天内容；09:45 的 `breakdown.object` 校验失败已由 v0.6.2 修复。retry 用于覆盖这类瞬时网络故障。
- Note: 两次都失败时仍需人工补跑；retry job 与主 job 步骤重复，后续改生成流程要两边同步。`timeout-minutes: 12` 和失败 debug artifact 也保留在 retry job。

## [v0.6.2] - 2026-12-14

- Bugfix: 12-14 两次 `workflow_dispatch` 均失败、当天内容未生成。run #34 的根因是模型输出的 `longSentence.breakdown.object` 为空，被 `validatePayload` 硬拦；**校验失败没有任何重试**，一次随机输出就废掉整天。
- Fix: `generate.js` 新增 `requestDataWithRetry` —— 校验/解析失败时把错误原因回灌给模型重试（首轮最多 3 次、质检重写最多 2 次）；网络类错误仍只在 `requestWithFallback` 内重试，不叠加。
- Fix: `longSentence.breakdown.object` 允许缺失/为空（第一个谓语是不及物动词/系动词时确实没有宾语），`requestData` 会补占位说明；前端 `renderLong` 对空值本来就是「跳过该行」，不会白屏。
- Fix: 校验/解析失败时把模型原始输出写到 `.daily-debug.json`（已 gitignore），配合 CI artifact 一起带走。
- CI: reachability 探针从 `|| echo "curl failed"` 改成真 gate（curl 失败即红，HTTP 401 视为可达）；`Generate daily content` 加 `timeout-minutes: 12`；新增 `if: failure()` 上传 debug artifact（保留 7 天）。
- Note: run #33（12-13 00:50）是 runner → `ark.cn-beijing.volces.com:443` 网络不通（`curl: (28)`），新 gate 会让它 20 秒内失败，而不是拖满 10 分钟。

## [v0.6.1] - 2026-12-13

- Fix: 质检徽章的满分兜底从旧 `25` 改为 `35`（只在 `report.max` 缺失时生效，避免旧报告/半截报告显示错误满分）。
- Prompt: longSentence 增加「3 个及以上并列谓语」拆解规则——第一个谓语走 breakdown，第二个走 secondClause，其余全部写进 `secondClause.adverbial` 并按「第三谓语：...；宾语：...」逐项标注，动词用原形。
- QA: 豆包 T25 终审无 P0；当前数据 33/35，长难句第三谓语标注瑕疵被列为 P1 数据打磨项（不阻断）。本次未重新生成数据。

## [v0.6.0] - 2026-12-13

- Prompt: 话题按 20 天加权周期轮换（教育 35% / 社会 30% / 科技 20% / 文化 15%），每篇落到具体校园/生活场景，禁止空洞议论文。
- Prompt: 硬约束补齐——短句 ≥60%、复合句 ≤40%、模板句 ≤30%、最多 1 句 >30 词且必须就是 longSentence；生词 ≤15 且必须来自 vocabulary；grammar.point 必须是 longSentence 中的具体结构。
- Prompt: longSentence 拆解规则明确——系动词用「表语/主语补足语」，secondClause 用「宾语/状语/补语」标注，避免把第一分句状语塞进第二分句。
- Evals: `eval.js` 扩为 **7 维 / 35 分**，新增 `template_ratio`（模板句占比，>30% 压低）与 `vocab_coverage`（生词率/超纲词）；自纠错阈值按比例调为 **29/35**。
- UI: 单词卡正面主词从 38px/36px 回调到 **28px**，加粗保留；近义仍在正面、背面排版不变。

## [v0.5.4] - 2026-12-13

- UI: 单词卡正面主词放大到 36–40px 加粗；`synonyms` 从背面移到正面单词下方（14px 浅灰、逗号分隔）；背面移除 synonyms 并增加 phrase/example 间距；长词/长近义换行保护。
- Note: 复习卡仍保留背面 `rev-syn`；长词在 320 宽会折行但不会溢出。

## [v0.5.3] - 2026-12-13

- Bugfix: 移动端反馈悬浮按钮快速滚动跳闪；根因是既有 `guardFab` 的 scroll/resize 监听每帧改 `style.bottom`。删除该避让 JS，改为纯 CSS fixed + `translate3d` + `will-change` + `z-index:9999`；弹窗 z-index 提到 10000。
- Note: FAB 不再自动避让底部控件，可能压住少量控件；如需避让改用 CSS 留白，不再加滚动监听。

## [v0.5.2] - 2026-12-13

- Bugfix: `workflow_dispatch` 增加 `force` 输入；当天已生成时也能手动重跑，不必手改 `daily.json` 的 date。
- Docs: 修正 Web3Forms 公钥的过时注释（已是真实公开 key，不再写“占位符”）。
- QA: 豆包终极审查 T21 未发现阻塞性代码 Bug；指出当前 daily/eval 仍是旧管线产物，需用 force 重跑后复核。

## [v0.5.1] - 2026-12-13

- Bugfix: 移动端（iOS Safari / Android / 微信内置）Web Speech 完全无声；改为移动端单例 `<audio>` + 有道 `dictvoice?audio=...&type=2`，PC 继续用 `speechSynthesis`。
- UI: 喇叭播放中高亮、防连点；`ended` / `error` / 8s 超时复位；失败 toast「发音加载失败」。
- Note: 有道是第三方公共接口，无 SLA；上线前需真机验证 iOS / 微信 / Android。

## [v0.5.0] - 2026-12-13

- Feature: 生成 Prompt 增加长短句硬约束：约 60% 简单句/短句、40% 复合句，最多 1 句 >30 词；禁止模板化/重复开头（含昨天首句）；至少 1 处设问/反问。
- Feature: `generate.js` 生成后直接调用 `eval.js` 评分；总分 <21 或句式硬伤时，把裁判建议作为 Feedback 自动重写 1 次；仍低/失败则强制标记 `forced` / `low_quality`。
- Evals: `eval.js` 新增 `sentenceStats`、`wordCountOutOfRange` 与确定性 `applyStyleGate`；`eval-report.json` 新增 `attempts` / `retried` / `forced` / `badge_note` / `draft_total` / `final_total`。
- UI: 质检徽章对低质量内容显示黄/红「今日文章难度偏高，酌情阅读」；反馈 Q4 placeholder 改为「比如：今天的长难句太多啦，读不懂...」。
- Ops: workflow 改为 `generate.js` 内含质检，`daily.json` / `daily.js` / `eval-report.json` / `vocab-log.json` 一次提交。

## [v0.4.0] - 2026-12-13

- Feature: 站内原生反馈弹窗（4 题：喜欢度 / 难度 / 改进多选 / 文本），Web3Forms 异步提交；24h LocalStorage 防刷；成功 1.5s 自动关闭并重置，失败保留内容。
- UI: 右下角 💬 浮动按钮 + 底部毛玻璃弹窗；独立 `.feedback-modal` / `.fb-*` 命名空间，不污染现有 `.feedback`。
- Config: `index.html` 的 `WEB3FORMS_ACCESS_KEY` 填入公开表单 key（可轮换）；未新增依赖/外链。
- Note: 提交测试全程 mock `window.fetch`，未向 Web3Forms 发真实请求。

## [v0.3.1] - 2026-12-13

- Docs: 新增本 `DEVLOG.md`，并把"提交前必须先更新 DEVLOG"写进 `AGENTS.md` 与 `README.md`。
- Ops: 自动生成恢复稳定；12-13 内容已带 `synonyms`（10/10），`vocab-log.json` 累计 20 条（12-12 / 12-13），「复习往期词汇」面板开始有真实数据。
- Note: 12-13 `eval-report` 为 19/25，质检链路正常；低分项按需再调 prompt。

## [v0.3.0] - 2026-12-11

- Feature: 翻译判分从 unigram 词袋改为 **Bigram 重叠率**；`>=0.7` 通过且不写错题本，`<0.7` 才写。
- Feature: 错题本默认 10 条 + 「展开更多」（上限 60）；新增「复习往期词汇」折叠面板（懒加载 `vocab-log.json`，随机 10 张翻转卡）。
- Feature: 单词卡背面展示动态 `synonyms`；判分改用当天词汇动态别名表，删除硬编码 `SYNONYMS`。
- Feature: `generate.js` 为每个词生成 `synonyms`（0–2 个），并维护 `vocab-log.json` 历史日志；`daily.yml` 条件提交该文件。
- Bugfix: iOS Safari / 微信内置浏览器发音失效（英文 voice 选择、`resume()`、错误提示）。
- Bugfix: 阅读题语言漂移——`question` / `options` 强制英文，`validatePayload` 增加 CJK 硬校验。
- Bugfix: DOM 顺序调整为「单词卡 → 精读文章」；修复短句 bigram 误杀（<8 token 阈值 0.5 + token 召回兜底）。
- Prompt/Evals: `grammar` 强制解析当日 `longSentence` 中的语法现象，不再随机另取；`explanation` 必须对应句中的位置/成分/词形变化。
- Refactor: 判分别名表从硬编码字典改为从 `daily.vocabulary` 动态构建；多词 synonyms 不拆。

## [v0.2.0] - 2026-12-08

- Feature: 页脚 Abacus 累计访问量徽章（失败隐藏）；恢复单词翻转卡的 `phrase_zh` / `example_zh`。
- Feature: 5 维质检（`eval.js`）+ 质量分徽章；质检满分契约统一为 25，页面上限兜底 `max || 25`。
- Feature: `check.js` 静态审核闸门；分段文章（3–4 段）+ 每段对照译文。
- Bugfix: eval 裁判 SDK 连接失败时 curl 兜底；320/390 溢出、Markdown 残留、单词大写、LocalStorage 写失败提示。
- Refactor: 连续天数改为「当天 5 个动作全部完成才 +1」。
- Docs: `docs/archive/PRD-v0.2.md`、HANDOFF、`retro/LESSONS.md`、LEARNING / INTERVIEW。
- CI: Node 20、IPv4 DNS、北京时间幂等；SDK 连接失败自动切 curl。

## [v0.1.0] - 2026-12-02

- Init: GitHub Actions 每日流水线（豆包 → `daily.json` → GitHub Pages），单文件前端零构建。
- Feature: `daily.json` schema v2（段落、长难句、细节题、翻译、回链）。
- Feature: `workflow_dispatch` 手动触发；12-04 起改由外部 cron（cron-job.org）约北京 00:50 dispatch，原生 `schedule` 移除。
- Bugfix: 幂等按北京时间判断；SDK `Connection error` 自动 curl 兜底；Node 版本固定 20。
- Docs: 复盘机制、`docs/LEARNING.md`、`docs/INTERVIEW.md`。
- Known: 12-04 当天 `detailQuestions` 曾生成中文，12-11 修复并加硬校验。

## [v0.0.1] - 2026-11-14

- Init: 单文件英语微习惯网页原型（单词卡、长难句、阅读、翻译、错题本、连续打卡）。
- Feature: LocalStorage 错题本 / 连续天数 / 每日 10 词。

---

## 附：关键提交

| 版本 | 提交 | 说明 |
|---|---|---|
| v0.1.0 | `9459c2d` / `1a28cf0` | AI 每日精读流水线；schema v2 + 细节题/回链 |
| v0.2.0 | `3fe7c61` / `6016b5e` / `949a015` | 段落 + 5 维质检 + 静态闸门；访问量徽章；满分 25 + PRD |
| v0.3.0 | `b95b091` | Bigram 判分、复习面板、synonyms、vocab-log、grammar 绑定、发音/DOM 修复 |
| v0.3.1 | 文档变更 | DEVLOG + 提交前自动记录规则 |
| v0.4.0 | 反馈弹窗 | 站内反馈弹窗 + Web3Forms 提交 |
| v0.5.0 | 长短句大修 | 长短句硬约束 + 自动质检/重写 + 低质量徽章 |
| v0.5.1 | 移动发音 | 移动端发音双通道（audio + 有道） |
| v0.5.2 | 手动触发 | 手动触发 force 输入 + QA 修正 |
| v0.5.3 | 反馈按钮 | 反馈 FAB 滚动跳闪修复（纯 CSS 固定层） |
| v0.5.4 | 单词卡 | 单词卡 UI：主词放大、近义移到正面、背面减负 |
| v0.6.0 | 内容质量 | 话题轮换 + 7 维质检 + 主词 28px |
| v0.6.1 | 兜底 | badge 满分兜底 35 + 三谓语拆解 Prompt |
| v0.6.2 | 校验/网络 | 校验失败重试 + 空 object 兜底 + 网络 fail-fast |
| v0.6.3 | CI 兜底 | 生成失败自动补跑一次（retry job） |
| v0.6.4 | 文档 | README 重写 + 忽略本地 HANDOFF |
| v0.6.5 | 文档 | 删除 PROJECT_SUMMARY + 归档旧 PRD |
| v0.6.6 | 收藏本 | 单词收藏本 + 复习区联动 |
| v0.6.7 | 评分 | Humanizer 约束 + human_tone 八维评分 |
| v0.6.8 | 信源 | RSS 实时信源 + AI 加工双轨制 |
| v0.6.9 | 信源/结构 | RSS 源修复 + source 元数据 + 两档结构 |
| v0.7.0 | 内容 | 250 词 + 主旨题 + exam_alignment + 九维动态满分 |
| v0.7.1 | 评审整改 | 契约统一 + 裁判分工 + usage |
| v0.7.2 | 本次变更 | 修复 max_tokens 截断 / curl 超时 / artifact |

## 已知边界（不阻塞）

- Bigram 长句阈值 0.7；短句（<8 token）0.5 + token 召回 0.7 兜底。
- 多词 `synonyms` 短语不参与判分别名映射（只做展示）。
- `vocab-log.json` 不存在时，复习面板首次展开会有一次 404 network 记录，页面显示「正在积累中」。
