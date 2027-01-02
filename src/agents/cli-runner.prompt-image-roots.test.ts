import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginHookBeforeAgentRunEvent } from "../plugins/hook-types.js";
import { setHookRunnerForTest } from "./cli-runner.hooks.test-support.js";
import { runPreparedCliAgent as runPreparedCliAgentCore } from "./cli-runner.js";
import { createSteeredCliMessageInjection } from "./cli-runner/execute-plugin.steered-transcript.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./cli-runner/execute.test-support.js";
import { createPreparedCliContext } from "./cli-runner/prepared-context.test-support.js";
import { buildPromptImageFailureNotice } from "./embedded-agent-runner/run/images.js";

vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: vi.fn(() => null),
}));

const runPreparedCliAgent = wrapPreparedCliRunWithTestAdmission(runPreparedCliAgentCore);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.unstubAllEnvs();
  setHookRunnerForTest(null);
  supervisorSpawnMock.mockReset();
});

async function imageFixture() {
  const stateDir = tempDirs.make("openclaw-cli-image-policy-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const workspaceDir = path.join(stateDir, "workspace-mail");
  const images = [
    [path.join(stateDir, "workspace", "foreign.png"), { r: 255, g: 0, b: 0 }],
    [path.join(workspaceDir, "own.png"), { r: 0, g: 255, b: 0 }],
    [path.join(stateDir, "media", "inbound", "received.png"), { r: 0, g: 0, b: 255 }],
  ] as const;
  const bytes = await Promise.all(
    images.map(async ([file, color]) => {
      const image = createSolidPngBuffer(1, 1, color);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, image);
      return image;
    }),
  );
  const config = (workspaceOnly: boolean) => ({
    tools: { fs: { workspaceOnly: true } },
    agents: {
      entries: { mail: { workspace: workspaceDir, tools: { fs: { workspaceOnly } } } },
    },
  });
  return { workspaceDir, paths: images.map(([file]) => file), bytes, config };
}

function imageBackend() {
  const backend = {
    command: "agent-cli",
    args: [],
    output: "text" as const,
    input: "arg" as const,
    imageArg: "--image",
    imageMode: "repeat" as const,
    sessionMode: "none" as const,
  };
  return { id: "claude-cli", config: backend, bundleMcp: false };
}

function passInputGate(record: (event: PluginHookBeforeAgentRunEvent) => void) {
  return {
    hasHooks: vi.fn((name: string) => name === "before_agent_run"),
    runBeforeAgentRun: vi.fn(async (event: PluginHookBeforeAgentRunEvent) => {
      record(event);
      return { pluginId: "policy-plugin", decision: { outcome: "pass" as const } };
    }),
  };
}

async function runForArgv(context: ReturnType<typeof createPreparedCliContext>) {
  supervisorSpawnMock.mockReset();
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({ ...createSuccessfulProcessExit(), stdout: "done" }),
  );
  await runPreparedCliAgent(context);
  const spawnInput = supervisorSpawnMock.mock.calls[0]?.[0];
  if (!spawnInput || !("argv" in spawnInput)) {
    throw new Error("expected direct CLI process argv");
  }
  return spawnInput.argv;
}

it.each([false, true])(
  "applies the agent image policy to initial CLI input (before_agent_run=%s)",
  async (inputPolicyHook) => {
    const fixture = await imageFixture();
    const runPrompt = async (workspaceOnly: boolean) => {
      const context = createPreparedCliContext(
        {
          provider: "claude-cli",
          model: "model",
          runId: `image-policy-${workspaceOnly}-${inputPolicyHook}`,
          agentId: "mail",
          sessionKey: "agent:mail:main",
          workspaceDir: fixture.workspaceDir,
          prompt: `Describe ${fixture.paths.join(" and ")}`,
          config: fixture.config(workspaceOnly),
        },
        imageBackend(),
        { workspaceDir: fixture.workspaceDir },
      );
      const hookImages: Buffer[] = [];
      setHookRunnerForTest(
        inputPolicyHook
          ? passInputGate((event) => {
              hookImages.push(
                ...(event.images ?? []).map((image) => Buffer.from(image.data, "base64")),
              );
            })
          : null,
      );
      const argv = await runForArgv(context);
      const cliImages = await Promise.all(
        argv.flatMap((arg, index) => {
          const imagePath = arg === "--image" ? argv[index + 1] : undefined;
          return imagePath ? [fs.readFile(imagePath)] : [];
        }),
      );
      return { cliImages, hookImages };
    };

    expect(await runPrompt(false)).toEqual({
      cliImages: fixture.bytes,
      hookImages: inputPolicyHook ? fixture.bytes : [],
    });
    expect(await runPrompt(true)).toEqual({
      cliImages: fixture.bytes.slice(1),
      hookImages: inputPolicyHook ? fixture.bytes.slice(1) : [],
    });
  },
);

it.each([false, true])(
  "loads only the image-scan text for outside content (before_agent_run=%s)",
  async (inputPolicyHook) => {
    const fixture = await imageFixture();
    const own = fixture.paths[1]!;
    const context = createPreparedCliContext(
      {
        provider: "claude-cli",
        model: "model",
        runId: `image-scan-${inputPolicyHook}`,
        agentId: "mail",
        sessionKey: "agent:mail:main",
        workspaceDir: fixture.workspaceDir,
        prompt: `Describe ${own}`,
        imageScanPrompt: "",
        config: fixture.config(false),
      },
      imageBackend(),
      { workspaceDir: fixture.workspaceDir },
    );
    const hookImages: unknown[] = [];
    setHookRunnerForTest(
      inputPolicyHook ? passInputGate((event) => hookImages.push(...(event.images ?? []))) : null,
    );
    const argv = await runForArgv(context);
    expect(argv).not.toContain("--image");
    expect(hookImages).toEqual([]);
  },
);

it("applies the same policy to steered structured images", async () => {
  const fixture = await imageFixture();
  const delivered: Buffer[][] = [];
  const inject = (workspaceOnly: boolean) =>
    createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (_text, withCurrent, options) => {
          await withCurrent(() => {
            delivered.push(
              (options?.images ?? []).map((image) => Buffer.from(image.data, "base64")),
            );
          });
        },
      }),
      signal: new AbortController().signal,
      context: {
        params: {
          runId: "run",
          workspaceDir: fixture.workspaceDir,
          agentId: "mail",
          config: fixture.config(workspaceOnly),
        },
        backendResolved: { id: "claude-cli" },
      },
    });
  const media = fixture.paths.map((file) => ({ path: file, contentType: "image/png" }));
  await inject(false).queueMessage("describe", { media }, () => {}, "run");
  await expect(inject(true).queueMessage("describe", { media }, () => {}, "run")).rejects.toThrow(
    "failed to hydrate 1 structured image attachment",
  );
  await inject(true).queueMessage("describe", { media: media.slice(1) }, () => {}, "run");
  expect(delivered).toEqual([fixture.bytes, fixture.bytes.slice(1)]);
});

async function missingImageContext(prefix: string, runId: string) {
  const stateDir = tempDirs.make(prefix);
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const workspaceDir = path.join(stateDir, "workspace");
  await fs.mkdir(workspaceDir, { recursive: true });
  return createPreparedCliContext(
    {
      provider: "claude-cli",
      model: "model",
      runId,
      agentId: "mail",
      sessionKey: "agent:mail:main",
      workspaceDir,
      prompt: "what is in this picture?",
      media: [{ path: path.join(workspaceDir, "gone.png"), contentType: "image/png" }],
    },
    imageBackend(),
    { workspaceDir },
  );
}

function expectMissingImageNotice(argv: readonly string[]) {
  const prompt = argv.join(" ");
  expect(prompt).toContain("what is in this picture?");
  expect(prompt).toContain(buildPromptImageFailureNotice(1));
  expect(argv).not.toContain("--image");
}

it("continues the turn with the unavailable-image notice when the input gate cannot load an image", async () => {
  const context = await missingImageContext("openclaw-cli-image-degrade-", "image-degrade-hook");
  const gateEvents: PluginHookBeforeAgentRunEvent[] = [];
  setHookRunnerForTest(passInputGate((event) => gateEvents.push(event)));

  const argv = await runForArgv(context);
  expect(gateEvents[0]?.images).toEqual([]);
  expectMissingImageNotice(argv);
});

it("continues the turn with the unavailable-image notice when fork images open the gate and an image cannot be loaded", async () => {
  const context = await missingImageContext(
    "openclaw-cli-image-degrade-fork-",
    "image-degrade-fork",
  );
  context.forkImages = [
    {
      type: "image",
      data: createSolidPngBuffer(1, 1, { r: 9, g: 9, b: 9 }).toString("base64"),
      mimeType: "image/png",
    },
  ];
  setHookRunnerForTest(null);

  expectMissingImageNotice(await runForArgv(context));
});
