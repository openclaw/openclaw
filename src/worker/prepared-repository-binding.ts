import { compileFunction } from "node:vm";
import { gitMaintenanceEnvironment } from "../infra/git-maintenance-env.js";

const BIND_PROGRAM = String.raw`
const { origin, commit, branch, workspaceDir: expectedWorkspaceDir, author } = JSON.parse(input);
if (realpath(workspaceDir) !== realpath(expectedWorkspaceDir)) throw Error("Prepared repository workspace changed");
if (await git(["rev-parse", "--verify", "HEAD^{commit}"]) !== commit ||
    await git(["remote", "get-url", "origin"]) !== origin) throw Error("Prepared repository differs from its admitted source");
await git(["check-ref-format", "--branch", branch]);
const current = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], true);
if (current !== branch) {
  if (current !== undefined) throw Error("Prepared repository already belongs to another session branch");
  const ref = "refs/heads/" + branch;
  const existing = await git(["rev-parse", "--verify", "--quiet", ref], true);
  if (existing && existing !== commit) throw Error("Prepared repository already belongs to another session branch");
  await git(["update-ref", ref, commit, existing ?? "0".repeat(commit.length)]);
  await git(["symbolic-ref", "HEAD", ref]);
}
for (const [key, value] of Object.entries(author ?? {})) {
  if (value) await git(["config", "--local", "user." + key, value]);
}
`;

type BindingProgram = (
  input: string,
  workspaceDir: string,
  realpath: typeof import("node:fs").realpathSync,
  git: (args: string[], allowAbsent?: boolean) => Promise<string | undefined>,
) => Promise<void>;

// SAFETY: Only the static program above is compiled; input remains JSON data.
export const runPreparedRepositoryBinding = compileFunction(
  `return (async () => {${BIND_PROGRAM}})();`,
  ["input", "workspaceDir", "realpath", "git"],
) as BindingProgram; // SAFETY: The static program and named arguments implement this signature.

export const BIND_PREPARED_REPOSITORY_JS = String.raw`const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const input = fs.readFileSync(0, "utf8");
const { gitTimeoutMs = 30000 } = JSON.parse(input);
if (!Number.isSafeInteger(gitTimeoutMs) || gitTimeoutMs < 1 || gitTimeoutMs > 2147000000) throw Error("Invalid repository binding timeout");
const workspaceDir = process.cwd();
const realpath = fs.realpathSync;
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(GIT_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)) delete env[key];
const nil = process.platform === "win32" ? "NUL" : "/dev/null";
Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nil, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
Object.assign(env, ${JSON.stringify(gitMaintenanceEnvironment())});
const git = (args, allowAbsent = false) => {
  const result = spawnSync("git", ["-c", "core.hooksPath=" + nil, "-c", "core.fsmonitor=false", ...args], {
    env, encoding: "utf8", timeout: gitTimeoutMs, maxBuffer: 262144,
  });
  if (allowAbsent && result.status === 1) return undefined;
  if (result.error || result.status !== 0) throw Error("Prepared repository Git verification failed");
  return result.stdout.trim();
};
void (async () => {${BIND_PROGRAM}})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
