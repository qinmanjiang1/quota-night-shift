---
name: quota-night-shift
description: Schedule and manage local overnight AI Agent CLI tasks (Codex, Antigravity, Claude Code, DSH) with real quota polling, budget brakes, checkpoint handoff, isolated staging worktrees, and morning reports.
---

# Quota Night Shift（睡后收入）通用接入指南

本 Skill 让 **Claude Code、Codex、Antigravity、DSH** 都能按同一套文件协议接入 `quota-night-shift`，安全地添加夜班任务、查询真实额度、从断点存档续跑并审阅晨报。

## 1. 统一目录与文件协议（`.night-shift/`）

| 路径 | 用途 |
| :--- | :--- |
| `.night-shift/config.json` | 预授权目录、Agent 优先级、单晚预算、刹车策略（`switch` / `pause`）、定时时间 |
| `.night-shift/queue.json` | 任务队列状态（`queued` / `running` / `completed` / `paused_quota` / `failed` / `blocked`） |
| `.night-shift/checkpoints/<taskId>.json` | 机器可读存档点：每块状态、已完成摘要、产出文件清单、交接上下文、续跑时间 |
| `.night-shift/checkpoints/<taskId>.md` | 人类与其他 Agent 可直接阅读的 Markdown 存档点镜像 |
| `.night-shift/staging/<taskId>/` | 隔离待审区（Git 仓库用独立 `night-shift/<taskId>` worktree 分支；非 Git 用隔离副本） |
| `.night-shift/reports/latest.json` | 最新晨报索引（指向 `.md` 晨报与 `.svg` 分享卡片） |
| `.night-shift/audit.log` | 安全护栏与越权拦截审计日志（JSONL） |

## 2. 常用 CLI 命令

```bash
# 查看本机各 Agent 真实剩余额度、重置时间、采样时间（超 10 分钟标注可能已过期）
quota-night-shift status

# 添加单条任务或导入 Markdown 任务清单
quota-night-shift add "给 src/parser.ts 补边界单测，并修复空字符串解析 bug"
quota-night-shift add --file night-tasks.md

# 设定每天凌晨 1 点开工并启动轻量后台守护进程（同时打印手动 schtasks/crontab 参考命令）
quota-night-shift schedule --at 01:00 --agents codex,antigravity:3p --max-drop 30 --on-brake switch

# 立即运行（或从中断存档点自动续跑）
quota-night-shift run --agents codex,antigravity:3p --max-drop 3 --on-brake switch

# 查看晨报与可分享 SVG 卡片路径
quota-night-shift report

# 优雅停止（或 --force 立即终止）
quota-night-shift stop
```

## 3. 跨 Agent 协作与安全红线（所有 Agent 必须遵守）

1. **只读待审区，不直接改动主分支**：任何 Agent 被调度或手动接手任务时，只允许在 `checkpoint.sandboxPath` 内读写，绝不自动执行 `git merge`、`git push`、`npm publish`、发外部消息或花钱。
2. **绝不读取或输出凭证**：严禁读取 `auth.json`、`.credentials.json`、Cookie、OAuth token 或环境变量密钥。
3. **断点续跑**：接手 `paused_quota` 或 `interrupted` 任务前，先读取 `.night-shift/checkpoints/<taskId>.md`（或 `.json`），跳过已标记 `[x]` 的块，仅完成下一个未完成块。
4. **晨报交接**：每块完成后用清晰简洁的要点汇报改动文件与验证结果，供用户在晨报审阅后手动合入。
