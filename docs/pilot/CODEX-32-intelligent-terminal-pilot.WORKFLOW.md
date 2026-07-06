---
tracker:
  kind: linear
  project_id: a0b28a6a-c979-4ea6-b0c4-3702296998d2
  required_labels:
    - symphony-ready
  active_states:
    - Todo
    - In Progress
  review_states:
    - In Review
  terminal_states:
    - Done
    - Canceled
    - Duplicate
agent:
  max_concurrent_agents: 1
  max_turns: 20
workspace:
  root: C:\Users\rpgmo\AppData\Local\Temp\symphony_workspaces
  mode: git-worktree
  source: ../..
codex:
  command: codex app-server --stdio
  executable: C:\Users\rpgmo\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe
  read_timeout_ms: 30000
---

# CODEX-32 Intelligent Terminal Pilot Workflow

This workflow is an opt-in alternate workflow for a reviewed CODEX-32 retry. It targets the
Intelligent Terminal Agent Profile Foundation Linear project while keeping the Symphony runner in
the `TojotheTerror/symphony` repository.

Safety requirements:

- `symphony-ready` is required; the broad `symphony` label alone is insufficient.
- Only `Todo` and `In Progress` are execution states.
- `In Review` is a hold state.
- `Done`, `Canceled`, and `Duplicate` are terminal states.
- Max concurrency is `1` for this cross-project pilot retry.
- `codex.executable` is a local Windows CODEX-61-verified direct executable path. It is intentionally
  outside npm shim paths and WindowsApps execution-alias paths, and must be reverified before use on
  another machine.
- `codex.read_timeout_ms` is set to `30000` for this local pilot workflow because CODEX-71 isolated
  app-server protocol smoke measured `thread/start` at about 12.4 seconds on this Windows host while
  Codex loaded plugin and shell context.
- `workspace.mode` is `git-worktree` for the CODEX-74-reviewed local pilot model. The live workspace
  must be a git worktree under the configured workspace root, sourced from the workflow-relative repository root, with
  origin pointing to `TojotheTerror/symphony` and upstream push remaining `DISABLED`.
- This workflow must be passed explicitly with `--workflow`; the root `WORKFLOW.md` remains scoped
  to the Symphony TypeScript Orchestrator Foundation project.
- Do not touch Intelligent Terminal files, implementation code, runtime settings, WTA, UI, or
  secrets during the pilot.
- Do not commit, push, open PRs, tag, release, mutate Linear, or write upstream as part of the
  retry unless separately approved.

Pilot task:

Run exactly one controlled docs-only CODEX-32 Symphony/Codex pilot after human review confirms the
issue has been re-released into an active state with `symphony-ready`, and after a fresh issue export
proves CODEX-32 is the only eligible issue under this workflow.
