import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import { execa } from "execa";

import {
  WRITABLE_REPOSITORY,
  parseGitRemoteVerbose,
  validateRepoBoundary
} from "../safety/repoBoundary.js";

export type WorkspaceMode = "directory" | "git-worktree";

export interface WorkspacePreparationConfig {
  root: string;
  mode?: WorkspaceMode;
  source?: string;
}

export type WorkspaceErrorCode =
  | "workspace_identifier_invalid"
  | "workspace_git_prepare_failed"
  | "workspace_git_dirty"
  | "workspace_git_remote_invalid"
  | "workspace_git_source_invalid"
  | "workspace_git_source_required"
  | "workspace_git_target_invalid"
  | "workspace_path_outside_root"
  | "workspace_target_not_directory";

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
  mode: WorkspaceMode;
  sourcePath?: string;
}

export interface IssueWorkspace extends IssueWorkspacePlan {
  createdNow: boolean;
  git?: GitWorkspaceDiagnostics;
}

export interface GitWorkspaceDiagnostics {
  topLevel: string;
  dotGitPath: string;
  originFetchUrl: string;
  upstreamFetchUrl: string;
  upstreamPushUrl: string;
  clean: boolean;
  boundaryWarnings: string[];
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

export function resolveIssueWorkspace(root: string, issueIdentifier: string): IssueWorkspacePlan;
export function resolveIssueWorkspace(
  config: WorkspacePreparationConfig,
  issueIdentifier: string
): IssueWorkspacePlan;
export function resolveIssueWorkspace(
  rootOrConfig: string | WorkspacePreparationConfig,
  issueIdentifier: string
): IssueWorkspacePlan;
export function resolveIssueWorkspace(
  rootOrConfig: string | WorkspacePreparationConfig,
  issueIdentifier: string
): IssueWorkspacePlan {
  const config = normalizeWorkspaceConfig(rootOrConfig);
  const rootPath = path.resolve(config.root);
  const workspaceKey = sanitizeWorkspaceKey(issueIdentifier);
  const workspacePath = path.resolve(rootPath, workspaceKey);

  assertPathInsideRoot(rootPath, workspacePath);

  const plan: IssueWorkspacePlan = {
    rootPath,
    workspaceKey,
    path: workspacePath,
    mode: config.mode
  };

  if (config.source !== undefined) {
    plan.sourcePath = path.resolve(config.source);
  }

  return plan;
}

export function ensureIssueWorkspace(root: string, issueIdentifier: string): Promise<IssueWorkspace>;
export function ensureIssueWorkspace(
  config: WorkspacePreparationConfig,
  issueIdentifier: string
): Promise<IssueWorkspace>;
export function ensureIssueWorkspace(
  rootOrConfig: string | WorkspacePreparationConfig,
  issueIdentifier: string
): Promise<IssueWorkspace>;
export async function ensureIssueWorkspace(
  rootOrConfig: string | WorkspacePreparationConfig,
  issueIdentifier: string
): Promise<IssueWorkspace> {
  const plan = resolveIssueWorkspace(rootOrConfig, issueIdentifier);

  if (plan.mode === "git-worktree") {
    return ensureGitWorktreeWorkspace(plan);
  }

  return ensureDirectoryWorkspace(plan);
}

async function ensureDirectoryWorkspace(plan: IssueWorkspacePlan): Promise<IssueWorkspace> {
  if (plan.mode !== "directory") {
    throw new WorkspaceError(
      "workspace_git_source_required",
      "Internal error: non-directory workspace mode reached directory preparation."
    );
  }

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

async function ensureGitWorktreeWorkspace(plan: IssueWorkspacePlan): Promise<IssueWorkspace> {
  if (plan.sourcePath === undefined) {
    throw new WorkspaceError(
      "workspace_git_source_required",
      "workspace.source is required when workspace.mode is git-worktree."
    );
  }

  const sourceTopLevel = await getGitTopLevel(plan.sourcePath, "workspace_git_source_invalid");

  try {
    const existing = await stat(plan.path);
    if (!existing.isDirectory()) {
      throw new WorkspaceError(
        "workspace_target_not_directory",
        `Workspace target exists but is not a directory: ${plan.path}`
      );
    }

    const git = await inspectGitWorkspace(plan.path);
    return {
      ...plan,
      sourcePath: sourceTopLevel,
      createdNow: false,
      git
    };
  } catch (error) {
    if (error instanceof WorkspaceError && error.code !== "workspace_git_target_invalid") {
      throw error;
    }

    if (error instanceof WorkspaceError && error.code === "workspace_git_target_invalid") {
      throw error;
    }

    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  await mkdir(plan.rootPath, { recursive: true });

  try {
    await execa("git", ["-C", sourceTopLevel, "worktree", "add", "--detach", plan.path, "HEAD"]);
  } catch (error) {
    throw new WorkspaceError(
      "workspace_git_prepare_failed",
      `Failed to create git worktree workspace at ${plan.path}: ${formatCommandError(error)}`
    );
  }

  const git = await inspectGitWorkspace(plan.path);
  return {
    ...plan,
    sourcePath: sourceTopLevel,
    createdNow: true,
    git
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

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function normalizeWorkspaceConfig(rootOrConfig: string | WorkspacePreparationConfig): Required<Pick<WorkspacePreparationConfig, "root" | "mode">> &
  Pick<WorkspacePreparationConfig, "source"> {
  if (typeof rootOrConfig === "string") {
    return {
      root: rootOrConfig,
      mode: "directory"
    };
  }

  return {
    root: rootOrConfig.root,
    mode: rootOrConfig.mode ?? "directory",
    ...(rootOrConfig.source !== undefined ? { source: rootOrConfig.source } : {})
  };
}

async function getGitTopLevel(cwd: string, errorCode: WorkspaceErrorCode): Promise<string> {
  try {
    const { stdout } = await execa("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
    return path.resolve(stdout.trim());
  } catch (error) {
    throw new WorkspaceError(errorCode, `Expected a git checkout at ${cwd}: ${formatCommandError(error)}`);
  }
}

async function inspectGitWorkspace(workspacePath: string): Promise<GitWorkspaceDiagnostics> {
  const topLevel = await getGitTopLevel(workspacePath, "workspace_git_target_invalid");
  if (path.resolve(topLevel) !== path.resolve(workspacePath)) {
    throw new WorkspaceError(
      "workspace_git_target_invalid",
      `Git-backed workspace must have git top-level at the workspace path: ${workspacePath}`
    );
  }

  const dotGitPath = path.join(topLevel, ".git");
  try {
    await stat(dotGitPath);
  } catch (error) {
    throw new WorkspaceError(
      "workspace_git_target_invalid",
      `Git-backed workspace is missing .git metadata: ${dotGitPath}`
    );
  }

  const { stdout } = await execa("git", ["-C", workspacePath, "remote", "-v"]);
  const remotes = parseGitRemoteVerbose(stdout);
  const boundary = validateRepoBoundary({
    remotes,
    requestedWriteTarget: WRITABLE_REPOSITORY
  });
  if (!boundary.ok) {
    throw new WorkspaceError(
      "workspace_git_remote_invalid",
      `Git-backed workspace remotes failed repository boundary checks: ${boundary.errors.join("; ")}`
    );
  }

  const origin = remotes.find((remote) => remote.name === "origin");
  const upstream = remotes.find((remote) => remote.name === "upstream");
  if (
    origin?.fetchUrl === undefined ||
    upstream?.fetchUrl === undefined ||
    upstream.pushUrl === undefined
  ) {
    throw new WorkspaceError(
      "workspace_git_remote_invalid",
      "Git-backed workspace must include origin fetch URL, upstream fetch URL, and upstream disabled push URL."
    );
  }

  const { stdout: statusPorcelain } = await execa("git", ["-C", workspacePath, "status", "--porcelain"]);
  if (statusPorcelain.trim().length > 0) {
    throw new WorkspaceError(
      "workspace_git_dirty",
      `Git-backed workspace must be clean before live execution: ${workspacePath}`
    );
  }

  return {
    topLevel,
    dotGitPath,
    originFetchUrl: origin.fetchUrl,
    upstreamFetchUrl: upstream.fetchUrl,
    upstreamPushUrl: upstream.pushUrl,
    clean: true,
    boundaryWarnings: boundary.warnings
  };
}

function formatCommandError(error: unknown): string {
  if (error instanceof Error && "shortMessage" in error && typeof error.shortMessage === "string") {
    return error.shortMessage;
  }

  return error instanceof Error ? error.message : String(error);
}
