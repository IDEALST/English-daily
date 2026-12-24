# English Daily · 每天 10 分钟，读一篇四级精读

> 每天一篇四级偏上难度的英文精读：在语境里记单词、拆长难句、练翻译。
> 纯静态网页，打开即用；打卡、错题、复习记录全部存在浏览器本地，不需要注册登录。

**在线体验：** [https://idealst.github.io/English-daily/](https://idealst.github.io/English-daily/)
**仓库地址：** [https://github.com/IDEALST/English-daily](https://github.com/IDEALST/English-daily)

---

## 这是什么

English Daily 是一个“每天一小篇”的英语微习惯产品。它不做词表堆砌，而是把当天的思辨短文当作唯一语境，从同一篇文章里派生：

- 10 个四级核心词汇 / 短语，带释义、搭配、例句和近义词；
- 1 个长难句的主干拆解；
- 1 个与该长难句强绑定的语法点；
- 2 道细节选择题 + 1 道文章主旨题；
- 1 句翻译实战，用 **Bigram 重合率**判分。

页面底部还有连续打卡、错题本、往期词汇复习和访问量徽章。所有学习状态只写入 `localStorage`，没有账号、没有后端、没有数据库。

## 功能亮点

- **每日精读，不重样**：话题按教育 / 社会 / 科技 / 文化四类轮换；场景层级由素材决定（国际/社会/科技素材停留在新闻机制层面，素材适合校园时才用校园切口），不写“XX 很重要”式空洞议论文。
- **语境式学习**：词汇、例句、长难句、语法、阅读题全部来自同一篇范文。
- **学习闭环**：连续打卡、错题本、往期词汇复习、翻译判分反馈；进度本地保存。
- **实时信源 + AI 加工**：优先从 RSS 取当天未用过的世界/科技新闻作为素材，取不到时自动降级为纯约束生成。
- **单词收藏本**：词卡右上角星标收藏；复习区按收藏数量联动（0 / 1–10 / >10），支持换一批、复制 Markdown、导入导出 JSON。
- **发音辅助**：PC 使用浏览器 `speechSynthesis`；移动端（含微信 UA）自动降级为有道 `<audio>` 音频流，失败有 toast 提示。
- **站内反馈**：右下角悬浮按钮打开原生反馈弹窗，提交 Bug / 建议，带本地 24 小时防刷。
- **质量闸门**：结构校验 + 九维教研评分；不达标自动重写；模板句、长难句、词数、生词覆盖、AI 腔、选题贴合度都有硬约束。
- **全端自适应**：390 / 320 窄屏适配，单词卡、反馈 FAB、弹窗都做过移动端回归。
- **零构建、零框架**：没有打包步骤，推上 `main` 就是线上。

## 它是怎么跑起来的

一个“外部 cron → GitHub Actions → 静态 JSON → Pages”的流水线：

```mermaid
flowchart LR
  A["外部 cron<br/>00:50 北京时间"] --> B["workflow_dispatch"]
  B --> C["check.js 静态闸门"]
  C --> D["generate.js 调豆包 API"]
  D --> E{"清洗 + 结构校验"}
  E -->|失败| F["带错误原因重试"]
  F --> D
  E -->|通过| G["daily.json / daily.js"]
  G --> H["eval.js 九维质检"]
  H --> I["eval-report.json"]
  G --> J["bot 提交回 main"]
  I --> J
  J --> K["GitHub Pages"]
  K --> L["index.html 渲染"]
  L --> M["localStorage<br/>打卡 / 错题 / 复习"]
```

一句话：**Actions 负责把内容生成并提交，Pages 负责把 JSON 渲染成学习页面。**

### 质量与兜底

- `check.js`：提交前检查语法、`daily.json` 结构、九维评分契约、裁判 Prompt 形态、单文件约束；
- `generate.js`：模型输出清洗、结构校验、原子写文件；校验/解析失败会带原因重试（首轮最多 3 次，重写最多 2 次）；
- `eval.js`：九维教研评分（每项 1–5 分，满分 = 维度数 × 5 = 45），低于 **动态阈值**（`Math.round(满分 × 0.82)` = 37）、句式硬伤或新维度低分会触发自动重写；
- 失败时保留 `.daily-debug.json` 并上传 Actions artifact，避免“只看到 exit 1”；
- 网络预检失败会 **20 秒内快速失败**，不再拖满 10 分钟；
- 首次生成失败后，`retry` job 会等 90 秒换一台 runner **自动补跑一次**；两次都失败才需要人工补跑；
- 每天由 bot 自动提交 `daily.json` / `daily.js` / `eval-report.json` / `vocab-log.json` / `used_sources.json`。

### 范文与题目规格

- 范文 **230–270 词（目标 250 词）**、**4–5 段**，四级偏上难度；
- 句长以**自然节奏**为主：长短句交替，避免连续多句超长复合句，不为了凑比例切碎句子；全文允许 1–3 句 >30 词的复合句，长难句从自然生成的文本里挑结构清晰的一句，禁止为拆解硬造长句；
- 模板句 ≤30%，每段开头不重复、禁止模板化开头；
- 超纲生词 **≤20–22 个**（生词率约 8%–9%），且必须落在当天 `vocabulary` 中；
- 题目共 3 道：2 道细节题（`type: "detail"`）+ 1 道主旨题（`type: "main_idea"`，考查全文主旨 / 作者立场 / 最佳标题，干扰项含“局部细节冒充主旨”陷阱）；
- 旧 `daily.json` 没有 `type` 字段时前端按细节题渲染；旧数据没有主旨题时页面照常显示，不白屏。

### 九维评分

| 维度 | 谁来评 | 看什么 |
|---|---|---|
| `vocabulary_match` | 代码 | 10 个核心词是否全部出现在范文中（词形变化算命中），是否混入初中基础词 |
| `sentence_valid` | 裁判 | 长难句主谓宾拆解 / 第二分句 / 中文翻译是否准确 |
| `exercise_accuracy` | 裁判 | 细节题与主旨题答案是否唯一、解析是否成立；主旨题干扰项不能只是局部细节 |
| `word_count` | 代码 | 全文是否在 230–270 词（区间内 5 分，偏差 ≤20 词 4 分，≤40 词 3 分，再远 2 分） |
| `difficulty_match` | 裁判 | **语言难度**是否四级偏上、节奏是否自然（只看语言，不看选题） |
| `template_ratio` | 代码 | 模板句占比是否 ≤30%（**只看套话句占比**）；出现违禁开头直接压到 2 |
| `vocab_coverage` | 代码 | 估算超纲生词是否 ≤20–22 个（长度 ≥9 且不在当天 vocabulary / 常见长词白名单中的去重词，属下限估算） |
| `human_tone` | 裁判 | 结构性 AI 腔：not X but Y、强行三段式、句尾 -ing 堆叠、空洞拔高词、copula avoidance |
| `exam_alignment` | 裁判 | **选题与讨论层次**像不像四六级真题（5=典型题材且有机制/数据/政策视角；4=方向对但略浅；3=像校园随笔；≤2=偏门或纯校园小事） |

**裁判与代码的分工**：裁判模型只评 5 个语义维度（`sentence_valid` / `exercise_accuracy` / `difficulty_match` / `human_tone` / `exam_alignment`），每维最多 1 句短证据（≤20 词），不算总分、不复述客观项；词数、句长统计、模板占比、词汇命中、生词超量、破折号、违禁词全部由 `eval.js` 的 `objectiveChecks` / `objectiveScores` / `applyStyleGate` 确定性计算后合并。最终 `scores` 仍是 9 维、每项 1–5，`total` / `max` / `low_quality` 字段形状与旧报告一致（报告新增 `score_sources` 与 `usage`，前端不读这两个字段，旧报告缺它们时照常渲染）。
**满分与阈值是动态的**：`MAX_SCORE = 维度数 × 5`、`LOW_SCORE_THRESHOLD = Math.round(MAX_SCORE × 0.82)`。当前 9 维 → 45 / 37；增减维度时不需要再改任何硬编码数字，`generate.js` 的重写判定直接读 `eval.js` 导出的常量。
**`difficulty_match` 与 `exam_alignment` 的分工**：前者只看语言难度（词汇 / 句长 / 句式），后者只看选题与讨论层次，互不重复扣分。
**`human_tone` 是干什么的**：前八个维度管“内容对不对 / 像不像真题”，`human_tone` 管“像不像人写的”。
1–5 分口径：5 = 像真人写的，节奏自然无模板感；4 = 整体自然，一两处轻微 AI 腔；3 = 看得出 AI 痕迹但信息有效；2 = 明显 AI 腔；1 = 高度模板化。
裁判每维只给 1 句短证据（≤20 词），证据不足时给保守分；出现 not X but Y、pivotal / crucial / testament / underscores 等，或破折号超过 1 处，`human_tone` 不得高于 3 分（`eval.js` 里另有确定性兜底）。
**边界**：套话句占比由 `template_ratio` 负责，`human_tone` 只看结构性 AI 腔，避免同一问题重复扣分。
**裁判 Prompt**：紧凑评分卡，只列 5 个语义维度 + 1–5 整数分 + 每维一句短证据，不要求模型算总分（总分由 `eval.js` 确定性累加），temperature 固定 0.15、`max_tokens` 480；输出不合法时在同一对话里追加一句短 follow-up 要 JSON，不重发整段系统提示。
**模型与成本**：生成与裁判默认模型统一为 lite（`doubao-seed-2-1-lite-260915`），`DOUBAO_MODEL` / `DOUBAO_JUDGE_MODEL` / `DOUBAO_REWRITE_MODEL` 可分别覆盖（重写兜底默认仍用 lite）；生成 `max_tokens` 2400、裁判 480，RSS `contentSnippet` 截断到 360 字符。每次调用的 `usage.prompt_tokens` / `completion_tokens` 累加写入 `eval-report.json` 的 `usage`（`generate` / `judge` / `total` 三段），并在日志打印总 token。
生成端同步接入了 Humanizer 表达禁令（禁 not X but Y、禁强行三段式、禁句尾 -ing 堆叠、禁空洞拔高词、禁套话开头结尾、破折号 ≤1 处、禁 filler phrases、避免 copula avoidance），这些只约束表达层，不改变第 2 条二档结构：A 档辩论型保留辩证交锋，B 档解释型不硬凑反方或折中。**生成端的用户提示只放“今天特有”的信息（日期 / 昨天主题 / 话题类别 / 昨天开头 / 重写反馈），句长、模板、人味、题目结构等条款一律以系统提示为唯一事实源。**

## 项目结构

### 前端

| 文件 | 作用 | 改动注意 |
|---|---|---|
| `index.html` | 全部前端，CSS/JS 内联，零外部依赖、零构建 | 改渲染函数必须同步 `daily.json` 结构 |

### 内容生成与质检

| 文件 | 作用 | 改动注意 |
|---|---|---|
| `generate.js` | 调模型、清洗、校验、重试、原子写文件 | 改 schema 必须同步 `validatePayload` / `validateNewFormat` 与 Prompt 示例 |
| `eval.js` | 九维教研质检；可被流水线调用，也可手动重跑 | 增减评分维度需同步前端徽章与 `check.js` 契约（满分/阈值自动跟随维度数） |
| `check.js` | 静态审核闸门 | 提交前执行 `npm run check` |
| `daily.json` | 当日学习数据（含 top-level `source` 元数据），由流水线生成 | **不要手改**；结构变化会让历史数据渲染异常 |
| `daily.js` | 同一份数据的 `window.__DAILY__` 快照，供 `file://` 兜底 | 与 `daily.json` 同源，不要单独手改 |
| `eval-report.json` | 当日质检报告（满分 45，含 `max` / `dimensions` / `dimension_evidence` / `score_sources` / `usage`），前端按日期匹配 | 旧报告缺 `max` / `exam_alignment` / `dimension_evidence` / `usage` 时前端会自动降级显示 |
| `vocab-log.json` | 历史词汇日志，按日期幂等追加 | 手改会被下次流水线覆盖 |
| `used_sources.json` | 已用 RSS 信源的 guid / link，生成成功后追加去重 | 手改会被下次流水线覆盖 |

### 工程配置

| 文件 | 作用 |
|---|---|
| `.github/workflows/daily.yml` | 每日生成：闸门 → 生成 → 质检 → 提交；失败自动补跑一次 |
| `.github/workflows/retro.yml` | 每周日生成周度复盘 |
| `package.json` / `package-lock.json` | 依赖与脚本（运行时 `openai` + `rss-parser`） |
| `.gitignore` | 忽略 `node_modules`、`.env`、临时调试文件 |

## 开发方式

这不是一次性生成的 Demo，而是用多 Agent 协作迭代出来的：

- **内容模型**：豆包 / 火山方舟；
- **工程协作**：DSH 负责任务拆解、后端与 CI，WorkBuddy 负责前端视觉与交互，豆包评审负责对抗性 QA 和发版前审查；
- 每次大改都走 `check.js` + 浏览器冒烟 + 发版前 QA，过程记录在 `DEVLOG.md` 和 `retro/`。

## 三条不变量

这三条是项目仅有的强耦合约束，改动前必须同步修改对应位置，否则线上白屏：

1. **数据结构一致**：`daily.json` 的字段 = `index.html` 读取的字段 = `validatePayload` 校验的字段。
2. **单文件原则**：`index.html` 始终保持单文件、零依赖、零构建。没有打包步骤，推上去就是线上；不要为了“结构清晰”拆成模块。
3. **北京时间统一**：所有日期逻辑一律走北京时间。Actions runner 是 UTC，后端用 `todayInChina()`，前端用 `bjKey()`，禁止直接用 `new Date().toISOString()` 当日期。

## 本地开发

### 环境要求

- Node.js 18 及以上（CI 固定 Node 20）
- 一个可用的豆包 / 火山方舟 API Key

### 安装

```bash
npm ci
```

### 配置密钥

脚本**不会自动加载 `.env`**，请在当前 shell 中导出环境变量（`.env` 已被 `.gitignore` 忽略）：

```bash
export DOUBAO_API_KEY=你的密钥
export DOUBAO_MODEL=你的模型ID          # 可选，生成模型；缺省 lite
export DOUBAO_JUDGE_MODEL=你的模型ID    # 可选，裁判模型；缺省 lite
export DOUBAO_REWRITE_MODEL=你的模型ID  # 可选，重写兜底模型；缺省沿用生成模型
```

Windows PowerShell：

```powershell
$env:DOUBAO_API_KEY = "你的密钥"
$env:DOUBAO_MODEL = "你的模型ID"
```

### 常用命令

```bash
# 生成当日内容 + 自动质检 / 重试
FORCE=1 npm run generate

# 仅重跑当日质检（不重试，直接覆盖报告）
npm run eval

# 静态审核：语法 / 结构 / 九维评分契约 / 裁判 Prompt 形态 / 单文件约束
npm run check
```

参数说明：

- `FORCE=1`：跳过“今天已生成”的幂等检查，强制重新生成；
- `FORCE_RETRY=1`：强制走一次重写流程，仅用于本地验证自纠错链路。

### 本地预览

不要直接双击 `file://` 打开：`fetch` 会被 CORS 拦截，质量徽章不显示。用 HTTP 服务：

```bash
npx serve .
# 或
python -m http.server 8080
```

## 文档与复盘

| 文件 | 回答的问题 | 什么时候看 |
|---|---|---|
| `DEVLOG.md` | 项目是怎么一步步长出来的？ | 接手 / 发版前 / 提交大改动前 |
| `retro/LESSONS.md` | 下次怎么不再踩？ | **改代码前**，尤其动 CI / 网络 / 时间 |
| `retro/weeks/` | 这周哪次修得最冤？ | 每周回顾 |
| `docs/LEARNING.md` | 我到底会了什么？有没有证据？ | 面试前 / 想不起设计缘由时 |
| `docs/INTERVIEW.md` | 怎么把项目经历讲成故事？ | 面试前 |
| `docs/archive/PRD-v0.2.md` | 为什么做、给谁做、不做什么？ | 历史归档：**v0.2 旧稿，评分口径为 5 维 / 25 分**；当前契约以 README + 代码为准 |
| `AGENTS.md` | 给 AI / 协作者的硬性开发规则 | 多人或 AI 协作开发时 |

## 已知边界

- **AI 生成内容**：文章与题目由模型生成，虽有结构校验和九维质检，仍可能有语言或事实瑕疵；发现后可以点右下角反馈。
- **纯静态、无后端**：没有账号系统、云同步或服务端数据库；换浏览器 / 清缓存会丢本地进度。
- **第三方依赖**：移动端发音依赖有道 `dictvoice` 公共接口；反馈依赖 Web3Forms；访问量依赖 Abacus；任何第三方不可用都不影响核心阅读流程，但对应功能会降级。
- **Web3Forms key**：前端使用的是 Web3Forms 公开表单 key，不是服务端密钥；本地 24 小时防刷只能挡住普通用户，不能替代服务端风控。
- **CI 网络**：GitHub 托管 runner 到火山方舟中国区接口偶发不稳定；已有 fail-fast、12 分钟超时和一次自动补跑，但两次都失败时仍需人工补跑。
- **没有自动化 UI 测试**：目前以 `check.js` + 浏览器冒烟 + 真机回归为主，移动端滑动 / 发音仍建议发版前手动过一遍。

## 提交规范

- 大的 Feature / Bugfix / Refactor 必须先更新 `DEVLOG.md`，再与代码放在同一次提交（见 `AGENTS.md` 规则 7）。
- 提交信息前缀：`feat:` / `fix:` / `ci:` / `chore:` / `docs:` / `refactor:`，一行说清做了什么。
- 设计原则：**机器负责提议，人只做一步合并。**

---

如果这个项目对你有帮助，欢迎在 Issues 里提建议；也欢迎直接打开线上页面，先读今天这一篇。
