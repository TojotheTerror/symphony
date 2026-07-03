import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WorkflowError } from "../src/workflow/errors.js";
import { loadWorkflow, loadWorkflowDefinition } from "../src/workflow/loadWorkflow.js";
import {
  parseNonExecutableWorkflowMarkdown,
  parseWorkflowMarkdown
} from "../src/workflow/parseFrontMatter.js";

describe("workflow front matter parsing", () => {
  it("returns YAML front matter config and trimmed prompt body", () => {
    const parsed = parseWorkflowMarkdown(`---
tracker:
  kind: linear
  project_id: project-1
---

Work on {{ issue.identifier }}.
`);

    expect(parsed).toEqual({
      config: {
        tracker: {
          kind: "linear",
          project_id: "project-1"
        }
      },
      promptTemplate: "Work on {{ issue.identifier }}."
    });
  });

  it("rejects executable workflow markdown without front matter", () => {
    expect(() => parseWorkflowMarkdown("  Plain prompt body.  \n")).toThrow(
      expect.objectContaining({
        code: "workflow_missing_front_matter"
      })
    );
  });

  it("keeps prompt-only parsing in an explicitly non-executable utility", () => {
    const parsed = parseNonExecutableWorkflowMarkdown("  Plain prompt body.  \n");

    expect(parsed).toEqual({
      config: {},
      promptTemplate: "Plain prompt body."
    });
  });

  it("rejects invalid YAML clearly", () => {
    expect(() => parseWorkflowMarkdown("---\ntracker: [\n---\nPrompt")).toThrow(
      expect.objectContaining({
        code: "workflow_parse_error"
      })
    );
  });

  it("rejects non-map front matter", () => {
    expect(() => parseWorkflowMarkdown("---\n- nope\n---\nPrompt")).toThrow(
      expect.objectContaining({
        code: "workflow_front_matter_not_a_map"
      })
    );
  });

  it("rejects executable workflow markdown with an empty prompt body", () => {
    expect(() => parseWorkflowMarkdown("---\ntracker:\n  kind: linear\n---\n  \n")).toThrow(
      expect.objectContaining({
        code: "workflow_empty_prompt"
      })
    );
  });

  it("loads WORKFLOW.md from disk using the provided cwd", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workflow-test-"));
    try {
      await writeFile(
        path.join(tempDir, "WORKFLOW.md"),
        "---\ntracker:\n  kind: linear\n  project_id: project-1\n---\nPrompt\n",
        "utf8"
      );

      const workflow = await loadWorkflowDefinition({ cwd: tempDir });
      expect(workflow.path).toBe(path.join(tempDir, "WORKFLOW.md"));
      expect(workflow.promptTemplate).toBe("Prompt");
      expect(workflow.config.tracker).toEqual({
        kind: "linear",
        project_id: "project-1"
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when loaded WORKFLOW.md is missing front matter", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workflow-test-"));
    try {
      await writeFile(path.join(tempDir, "WORKFLOW.md"), "Prompt only\n", "utf8");

      await expect(loadWorkflowDefinition({ cwd: tempDir })).rejects.toThrow(
        expect.objectContaining({
          code: "workflow_missing_front_matter"
        })
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when loaded WORKFLOW.md has an empty prompt body", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "symphony-workflow-test-"));
    try {
      await writeFile(
        path.join(tempDir, "WORKFLOW.md"),
        "---\ntracker:\n  kind: linear\n  project_id: project-1\n---\n  \n",
        "utf8"
      );

      await expect(loadWorkflowDefinition({ cwd: tempDir })).rejects.toThrow(
        expect.objectContaining({
          code: "workflow_empty_prompt"
        })
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses a typed error when the workflow file is missing", async () => {
    await expect(loadWorkflowDefinition({ cwd: path.join(os.tmpdir(), "missing-symphony-dir") }))
      .rejects.toThrow(WorkflowError);
  });

  it("loads the repository WORKFLOW.md with typed config", async () => {
    const workflow = await loadWorkflow({ cwd: process.cwd() });

    expect(workflow.typedConfig.tracker.requiredLabels).toContain("symphony-ready");
    expect(workflow.typedConfig.tracker.activeStates).toEqual(["Todo", "In Progress"]);
    expect(workflow.typedConfig.tracker.reviewStates).toEqual(["In Review"]);
    expect(workflow.typedConfig.tracker.terminalStates).toEqual(["Done", "Canceled", "Duplicate"]);
    expect(workflow.typedConfig.agent.maxConcurrentAgents).toBe(2);
    expect(workflow.typedConfig.workspace.mode).toBe("git-worktree");
    expect(workflow.promptTemplate).toContain("Git-worktree live-run evidence:");
    expect(workflow.promptTemplate).toContain("git status --short --branch --untracked-files=all");
    expect(workflow.promptTemplate).toContain("Git-worktree dependency policy:");
    expect(workflow.promptTemplate).toContain("Do not run npm/package validation commands");
    expect(workflow.promptTemplate).toContain("npm run typecheck");
    expect(workflow.promptTemplate).toContain("Executable discovery policy:");
    expect(workflow.promptTemplate).toContain(String.raw`Get-ChildItem C:\Users\rpgmo\.codex -Recurse`);
    expect(workflow.promptTemplate).toContain("recursive executable searches outside the live workspace");
  });
});
