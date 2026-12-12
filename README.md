# 🌙 Quota Night Shift（睡后收入）

> 睡前把任务丢进清单并设好预算线，电脑通宵自动调度本机已登录的多个 AI Agent CLI 干活；额度触及红线 + 2% 安全垫自动软刹车，无缝带存档切换下一个 Agent 或挂起等重置，早上起来收一份带待审分支和可分享卡片的晨报。

![Quota Night Shift Morning Report Preview](docs/morning-report-preview.svg)

---

## 核心特性

- **真实额度感知（按 Agent 独立 Adapter，不编造接口）**
  - **Codex** (`src/adapters/codex.ts`)：读取 `~/.codex/sessions/**/*.jsonl` 与 `archived_sessions/**/*.jsonl` 的 `token_count.rate_limits`（支持 5h / weekly / 30d 动态窗口与重置时间），绝不打开交互界面，绝不读取 `auth.json`。
  - **Antigravity / Gemini** (`src/adapters/antigravity.ts`)：调用 `agy usage --json`，将 **Gemini Models (`antigravity:gemini`)** 与 **Claude and GPT models (`antigravity:3p`)** 彻底分账追踪。
  - **Claude Code** (`src/adapters/claude-code.ts`)：如实探测本机状态；无公开免凭证剩余百分比来源时诚实标注为 **「只能撞墙检测」(`wall-detect-only`)**，撞限流后自动带存档切换或挂起。
  - **过期防误导**：`status` 输出精确采样时间，超过 10 分钟未更新的数据明确标注 **「⚠️ 可能已过期」**。
- **预算软刹车 + 2% 安全垫**
  - 支持「最多用 X 个百分点 (`--max-drop`)」与「剩余不低于 Y% (`--min-remaining`)」双重规则。
  - 运行中每 30–60 秒轮询额度；触及红线 + 2% 安全垫时**允许正在跑的块安全跑完并写存档**，随后停派新块并按预设执行 `switch`（带存档换 Agent 续跑）或 `pause`（挂起等重置）。
- **内容感知拆块 + 强杀断点续跑**
  - 根据任务描述自动拆成具体可执行的 10–20 分钟小块（支持 Markdown 子步骤；简单/模糊任务宁可少拆，绝不套固定四阶段空话模板）。
  - 每块完成原子写入 `.night-shift/checkpoints/<taskId>.json` 与 `.md`，中途强杀进程重启后直接从中断块接续，绝不重头来。
- **零运行时依赖 · Windows 优先 · 跨平台**
  - 纯 TypeScript + Node.js 内置模块（`dependencies: {}`），Windows 已完成真机验收；macOS / Linux 按标准 Node API 实现并通过单元测试（尚未在 macOS / Linux 真机实测）。
  - 附带通用 [`skills/quota-night-shift/SKILL.md`](skills/quota-night-shift/SKILL.md)，Claude Code / Codex / Antigravity / DSH 均可按统一文件协议接入。
  - Antigravity 模型组默认模型（`claude-sonnet-5-5-medium` / `gemini-4-carbon-medium`）可在 `.night-shift/config.json` 中按账号实际可用模型覆盖。

---

## 快速上手

### 1. 安装与构建

需要 **Node.js >= 20** 及至少一个本机已登录的 Agent CLI（如 `codex`、`agy`、`claude`）。

```bash
# 方式一：通过 npm 全局安装（npm 发布后可用）
npm install -g quota-night-shift

# 方式二：从源码安装与构建
git clone https://github.com/qinmanjiang1/quota-night-shift.git
cd quota-night-shift
npm install
npm run build
# 可选：全局链接命令 quota-night-shift / qns
npm link
```

### 2. 查看本机各 Agent 真实额度

```bash
quota-night-shift status
```

输出会显示每个 Agent 的数据源、精确/展示剩余百分比、重置时间与采样时间（超过 10 分钟明确标注可能已过期）。

### 3. 添加夜班任务

支持一句命令添加，或从 Markdown 清单导入：

```bash
# 一句话添加
quota-night-shift add "给 src/date.ts 补全边界单元测试，并修复时区格式化 bug"

# 或从 Markdown 清单批量导入（支持缩进子步骤）
quota-night-shift add --file night-tasks.md
```

`night-tasks.md` 示例：

```markdown
- [ ] 优化导出模块 [path: ./packages/core]
  - 抽离 CSV 转义逻辑到 src/csv.ts
  - 补齐空字段、引号与换行符单元测试
- [ ] 更新 README 的故障排查章节
```

### 4. 设定预算并立即跑 / 定时凌晨自动跑

```bash
# 立即运行：仅用 codex 和 antigravity:3p，最多用 3 个百分点，到线自动切换 Agent
quota-night-shift run --agents codex,antigravity:3p --max-drop 3 --on-brake switch

# 设定每天凌晨 01:00 自动开始（启动轻量后台 Node 守护进程 + 打印手动 schtasks/crontab 命令）
quota-night-shift schedule --at 01:00 --agents codex,antigravity:3p --max-drop 30 --min-remaining 20 --on-brake switch
```

### 5. 早上查看晨报与停机

```bash
# 查看 Markdown 晨报与可截图分享的 SVG 卡片路径
quota-night-shift report

# 优雅停止正在跑的任务与后台守护进程（--force 立即终止）
quota-night-shift stop
```

---

## 安全红线（代码级强制执行）

本工具严格恪守以下边界：

1. **绝不自动合并、推送、发布、发消息、花钱**：所有任务只在隔离待审区运行（Git 仓库使用独立 `git worktree` 分支 `night-shift/<taskId>`；非 Git 目录使用隔离副本），次日晨报列出 diff 与审阅清单，由你亲自确认后手动合入。
2. **严格目录与命令白名单**：超出用户预授权目录 (`allowedPaths`) 或命中禁止指令（`git merge`、`git push`、`npm publish`、`--dangerously-skip-permissions` 等）的任务一律拒绝执行，仅记录到 `.night-shift/audit.log` 与晨报。
3. **硬上限防失控**：单晚总消耗硬上限 (`globalMaxTotalDropPercent`)、单晚最大块数 (`maxChunksPerNight`)、单任务最大重试次数 (`maxRetriesPerTask`，默认 2 次)、单块超时（默认 20 分钟）。
4. **绝不碰账号凭证**：只调度本机已登录的官方 CLI，不做账号共享、额度转卖或绕过限制；绝不读取、打印或上传 `auth.json`、`.credentials.json`、Cookie 或 token。
5. **不擅自修改系统计划任务**：`schedule` 仅启动受控的轻量后台 Node 进程（PID 文件管理），并打印可复制的 `schtasks` / `crontab` 命令供你手动决定是否注册。

---

## 单元测试

全部核心逻辑（额度解析、预算刹车、任务拆块、断点续跑、隔离沙盒、安全拦截、晨报 Markdown & SVG）均由全 Mock 单元测试覆盖，运行测试**不会调用任何真实 Agent，消耗 0 额度**：

```bash
npm test
```

## License

MIT
