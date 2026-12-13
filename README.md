# English-daily · 英语微习惯

每天自动生成一份四级偏上难度的英文精读（范文 + 词汇 + 长难句 + 语法 + 细节题 + 翻译），
以纯静态网页呈现，本地记录连续打卡与错题本。

## 它是怎么跑起来的

```mermaid
flowchart LR
  A["外部 cron<br/>cron-job.org 00:50"] --> B["workflow_dispatch"]
  B --> C["generate.js"]
  C --> D["火山方舟 豆包 API"]
  D --> E{"清洗 + 校验"}
  E -->|不通过| F["Actions 标红<br/>退出码 1"]
  E -->|通过| G["daily.json"]
  G --> H["eval.js<br/>教研质检"]
  H --> I["eval-report.json"]
  G --> J["自动 commit 回 main"]
  I --> J
  J --> K["GitHub Pages"]
  K --> L["index.html"]
  L --> M["localStorage<br/>streak / wrongbook"]
```

一句话：**一个手动触发的流水线把 AI 生成的 JSON 写进仓库，一个单页应用把它渲染出来。**

## 文件地图

| 文件 | 作用 | 改它的风险 |
|---|---|---|
| `index.html` | 全部前端。约 1800 行，CSS/JS 全内联，零外部依赖 | 改渲染函数必须同步 `daily.json` 结构 |
| `generate.js` | 调模型、清洗输出、校验结构、原子写文件；生成后自动质检，<21 或句式硬伤重写 1 次 | 改 schema 必须同步 `validatePayload` |
| `eval.js` | 教研主任 Prompt 给当日内容打分；由 `generate.js` 调用，也可手动重跑 | 改评分项要同步前端徽章 |
| `eval-report.json` | 当日质检分（满分 25），由 Actions 生成 | 前端按 `date` 匹配，不匹配就隐藏 |
| `daily.json` | 当日数据。**由 Actions 生成，不要手改** | 结构变化会让历史数据渲染失败 |
| `vocab-log.json` | 历史词汇积累日志（按 date 幂等追加，机器人维护） | 手改会被下次生成覆盖；结构见 `HANDOFF.md` §3.5 |
| `.github/workflows/daily.yml` | 定时任务 + 手动触发 | 动 node 版本 / cron 之前先读 `retro/LESSONS.md` |
| `retro/` | 复盘系统，见下 | — |

## 三条不变量

这三条是这个项目唯一的"强耦合"，改动前必须同时改三处，否则线上白屏。

1. **`daily.json` 的字段 = `index.html` 读的字段 = `validatePayload` 校验的字段。**
2. **`index.html` 保持单文件、零依赖、零构建。** 这是刻意设计：没有打包步骤，
   推上去就是线上，改完刷新就生效。不要为了"结构清晰"拆成模块。
3. **所有日期一律走北京时间。** Actions runner 是 UTC。凡是用到"今天"的地方，
   后端用 `todayInChina()`，前端用 `bjKey()`，禁止直接 `new Date().toISOString()`。

## 本地跑

```bash
npm ci
# .env 里放 DOUBAO_API_KEY（已在 .gitignore 中，不会外泄）
DOUBAO_API_KEY=xxx FORCE=1 npm run generate   # 生成 + 自动质检/重试
DOUBAO_API_KEY=xxx npm run eval               # 只重跑质检（不重试，会覆盖报告）
npm run check                                 # 改动审核：语法 / 结构 / 五维评分 / 单文件约束
```

`FORCE=1` 会跳过"今天已生成"的幂等检查。不带它的定时任务永远幂等。
`FORCE_RETRY=1` 可强制走一次重写，仅用于本地验证自纠错链路。

## 复盘与沉淀

这个项目有两套互补的记录，**别混用**：

| 文件 | 回答的问题 | 什么时候看 |
|---|---|---|
| `retro/LESSONS.md` | 下次怎么不再踩？ | **改代码前**，尤其动 CI / 网络 / 时间 |
| `retro/weeks/` | 这周哪一次修得最冤？ | 每周日，5 分钟 |
| `DEVLOG.md` | 这个项目是怎么一步步长出来的？ | 接手 / 发版前；提交大改动前 |
| `docs/LEARNING.md` | 我到底会了什么？有没有证据？ | 想不起来某处为什么这么写时；面试前 |
| `docs/INTERVIEW.md` | 怎么把经历讲成故事？ | 面试前 |
| `docs/PRD.md` | 为什么做、给谁做、不做什么、怎么算成功？ | 改功能前；面试前 |

`retro/EXAMPLE-WEEK.md` 是一份手写的样板，说明「一份能用的复盘」长什么样。
`retro/weeks/` 由机器独占，每次运行覆盖同名周 —— 手写的东西不要放进去。

前两个是**失败驱动**：从踩过的坑倒推规则，只增不改。
`DEVLOG.md` 是**演进记录**：按版本写清 Feature / Bugfix / Refactor。
`docs/LEARNING.md`、`docs/INTERVIEW.md`、`docs/PRD.md` 是**能力与产品驱动**：从代码证据正推掌握程度，诚实标注边界。

**提交前规则**：大的 Feature / Bugfix / Refactor 必须先更新 `DEVLOG.md`，再和代码一起 commit（见 `AGENTS.md` 硬性规则 7）。

设计原则：**机器负责提议，人只做一步合并。** 复盘不是为了留档，是为了让下一个坑更早被发现。
