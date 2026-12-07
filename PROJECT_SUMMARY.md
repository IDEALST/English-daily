# 项目名称：基于 AI 与 CI/CD 的个人化英语微习惯学习应用

## 1. 核心业务目标
为英语基础薄弱（高考74分、四级备考）的用户提供每日微习惯学习。摒弃死记硬背，采用“语境式学习”，将每天的思辨英语文章作为核心，从中提取词汇、长难句、语法和翻译题。

## 2. 架构设计 (Serverless & CI/CD)
- 前端：纯静态单文件 HTML/JS/CSS，部署于 GitHub Pages。
- 数据源：采用 Fetch API，通过时间戳参数绕过 CDN 缓存，强制拉取最新 daily.json。
- 自动化流水线：GitHub Actions 每日定时触发，调用火山引擎豆包大模型 API。
- 兜底策略：由于 GitHub 原生 Schedule 存在触发失效问题，引入外部服务 cron-job.org 定时发送 POST 请求（Fine-grained PAT 鉴权）强制触发 Actions。并在生成脚本中实现“日期幂等校验”，防止重复扣费。

## 3. AI 多 Agent 协作开发 (Multi-Agent Orchestration)
- **调度者 (DSH)**：负责拆解任务、文件锁管理、代码重构。
- **视觉执行 (WorkBuddy)**：负责高质感、治愈系前端 UI 重构与动效实现。
- **独立评审 (豆包)**：作为“毒舌评审官”，进行移动端手感、逻辑漏洞和压迫感的对抗性审查，驱动代码闭环修复。

## 4. 核心技术难点与解决
- **LLM 输出格式化**：通过严格的 JSON Schema 约束和正则清洗，确保大模型输出纯 JSON。
- **数据安全**：API Key 全部存储在 GitHub Secrets 中，前端不暴露任何敏感信息。
- **状态管理**：利用 LocalStorage 实现错题本去重和跨天进度恢复。