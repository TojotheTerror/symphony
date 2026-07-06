import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import { execa, type Options as ExecaOptions } from "execa";

import { parseGitRemoteVerbose, validateRepoBoundary, WRITABLE_REPOSITORY } from "../safety/repoBoundary.js";

export type WorkspaceErrorCode =
  | "workspace_identifier_invalid"
  | "workspace_path_outside_root"
  | "workspace_target_not_directory"
  | "workspace_git_source_invalid"
  | "workspace_git_worktree_create_failed"
  | "workspace_git_worktree_mismatch"
  | "workspace_git_metadata_missing"
  | "workspace_git_top_level_mismatch"
  | "workspace_git_status_dirty"
  | "workspace_git_remote_invalid";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export interface IssueWorkspacePlan {
  rootPath: string;
  workspaceKey: string;
  path: string;
}

export interface IssueWorkspace extends IssueWorkspacePlan {
  createdNow: boolean;
}

export interface GitWorkspaceProvenance {
  sourcePath: string;
  topLevel: string;
  statusShort: string;
  remotes: ReturnType<typeof validateRepoBoundary>["remotes"];
}

export interface GitIssueWorkspace extends IssueWorkspace {
  mode: "git-worktree";
  sourcePath: string;
  provenance: GitWorkspaceProvenance;
}

export interface EnsureGitWorktreeWorkspaceInput {
  root: string;
  issueIdentifier: string;
  sourcePath: string;
  git?: GitCommandRunner;
}

export interface GitCommandRunner {
  (args: readonly string[], options: Pick<ExecaOptions, "cwd">): Promise<{ stdout: string }>;
}

export function sanitizeWorkspaceKey(issueIdentifier: string): string {
  const trimmed = issueIdentifier.trim();
  if (trimmed.length === 0) {
    throw new WorkspaceError(
      "workspace_identifier_invalid",
      "Issue identifier is required to compute a workspace path."
    );
  }

  const workspaceKey = trimmed.replace(/[^A-Za-z0-9._-]/g, "_");
  if (workspaceKey === "." || workspaceKey === "..") {
    throw new WorkspaceError(
      "workspace_identifier_invalid",
      "Issue identifier resolves to an unsafe workspace key."
    );
  }

  return workspaceKey;
}

export function resolveIssueWorkspace(root: string, issueIdentifier: string): IssueWorkspacePlan {
  const rootPath = path.resolve(root);
  const workspaceKey = sanitizeWorkspaceKey(issueIdentifier);
  const workspacePath = path.resolve(rootPath, workspaceKey);

  assertPathInsideRoot(rootPath, workspacePath);

  return {
    rootPath,
    workspaceKey,
    path: workspacePath
  };
}

export async function ensureIssueWorkspace(
  root: string,
  issueIdentifier: string
): Promise<IssueWorkspace> {
  const plan = resolveIssueWorkspace(root, issueIdentifier);

  try {
    const existing = await stat(plan.path);
    if (!existing.isDirectory()) {
      throw new WorkspaceError(
        "workspace_target_not_directory",
        `Workspace target exists but is not a directory: ${plan.path}`
      );
    }

    return {
      ...plan,
      createdNow: false
    };
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw error;
    }

    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  try {
    await mkdir(plan.path, { recursive: true });
  } catch (error) {
    if (isNodeError(error) && error.code === "EEXIST") {
      const existing = await stat(plan.path);
      if (existing.isDirectory()) {
        return {
          ...plan,
          createdNow: false
        };
      }
    }

    throw error;
  }

  return {
    ...plan,
    createdNow: true
  };
}

export async function ensureGitWorktreeWorkspace(
  input: EnsureGitWorktreeWorkspaceInput
): Promise<GitIssueWorkspace> {
  const plan = resolveIssueWorkspace(input.root, input.issueIdentifier);
  const sourcePath = path.resolve(input.sourcePath);
  const git = input.git ?? runGit;

  await assertGitSourceCheckout(sourcePath, git);

  let createdNow = false;
  try {
    const existing = await stat(plan.path);
    if (!existing.isDirectory()) {
      throw new WorkspaceError(
        "workspace_target_not_directory",
        `Workspace target exists but is not a directory: ${plan.path}`
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw error;
    }

    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }

    await mkdir(plan.rootPath, { recursive: true });
    try {
      await git(["worktree", "add", "--detach", plan.path, "HEAD"], { cwd: sourcePath });
      createdNow = true;
    } catch (worktreeError) {
      throw new WorkspaceError(
        "workspace_git_worktree_create_failed",
        `Failed to create git worktree for ${input.issueIdentifier}: ${formatError(worktreeError)}`
      );
    }
  }

  const provenance = await validateGitWorkspaceProvenance(plan, sourcePath, git);
  return {
    ...plan,
    createdNow,
    mode: "git-worktree",
    sourcePath,
    provenance
  };
}

export function isPathInsideRoot(root: string, candidate: string): boolean {
  const rootPath = path.resolve(root);
  const candidatePath = path.resolve(candidate);
  const relative = path.relative(rootPath, candidatePath);

  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function assertPathInsideRoot(root: string, candidate: string): void {
  if (!isPathInsideRoot(root, candidate)) {
    throw new WorkspaceError(
      "workspace_path_outside_root",
      `Workspace path must stay inside workspace root: ${candidate}`
    );
  }
}

async function assertGitSourceCheckout(sourcePath: string, git: GitCommandRunner): Promise<void> {
  try {
    const { stdout } = await git(["rev-parse", "--show-toplevel"], { cwd: sourcePath });
    if (path.resolve(stdout.trim()) !== sourcePath) {
      throw new WorkspaceError(
        "workspace_git_source_invalid",
        `workspace.source must be a git checkout root: ${sourcePath}`
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw error;
    }

    throw new WorkspaceError(
      "workspace_git_source_invalid",
      `workspace.source must be a git checkout root: ${sourcePath}`
    );
  }
}

async function validateGitWorkspaceProvenance(
  plan: IssueWorkspacePlan,
  sourcePath: string,
  git: GitCommandRunner
): Promise<GitWorkspaceProvenance> {
  await assertGitMetadataExists(plan.path);

  const topLevel = (await git(["rev-parse", "--show-toplevel"], { cwd: plan.path })).stdout.trim();
  if (path.resolve(topLevel) !== path.resolve(plan.path)) {
    throw new WorkspaceError(
      "workspace_git_top_level_mismatch",
      `Git top-level must equal the planned issue workspace path: ${plan.path}`
    );
  }

  await assertWorkspaceIsSourceWorktree(plan.path, sourcePath, git);

  const remoteOutput = (await git(["remote", "-v"], { cwd: plan.path })).stdout;
  const boundary = validateRepoBoundary({
    remotes: parseGitRemoteVerbose(remoteOutput),
    requestedWriteTarget: WRITABLE_REPOSITORY
  });
  if (!boundary.ok) {
    throw new WorkspaceError(
      "workspace_git_remote_invalid",
      `Git workspace remotes failed repository boundary checks: ${boundary.errors.join("; ")}`
    );
  }

  const statusShort = (await git(["status", "--short"], { cwd: plan.path })).stdout.trim();
  if (statusShort.length > 0) {
    throw new WorkspaceError(
      "workspace_git_status_dirty",
      `Git workspace must be clean before live Codex launch: ${plan.path}`
    );
  }

  return {
    sourcePath,
    topLevel: path.resolve(topLevel),
    statusShort,
    remotes: boundary.remotes
  };
}

async function assertWorkspaceIsSourceWorktree(
  workspacePath: string,
  sourcePath: string,
  git: GitCommandRunner
): Promise<void> {
  try {
    const { stdout } = await git(["worktree", "list", "--porcelain"], { cwd: sourcePath });
    const expectedPath = normalizeComparablePath(workspacePath);
    const listedWorktrees = stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => normalizeComparablePath(line.slice("worktree ".length).trim()));

    if (listedWorktrees.includes(expectedPath)) {
      return;
    }
  } catch {
    // Fall through to the same fail-closed provenance error.
  }

  throw new WorkspaceError(
    "workspace_git_worktree_mismatch",
    `Git workspace must be a worktree of configured workspace.source: ${workspacePath}`
  );
}

function normalizeComparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function assertGitMetadataExists(workspacePath: string): Promise<void> {
  try {
    await stat(path.join(workspacePath, ".git"));
  } catch {
    throw new WorkspaceError(
      "workspace_git_metadata_missing",
      `Git metadata was not found in the planned issue workspace: ${workspacePath}`
    );
  }
}

async function runGit(
  args: readonly string[],
  options: Pick<ExecaOptions, "cwd">
): Promise<{ stdout: string }> {
  const result = await execa("git", [...args], options);
  return { stdout: result.stdout };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
