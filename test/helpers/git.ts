import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { execa } from "execa";

export async function createBoundedGitRepo(parentDir: string, name = "source"): Promise<string> {
  const repoPath = path.join(parentDir, name);
  await mkdir(repoPath, { recursive: true });
  await execa("git", ["init"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "symphony@example.invalid"], { cwd: repoPath });
  await execa("git", ["config", "user.name", "Symphony Tests"], { cwd: repoPath });
  await writeFile(path.join(repoPath, "README.md"), "# test repo\n", "utf8");
  await execa("git", ["add", "README.md"], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial commit"], { cwd: repoPath });
  await execa("git", ["remote", "add", "origin", "https://github.com/TojotheTerror/symphony.git"], {
    cwd: repoPath
  });
  await execa("git", ["remote", "add", "upstream", "https://github.com/openai/symphony.git"], {
    cwd: repoPath
  });
  await execa("git", ["remote", "set-url", "--push", "upstream", "DISABLED"], { cwd: repoPath });

  return repoPath;
}
