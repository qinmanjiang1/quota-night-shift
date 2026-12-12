import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createOrLoadCheckpoint,
  findNextPendingChunkIndex,
  saveCheckpoint,
} from "../src/core/checkpoint.js";
import { chunkTask } from "../src/core/chunker.js";
import { addTask, parseTasksMarkdown } from "../src/core/queue.js";
import { inspectSandboxChanges, prepareTaskSandbox } from "../src/core/sandbox.js";
import type { TaskItem } from "../src/types.js";

function makeTask(description: string, rawSubsteps?: string[]): TaskItem {
  return {
    id: "t-demo01",
    title: description.slice(0, 60),
    description,
    targetPath: process.cwd(),
    status: "queued",
    rawSubsteps,
    source: "cli",
    createdAt: "2026-12-12T13:00:00.000Z",
    updatedAt: "2026-12-12T13:00:00.000Z",
  };
}

describe("Content-aware task chunking", () => {
  it("splits compound descriptions into concrete deliverable chunks instead of generic templates", () => {
    const chunks = chunkTask(
      makeTask("给 src/date.ts 补全边界单元测试，并修复时区格式化 bug，最后更新 README 用法说明"),
    );
    assert.equal(chunks.length, 3);
    assert.match(chunks[0]?.title ?? "", /src\/date\.ts/);
    assert.match(chunks[1]?.title ?? "", /时区格式化/);
    assert.match(chunks[2]?.title ?? "", /README/);
  });

  it("keeps concise focused tasks as 1 concrete chunk without empty filler steps", () => {
    const chunks = chunkTask(makeTask("修复 login.ts 的空指针异常"));
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]?.title, "修复 login.ts 的空指针异常");
  });

  it("preserves explicit Markdown substeps verbatim", () => {
    const md = [
      "- [ ] 整理导出模块",
      "  - 抽离 CSV 格式化函数到 src/csv.ts",
      "  - 为空字段与转义逗号补单元测试",
      "- [x] 已完成任务应被忽略",
    ].join("\n");

    const parsed = parseTasksMarkdown(md, process.cwd());
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.rawSubsteps.length, 2);

    const chunks = chunkTask(makeTask(parsed[0]!.description, parsed[0]!.rawSubsteps));
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]?.title, "抽离 CSV 格式化函数到 src/csv.ts");
    assert.equal(chunks[1]?.title, "为空字段与转义逗号补单元测试");
  });
});

describe("Checkpoint persistence and crash recovery", () => {
  it("resumes from interrupted chunk without re-running completed chunks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-cp-test-"));
    try {
      const task = addTask(tmpDir, {
        description: "步骤一：生成配置模板；步骤二：编写校验测试；步骤三：更新文档",
        targetPath: tmpDir,
      });

      const first = createOrLoadCheckpoint(tmpDir, task);
      assert.equal(first.resumed, false);
      assert.equal(first.checkpoint.chunks.length, 3);

      // Simulate chunk 1 finished, chunk 2 crashed mid-flight with a dead PID.
      first.checkpoint.status = "running";
      first.checkpoint.ownerPid = 999_999;
      first.checkpoint.chunks[0]!.status = "completed";
      first.checkpoint.chunks[0]!.agentId = "codex";
      first.checkpoint.chunks[0]!.summary = "已生成 config.example.json";
      first.checkpoint.producedFiles = ["config.example.json"];
      first.checkpoint.chunks[1]!.status = "running";
      first.checkpoint.chunks[1]!.agentId = "codex";
      saveCheckpoint(tmpDir, first.checkpoint);

      // Reload after simulated kill
      const recovered = createOrLoadCheckpoint(tmpDir, task, { forceRecover: true });
      assert.equal(recovered.resumed, true);
      assert.equal(recovered.recoveredFromCrash, true);
      assert.equal(recovered.checkpoint.chunks[0]?.status, "completed");
      assert.equal(recovered.checkpoint.chunks[1]?.status, "interrupted");
      assert.equal(findNextPendingChunkIndex(recovered.checkpoint), 1);
      assert.match(recovered.checkpoint.handoffContext, /无需重做/);
      assert.match(recovered.checkpoint.handoffContext, /config\.example\.json/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Sandbox isolation (git worktree & sandbox copy)", () => {
  it("isolates non-git folders into sandbox copy and detects produced files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-sb-copy-"));
    try {
      const srcDir = path.join(tmpDir, "project");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, "a.txt"), "hello", "utf8");

      const handle = await prepareTaskSandbox({
        stateDir,
        taskId: "t-copy01",
        targetPath: srcDir,
      });
      assert.equal(handle.sandboxType, "sandbox-copy");

      // Write inside sandbox only — original folder stays clean.
      fs.writeFileSync(path.join(handle.workDir, "b.txt"), "new output", "utf8");
      assert.equal(fs.existsSync(path.join(srcDir, "b.txt")), false);

      const changes = await inspectSandboxChanges({
        stateDir,
        taskId: "t-copy01",
        sandboxPath: handle.sandboxPath,
        sandboxType: handle.sandboxType,
      });
      assert.deepEqual(changes.producedFiles, ["b.txt"]);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows file handle lock on temp dir cleanup.
      }
    }
  });

  it("creates dedicated git worktree on night-shift/<taskId> branch without touching main", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-sb-git-"));
    try {
      const repoDir = path.join(tmpDir, "repo");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      const handle = await prepareTaskSandbox({
        stateDir,
        taskId: "t-git01",
        targetPath: repoDir,
      });
      assert.equal(handle.sandboxType, "git-worktree");
      assert.equal(handle.gitBranch, "night-shift/t-git01");

      fs.writeFileSync(path.join(handle.workDir, "README.md"), "# demo updated\n", "utf8");
      fs.writeFileSync(path.join(handle.workDir, "staged.ts"), "export const x = 1;\n", "utf8");
      assert.equal(fs.existsSync(path.join(repoDir, "staged.ts")), false);

      const changes = await inspectSandboxChanges({
        stateDir,
        taskId: "t-git01",
        sandboxPath: handle.sandboxPath,
        sandboxType: handle.sandboxType,
      });
      assert.ok(changes.producedFiles.includes("README.md"));
      assert.ok(changes.producedFiles.includes("staged.ts"));

      // Best-effort git worktree prune before removing temp dir on Windows
      try {
        execFileSync("git", ["worktree", "remove", "--force", "--force", handle.sandboxPath], {
          cwd: repoDir,
          stdio: "ignore",
        });
      } catch {
        // Older git versions or Windows file locks may ignore nested cleanup inside tmpDir.
      }
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows git object lock on temp dir cleanup.
      }
    }
  });
});
