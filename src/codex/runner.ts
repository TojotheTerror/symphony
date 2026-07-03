import { stat } from "node:fs/promises";
import path from "node:path";

import {
  CodexAppServerError,
  createStdioCodexAppServerClient,
  type AppServerCleanupResult,
  type CodexAppServerClient,
  type CodexAppServerEvent
} from "./appServerClient.js";
import { createRunLogEvent, type JsonObject, type RunLogEvent } from "../logging/jsonl.js";
import type { WorkflowConfig } from "../workflow/config.js";
import {
  isPathInsideRoot,
  resolveIssueWorkspace,
  ensureIssueWorkspace,
  type IssueWorkspace,
  type IssueWorkspacePlan
} from "../workspace/manager.js";
import {
  CODEX_APP_SERVER_STDIO_COMMAND,
  isCodexAppServerStdioCommand,
  normalizeCodexLaunchCommand
} from "./launchContract.js";

export type CodexRunnerMode = "dry-run" | "live";
export type CodexRunExitState = "planned" | "dry_run" | "blocked" | "completed" | "failed";
export type CodexLaunchStrategy = "direct" | "shell";

export type CodexRunnerErrorCode =
  | "codex_app_server_launcher_failed"
  | "codex_app_server_contract_unverified"
  | "codex_app_server_malformed"
  | "codex_app_server_port_exit"
  | "codex_app_server_response_error"
  | "codex_app_server_response_timeout"
  | "codex_app_server_turn_cancelled"
  | "codex_app_server_turn_failed"
  | "codex_app_server_turn_input_required"
  | "codex_app_server_turn_stalled"
  | "codex_app_server_turn_timeout"
  | "codex_cleanup_failed"
  | "codex_issue_metadata_invalid"
  | "codex_launch_command_invalid"
  | "codex_launch_wrapper_invalid"
  | "codex_live_acknowledgement_missing"
  | "codex_live_launch_not_enabled"
  | "codex_prompt_empty"
  | "codex_workspace_cwd_mismatch"
  | "codex_workspace_outside_root"
  | "codex_workspace_preparation_failed";

export class CodexRunnerError extends Error {
  readonly code: CodexRunnerErrorCode;

  constructor(code: CodexRunnerErrorCode, message: string) {
    super(message);
    this.name = "CodexRunnerError";
    this.code = code;
  }
}

export interface CodexRunIssue {
  id: string;
  identifier: string;
  title: string;
}

export interface CodexLaunchInvocation {
  strategy: CodexLaunchStrategy;
  command: string;
  executable: string;
  args: readonly string[];
  cwd: string;
}

export interface CodexPromptEvidence {
  length: number;
  preview: string;
}

export interface CodexRunTimeouts {
  turnTimeoutMs: number;
  readTimeoutMs: number;
  stallTimeoutMs: number;
}

export interface CodexRunPolicies {
  approvalPolicy?: unknown;
  threadSandbox?: unknown;
  turnSandboxPolicy?: unknown;
}

export interface CodexRunEvidence {
  issueId: string;
  issueIdentifier: string;
  workspacePath: string;
  command: string;
  adapterMode: CodexRunnerMode;
  exitState: CodexRunExitState;
  risks: string[];
  skippedChecks: string[];
  followUps: string[];
}

export interface CodexRunPlan {
  mode: CodexRunnerMode;
  issue: CodexRunIssue;
  workspace: IssueWorkspacePlan;
  invocation: CodexLaunchInvocation;
  prompt: CodexPromptEvidence;
  timeouts: CodexRunTimeouts;
  policies: CodexRunPolicies;
  evidence: CodexRunEvidence;
}

export interface CodexRunResult {
  mode: CodexRunnerMode;
  issue: CodexRunIssue;
  workspacePath: string;
  command: string;
  exitState: Exclude<CodexRunExitState, "planned">;
  evidence: CodexRunEvidence;
  error?: {
    code: CodexRunnerErrorCode;
    message: string;
  };
  threadId?: string;
  turnId?: string;
  sessionId?: string;
  cleanup?: AppServerCleanupResult;
  events?: RunLogEvent[];
}

export interface PlanCodexRunInput {
  config: Pick<WorkflowConfig, "codex" | "workspace">;
  issue: CodexRunIssue;
  prompt: string;
  mode?: CodexRunnerMode;
}

export interface CodexPlanValidationResult {
  ok: boolean;
  errors: CodexRunnerError[];
}

export interface CodexRunnerAdapter {
  readonly mode: CodexRunnerMode;
  run(plan: CodexRunPlan): Promise<CodexRunResult>;
}

export interface LiveCodexRunnerAdapterOptions {
  acknowledged: boolean;
  prompt: string;
  client?: CodexAppServerClient;
  attemptMetadata?: LiveRunAttemptMetadata;
}

export interface RunCodexPlanOptions {
  allowLive?: boolean;
}

export interface LiveRunAttemptMetadata {
  attempt: number;
  logFresh: boolean;
  appendEnabled: boolean;
  retryOf?: string;
  retryReason?: string;
  priorCleanupProof?: JsonObject;
}

interface LiveRepoEvidenceGuidance {
  cwd: string;
  commands: string[];
  forbiddenCommands: string[];
  note: string;
}

interface LiveDependencyAvailability {
  verified: boolean;
  packageJsonPath: string;
  nodeModulesPath: string;
  missing: string[];
}

interface LiveDependencyPolicyGuidance {
  policy: string;
  workspaceMode: string;
  validationCommandsAllowed: boolean;
  verificationStatus: string;
  verificationCommands: string[];
  prohibitedUntilVerified: string[];
  missing: string[];
  packageJsonPath: string;
  nodeModulesPath: string;
  note: string;
}

interface LiveExecutableDiscoveryGuidance {
  policy: string;
  allowedResolution: string[];
  prohibitedCommands: string[];
  note: string;
}

const DRY_RUN_RISKS = [
  "Codex app-server protocol is not exercised by this dry run.",
  "No repository files are modified by the runner adapter."
];

const DRY_RUN_SKIPPED_CHECKS = [
  "live Codex app-server subprocess launch",
  "app-server protocol handshake",
  "thread and turn streaming",
  "runner process lifecycle management"
];

const APP_SERVER_FOLLOW_UPS = [
  "CODEX-51 must add observability around runner events before pilot use.",
  "A later packet must verify the targeted codex app-server protocol schema before live execution."
];

const LIVE_RISKS = [
  "Live Codex app-server execution can mutate the issue workspace and must remain explicitly acknowledged."
];

const LIVE_WORKTREE_PROMPT_HEADING = "## Live Git Worktree Evidence";
const LIVE_DEPENDENCY_PROMPT_HEADING = "## Live Git Worktree Dependency Policy";
const LIVE_EXECUTABLE_DISCOVERY_PROMPT_HEADING = "## Live Executable Discovery Policy";
const LIVE_REPO_EVIDENCE_COMMANDS = [
  "git rev-parse --show-toplevel",
  "git remote -v",
  "git status --short --branch --untracked-files=all"
] as const;
const FORBIDDEN_SOURCE_CHECKOUT_EVIDENCE_COMMANDS = [String.raw`git -C C:\src\symphony ...`] as const;
const LIVE_DEPENDENCY_POLICY = "prohibit-package-validation-until-dependencies-verified";
const LIVE_DEPENDENCY_VERIFICATION_COMMANDS = [
  String.raw`node -e "const fs=require('fs'); for (const p of ['package.json','node_modules']) { if (!fs.existsSync(p)) process.exit(1); }"`
] as const;
const PACKAGE_VALIDATION_COMMANDS_REQUIRING_VERIFIED_DEPENDENCIES = [
  "npm test",
  "npm run typecheck",
  "npm run lint",
  "npm run build",
  "npx tsc",
  "npx vitest"
] as const;
const LIVE_EXECUTABLE_DISCOVERY_POLICY = "deterministic-configured-paths-only";
const ALLOWED_EXECUTABLE_RESOLUTION = [
  "configured codex.executable",
  "PATH candidate checks performed by the launcher",
  "bounded npm Codex package binary paths derived from the configured/PATH npm shim"
] as const;
const PROHIBITED_EXECUTABLE_DISCOVERY_COMMANDS = [
  String.raw`Get-ChildItem C:\Users\rpgmo\.codex -Recurse`,
  "recursive executable searches outside the live workspace",
  "recursive executable searches outside deterministic configured executable/package paths"
] as const;

export function planCodexRun(input: PlanCodexRunInput): CodexRunPlan {
  const issue = normalizeIssue(input.issue);
  const prompt = input.prompt.trim();
  if (prompt.length === 0) {
    throw new CodexRunnerError("codex_prompt_empty", "Codex runner prompt must not be empty.");
  }

  const command = input.config.codex.command.trim();
  if (command.length === 0) {
    throw new CodexRunnerError("codex_launch_command_invalid", "codex.command must not be empty.");
  }
  const executable = input.config.codex.executable.trim();
  if (executable.length === 0) {
    throw new CodexRunnerError("codex_launch_command_invalid", "codex.executable must not be empty.");
  }

  const workspace = resolveIssueWorkspace(input.config.workspace, issue.identifier);
  const mode = input.mode ?? "dry-run";
  const invocation = buildLaunchInvocation(mode, command, executable, workspace.path);

  return {
    mode,
    issue,
    workspace,
    invocation,
    prompt: {
      length: prompt.length,
      preview: buildPromptPreview(prompt)
    },
    timeouts: {
      turnTimeoutMs: input.config.codex.turnTimeoutMs,
      readTimeoutMs: input.config.codex.readTimeoutMs,
      stallTimeoutMs: input.config.codex.stallTimeoutMs
    },
    policies: {
      ...(input.config.codex.approvalPolicy !== undefined
        ? { approvalPolicy: input.config.codex.approvalPolicy }
        : {}),
      ...(input.config.codex.threadSandbox !== undefined
        ? { threadSandbox: input.config.codex.threadSandbox }
        : {}),
      ...(input.config.codex.turnSandboxPolicy !== undefined
        ? { turnSandboxPolicy: input.config.codex.turnSandboxPolicy }
        : {})
    },
    evidence: buildEvidence({
      issue,
      workspacePath: workspace.path,
      command,
      adapterMode: mode,
      exitState: "planned",
      risks: mode === "dry-run" ? DRY_RUN_RISKS : LIVE_RISKS,
      skippedChecks: mode === "dry-run" ? DRY_RUN_SKIPPED_CHECKS : [],
      followUps: APP_SERVER_FOLLOW_UPS
    })
  };
}

export function validateCodexRunPlan(plan: CodexRunPlan): CodexPlanValidationResult {
  const errors: CodexRunnerError[] = [];

  if (!isPathInsideRoot(plan.workspace.rootPath, plan.workspace.path)) {
    errors.push(
      new CodexRunnerError(
        "codex_workspace_outside_root",
        "Codex runner workspace must stay inside the configured workspace root."
      )
    );
  }

  if (path.resolve(plan.invocation.cwd) !== path.resolve(plan.workspace.path)) {
    errors.push(
      new CodexRunnerError(
        "codex_workspace_cwd_mismatch",
        "Codex runner invocation cwd must equal the per-issue workspace path."
      )
    );
  }

  const command = plan.invocation.command.trim();
  if (command.length === 0 || command !== plan.evidence.command) {
    errors.push(
      new CodexRunnerError(
        "codex_launch_command_invalid",
        "Codex runner command evidence must match a non-empty launch command."
      )
    );
  }

  if (plan.mode === "dry-run" && !isShellInvocation(plan)) {
    errors.push(
      new CodexRunnerError(
        "codex_launch_wrapper_invalid",
        "Dry-run Codex runner invocation must preserve bash -lc <codex.command> planning evidence."
      )
    );
  }

  const liveCommandUsesVerifiedStdio = isCodexAppServerStdioCommand(command);
  if (plan.mode === "live" && !liveCommandUsesVerifiedStdio) {
    errors.push(
      new CodexRunnerError(
        "codex_launch_command_invalid",
        `Live Codex runner requires CODEX-54 verified stdio command: ${CODEX_APP_SERVER_STDIO_COMMAND}.`
      )
    );
  }

  if (plan.mode === "live" && liveCommandUsesVerifiedStdio && !isDirectInvocation(plan)) {
    errors.push(
      new CodexRunnerError(
        "codex_launch_wrapper_invalid",
        "Live Codex runner must use direct process launch and must not use a shell wrapper."
      )
    );
  }

  return {
    ok: errors.length === 0,
    errors
  };
}

function buildLaunchInvocation(
  mode: CodexRunnerMode,
  command: string,
  executable: string,
  cwd: string
): CodexLaunchInvocation {
  if (mode === "live") {
    const [, ...args] = normalizeCodexLaunchCommand(command).split(" ").filter(Boolean);
    return {
      strategy: "direct",
      command,
      executable,
      args,
      cwd
    };
  }

  return {
    strategy: "shell",
    command,
    executable: "bash",
    args: ["-lc", command],
    cwd
  };
}

function isShellInvocation(plan: CodexRunPlan): boolean {
  return (
    plan.invocation.strategy === "shell" &&
    plan.invocation.executable === "bash" &&
    plan.invocation.args.length === 2 &&
    plan.invocation.args[0] === "-lc" &&
    plan.invocation.args[1] === plan.invocation.command
  );
}

function isDirectInvocation(plan: CodexRunPlan): boolean {
  const [, ...expectedArgs] = normalizeCodexLaunchCommand(CODEX_APP_SERVER_STDIO_COMMAND).split(" ").filter(Boolean);
  const executable = plan.invocation.executable.trim();

  return (
    plan.invocation.strategy === "direct" &&
    executable.length > 0 &&
    !isShellExecutable(executable) &&
    plan.invocation.args.length === expectedArgs.length &&
    plan.invocation.args.every((arg, index) => arg === expectedArgs[index])
  );
}

function isShellExecutable(executable: string): boolean {
  const basename = path.basename(executable).toLowerCase();
  return (
    basename === "bash" ||
    basename === "bash.exe" ||
    basename === "cmd" ||
    basename === "cmd.exe" ||
    basename === "powershell" ||
    basename === "powershell.exe" ||
    basename === "pwsh" ||
    basename === "pwsh.exe"
  );
}

export function createDryRunCodexRunnerAdapter(): CodexRunnerAdapter {
  return {
    mode: "dry-run",
    async run(plan) {
      const validation = validateCodexRunPlan(plan);
      if (!validation.ok) {
        return blockedResult(plan, validation.errors[0] ?? unknownBlockedError());
      }

      return {
        mode: "dry-run",
        issue: plan.issue,
        workspacePath: plan.workspace.path,
        command: plan.invocation.command,
        exitState: "dry_run",
        evidence: {
          ...plan.evidence,
          adapterMode: "dry-run",
          exitState: "dry_run",
          skippedChecks: [...plan.evidence.skippedChecks, "process launch intentionally skipped"]
        }
      };
    }
  };
}

export function createFailClosedLiveCodexRunnerAdapter(): CodexRunnerAdapter {
  return {
    mode: "live",
    async run(plan) {
      return blockedResult(
        plan,
        new CodexRunnerError(
          "codex_app_server_contract_unverified",
          "Live Codex app-server execution is blocked until the protocol contract is verified."
        )
      );
    }
  };
}

export function createLiveCodexRunnerAdapter(options: LiveCodexRunnerAdapterOptions): CodexRunnerAdapter {
  return {
    mode: "live",
    async run(plan) {
      if (!options.acknowledged) {
        return blockedResult(
          plan,
          new CodexRunnerError(
            "codex_live_acknowledgement_missing",
            "Live Codex launch requires explicit acknowledgement."
          )
        );
      }

      const validation = validateCodexRunPlan(plan);
      if (!validation.ok) {
        return blockedResult(plan, validation.errors[0] ?? unknownBlockedError());
      }

      const events: RunLogEvent[] = [];
      const appendEvent = (event: string, fields: Record<string, unknown> = {}, level: RunLogEvent["level"] = "info") => {
        events.push(
          createRunLogEvent(
            event,
            normalizeEventFields({
              workerRole: "symphony_one_shot_live_runner",
              issueId: plan.issue.id,
              issueIdentifier: plan.issue.identifier,
              adapterMode: "live",
              command: plan.invocation.command,
              ...attemptMetadataFields(options.attemptMetadata),
              workspace: workspaceEventFields(plan.workspace),
              ...fields
            }),
            { level }
          )
        );
      };

      appendEvent("live_issue_started", {
        result: "started",
        repoEvidence: buildLiveRepoEvidenceGuidance(plan),
        dependencyPolicy: buildLiveDependencyPolicyGuidance(plan),
        executableDiscovery: buildLiveExecutableDiscoveryGuidance(),
        timeouts: {
          readTimeoutMs: plan.timeouts.readTimeoutMs,
          turnTimeoutMs: plan.timeouts.turnTimeoutMs,
          stallTimeoutMs: plan.timeouts.stallTimeoutMs
        }
      });

      try {
        const workspace = await prepareLiveWorkspace(plan);
        const dependencyAvailability = await inspectLiveDependencyAvailability(workspace);
        appendEvent("live_workspace_prepared", {
          result: workspace.createdNow ? "created" : "verified",
          workspace: {
            ...workspaceEventFields(workspace),
            createdNow: workspace.createdNow
          },
          dependencyPolicy: buildLiveDependencyPolicyGuidance(plan, dependencyAvailability),
          diagnostics: {
            workspace: {
              mode: workspace.mode,
              sourcePath: workspace.sourcePath,
              git: workspace.git
            }
          }
        });

        const client = options.client ?? createStdioCodexAppServerClient();
        const result = await client.run({
          plan,
          prompt: buildLiveRunnerPrompt(plan, options.prompt, dependencyAvailability),
          onEvent: (event) => appendAppServerEvent(event, appendEvent)
        });
        appendEvent("live_issue_completed", {
          result: "completed",
          thread_id: result.threadId,
          turn_id: result.turnId,
          session_id: result.sessionId,
          cleanup: result.cleanup
        });

        return {
          mode: "live",
          issue: plan.issue,
          workspacePath: plan.workspace.path,
          command: plan.invocation.command,
          exitState: "completed",
          evidence: {
            ...plan.evidence,
            adapterMode: "live",
            exitState: "completed",
            skippedChecks: []
          },
          threadId: result.threadId,
          turnId: result.turnId,
          sessionId: result.sessionId,
          cleanup: result.cleanup,
          events
        };
      } catch (error) {
        const runnerError = normalizeLiveRunnerError(error);
        appendEvent(
          "live_issue_failed",
          {
            result: "failed",
            error: {
              code: runnerError.code,
              message: runnerError.message
            }
          },
          "error"
        );

        return {
          ...blockedResult(plan, runnerError),
          exitState: "failed",
          evidence: {
            ...plan.evidence,
            adapterMode: "live",
            exitState: "failed",
            risks: [...plan.evidence.risks, runnerError.message],
            skippedChecks: []
          },
          events
        };
      }
    }
  };
}

export async function runCodexPlan(
  plan: CodexRunPlan,
  adapter: CodexRunnerAdapter = createDryRunCodexRunnerAdapter(),
  options: RunCodexPlanOptions = {}
): Promise<CodexRunResult> {
  if (adapter.mode === "live" && options.allowLive !== true) {
    return blockedResult(
      plan,
      new CodexRunnerError(
        "codex_live_launch_not_enabled",
        "Live Codex launch is not enabled without explicit one-shot live runner acknowledgement."
      )
    );
  }

  return adapter.run(plan);
}

function normalizeIssue(issue: CodexRunIssue): CodexRunIssue {
  const id = issue.id.trim();
  const identifier = issue.identifier.trim();
  const title = issue.title.trim();

  if (id.length === 0 || identifier.length === 0 || title.length === 0) {
    throw new CodexRunnerError(
      "codex_issue_metadata_invalid",
      "Codex runner requires issue id, identifier, and title."
    );
  }

  return { id, identifier, title };
}

function buildPromptPreview(prompt: string): string {
  return prompt.length <= 120 ? prompt : `${prompt.slice(0, 117)}...`;
}

function buildEvidence(input: {
  issue: CodexRunIssue;
  workspacePath: string;
  command: string;
  adapterMode: CodexRunnerMode;
  exitState: CodexRunExitState;
  risks: string[];
  skippedChecks: string[];
  followUps: string[];
}): CodexRunEvidence {
  return {
    issueId: input.issue.id,
    issueIdentifier: input.issue.identifier,
    workspacePath: input.workspacePath,
    command: input.command,
    adapterMode: input.adapterMode,
    exitState: input.exitState,
    risks: input.risks,
    skippedChecks: input.skippedChecks,
    followUps: input.followUps
  };
}

function blockedResult(plan: CodexRunPlan, error: CodexRunnerError): CodexRunResult {
  return {
    mode: plan.mode,
    issue: plan.issue,
    workspacePath: plan.workspace.path,
    command: plan.invocation.command,
    exitState: "blocked",
    evidence: {
      ...plan.evidence,
      exitState: "blocked",
      risks: [...plan.evidence.risks, error.message]
    },
    error: {
      code: error.code,
      message: error.message
    }
  };
}

function unknownBlockedError(): CodexRunnerError {
  return new CodexRunnerError("codex_app_server_contract_unverified", "Codex runner validation failed.");
}

function buildLiveRunnerPrompt(
  plan: CodexRunPlan,
  prompt: string,
  dependencyAvailability: LiveDependencyAvailability
): string {
  let output = prompt.trim();

  if (!output.includes(LIVE_WORKTREE_PROMPT_HEADING)) {
    output += buildLiveRepoEvidencePromptSection(plan);
  }

  if (!output.includes(LIVE_DEPENDENCY_PROMPT_HEADING)) {
    output += buildLiveDependencyPolicyPromptSection(plan, dependencyAvailability);
  }

  if (!output.includes(LIVE_EXECUTABLE_DISCOVERY_PROMPT_HEADING)) {
    output += buildLiveExecutableDiscoveryPromptSection();
  }

  return output;
}

function buildLiveRepoEvidencePromptSection(plan: CodexRunPlan): string {
  const guidance = buildLiveRepoEvidenceGuidance(plan);
  return `

${LIVE_WORKTREE_PROMPT_HEADING}

The Codex thread and turn cwd are set to this live issue workspace:
${guidance.cwd}

Use the workspace cwd as the repository evidence root. Run repo evidence commands without -C and without source-checkout paths, for example:
${guidance.commands.map((command) => `- ${command}`).join("\n")}

Do not run source-checkout evidence commands during this git-worktree live run. In particular, do not run:
${guidance.forbiddenCommands.map((command) => `- ${command}`).join("\n")}

If any approval or retry-without-sandbox prompt appears while collecting repo evidence, stop and report the blocker.`;
}

function buildLiveRepoEvidenceGuidance(plan: CodexRunPlan): LiveRepoEvidenceGuidance {
  return {
    cwd: plan.invocation.cwd,
    commands: [...LIVE_REPO_EVIDENCE_COMMANDS],
    forbiddenCommands: [...FORBIDDEN_SOURCE_CHECKOUT_EVIDENCE_COMMANDS],
    note: "Run git/repo evidence commands from the live workspace cwd; do not target the source checkout."
  };
}

function buildLiveDependencyPolicyPromptSection(
  plan: CodexRunPlan,
  availability: LiveDependencyAvailability
): string {
  const guidance = buildLiveDependencyPolicyGuidance(plan, availability);
  const status = guidance.validationCommandsAllowed
    ? "Dependency availability has been verified in this live workspace."
    : "Dependency availability is not verified in this live workspace.";

  return `

${LIVE_DEPENDENCY_PROMPT_HEADING}

Policy: ${guidance.policy}.
${status}

Do not run npm/package validation commands in this live git-worktree workspace unless dependency availability is verified in the same workspace. Commands prohibited until verification include:
${guidance.prohibitedUntilVerified.map((command) => `- ${command}`).join("\n")}

Verify dependency availability with cwd-relative checks before any package validation command:
${guidance.verificationCommands.map((command) => `- ${command}`).join("\n")}

If dependencies are not verified, report package validation as not run. Do not use npm/package validation commands as an implicit dependency probe.`;
}

function buildLiveDependencyPolicyGuidance(
  plan: CodexRunPlan,
  availability?: LiveDependencyAvailability
): LiveDependencyPolicyGuidance {
  const packageJsonPath = availability?.packageJsonPath ?? path.join(plan.workspace.path, "package.json");
  const nodeModulesPath = availability?.nodeModulesPath ?? path.join(plan.workspace.path, "node_modules");
  const verificationStatus =
    availability === undefined ? "pending_workspace_preparation" : availability.verified ? "verified" : "missing";

  return {
    policy: LIVE_DEPENDENCY_POLICY,
    workspaceMode: plan.workspace.mode,
    validationCommandsAllowed: availability?.verified ?? false,
    verificationStatus,
    verificationCommands: [...LIVE_DEPENDENCY_VERIFICATION_COMMANDS],
    prohibitedUntilVerified: [...PACKAGE_VALIDATION_COMMANDS_REQUIRING_VERIFIED_DEPENDENCIES],
    missing: availability?.missing ?? [],
    packageJsonPath,
    nodeModulesPath,
    note: "Live git-worktree runs do not bootstrap dependencies before app-server launch; package validation commands require explicit dependency verification in the live workspace."
  };
}

function buildLiveExecutableDiscoveryPromptSection(): string {
  const guidance = buildLiveExecutableDiscoveryGuidance();
  return `

${LIVE_EXECUTABLE_DISCOVERY_PROMPT_HEADING}

Policy: ${guidance.policy}.

Use only deterministic executable resolution from:
${guidance.allowedResolution.map((item) => `- ${item}`).join("\n")}

Do not run broad worker-driven executable discovery. Prohibited commands and patterns include:
${guidance.prohibitedCommands.map((command) => `- ${command}`).join("\n")}`;
}

function buildLiveExecutableDiscoveryGuidance(): LiveExecutableDiscoveryGuidance {
  return {
    policy: LIVE_EXECUTABLE_DISCOVERY_POLICY,
    allowedResolution: [...ALLOWED_EXECUTABLE_RESOLUTION],
    prohibitedCommands: [...PROHIBITED_EXECUTABLE_DISCOVERY_COMMANDS],
    note: "The launcher may perform bounded deterministic executable resolution; workers must not recursively search out-of-workspace paths for executables."
  };
}

async function inspectLiveDependencyAvailability(workspace: IssueWorkspace): Promise<LiveDependencyAvailability> {
  const packageJsonPath = path.join(workspace.path, "package.json");
  const nodeModulesPath = path.join(workspace.path, "node_modules");
  const missing: string[] = [];

  if (!(await isFile(packageJsonPath))) {
    missing.push("package.json");
  }
  if (!(await isDirectory(nodeModulesPath))) {
    missing.push("node_modules");
  }

  return {
    verified: missing.length === 0,
    packageJsonPath,
    nodeModulesPath,
    missing
  };
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

async function prepareLiveWorkspace(plan: CodexRunPlan): Promise<IssueWorkspace> {
  try {
    const workspace = await ensureIssueWorkspace(
      {
        root: plan.workspace.rootPath,
        mode: plan.workspace.mode,
        ...(plan.workspace.sourcePath !== undefined ? { source: plan.workspace.sourcePath } : {})
      },
      plan.issue.identifier
    );
    if (
      path.resolve(workspace.rootPath) !== path.resolve(plan.workspace.rootPath) ||
      workspace.workspaceKey !== plan.workspace.workspaceKey ||
      path.resolve(workspace.path) !== path.resolve(plan.workspace.path)
    ) {
      throw new CodexRunnerError(
        "codex_workspace_cwd_mismatch",
        "Prepared workspace must match the planned per-issue workspace path."
      );
    }

    return workspace;
  } catch (error) {
    if (error instanceof CodexRunnerError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new CodexRunnerError("codex_workspace_preparation_failed", message);
  }
}

function appendAppServerEvent(
  event: CodexAppServerEvent,
  appendEvent: (event: string, fields?: Record<string, unknown>, level?: RunLogEvent["level"]) => void
): void {
  const { event: eventName, ...fields } = event;
  const level = eventName.includes("failed") || eventName === "malformed" ? "error" : "info";
  appendEvent(eventName, fields, level);
}

function normalizeLiveRunnerError(error: unknown): CodexRunnerError {
  if (error instanceof CodexRunnerError) {
    return error;
  }

  if (error instanceof CodexAppServerError) {
    return new CodexRunnerError(mapAppServerErrorCode(error.code), error.message);
  }

  if (error instanceof Error) {
    return new CodexRunnerError("codex_app_server_response_error", error.message);
  }

  return new CodexRunnerError("codex_app_server_response_error", String(error));
}

function mapAppServerErrorCode(code: CodexAppServerError["code"]): CodexRunnerErrorCode {
  switch (code) {
    case "cleanup_failed":
      return "codex_cleanup_failed";
    case "launcher_failed":
      return "codex_app_server_launcher_failed";
    case "malformed":
      return "codex_app_server_malformed";
    case "port_exit":
      return "codex_app_server_port_exit";
    case "response_error":
      return "codex_app_server_response_error";
    case "response_timeout":
      return "codex_app_server_response_timeout";
    case "turn_cancelled":
      return "codex_app_server_turn_cancelled";
    case "turn_failed":
      return "codex_app_server_turn_failed";
    case "turn_input_required":
      return "codex_app_server_turn_input_required";
    case "turn_stalled":
      return "codex_app_server_turn_stalled";
    case "turn_timeout":
      return "codex_app_server_turn_timeout";
  }
}

function normalizeEventFields(fields: Record<string, unknown>): JsonObject {
  return dropUndefinedForJson(fields) as JsonObject;
}

function workspaceEventFields(workspace: IssueWorkspacePlan): Record<string, unknown> {
  return {
    root: workspace.rootPath,
    key: workspace.workspaceKey,
    path: workspace.path,
    mode: workspace.mode,
    sourcePath: workspace.sourcePath
  };
}

function attemptMetadataFields(metadata: LiveRunAttemptMetadata | undefined): Record<string, unknown> {
  if (metadata === undefined) {
    return {};
  }

  return {
    attempt: metadata.attempt,
    retry_of: metadata.retryOf ?? null,
    retry_reason: metadata.retryReason ?? null,
    prior_cleanup_proof: metadata.priorCleanupProof ?? null,
    log_fresh: metadata.logFresh,
    append_enabled: metadata.appendEnabled
  };
}

function dropUndefinedForJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(dropUndefinedForJson);
  }

  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, fieldValue] of Object.entries(value)) {
      if (fieldValue !== undefined) {
        output[key] = dropUndefinedForJson(fieldValue);
      }
    }
    return output;
  }

  return value;
}
