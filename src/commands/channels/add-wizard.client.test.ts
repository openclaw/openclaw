import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { createTestConfigSnapshot } from "../test-runtime-config-helpers.js";
import { runChannelsAddWizardFlow } from "./add-wizard.js";

const hoisted = vi.hoisted(() => ({
  persisted: [] as OpenClawConfig[],
  observeWrite: vi.fn<(options?: object) => void>(),
  agents: [
    { id: "main", isDefault: true },
    { id: "helper", isDefault: false },
  ],
}));

vi.mock("../../flows/channel-setup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flows/channel-setup.js")>()),
  createChannelSetupHooks: () => ({ onPostWriteHook: vi.fn(), runPostWriteHooks: vi.fn() }),
  setupChannels: vi.fn(
    async (
      cfg: OpenClawConfig,
      _runtime: unknown,
      _prompter: unknown,
      options: {
        onSelection?: (selection: string[]) => void;
        onAccountId?: (channel: string, accountId: string) => void;
      },
    ) => {
      options.onSelection?.(["whatsapp"]);
      options.onAccountId?.("whatsapp", "default");
      return { ...cfg, channels: { whatsapp: { enabled: true } } };
    },
  ),
}));
vi.mock("../agents.config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents.config.js")>()),
  buildAgentSummaries: vi.fn(async () => hoisted.agents),
}));
vi.mock("./plugin-config-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-config-persistence.js")>()),
  persistChannelPluginConfig: vi.fn(
    async ({ cfg, writeOptions }: { cfg: OpenClawConfig; writeOptions?: object }) => {
      hoisted.observeWrite(writeOptions);
      hoisted.persisted.push(cfg);
      return { path: "/tmp/openclaw.json" };
    },
  ),
}));

afterEach(() => {
  hoisted.persisted.length = 0;
  vi.clearAllMocks();
});

const runtime = createNonExitingRuntime();

it.each([
  { name: "a Gateway client", clientHosted: true },
  { name: "the terminal", clientHosted: false },
])("routes a targeted channel to the setup agent from $name", async ({ clientHosted }) => {
  const config: OpenClawConfig = {};
  const prompter = createWizardPrompter(
    { confirm: vi.fn(async () => true) },
    { selectValues: ["helper"] },
  );
  const onConfigured = vi.fn();

  await runChannelsAddWizardFlow({
    writeSnapshot: { snapshot: createTestConfigSnapshot(config), writeOptions: {} },
    agentId: "helper",
    runtime,
    prompter,
    initialChannel: "whatsapp",
    deferDeviceLinkToClient: clientHosted,
    onConfigured,
  });

  expect(hoisted.persisted.at(-1)?.bindings).toEqual([
    { agentId: "helper", match: { channel: "whatsapp", accountId: "default" } },
  ]);
  expect(onConfigured).toHaveBeenCalledWith([{ channel: "whatsapp", accountId: "default" }]);
  const steps = [prompter.intro, prompter.outro, prompter.note, prompter.select];
  for (const step of steps) {
    expect(vi.mocked(step).mock.calls.length > 0).toBe(!clientHosted);
  }
});

it("does not release WhatsApp linking before the Gateway applies its saved account", async () => {
  const persisted = Promise.withResolvers<void>();
  let apply: (() => void) | undefined;
  hoisted.observeWrite.mockImplementationOnce((writeOptions) => {
    const claim = writeOptions && getRuntimeConfigWriteApplication(writeOptions)?.claim();
    apply = () => claim?.settle("applied");
    persisted.resolve();
  });
  const onConfigured = vi.fn();
  const flow = runChannelsAddWizardFlow({
    writeSnapshot: { snapshot: createTestConfigSnapshot({}), writeOptions: {} },
    agentId: "helper",
    runtime,
    prompter: createWizardPrompter(),
    initialChannel: "whatsapp",
    deferDeviceLinkToClient: true,
    onConfigured,
  });
  await persisted.promise;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  try {
    expect(onConfigured).not.toHaveBeenCalled();
  } finally {
    apply?.();
    await flow;
  }
  expect(onConfigured).toHaveBeenCalledWith([{ channel: "whatsapp", accountId: "default" }]);
});

const remoteCheck = [
  "This CLI uses a remote Gateway, which reads its own settings. In the Gateway's own environment, set up the channel and check it:",
  "openclaw channels add",
  "openclaw channels status --probe",
].join("\n");

async function runTerminalSetup(config: OpenClawConfig, prompter = createTerminalPrompter()) {
  await runChannelsAddWizardFlow({
    writeSnapshot: { snapshot: createTestConfigSnapshot(config), writeOptions: {} },
    agentId: "main",
    runtime,
    prompter,
    initialChannel: "whatsapp",
  });
  return prompter;
}

function createTerminalPrompter() {
  return createWizardPrompter({
    confirm: vi.fn(async () => true),
    plain: vi.fn(async () => {}),
  });
}

it.each(["work", "default", "customer-support-production-environment-main"])(
  "ends terminal setup with the %s profile's live connection check as plain text",
  async (profile) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    try {
      const prompter = await runTerminalSetup({});

      expect(prompter.plain).toHaveBeenCalledWith(
        `To check that the channel connects, run:\nopenclaw --profile ${profile} channels status --probe`,
      );
      expect(JSON.stringify(vi.mocked(prompter.note).mock.calls)).not.toContain("channels status");
      expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("logs the connection check when the prompter has no plain output", async () => {
  const log = vi.spyOn(runtime, "log").mockImplementation(() => {});
  try {
    await runTerminalSetup({}, createWizardPrompter({ confirm: vi.fn(async () => true) }));
    expect(log).toHaveBeenCalledWith(
      "To check that the channel connects, run:\nopenclaw channels status --probe",
    );
  } finally {
    log.mockRestore();
  }
});

it("sends terminal setup in remote mode to the Gateway's own environment", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  try {
    const prompter = await runTerminalSetup({
      gateway: { mode: "remote", remote: { url: "wss://gateway.example.test" } },
    });

    expect(prompter.plain).toHaveBeenCalledWith(remoteCheck);
    expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer only.");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  {
    name: "this profile's own local port, which can be an SSH tunnel",
    env: { OPENCLAW_GATEWAY_URL: "ws://127.0.0.1:19555" },
    check:
      "This CLI checks the Gateway set by OPENCLAW_GATEWAY_URL. If that Gateway reads these settings, run:\nopenclaw --profile work channels status --probe\nIf it has its own settings, set up the channel and run the check in that Gateway's own environment.",
  },
  {
    name: "another address",
    env: { OPENCLAW_GATEWAY_URL: "wss://gateway.example.test" },
    check:
      "This CLI checks the Gateway set by OPENCLAW_GATEWAY_URL. If that Gateway reads these settings, run:\nopenclaw --profile work channels status --probe\nIf it has its own settings, set up the channel and run the check in that Gateway's own environment.",
  },
  {
    name: "another local port",
    env: { OPENCLAW_GATEWAY_URL: "ws://127.0.0.1:19556" },
    check:
      "This CLI checks the Gateway set by OPENCLAW_GATEWAY_URL. If that Gateway reads these settings, run:\nopenclaw --profile work channels status --probe\nIf it has its own settings, set up the channel and run the check in that Gateway's own environment.",
  },
])("ends terminal setup for an OPENCLAW_GATEWAY_URL set to $name", async ({ env, check }) => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  try {
    const prompter = await runTerminalSetup({ gateway: { mode: "local", port: 19555 } });

    expect(prompter.plain).toHaveBeenCalledWith(check);
    expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved.");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  {
    source: "gateway.remote.url",
    config: { gateway: { mode: "remote", remote: { url: "ws://gateway.example.test:18789" } } },
    env: {},
  },
  {
    source: "OPENCLAW_GATEWAY_URL",
    config: { gateway: { mode: "local", port: 19555 } },
    env: { OPENCLAW_GATEWAY_URL: "ws://gateway.example.test:18789" },
  },
] as const)(
  "says why the Gateway address in $source was rejected",
  async ({ source, config, env }) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "");
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    try {
      const prompter = await runTerminalSetup(config);

      expect(prompter.plain).toHaveBeenCalledWith(
        `The Gateway address in ${source} was rejected, so the connection can't be checked yet: SECURITY ERROR: Gateway URL "ws://gateway.example.test:18789" uses plaintext ws:// to a non-loopback address. Use a secure wss:// address or an SSH tunnel, then run:\nopenclaw --profile work channels status --probe`,
      );
      expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("says the remote Gateway address is missing before suggesting a live check", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  try {
    const prompter = await runTerminalSetup({ gateway: { mode: "remote" } });

    expect(prompter.plain).toHaveBeenCalledWith(
      "gateway.mode is remote, but gateway.remote.url is missing, so the connection can't be checked yet. Set gateway.remote.url or switch gateway.mode to local, then run:\nopenclaw --profile work channels status --probe",
    );
    expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved.");
  } finally {
    vi.unstubAllEnvs();
  }
});
