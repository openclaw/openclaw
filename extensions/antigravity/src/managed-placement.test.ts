import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
} from "openclaw/plugin-sdk/process-runtime";
import { expect, it, vi } from "vitest";
import { prepareManagedAgyPlacement } from "./managed-placement.js";
import { installPolicy, managedNativeAgent } from "./native-policy.js";
import {
  AgyEnrollmentBusyError,
  managedAgyProfile,
  prepareAgyLaunch,
  reclaimAbandonedAgyLaunches,
} from "./native-process.js";
import { loadAgyCatalog, loginAgyProfile } from "./native-setup.js";
import { runAgyTurn } from "./turn.js";

const executable = String.raw`#!/usr/bin/env node
const { randomUUID } = require("node:crypto");
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const id = process.argv.includes("--conversation") ? option("--conversation") : randomUUID();
appendFileSync(join(process.env.HOME, "native-starts"), "start\n");
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
write({event:"init",conversation_id:id,init:{model:option("--model"),agent:option("--agent")}});
let prompt = "";
process.stdin.on("data", (chunk) => {prompt += chunk;});
process.stdin.on("end", () => {
  const content = JSON.parse(prompt).message.content;
  write({event:"result",result:{conversation_id:id,status:"SUCCESS",response:content}});
});
`;

const params = {
  account: { agentId: "main", profile: randomUUID() },
  model: "fixture",
  toolNames: [],
  signal: new AbortController().signal,
  assertCurrent: () => {},
};

it.each(["Read @file.txt", "x".repeat(24001)])(
  "rejects unrepresentable developer instructions before launching the CLI",
  (developerInstructions) => {
    expect(() => prepareManagedAgyPlacement({ ...params, developerInstructions })).toThrow(
      /developer instructions/,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "checks the shared minimum CLI version before personal login and selects private file storage on macOS",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "openclaw-agy-personal-login-"));
    const bin = join(root, "bin");
    const versionFile = join(bin, "version");
    const home = join(root, "home");
    const receipt = join(home, "storage");
    vi.stubEnv("HOME", root);
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    try {
      await mkdir(bin, { mode: 0o700 });
      await mkdir(home, { mode: 0o700 });
      await writeFile(
        join(bin, "agy"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  cat "$(dirname "$0")/version"
else
  printf '%s' "\${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-default}" > "$HOME/storage"
  printf '%s\\n' 'https://accounts.google.com/o/oauth2/auth?state=fixture'
  read -r code && [ "$code" = fixture-code ]
fi
`,
        { mode: 0o700 },
      );
      const promptCode = vi.fn(async () => "fixture-code");
      const login = () =>
        loginAgyProfile(root, params.signal, () => params.assertCurrent(), promptCode, true);
      await writeFile(versionFile, "1.5.26\n");
      await expect(login()).rejects.toThrow("Antigravity CLI 1.5.27 or later");
      expect(promptCode).not.toHaveBeenCalled();
      await expect(readFile(receipt, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(versionFile, "1.5.27\n");
      await login();
      expect(promptCode).toHaveBeenCalledOnce();
      await expect(readFile(receipt, "utf8")).resolves.toBe(
        process.platform === "darwin" ? "1" : "default",
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "preserves policy already published by a different process when listing models",
  async () => {
    const profile = await mkdtemp(join(tmpdir(), "openclaw-agy-catalog-policy-"));
    const bin = join(profile, "bin");
    vi.stubEnv("HOME", profile);
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    try {
      await mkdir(bin);
      await writeFile(
        join(bin, "agy"),
        `#!/bin/sh\nprintf '%s\\n' '{"command":{"name":"models","data":{"models":[]}}}'\n`,
        { mode: 0o700 },
      );
      await mkdir(join(profile, "home"), { mode: 0o700 });
      // Publish policy without acquiring the in-process lease, as another process would.
      await installPolicy(profile, profile, {
        developerInstructions: "Owned turn policy",
        toolNames: [],
        yieldHook: false,
      });
      const policyFile = join(profile, "home", ".gemini", "config", "hooks.json");
      const before = await readFile(policyFile, "utf8");
      await expect(
        loadAgyCatalog(profile, params.signal, params.assertCurrent),
      ).rejects.toBeInstanceOf(AgyEnrollmentBusyError);
      await expect(readFile(policyFile, "utf8")).resolves.toBe(before);
    } finally {
      vi.unstubAllEnvs();
      await rm(profile, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "admits a same-enrollment child after parent cleanup and drops a cancelled waiter",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "openclaw-agy-direct-"));
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "agy"), executable, { mode: 0o700 });
    vi.stubEnv("HOME", root);
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    vi.stubEnv("OPENCLAW_STATE_DIR", join(root, "state"));
    try {
      const profile = managedAgyProfile(params.account.agentId, params.account.profile);
      await mkdir(join(profile, "home"), { recursive: true, mode: 0o700 });
      const starts = join(profile, "home", "native-starts");
      const options = { ...params, developerInstructions: "" };
      const waiting = { ...options, waitForEnrollment: true };
      const checkTurn = (open: Parameters<typeof runAgyTurn>[0]["open"], prompt: string) =>
        runAgyTurn({
          open,
          requestedModel: params.model,
          expectedAgent: managedNativeAgent,
          prompt,
          signal: params.signal,
          assertCurrent: params.assertCurrent,
          bindConversation() {},
        });
      const started = Promise.withResolvers<ReturnType<typeof runAgyTurn>>();
      {
        await using parent = prepareManagedAgyPlacement(options);
        const transport = await parent.open(params.signal, params.assertCurrent);
        await using busy = prepareManagedAgyPlacement(options);
        await expect(busy.open(params.signal, params.assertCurrent)).rejects.toBeInstanceOf(
          AgyEnrollmentBusyError,
        );

        const cancelled = new AbortController();
        await using waiter = prepareManagedAgyPlacement({ ...waiting, signal: cancelled.signal });
        const abandoned = waiter.open(cancelled.signal, params.assertCurrent);
        cancelled.abort(new Error("cancelled child"));
        await expect(abandoned).rejects.toThrow("cancelled child");

        const child = async () => {
          await using placement = prepareManagedAgyPlacement(waiting);
          return checkTurn(
            (signal, assertCurrent) => placement.open(signal, assertCurrent),
            "child",
          );
        };
        const result = child();
        void result.catch(() => {});
        started.resolve(result);
        await expect(checkTurn(async () => transport, "parent")).resolves.toMatchObject({
          text: "parent",
        });
        expect(await readFile(starts, "utf8")).toBe("start\n");
      }
      await expect(started.promise).resolves.toMatchObject({ text: "child" });
      expect(await readFile(starts, "utf8")).toBe("start\nstart\n");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("reclaims an attempt only after both its recorded holder and native process scope have exited", async () => {
  const root = await mkdtemp(join(tmpdir(), "openclaw-agy-abandoned-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const profile = managedAgyProfile(params.account.agentId, params.account.profile);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const holderExited = once(holder, "exit");
  let child: Awaited<ReturnType<typeof createOwnedStdioProcess>> | undefined;
  try {
    await mkdir(join(profile, "home"), { recursive: true, mode: 0o700 });
    // Legacy directories cannot identify the process that still owns them.
    await mkdir(join(profile, "launch-legacy"), { mode: 0o700 });
    const attempt = await prepareAgyLaunch(profile);
    child = await createOwnedStdioProcess({
      argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      cwd: attempt.cwd,
      terminateOnHostLoss: true,
    });
    if (process.platform === "win32" && !child.treeScope) {
      // Without a Job the Windows adapter cannot prove tree retirement.
      return;
    }
    expect(child.treeScope).toBeDefined();
    await writeFile(
      join(attempt.attempt, ".openclaw-launch-owner"),
      JSON.stringify({ pid: holder.pid, tree: child.treeScope }),
      { mode: 0o600 },
    );
    const dirs = () => readdir(profile);
    const name = basename(attempt.attempt);
    await reclaimAbandonedAgyLaunches(params.signal);
    expect(await dirs()).toContain(name);
    holder.kill("SIGKILL");
    await holderExited;
    const nextLaunch = await prepareAgyLaunch(profile);
    await nextLaunch[Symbol.asyncDispose]();
    expect(await dirs()).toContain(name);
    await closeOwnedStdioProcess(child, { force: true });
    child = undefined;
    await reclaimAbandonedAgyLaunches(params.signal);
    expect(await dirs()).not.toContain(name);
    expect(await dirs()).toContain("launch-legacy");
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
    }
    await holderExited;
    if (child) {
      await closeOwnedStdioProcess(child, { force: true });
    }
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
