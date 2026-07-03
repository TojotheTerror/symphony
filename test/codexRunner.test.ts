import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { execa } from "execa";

import {
  createLiveCodexRunnerAdapter,
  createDryRunCodexRunnerAdapter,
  createFailClosedLiveCodexRunnerAdapter,
  planCodexRun,
  runCodexPlan,
  validateCodexRunPlan
} from "../src/codex/runner.js";
import type { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { CODEX_APP_SERVER_STDIO_COMMAND } from "../src/codex/launchContract.js";
import { validateWorkflowConfig } from "../src/workflow/config.js";
import { ensureIssueWorkspace } from "../src/workspace/manager.js";

const config = validateWorkflowConfig({
  tracker: {
    kind: "linear",
    project_id: "project-1",
    required_labels: ["symphony-ready"]
  },
  codex: {
    command: "codex app-server",
    turn_timeout_ms: 1000,
    read_timeout_ms: 500,
    stall_timeout_ms: 2000
  },
  workspace: {
    root: "tmp-workspaces"
  }
});

describe("Codex runner adapter contract", () => {
  it("builds a dry-run launch plan without starting live work", () => {
    const plan = planCodexRun({
      config,
      issue: {
        id: "issue-1",
        identifier: "CODEX-50",
        title: "Implement Codex runner adapter"
      },
      prompt: "Work on {{ issue.identifier }}."
    });

    expect(plan.mode).toBe("dry-run");
    expect(plan.invocation).toEqual({
      strategy: "shell",
      command: "codex app-server",
      executable: "bash",
      args: ["-lc", "codex app-server"],
      cwd: path.join(config.workspace.root, "CODEX-50")
    });
    expect(plan.evidence).toMatchObject({
      issueId: "issue-1",
      issueIdentifier: "CODEX-50",
      command: "codex app-server",
      adapterMode: "dry-run",
      exitState: "planned",
      workspacePath: path.join(config.workspace.root, "CODEX-50")
    });
    expect(plan.evidence.skippedChecks).toContain("live Codex app-server subprocess launch");
  });

  it("returns dry-run evidence instead of launching a process", async () => {
    const plan = planCodexRun({
      config,
      issue: {
        id: "issue-1",
        identifier: "CODEX-50",
        title: "Implement Codex runner adapter"
      },
      prompt: "Prompt"
    });

    const result = await runCodexPlan(plan, createDryRunCodexRunnerAdapter());

    expect(result).toMatchObject({
      mode: "dry-run",
      exitState: "dry_run",
      workspacePath: path.join(config.workspace.root, "CODEX-50"),
      command: "codex app-server"
    });
    expect(result.evidence.skippedChecks).toContain("process launch intentionally skipped");
  });

  it("fails closed for live adapter use unless explicitly allowed", async () => {
    const plan = planCodexRun({
      config,
      issue: {
        id: "issue-1",
        identifier: "CODEX-50",
        title: "Implement Codex runner adapter"
      },
      prompt: "Prompt",
      mode: "live"
    });

    const result = await runCodexPlan(plan, createFailClosedLiveCodexRunnerAdapter());

    expect(result.exitState).toBe("blocked");
    expect(result.error).toEqual({
      code: "codex_live_launch_not_enabled",
      message: "Live Codex launch is not enabled without explicit one-shot live runner acknowledgement."
    });
  });

  it("prepares the live workspace before running a live adapter with acknowledgement", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-live-runner-test-"));
    try {
      const liveConfig = validateWorkflowConfig({
        tracker: {
          kind: "linear",
          project_id: "project-1",
          required_labels: ["symphony-ready"]
        },
        codex: {
          command: CODEX_APP_SERVER_STDIO_COMMAND,
          turn_timeout_ms: 1000,
          read_timeout_ms: 500,
          stall_timeout_ms: 2000
        },
        workspace: {
          root: path.join(tempDir, "workspaces")
        }
      });
      const plan = planCodexRun({
        config: liveConfig,
        issue: {
          id: "issue-1",
          identifier: "CODEX-56",
          title: "Implement minimal live runner"
        },
        prompt: "Prompt",
        mode: "live"
      });
      expect(plan.invocation).toEqual({
        strategy: "direct",
        command: CODEX_APP_SERVER_STDIO_COMMAND,
        executable: "codex",
        args: ["app-server", "--stdio"],
        cwd: path.join(tempDir, "workspaces", "CODEX-56")
      });
      expect(validateCodexRunPlan(plan).ok).toBe(true);
      await expect(access(plan.workspace.path)).rejects.toThrow();

      let clientSawPreparedWorkspace = false;
      let capturedPrompt = "";
      const client: CodexAppServerClient = {
        async run(input) {
          capturedPrompt = input.prompt;
          await access(input.plan.workspace.path);
          clientSawPreparedWorkspace = true;
          input.onEvent?.({
            event: "turn_completed",
            thread_id: "thread-1",
            turn_id: "turn-1",
            session_id: "thread-1-turn-1"
          });
          return {
            threadId: "thread-1",
            turnId: "turn-1",
            sessionId: "thread-1-turn-1",
            cleanup: {
              attempted: true,
              success: true,
              exitCode: 0,
              signal: null,
              error: null
            }
          };
        }
      };

      const result = await runCodexPlan(
        plan,
        createLiveCodexRunnerAdapter({
          acknowledged: true,
          prompt: "Prompt",
          client
        }),
        { allowLive: true }
      );

      expect(clientSawPreparedWorkspace).toBe(true);
      expect(result).toMatchObject({
        mode: "live",
        exitState: "completed",
        threadId: "thread-1",
        turnId: "turn-1",
        sessionId: "thread-1-turn-1"
      });
      expect(result.events?.map((event) => event.event)).toEqual([
        "live_issue_started",
        "live_workspace_prepared",
        "turn_completed",
        "live_issue_completed"
      ]);
      expect(result.events?.find((event) => event.event === "live_workspace_prepared")).toMatchObject({
        result: "created",
        workspace: {
          root: plan.workspace.rootPath,
          key: plan.workspace.workspaceKey,
          path: plan.workspace.path,
          createdNow: true
        },
        dependencyPolicy: {
          policy: "prohibit-package-validation-until-dependencies-verified",
          validationCommandsAllowed: false,
          verificationStatus: "missing",
          prohibitedUntilVerified: expect.arrayContaining(["npm test", "npm run typecheck"]),
          missing: ["package.json", "node_modules"]
        }
      });
      expect(result.events?.find((event) => event.event === "live_issue_started")).toMatchObject({
        repoEvidence: {
          cwd: plan.invocation.cwd,
          commands: [
            "git rev-parse --show-toplevel",
            "git remote -v",
            "git status --short --branch --untracked-files=all"
          ],
          forbiddenCommands: [String.raw`git -C C:\src\symphony ...`]
        },
        dependencyPolicy: {
          policy: "prohibit-package-validation-until-dependencies-verified",
          validationCommandsAllowed: false,
          verificationStatus: "pending_workspace_preparation"
        },
        executableDiscovery: {
          policy: "deterministic-configured-paths-only",
          prohibitedCommands: expect.arrayContaining([
            String.raw`Get-ChildItem C:\Users\rpgmo\.codex -Recurse`,
            "recursive executable searches outside the live workspace",
            "recursive executable searches outside deterministic configured executable/package paths"
          ])
        }
      });
      expect(capturedPrompt).toContain("## Live Git Worktree Evidence");
      expect(capturedPrompt).toContain("## Live Git Worktree Dependency Policy");
      expect(capturedPrompt).toContain("## Live Executable Discovery Policy");
      expect(capturedPrompt).toContain(plan.invocation.cwd);
      expect(capturedPrompt).toContain("git rev-parse --show-toplevel");
      expect(capturedPrompt).toContain("git remote -v");
      expect(capturedPrompt).toContain("git status --short --branch --untracked-files=all");
      expect(capturedPrompt).toContain(String.raw`git -C C:\src\symphony ...`);
      expect(capturedPrompt).toContain("npm test");
      expect(capturedPrompt).toContain("npm run typecheck");
      expect(capturedPrompt).toContain("node_modules");
      expect(capturedPrompt).toContain(String.raw`Get-ChildItem C:\Users\rpgmo\.codex -Recurse`);
      expect(capturedPrompt).toContain("recursive executable searches outside the live workspace");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects empty prompts and incomplete issue metadata", () => {
    expect(() =>
      planCodexRun({
        config,
        issue: {
          id: "issue-1",
          identifier: "CODEX-50",
          title: "Implement Codex runner adapter"
        },
        prompt: "   "
      })
    ).toThrow(expect.objectContaining({ code: "codex_prompt_empty" }));

    expect(() =>
      planCodexRun({
        config,
        issue: {
          id: "",
          identifier: "CODEX-50",
          title: "Implement Codex runner adapter"
        },
        prompt: "Prompt"
      })
    ).toThrow(expect.objectContaining({ code: "codex_issue_metadata_invalid" }));
  });

  it("validates workspace and cwd safety before an adapter can run", () => {
    const plan = planCodexRun({
      config,
      issue: {
        id: "issue-1",
        identifier: "CODEX-50",
        title: "Implement Codex runner adapter"
      },
      prompt: "Prompt"
    });
    const invalidPlan = {
      ...plan,
      invocation: {
        ...plan.invocation,
        cwd: path.dirname(plan.workspace.rootPath)
      }
    };

    expect(validateCodexRunPlan(invalidPlan)).toMatchObject({
      ok: false,
      errors: [expect.objectContaining({ code: "codex_workspace_cwd_mismatch" })]
    });
  });

  it("fails closed before app-server launch when git worktree workspace is not a git checkout", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-live-runner-test-"));
    try {
      const source = await createSourceRepo(path.join(tempDir, "source"));
      const root = path.join(tempDir, "workspaces");
      await mkdir(path.join(root, "CODEX-74"), { recursive: true });
      const liveConfig = validateWorkflowConfig({
        tracker: {
          kind: "linear",
          project_id: "project-1",
          required_labels: ["symphony-ready"]
        },
        codex: {
          command: CODEX_APP_SERVER_STDIO_COMMAND,
          turn_timeout_ms: 1000,
          read_timeout_ms: 500,
          stall_timeout_ms: 2000
        },
        workspace: {
          root,
          mode: "git-worktree",
          source
        }
      });
      const plan = planCodexRun({
        config: liveConfig,
        issue: {
          id: "issue-1",
          identifier: "CODEX-74",
          title: "Implement git-backed workspace"
        },
        prompt: "Prompt",
        mode: "live"
      });
      let clientCalled = false;
      const client: CodexAppServerClient = {
        async run() {
          clientCalled = true;
          throw new Error("client must not run");
        }
      };

      const result = await runCodexPlan(
        plan,
        createLiveCodexRunnerAdapter({
          acknowledged: true,
          prompt: "Prompt",
          client
        }),
        { allowLive: true }
      );

      expect(clientCalled).toBe(false);
      expect(result).toMatchObject({
        exitState: "failed",
        error: {
          code: "codex_workspace_preparation_failed",
          message: expect.stringContaining("Expected a git checkout")
        }
      });
      expect(result.events?.map((event) => event.event)).toEqual([
        "live_issue_started",
        "live_issue_failed"
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("allows package validation guidance only after dependencies are verified in a live git worktree", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-live-runner-test-"));
    try {
      const source = await createSourceRepo(path.join(tempDir, "source"), { withNodePackage: true });
      const root = path.join(tempDir, "workspaces");
      const prepared = await ensureIssueWorkspace(
        {
          root,
          mode: "git-worktree",
          source
        },
        "CODEX-76"
      );
      await mkdir(path.join(prepared.path, "node_modules"), { recursive: true });

      const liveConfig = validateWorkflowConfig({
        tracker: {
          kind: "linear",
          project_id: "project-1",
          required_labels: ["symphony-ready"]
        },
        codex: {
          command: CODEX_APP_SERVER_STDIO_COMMAND,
          turn_timeout_ms: 1000,
          read_timeout_ms: 500,
          stall_timeout_ms: 2000
        },
        workspace: {
          root,
          mode: "git-worktree",
          source
        }
      });
      const plan = planCodexRun({
        config: liveConfig,
        issue: {
          id: "issue-1",
          identifier: "CODEX-76",
          title: "Review live-worktree dependency policy"
        },
        prompt: "Prompt",
        mode: "live"
      });
      let capturedPrompt = "";
      const client: CodexAppServerClient = {
        async run(input) {
          capturedPrompt = input.prompt;
          input.onEvent?.({
            event: "turn_completed",
            thread_id: "thread-1",
            turn_id: "turn-1",
            session_id: "thread-1-turn-1"
          });
          return {
            threadId: "thread-1",
            turnId: "turn-1",
            sessionId: "thread-1-turn-1",
            cleanup: {
              attempted: true,
              success: true,
              exitCode: 0,
              signal: null,
              error: null
            }
          };
        }
      };

      const result = await runCodexPlan(
        plan,
        createLiveCodexRunnerAdapter({
          acknowledged: true,
          prompt: "Prompt",
          client
        }),
        { allowLive: true }
      );

      expect(result.exitState).toBe("completed");
      expect(result.events?.find((event) => event.event === "live_workspace_prepared")).toMatchObject({
        result: "verified",
        dependencyPolicy: {
          policy: "prohibit-package-validation-until-dependencies-verified",
          validationCommandsAllowed: true,
          verificationStatus: "verified",
          missing: []
        }
      });
      expect(capturedPrompt).toContain("Dependency availability has been verified in this live workspace.");
      expect(capturedPrompt).toContain("npm test");
      expect(capturedPrompt).toContain("node_modules");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the stdio command contract while accepting a configured direct executable path", () => {
    const configuredExecutable = String.raw`C:\Tools\Codex\codex.exe`;
    const liveConfig = validateWorkflowConfig({
      tracker: {
        kind: "linear",
        project_id: "project-1",
        required_labels: ["symphony-ready"]
      },
      codex: {
        command: CODEX_APP_SERVER_STDIO_COMMAND,
        executable: configuredExecutable,
        turn_timeout_ms: 1000,
        read_timeout_ms: 500,
        stall_timeout_ms: 2000
      },
      workspace: {
        root: "tmp-workspaces"
      }
    });

    const plan = planCodexRun({
      config: liveConfig,
      issue: {
        id: "issue-1",
        identifier: "CODEX-60",
        title: "Fix Windows direct Codex spawn"
      },
      prompt: "Prompt",
      mode: "live"
    });

    expect(plan.invocation).toEqual({
      strategy: "direct",
      command: CODEX_APP_SERVER_STDIO_COMMAND,
      executable: configuredExecutable,
      args: ["app-server", "--stdio"],
      cwd: path.join(liveConfig.workspace.root, "CODEX-60")
    });
    expect(validateCodexRunPlan(plan).ok).toBe(true);
  });

  it("rejects live app-server commands that omit the verified stdio flag before client execution", async () => {
    const plan = planCodexRun({
      config,
      issue: {
        id: "issue-1",
        identifier: "CODEX-57",
        title: "Fix live runner stdio launch"
      },
      prompt: "Prompt",
      mode: "live"
    });
    let clientCalled = false;
    const client: CodexAppServerClient = {
      async run() {
        clientCalled = true;
        throw new Error("client must not run");
      }
    };

    expect(validateCodexRunPlan(plan)).toMatchObject({
      ok: false,
      errors: [
        expect.objectContaining({
          code: "codex_launch_command_invalid",
          message: expect.stringContaining(CODEX_APP_SERVER_STDIO_COMMAND)
        })
      ]
    });

    const result = await runCodexPlan(
      plan,
      createLiveCodexRunnerAdapter({
        acknowledged: true,
        prompt: "Prompt",
        client
      }),
      { allowLive: true }
    );

    expect(result).toMatchObject({
      exitState: "blocked",
      error: {
        code: "codex_launch_command_invalid",
        message: expect.stringContaining(CODEX_APP_SERVER_STDIO_COMMAND)
      }
    });
    expect(clientCalled).toBe(false);
  });

  it("rejects live shell-wrapper invocations before client execution", async () => {
    const liveConfig = validateWorkflowConfig({
      tracker: {
        kind: "linear",
        project_id: "project-1",
        required_labels: ["symphony-ready"]
      },
      codex: {
        command: CODEX_APP_SERVER_STDIO_COMMAND,
        turn_timeout_ms: 1000,
        read_timeout_ms: 500,
        stall_timeout_ms: 2000
      },
      workspace: {
        root: "tmp-workspaces"
      }
    });
    const plan = planCodexRun({
      config: liveConfig,
      issue: {
        id: "issue-1",
        identifier: "CODEX-58",
        title: "Fix Windows shell wrapper"
      },
      prompt: "Prompt",
      mode: "live"
    });
    const shellWrappedPlan = {
      ...plan,
      invocation: {
        strategy: "shell" as const,
        command: CODEX_APP_SERVER_STDIO_COMMAND,
        executable: "bash",
        args: ["-lc", CODEX_APP_SERVER_STDIO_COMMAND],
        cwd: plan.workspace.path
      }
    };
    let clientCalled = false;
    const client: CodexAppServerClient = {
      async run() {
        clientCalled = true;
        throw new Error("client must not run");
      }
    };

    expect(validateCodexRunPlan(shellWrappedPlan)).toMatchObject({
      ok: false,
      errors: [
        expect.objectContaining({
          code: "codex_launch_wrapper_invalid",
          message: expect.stringContaining("must not use a shell wrapper")
        })
      ]
    });

    const result = await runCodexPlan(
      shellWrappedPlan,
      createLiveCodexRunnerAdapter({
        acknowledged: true,
        prompt: "Prompt",
        client
      }),
      { allowLive: true }
    );

    expect(result).toMatchObject({
      exitState: "blocked",
      error: {
        code: "codex_launch_wrapper_invalid",
        message: expect.stringContaining("must not use a shell wrapper")
      }
    });
    expect(clientCalled).toBe(false);
  });
});

async function createSourceRepo(
  sourcePath: string,
  options: { withNodePackage?: boolean } = {}
): Promise<string> {
  await mkdir(sourcePath, { recursive: true });
  await execa("git", ["init"], { cwd: sourcePath });
  await execa("git", ["config", "user.email", "symphony-test@example.invalid"], { cwd: sourcePath });
  await execa("git", ["config", "user.name", "Symphony Test"], { cwd: sourcePath });
  await writeFile(path.join(sourcePath, "README.md"), "# test\n", "utf8");
  if (options.withNodePackage === true) {
    await writeFile(path.join(sourcePath, ".gitignore"), "node_modules/\n", "utf8");
    await writeFile(
      path.join(sourcePath, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.9" } }, null, 2),
      "utf8"
    );
  }
  await execa("git", ["add", "."], { cwd: sourcePath });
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
