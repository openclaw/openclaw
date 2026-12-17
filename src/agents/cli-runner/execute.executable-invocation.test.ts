import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { CliBackendExecuteV2 } from "../../plugins/cli-backend.types.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import { wrapPreparedCliRunWithTestAdmission } from "./execute.test-support.js";

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);
afterEach(() => vi.useRealTimers());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function runFixture(
  command: string,
  args: string[],
  abortSignal: AbortSignal,
  env?: Record<string, string>,
) {
  const execute: CliBackendExecuteV2 = async function* (context) {
    const { stdout } = await execa(context.command, context.args, {
      argv0: context.argv0,
      cwd: context.cwd,
      env: context.env,
      extendEnv: false,
      cancelSignal: context.abortSignal,
      killSignal: "SIGKILL",
      stdin: "ignore",
      stripFinalNewline: false,
    });
    yield { type: "result", subtype: "success", result: stdout };
  };
  const context = buildPreparedCliRunContext({
    workspaceDir: path.dirname(command),
    backend: {
      command,
      args,
      env,
      modelArg: undefined,
      sessionArgs: undefined,
      systemPromptFileArg: undefined,
      jsonlDialect: "claude-stream-json",
    },
    onSuccessfulAuthBinding: () => {},
    runtimeArtifact: {
      kind: "bundled-package-tree",
      packageName: "@fixture/cli-invocation",
      entrypoint: "command",
      nativeExecutableNames: ["cli-fixture"],
    },
  });
  context.params.abortSignal = abortSignal;
  context.authBindingFingerprint = "fixture-owner";
  context.executionTarget = { kind: "plugin", execute };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return executePreparedCliRun(context);
}

it("runs a verified plugin CLI script through its resolved interpreter", async ({ signal }) => {
  const root = tempDirs.make("openclaw-plugin-cli-invocation-");
  const entrypoint = path.join(root, "cli.js");
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@fixture/cli-invocation", version: "1.0.0" }),
  );
  await fs.writeFile(
    entrypoint,
    `#!${process.execPath}\nprocess.stdout.write("fixture-script:" + process.argv.slice(2).join("|"));\n`,
    { mode: 0o755 },
  );
  let command = entrypoint;
  if (process.platform === "win32") {
    command = path.join(root, "cli.cmd");
    await fs.writeFile(command, '@echo off\r\n"%~dp0\\cli.js" %*\r\n');
  }

  await expect(runFixture(command, ["--fixture-option", "kept"], signal)).resolves.toMatchObject({
    text: "fixture-script:--fixture-option|kept",
  });
});

it.skipIf(process.platform === "win32")("preserves symlink argv0", async ({ signal }) => {
  const root = tempDirs.make("openclaw-plugin-cli-alias-");
  const command = path.join(root, "cli-fixture");
  await fs.symlink(process.execPath, command);

  await expect(
    runFixture(command, ["-e", "process.stdout.write(process.argv0)"], signal),
  ).resolves.toMatchObject({ text: command });
});

it.skipIf(process.platform === "win32").for([false, true])(
  "routes local CLI temp files and respects explicit overrides (%s)",
  async (explicit, { signal }) => {
    const root = await fs.realpath(tempDirs.make("openclaw-cli-temp-"));
    const command = path.join(root, "cli-fixture");
    await fs.symlink(process.execPath, command);
    const scratchRoot = path.join(root, explicit ? "short-temp" : ".openclaw/tmp");
    if (explicit) {
      await fs.mkdir(scratchRoot);
    }
    const result = await runFixture(
      command,
      [
        "-e",
        `
    const fs = require("node:fs");
    const path = require("node:path");
    const os = require("node:os");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "validation-"));
    process.stdout.write(JSON.stringify([directory, process.env.TMP, process.env.TEMP]));
  `,
      ],
      signal,
      explicit ? { TMPDIR: scratchRoot, TMP: scratchRoot, TEMP: scratchRoot } : undefined,
    );
    const [directory, tmp, temp] = JSON.parse(result.text!);
    expect(path.dirname(directory)).toBe(scratchRoot);
    expect([tmp, temp]).toEqual([path.dirname(directory), path.dirname(directory)]);
  },
);

it.each([
  ["entered", /plugin entered/],
  ["preparing", /plugin entered/],
  ["missing", /executable could not be resolved/],
  ["stopped", /CLI run aborted/],
] as const)("signals scheduled handoff on submission (%s)", async (mode, error) => {
  const command =
    mode === "missing" ? path.join(tempDirs.make("openclaw-plugin-"), "missing") : process.execPath;
  const context = buildPreparedCliRunContext({ backend: { command } });
  const events: string[] = [];
  context.params.jobId = "scheduled";
  context.params.beforePrompt = vi.fn(async () => {});
  if (mode === "stopped") {
    const operation = createReplyOperation({
      sessionKey: "agent:main:stopped-plugin",
      sessionId: context.params.sessionId,
      resetTriggered: false,
    });
    operation.abortByUser();
    operation.complete();
    context.params.replyOperation = operation;
  }
  context.params.onExecutionPhase = ({ phase }) => {
    if (phase === "process_spawned") {
      events.push("submitted");
    }
  };
  context.backendResolved.bundleMcp = false;
  context.executionTarget = {
    kind: "plugin",
    execute: (request) => {
      if (mode === "entered") {
        request.onInputSubmitted?.();
      }
      events.push("execute");
      throw new Error("plugin entered");
    },
  };
  await expect(executePreparedCliRun(context)).rejects.toThrow(error);
  expect(events).toEqual(
    mode === "entered" ? ["submitted", "execute"] : mode === "preparing" ? ["execute"] : [],
  );
});
