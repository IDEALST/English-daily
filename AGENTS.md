# AGENTS.md

给在这个仓库里干活的 AI（Claude / Cursor / Codex / Copilot）看的规则。

这个文件只解决一个问题：**不要再往里加"能跑但没人懂"的东西。**

## 项目是什么

一个静态单页 + 一个定时生成脚本。没有框架，没有构建，没有数据库，没有后端。
所有状态在 `localStorage`。所有数据在 `daily.json`。

改之前先读 `README.md` 的「三条不变量」和 `retro/LESSONS.md` 的「已知的坑」。

## 硬性规则

1. **不新增 npm 依赖。** 现在只有 `openai` 一个。要加，先说明为什么内置模块或现有依赖做不到。
2. **不拆分 `index.html`。** 它是刻意做成单文件内联的。不要提议"抽成组件""引入构建工具""换成 React"。
3. **改数据结构时，必须在同一次提交里改三处：**
   - `generate.js` 里 `SYSTEM_PROMPT` 的 JSON 结构示例
   - `generate.js` 里 `validatePayload` 的校验
   - `index.html` 里对应的 `render*` 函数
   漏一处就是线上白屏。
4. **时间处理禁止直接 `new Date().toISOString()` 当日期用。** 用 `todayInChina()` / `bjKey()`。
5. **改 `.github/workflows/` 下的任何东西，commit message 必须写"为什么"。**
   写"更新 cron"不算，要写"整点触发会被延迟，改到 :37"。
6. **不确定就说不确定。** 不要猜着写一条看起来能跑的代码。这个项目已经有六条踩坑记录是这么来的。
7. **提交前必须更新 `DEVLOG.md`。** 每次完成大的功能迭代或 Bug 修复，在 `git commit` 之前先读取并追加更新 `DEVLOG.md`（Feature / Bugfix / Refactor / Docs），与代码放在同一次 commit 里；不要等事后补。纯数据/typo 可在当天条目补一行，不必新开版本。

## 提交信息规范

`feat:` / `fix:` / `ci:` / `chore:` / `docs:` / `refactor:`

一行说清做了什么。如果这次提交是为了修一个坑，正文补两行：现象 + 根因。
这两行会被每周复盘自动收进 `retro/LESSONS.md`。

## 验证清单（提交前自查）

- [ ] `node generate.js` 能跑通（或说明为什么没跑）
- [ ] 改了 `daily.json` 结构的话，`validatePayload` 和 `render*` 都跟着改了
- [ ] 没有新增依赖
- [ ] 没有把 secrets 写进代码
- [ ] 大的 feature/fix 已更新 `DEVLOG.md`，并与代码同一次 commit
