---
tracker:
  kind: linear
  project_id: 58458325-6450-4df7-b795-6752f8e1a64b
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
  max_concurrent_agents: 2
  max_turns: 20
workspace:
  mode: git-worktree
  source: .
codex:
  command: codex app-server --stdio
---

# Symphony Workflow Draft

This root workflow is a draft for the TypeScript Symphony v0 scaffold. CODEX-48 covers loading,
config validation, and pure Linear dispatch gating only. It is not a live dispatcher until later
packets implement and test scheduling, workspace management, and Codex runner behavior.

The broad `symphony` label alone is never dispatch-eligible. A Linear issue must have the
`symphony-ready` label before any future dispatcher may consider it eligible.

Repository boundaries:

- `TojotheTerror/symphony` is the only writable repository for this project.
- `openai/symphony` is read-only upstream reference material.
- Upstream push URLs must remain disabled.
- Automation that cannot prove its write target must fail closed.

Git-worktree live-run evidence:

- The live worker must treat its per-issue workspace cwd as the repository root for git and repo
  evidence.
- Use cwd-relative evidence commands such as `git rev-parse --show-toplevel`, `git remote -v`,
  and `git status --short --branch --untracked-files=all`.
- Do not run source-checkout evidence commands against `C:\src\symphony` during git-worktree live
  runs.
- Do not run `git -C C:\src\symphony ...` for repo evidence during git-worktree live runs.
- If any approval or retry-without-sandbox prompt appears, stop and report the blocker.

Git-worktree dependency policy:

- The live launcher does not bootstrap or install npm dependencies before app-server launch.
- Do not run npm/package validation commands such as `npm test`, `npm run typecheck`,
  `npm run lint`, `npm run build`, `npx tsc`, or `npx vitest` in a live git-worktree workspace
  unless dependency availability has first been verified in that same workspace.
- Dependency verification must be cwd-relative to the live workspace and must prove both
  `package.json` and `node_modules` are available there.
- If dependencies are not verified, report package validation as not run instead of using npm or
  package-manager commands as an implicit dependency probe.

Executable discovery policy:

- Use only the configured `codex.executable`, PATH candidates checked by the launcher, or bounded
  npm Codex package binary paths derived from deterministic configured executable/package paths.
- Do not run broad worker-driven executable discovery such as
  `Get-ChildItem C:\Users\rpgmo\.codex -Recurse`.
- Do not run recursive executable searches outside the live workspace or outside deterministic
  configured executable/package paths.

No auto-merge or auto-land behavior exists in v0. Human review and landing remain explicit future
workflow steps, and this draft must not be treated as permission to merge, land, or release work.

Do not start Intelligent Terminal work from this workflow.

TODO(CODEX-49): Implement workspace manager and scheduler.
TODO(CODEX-50): Implement the Codex runner adapter.
TODO(CODEX-51): Implement observability, dry-run/status, and pilot gates.
