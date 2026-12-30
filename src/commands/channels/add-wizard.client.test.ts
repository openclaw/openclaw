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

const separateGateway = [
  "This CLI may reach a different Gateway, which reads its own settings. Set up the channel where that Gateway runs, then check it there, using the same --profile or --container as that Gateway:",
  "openclaw channels status --probe",
];
const separateSettingsCheck = [
  "If that Gateway reads separate settings, set up the channel where it runs, then check it there, using the same --profile or --container as that Gateway:",
  "openclaw channels status --probe",
];
const localCheck = (probe: string) =>
  [
    "If the Gateway this CLI reaches reads the settings you just saved, check the channel from here:",
    probe,
    ...separateSettingsCheck,
  ].join("\n");
const overrideCheck = [
  "OPENCLAW_GATEWAY_URL is set, so this CLI uses that address. If that Gateway reads the settings you just saved, check the channel from here. The check may need OPENCLAW_GATEWAY_TOKEN or OPENCLAW_GATEWAY_PASSWORD:",
  "openclaw --profile work channels status --probe",
  ...separateSettingsCheck,
];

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
        localCheck(`openclaw --profile ${profile} channels status --probe`),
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
    expect(log).toHaveBeenCalledWith(localCheck("openclaw channels status --probe"));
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

    expect(prompter.plain).toHaveBeenCalledWith(separateGateway.join("\n"));
    expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer.");
  } finally {
    vi.unstubAllEnvs();
  }
});

const localGateway: OpenClawConfig = { gateway: { mode: "local", port: 19555 } };
it.each([
  [
    "this profile's own local port, which can be an SSH tunnel",
    "ws://127.0.0.1:19555",
    localGateway,
  ],
  ["another address", "wss://gateway.example.test", localGateway],
  ["another local port", "ws://127.0.0.1:19556", localGateway],
  [
    "another address in remote mode",
    "wss://override.example.test",
    { gateway: { mode: "remote", remote: { url: "wss://gateway.example.test" } } },
  ],
] as const)(
  "ends terminal setup for an OPENCLAW_GATEWAY_URL set to %s",
  async (_name, url, config) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_GATEWAY_URL", url);
    try {
      const prompter = await runTerminalSetup(config);

      expect(prompter.plain).toHaveBeenCalledWith(overrideCheck.join("\n"));
      expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(["ws://gateway.example.test:18789", "gateway.example.test:18789"])(
  "names gateway.remote.url and the recovery guide, without a credential hint, when %s is refused",
  async (url) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "");
    const config: OpenClawConfig = { gateway: { mode: "remote", remote: { url } } };
    try {
      const prompter = await runTerminalSetup(config);

      expect(prompter.plain).toHaveBeenCalledWith(
        [
          "This CLI could not use the Gateway address in gateway.remote.url. Correct it first; see https://docs.openclaw.ai/gateway/remote.",
          ...separateGateway,
        ].join("\n"),
      );
      expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(["ws://gateway.example.test:18789", "127.0.0.1:19555"])(
  "offers the profile check once a refused OPENCLAW_GATEWAY_URL %s is corrected",
  async (url) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "");
    vi.stubEnv("OPENCLAW_GATEWAY_URL", url);
    try {
      const prompter = await runTerminalSetup({ gateway: { mode: "local", port: 19555 } });

      expect(prompter.plain).toHaveBeenCalledWith(
        [
          "This CLI could not use the Gateway address in OPENCLAW_GATEWAY_URL. Correct it first; see https://docs.openclaw.ai/gateway/remote.",
          "Once the address is corrected, if that Gateway reads the settings you just saved, check the channel from here. The check may need OPENCLAW_GATEWAY_TOKEN or OPENCLAW_GATEWAY_PASSWORD:",
          "openclaw --profile work channels status --probe",
          ...separateSettingsCheck,
        ].join("\n"),
      );
      expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("says the remote Gateway address is missing and offers the local check", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  try {
    const prompter = await runTerminalSetup({ gateway: { mode: "remote" } });

    expect(prompter.plain).toHaveBeenCalledWith(
      [
        "gateway.mode is remote, but gateway.remote.url is not set. To use this computer's Gateway, switch gateway.mode to local, then run:",
        "openclaw --profile work channels status --probe",
        ...separateGateway,
      ].join("\n"),
    );
    expect(prompter.outro).toHaveBeenCalledWith("Channel settings saved on this computer.");
  } finally {
    vi.unstubAllEnvs();
  }
});
