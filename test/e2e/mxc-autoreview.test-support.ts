import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect } from "vitest";
import mxc from "../../extensions/mxc/index.js";
import { acquireGatewayLock } from "../../src/infra/gateway-lock.js";
import { closeSkillsWatchers } from "../../src/skills/runtime/refresh.js";
import { CONFIG_DIR, pinConfigDir } from "../../src/utils.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

export const base =
  "function discount(total) {\n  // inclusive threshold\n  return total >= 100;\n}\n";

export async function setupMxcWorkspace(resources: AsyncDisposableStack, stateRoot: string) {
  const previous = CONFIG_DIR;
  resources.defer(async () => {
    await closeSkillsWatchers(true);
    pinConfigDir({ OPENCLAW_STATE_DIR: previous });
  });
  expect(pinConfigDir()).toBe(stateRoot);
  const owner = await acquireGatewayLock({ role: "gateway", allowInTests: true, timeoutMs: 0 });
  if (!owner) {
    throw new Error("The MXC fixture requires an active Gateway state owner.");
  }
  resources.defer(owner.release);
  const workspace = path.join(stateRoot, "agent");
  await fs.mkdir(workspace);
  return workspace;
}

export function registerGitProbeBackend(resources: AsyncDisposableStack) {
  mxc.register(
    createTestPluginApi({
      id: "mxc",
      registerRuntimeLifecycle: (lifecycle) =>
        resources.defer(() => lifecycle.cleanup?.({ reason: "disable" })),
    }),
  );
}

export function sandboxConfig(stateRoot: string) {
  return {
    backend: "mxc",
    scope: "session",
    workspaceAccess: "none",
    workspaceRoot: path.join(stateRoot, "guests"),
  } as const;
}

export async function seedGitWorkspace(cwd: string, stateRoot: string) {
  const empty = path.join(stateRoot, "fixture-gitconfig");
  await fs.writeFile(empty, "", { flag: "wx", mode: 0o600 });
  const env = { ...createNestedGitEnv(), GIT_CONFIG_GLOBAL: empty };
  const git = (...args: string[]) =>
    promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd, env },
    );
  await git("init", "--template=", "-b", "main");
  await fs.mkdir(path.join(cwd, ".git", "info"), { recursive: true });
  await fs.writeFile(path.join(cwd, ".git", "info", "exclude"), "/*\n!/discount.js\n");
  const source = path.join(cwd, "discount.js");
  await fs.writeFile(source, base);
  await git("config", "core.autocrlf", "false");
  await git("add", "discount.js");
  await git("commit", "-qm", "Inclusive threshold");
  await fs.writeFile(source, base.replace(">= 100", "> 100"));
  await git("add", "discount.js");
  await fs.writeFile(source, base);
  expect((await git("diff", "HEAD", "--", "discount.js")).stdout).toBe("");
  expect((await git("diff", "--cached", "--", "discount.js")).stdout).toContain(
    "+  return total > 100;",
  );
  const format = (await git("rev-parse", "--show-object-format")).stdout.trim();
  expect(["sha1", "sha256"]).toContain(format);
  const stage = /^(100644) ([a-f0-9]+) 0\tdiscount\.js\n$/u.exec(
    (await git("ls-files", "--stage", "--", "discount.js")).stdout.replaceAll("\r\n", "\n"),
  );
  expect(stage?.[2]).toHaveLength(format === "sha1" ? 40 : 64);
  const workingBytes = await fs.readFile(source);
  expect(workingBytes).toEqual(Buffer.from(base));
  const sources = {
    index: `git:${stage![2]}:${stage![1]}`,
    working: `sha256:${createHash("sha256").update(workingBytes).digest("hex")}:100644`,
  };
  return { git, source, sources };
}
