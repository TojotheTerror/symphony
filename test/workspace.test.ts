import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { execa } from "execa";

import {
  ensureGitWorktreeWorkspace,
  ensureIssueWorkspace,
  isPathInsideRoot,
  resolveIssueWorkspace,
  sanitizeWorkspaceKey
} from "../src/workspace/manager.js";
import { createBoundedGitRepo } from "./helpers/git.js";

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
      path: path.join(path.resolve(root), "CODEX-49")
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

  it("creates a git worktree workspace and validates repo provenance from that workspace", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-git-workspace-test-"));
    try {
      const sourcePath = await createBoundedGitRepo(tempDir);
      const created = await ensureGitWorktreeWorkspace({
        root: path.join(tempDir, "workspaces"),
        issueIdentifier: "CODEX-78",
        sourcePath
      });

      expect(created).toMatchObject({
        createdNow: true,
        mode: "git-worktree",
        sourcePath,
        workspaceKey: "CODEX-78",
        provenance: {
          topLevel: created.path,
          statusShort: ""
        }
      });
      await expect(stat(path.join(created.path, ".git"))).resolves.toBeTruthy();

      const reused = await ensureGitWorktreeWorkspace({
        root: path.join(tempDir, "workspaces"),
        issueIdentifier: "CODEX-78",
        sourcePath
      });
      expect(reused.createdNow).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails closed when an existing workspace is a separate repo instead of a source worktree", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-git-workspace-test-"));
    try {
      const sourcePath = await createBoundedGitRepo(tempDir, "source");
      await createBoundedGitRepo(path.join(tempDir, "workspaces"), "CODEX-78");

      await expect(
        ensureGitWorktreeWorkspace({
          root: path.join(tempDir, "workspaces"),
          issueIdentifier: "CODEX-78",
          sourcePath
        })
      ).rejects.toThrow(expect.objectContaining({ code: "workspace_git_worktree_mismatch" }));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails closed when git workspace remotes allow upstream pushes", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-git-workspace-test-"));
    try {
      const sourcePath = await createBoundedGitRepo(tempDir);
      await execa("git", ["remote", "set-url", "--push", "upstream", "https://github.com/openai/symphony.git"], {
        cwd: sourcePath
      });

      await expect(
        ensureGitWorktreeWorkspace({
          root: path.join(tempDir, "workspaces"),
          issueIdentifier: "CODEX-78",
          sourcePath
        })
      ).rejects.toThrow(expect.objectContaining({ code: "workspace_git_remote_invalid" }));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails closed when the git workspace is dirty", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-git-workspace-test-"));
    try {
      const sourcePath = await createBoundedGitRepo(tempDir);
      const workspace = await ensureGitWorktreeWorkspace({
        root: path.join(tempDir, "workspaces"),
        issueIdentifier: "CODEX-78",
        sourcePath
      });
      await writeFile(path.join(workspace.path, "dirty.txt"), "dirty\n", "utf8");

      await expect(
        ensureGitWorktreeWorkspace({
          root: path.join(tempDir, "workspaces"),
          issueIdentifier: "CODEX-78",
          sourcePath
        })
      ).rejects.toThrow(expect.objectContaining({ code: "workspace_git_status_dirty" }));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20_000);
});
