import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { execa } from "execa";

import {
  ensureIssueWorkspace,
  isPathInsideRoot,
  resolveIssueWorkspace,
  sanitizeWorkspaceKey
} from "../src/workspace/manager.js";

describe("workspace manager", () => {
  it("sanitizes issue identifiers into deterministic workspace keys", () => {
    expect(sanitizeWorkspaceKey(" CODEX-49 ")).toBe("CODEX-49");
    expect(sanitizeWorkspaceKey("TEAM/123:fix workspace")).toBe("TEAM_123_fix_workspace");
  });

  it("rejects empty and path-traversal workspace keys", () => {
    expect(() => sanitizeWorkspaceKey("   ")).toThrow(
      expect.objectContaining({ code: "workspace_identifier_invalid" })
    );
    expect(() => resolveIssueWorkspace(path.join(os.tmpdir(), "symphony-root"), "..")).toThrow(
      expect.objectContaining({ code: "workspace_identifier_invalid" })
    );
  });

  it("computes per-issue paths under the configured root", () => {
    const root = path.join(os.tmpdir(), "symphony-workspaces");
    const workspace = resolveIssueWorkspace(root, "CODEX-49");

    expect(workspace).toEqual({
      rootPath: path.resolve(root),
      workspaceKey: "CODEX-49",
      path: path.join(path.resolve(root), "CODEX-49"),
      mode: "directory"
    });
    expect(isPathInsideRoot(root, workspace.path)).toBe(true);
    expect(isPathInsideRoot(root, root)).toBe(false);
  });

  it("creates missing workspaces and reuses existing directories", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workspace-test-"));
    try {
      const created = await ensureIssueWorkspace(tempDir, "CODEX-49");
      expect(created.createdNow).toBe(true);
      await expect(stat(created.path)).resolves.toSatisfy((entry) => entry.isDirectory());

      const reused = await ensureIssueWorkspace(tempDir, "CODEX-49");
      expect(reused).toEqual({
        ...created,
        createdNow: false
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the workspace target is an existing file", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workspace-test-"));
    try {
      const plan = resolveIssueWorkspace(tempDir, "CODEX-49");
      await writeFile(plan.path, "not a directory", "utf8");

      await expect(ensureIssueWorkspace(tempDir, "CODEX-49")).rejects.toThrow(
        expect.objectContaining({ code: "workspace_target_not_directory" })
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("creates a git worktree workspace with repository boundary diagnostics", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workspace-test-"));
    try {
      const source = await createSourceRepo(path.join(tempDir, "source"));
      const root = path.join(tempDir, "workspaces");

      const created = await ensureIssueWorkspace(
        {
          root,
          mode: "git-worktree",
          source
        },
        "CODEX-74"
      );

      expect(created).toMatchObject({
        rootPath: path.resolve(root),
        workspaceKey: "CODEX-74",
        path: path.join(path.resolve(root), "CODEX-74"),
        mode: "git-worktree",
        sourcePath: path.resolve(source),
        createdNow: true,
        git: {
          topLevel: path.join(path.resolve(root), "CODEX-74"),
          originFetchUrl: "https://github.com/TojotheTerror/symphony.git",
          upstreamFetchUrl: "https://github.com/openai/symphony.git",
          upstreamPushUrl: "DISABLED"
        }
      });
      await expect(stat(path.join(created.path, ".git"))).resolves.toBeDefined();

      const reused = await ensureIssueWorkspace(
        {
          root,
          mode: "git-worktree",
          source
        },
        "CODEX-74"
      );
      expect(reused.createdNow).toBe(false);
      expect(reused.git?.topLevel).toBe(created.git?.topLevel);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when an existing git worktree workspace is dirty", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workspace-test-"));
    try {
      const source = await createSourceRepo(path.join(tempDir, "source"));
      const root = path.join(tempDir, "workspaces");
      const created = await ensureIssueWorkspace(
        {
          root,
          mode: "git-worktree",
          source
        },
        "CODEX-74"
      );
      await writeFile(path.join(created.path, "evidence.md"), "pilot output\n", "utf8");

      await expect(
        ensureIssueWorkspace(
          {
            root,
            mode: "git-worktree",
            source
          },
          "CODEX-74"
        )
      ).rejects.toThrow(expect.objectContaining({ code: "workspace_git_dirty" }));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when git worktree mode targets a non-git directory", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workspace-test-"));
    try {
      const source = await createSourceRepo(path.join(tempDir, "source"));
      const root = path.join(tempDir, "workspaces");
      await mkdir(path.join(root, "CODEX-74"), { recursive: true });

      await expect(
        ensureIssueWorkspace(
          {
            root,
            mode: "git-worktree",
            source
          },
          "CODEX-74"
        )
      ).rejects.toThrow(expect.objectContaining({ code: "workspace_git_target_invalid" }));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

async function createSourceRepo(sourcePath: string): Promise<string> {
  await mkdir(sourcePath, { recursive: true });
  await execa("git", ["init"], { cwd: sourcePath });
  await execa("git", ["config", "user.email", "symphony-test@example.invalid"], { cwd: sourcePath });
  await execa("git", ["config", "user.name", "Symphony Test"], { cwd: sourcePath });
  await writeFile(path.join(sourcePath, "README.md"), "# test\n", "utf8");
  await execa("git", ["add", "README.md"], { cwd: sourcePath });
  await execa("git", ["commit", "-m", "initial"], { cwd: sourcePath });
  await execa("git", ["remote", "add", "origin", "https://github.com/TojotheTerror/symphony.git"], {
    cwd: sourcePath
  });
  await execa("git", ["remote", "add", "upstream", "https://github.com/openai/symphony.git"], {
    cwd: sourcePath
  });
  await execa("git", ["remote", "set-url", "--push", "upstream", "DISABLED"], {
    cwd: sourcePath
  });

  return sourcePath;
}
