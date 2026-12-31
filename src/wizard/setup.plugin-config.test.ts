import { describe, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { OpenClawConfig } from "../config/config.js";
import type { PluginConfigUiHint } from "../plugins/types.js";
import { createNonExitingRuntime } from "../runtime.js";
import type { WizardMultiSelectParams, WizardPrompter } from "./prompts.js";
import { WizardSession } from "./session.js";
import { configurePluginConfig, setupPluginConfig } from "./setup.plugin-config.js";

const loadPluginManifestRegistryCore = vi.fn();
vi.mock("../plugins/plugin-metadata-snapshot.js", () => ({
  loadPluginMetadataSnapshot: () => loadPluginManifestRegistryCore(),
}));

function makeManifestPlugin(
  id: string,
  uiHints?: Record<string, PluginConfigUiHint>,
  configSchema?: Record<string, unknown>,
) {
  return {
    id,
    name: id,
    configUiHints: uiHints,
    configSchema,
    enabled: true,
    enabledByDefault: true,
  };
}

function pluginConfig(config?: Record<string, unknown>): OpenClawConfig {
  return { plugins: { entries: { fixture: { enabled: true, config } } } };
}

function prompter(overrides: Partial<WizardPrompter> = {}) {
  return createWizardPrompter({
    multiselect: async ({ options }) =>
      options.filter((option) => option.value === "fixture").map((option) => option.value),
    text: vi.fn(async () => "configured"),
    ...overrides,
  });
}

function manifest(hints: Record<string, PluginConfigUiHint>, schema?: Record<string, unknown>) {
  loadPluginManifestRegistryCore.mockReturnValue({
    plugins: [makeManifestPlugin("fixture", hints, schema)],
  });
}

const objectSchema = (properties: Record<string, unknown>) => ({ type: "object", properties });
const tokenSchema = objectSchema({ token: { type: "string" } });
const configuredAccount = { accounts: [{ token: "configured" }] };

function configure(config = pluginConfig(), prompts = prompter()) {
  return setupPluginConfig({ config, prompter: prompts });
}

describe("plugin configuration discovery", () => {
  it("offers sorted plugins and prompts only for their non-advanced fields", async () => {
    loadPluginManifestRegistryCore.mockReturnValue({
      plugins: [
        makeManifestPlugin("zeta", { mode: { label: "Mode" }, gpu: { advanced: true } }),
        makeManifestPlugin("bare"),
        makeManifestPlugin("advanced", { gpu: { advanced: true } }),
        makeManifestPlugin("alpha", { endpoint: { label: "Endpoint" } }),
      ],
    });
    const prompts = prompter({
      multiselect: async ({ options }) => {
        expect(options.map(({ value }) => value)).toEqual(["__skip__", "alpha", "zeta"]);
        return options.filter(({ value }) => value !== "__skip__").map(({ value }) => value);
      },
    });
    const result = await configure({}, prompts);
    expect(vi.mocked(prompts.text).mock.calls.map(([params]) => params.message)).toEqual([
      "Endpoint",
      "Mode",
    ]);
    expect(result.plugins?.entries).toEqual({
      alpha: { config: { endpoint: "configured" } },
      zeta: { config: { mode: "configured" } },
    });
  });

  it("offers missing and empty fields while recognizing configured nested paths", async () => {
    loadPluginManifestRegistryCore.mockReturnValue({
      plugins: [
        makeManifestPlugin("partial", { mode: {}, gateway: {} }),
        makeManifestPlugin("empty", { endpoint: {} }),
        makeManifestPlugin("nested", { "webSearch.mode": {} }),
      ],
    });
    const config: OpenClawConfig = {
      plugins: {
        entries: {
          partial: { config: { mode: "mirror" } },
          empty: { config: { endpoint: "" } },
          nested: { config: { webSearch: { mode: "llm-context" } } },
        },
      },
    };
    let offeredPlugins: unknown[] = [];
    const prompts = prompter({
      multiselect: async ({ options }) => {
        offeredPlugins = options.map(({ value }) => value);
        return [];
      },
    });
    expect(await configure(config, prompts)).toBe(config);
    expect(offeredPlugins).toEqual(["__skip__", "empty", "partial"]);
  });
});

describe("setupPluginConfig", () => {
  it("allows skipping plugin setup without prompting for fields", async () => {
    manifest({ enabled: { label: "Enable pairing" } });
    const config = pluginConfig();
    const prompts = prompter({
      multiselect: async ({ options }) =>
        options.filter((option) => option.value === "__skip__").map((option) => option.value),
    });
    const result = await configure(config, prompts);
    expect(result).toBe(config);
    for (const prompt of [prompts.note, prompts.select, prompts.text, prompts.confirm]) {
      expect(prompt).not.toHaveBeenCalled();
    }
  });

  it("preserves typed enum values when writing a nested uiHint path", async () => {
    manifest(
      { "webSearch.mode": { label: "Mode" } },
      objectSchema({ webSearch: objectSchema({ mode: { enum: [1, "1", { mode: "second" }] } }) }),
    );
    const prompts = prompter();
    vi.mocked(prompts.select).mockImplementation(
      async ({ options }) => options.find(({ label }) => label === '{"mode":"second"}')!.value,
    );
    const result = await configure(pluginConfig(), prompts);
    expect(result.plugins?.entries?.fixture?.config).toEqual({
      webSearch: { mode: { mode: "second" } },
    });
    expect(result.plugins?.entries?.fixture?.config?.["webSearch.mode"]).toBeUndefined();
  });

  it("saves only answered questions when the rest are passed with Enter", async () => {
    const mode = { enum: ["off", "auto"] };
    const flag = { type: "boolean" };
    manifest(
      {
        mode: {},
        flag: {},
        answered: {},
        names: {},
        "names[1]": {},
        savedMode: {},
        savedFlag: {},
        requiredMode: {},
        requiredFlag: {},
        "nested.flag": {},
        "linked.group.mode": {},
        "partial.server.mode": {},
        "unset.unmatched": {},
      },
      {
        ...objectSchema({
          mode,
          flag,
          answered: flag,
          names: { type: "array", items: { enum: ["configured", "other"] } },
          savedMode: mode,
          savedFlag: flag,
          requiredMode: mode,
          requiredFlag: flag,
          nested: objectSchema({ flag }),
          unset: objectSchema({ unmatched: flag }),
          partial: { ...objectSchema({ server: objectSchema({ mode }) }), required: ["server"] },
          linked: {
            ...objectSchema({ host: { type: "string" }, group: objectSchema({ mode }) }),
            minProperties: 2,
          },
        }),
        required: ["requiredMode", "requiredFlag", "nested"],
      },
    );
    const prompts = prompter({
      confirm: vi.fn(async ({ initialValue = true }) => initialValue),
    });
    vi.mocked(prompts.select).mockImplementation(async ({ message, options, initialValue }) => {
      if (message === "unset.unmatched") {
        return undefined;
      }
      const no = options.find(({ label }) => label === "No");
      return message === "answered" && no ? no.value : (initialValue ?? options[0]!.value);
    });
    const saved = {
      savedMode: "auto",
      savedFlag: true,
      nested: {},
      partial: {},
      linked: { host: "example" },
    };
    const result = await configurePluginConfig({ config: pluginConfig(saved), prompter: prompts });
    expect(result.plugins?.entries?.fixture?.config).toStrictEqual({
      ...saved,
      answered: false,
      names: ["configured"],
      requiredMode: "off",
      requiredFlag: false,
      partial: { server: { mode: "off" } },
      linked: { host: "example", group: { mode: "off" } },
    });
  });

  it("asks again only for skipped settings that the answers make necessary", async () => {
    const level = { enum: ["low", "high"] };
    const consent = { type: "boolean" };
    manifest(
      { "group.level": {}, "group.consent": {}, host: {}, consent: {}, level: {} },
      {
        ...objectSchema({
          group: { ...objectSchema({ level, consent }), required: ["level", "consent"] },
          host: { type: "string" },
          consent,
          level,
        }),
        dependentRequired: { host: ["level"] },
        anyOf: [{ required: ["consent"] }, { properties: { level: { const: "low" } } }],
      },
    );
    const prompts = prompter({
      confirm: vi.fn(async ({ initialValue = true }) => initialValue),
      note: vi.fn(async () => {}),
    });
    vi.mocked(prompts.select).mockImplementation(
      async ({ message, options, initialValue }) =>
        initialValue ?? options.at(message === "level" ? -1 : 0)!.value,
    );
    const result = await configurePluginConfig({ config: pluginConfig(), prompter: prompts });
    expect(result.plugins?.entries?.fixture?.config).toEqual({
      host: "configured",
      consent: false,
      level: "high",
    });
    const questions = vi
      .mocked(prompts.select)
      .mock.calls.slice(1)
      .map(([question]) => question);
    const labels = ({ options }: (typeof questions)[number]) =>
      options.map((option) => option.label);
    expect(questions.map((question) => [question.message, ...labels(question)])).toEqual([
      ["group.level", "Use default", '"low"', '"high"'],
      ["group.consent", "Use default", "Yes", "No"],
      ["consent", "Use default", "Yes", "No"],
      ["level", "Use default", '"low"', '"high"'],
      ["level", '"low"', '"high"'],
    ]);
    expect(prompts.confirm).toHaveBeenCalledExactlyOnceWith({
      message: "consent",
      initialValue: false,
    });
    expect(prompts.note).toHaveBeenCalledTimes(2);
    const { options, searchable } = questions[1]!;
    const found = (key: string) =>
      options.filter(({ label, value }) => `${label} ${String(value)}`.toLowerCase().includes(key));
    expect(searchable).toBe(true);
    expect([found("y"), found("n")]).toMatchObject([[{ label: "Yes" }], [{ label: "No" }]]);
  });

  it("asks only for the needed setting beside a cleared list text and environment references", async () => {
    const reference = "${FIXTURE_URL}";
    manifest(
      { "names[0]": {}, url: {}, literal: {}, tags: {}, flag: {}, level: {} },
      {
        ...objectSchema({
          names: { type: "array", items: { type: ["string", "null"] } },
          url: { type: "string", pattern: "^https://" },
          literal: { type: "string", pattern: "^\\$" },
          tags: { type: "array", items: { pattern: "^(\\$|extra)" } },
          flag: { type: "boolean" },
          level: { enum: ["low"] },
        }),
        not: { not: { required: ["level"] } },
      },
    );
    const answers = new Map([
      ["names[0]", ""],
      ["url", reference],
      ["tags", `${reference}, extra`],
    ]);
    const prompts = prompter({
      text: async ({ message, initialValue }) =>
        answers.get(message.split(" ")[0]!) ?? initialValue!,
    });
    vi.mocked(prompts.select).mockImplementation(
      async ({ options, initialValue }) => initialValue ?? options[0]!.value,
    );
    const config = {
      ...pluginConfig({ names: ["x"], literal: reference, tags: [reference] }),
      env: { vars: { FIXTURE_URL: "https://viewer.example.com" } },
    };
    const result = await configurePluginConfig({ config, prompter: prompts });
    expect(result.plugins?.entries?.fixture?.config).toEqual({
      names: [undefined],
      url: reference,
      literal: reference,
      tags: [reference, "extra"],
      level: "low",
    });
    expect(process.env.FIXTURE_URL).toBeUndefined();
  });

  it("asks for the setting that the plugin names and keeps the other answers", async () => {
    const choices = [
      { flag: true, size: 1 },
      { flag: false, size: 1 },
    ];
    manifest(
      { host: {}, extra: {}, group: {}, "group.flag": {} },
      {
        ...objectSchema({
          host: { type: "string" },
          extra: { type: "boolean" },
          group: {
            enum: choices,
            properties: { flag: { type: "boolean" } },
          },
        }),
        not: { required: ["host", "extra"] },
      },
    );
    const prompts = prompter();
    vi.mocked(prompts.select).mockImplementation(
      async ({ message, options, initialValue }) =>
        options.find(({ label }) => message === "group.flag" && label === "No")?.value ??
        initialValue ??
        options[0]!.value,
    );
    const result = await configurePluginConfig({ config: pluginConfig(), prompter: prompts });
    expect(result.plugins?.entries?.fixture?.config).toEqual({
      host: "configured",
      group: { flag: false, size: 1 },
    });
    expect(choices[0]).toEqual({ flag: true, size: 1 });
  });

  it("keeps skipped settings unset beside an environment reference", async ({ onTestFinished }) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("FIXTURE_URL", "https://viewer.example.com");
    manifest(
      { url: {}, flag: {} },
      objectSchema({
        url: { type: "string", pattern: "^https://" },
        flag: { type: "boolean", default: true },
      }),
    );
    const prompts = prompter({ text: async () => "${FIXTURE_URL}" });
    vi.mocked(prompts.select).mockImplementation(async ({ initialValue }) => initialValue!);
    const result = await configure(pluginConfig(), prompts);
    expect(result.plugins?.entries?.fixture?.config).toEqual({ url: "${FIXTURE_URL}" });
  });

  it("returns only the answers when the plugin refuses them", async () => {
    manifest(
      { host: {}, extra: {}, flag: {} },
      {
        ...objectSchema({
          host: { type: "string" },
          extra: { type: "string" },
          flag: { type: "boolean", default: true },
        }),
        not: { required: ["host", "extra"] },
      },
    );
    const prompts = prompter();
    vi.mocked(prompts.select).mockImplementation(async ({ initialValue }) => initialValue!);
    const result = await configure(pluginConfig({ extra: "saved" }), prompts);
    expect(result.plugins?.entries?.fixture?.config).toEqual({
      extra: "saved",
      host: "configured",
    });
  });

  it("asks again for an earlier array item when only a later one is answered", async () => {
    const list = { type: "array", items: { properties: { enabled: { type: "boolean" } } } };
    manifest(
      { "accounts[0].enabled": {}, "accounts[1].enabled": {}, "others[1].enabled": {} },
      objectSchema({ accounts: list, others: list }),
    );
    const prompts = prompter({ confirm: vi.fn(async () => false) });
    vi.mocked(prompts.select).mockImplementation(async ({ message, options, initialValue }) =>
      message === "accounts[1].enabled"
        ? options.find(({ label }) => label === "Yes")!.value
        : initialValue!,
    );
    const result = await configure(pluginConfig(), prompts);
    expect(result.plugins?.entries?.fixture?.config).toStrictEqual({
      accounts: [{ enabled: false }, { enabled: true }],
    });
    expect(prompts.confirm).toHaveBeenCalledExactlyOnceWith({
      message: "accounts[0].enabled",
      initialValue: false,
    });
  });

  it("asks again for a skipped list entry that accepts only Yes", async () => {
    manifest(
      { "accounts[0].enabled": {}, "accounts[1].enabled": {} },
      objectSchema({
        accounts: {
          type: "array",
          items: objectSchema({ enabled: { type: "boolean", const: true } }),
        },
      }),
    );
    const prompts = prompter({ confirm: async () => true });
    vi.mocked(prompts.select).mockImplementation(async ({ message, options, initialValue }) =>
      message === "accounts[1].enabled"
        ? options.find(({ label }) => label === "Yes")!.value
        : initialValue!,
    );
    const result = await configure(pluginConfig(), prompts);
    expect(result.plugins?.entries?.fixture?.config).toStrictEqual({
      accounts: [{ enabled: true }, { enabled: true }],
    });
  });

  it("shows and keeps a saved null choice", async () => {
    manifest({ mode: {} }, objectSchema({ mode: { enum: [null, "auto"] } }));
    const prompts = prompter();
    vi.mocked(prompts.select).mockImplementation(
      async ({ options, initialValue }) => initialValue ?? options[0]!.value,
    );
    const config = pluginConfig({ mode: null });
    expect(await configurePluginConfig({ config, prompter: prompts })).toEqual(config);
    expect(vi.mocked(prompts.select).mock.lastCall?.[0].options[0]?.label).toBe(
      "Keep current (null)",
    );
  });

  it("leaves settings unset when the schema does not need them", async () => {
    manifest(
      {
        mode: {},
        reads: {},
        onByDefault: {},
        "server.level": {},
        "server.consent": {},
      },
      {
        ...objectSchema({
          mode: { enum: ["isolated", "bridge"] },
          reads: { type: "boolean" },
          onByDefault: { type: "boolean", default: true },
          server: {
            ...objectSchema({ level: { enum: ["low"] }, consent: { type: "boolean" } }),
            required: ["level", "consent"],
          },
        }),
        required: ["onByDefault"],
        allOf: [{ not: { required: ["mode"], properties: { mode: { const: "unsafe" } } } }],
      },
    );
    const prompts = prompter();
    vi.mocked(prompts.select).mockImplementation(
      async ({ options, initialValue }) =>
        options.find(({ label }) => label === '"bridge"')?.value ?? initialValue!,
    );
    const result = await configure(pluginConfig(), prompts);
    expect(result.plugins?.entries?.fixture?.config).toEqual({ mode: "bridge" });
  });

  it.each([
    ["existing array", { accounts: [{}] }, undefined, configuredAccount],
    [
      "schema array",
      undefined,
      objectSchema({ accounts: { type: "array", items: tokenSchema } }),
      configuredAccount,
    ],
    [
      "numeric record",
      undefined,
      objectSchema({ accounts: objectSchema({ "0": tokenSchema }) }),
      { accounts: { "0": { token: "configured" } } },
    ],
    ["bracket index", undefined, undefined, configuredAccount],
  ] as const)("writes a nested token in %s", async (kind, existing, schema, expected) => {
    const field = kind === "bracket index" ? "accounts[0].token" : "accounts.0.token";
    manifest({ [field]: { label: "Token" } }, schema);
    const result = await configure(pluginConfig(existing));
    expect(result.plugins?.entries?.fixture?.config).toEqual(expected);
  });

  it("rejects prototype-polluting paths without mutating config", async () => {
    const pollutionProbe = "openclawPluginPollutionProbe";
    manifest({ [`safe.__proto__.${pollutionProbe}`]: { label: "Unsafe field" } });
    const config = pluginConfig();
    await expect(configure(config)).rejects.toThrow(/Invalid path segment/);
    expect(config.plugins?.entries?.fixture?.config).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, pollutionProbe)).toBe(false);
  });

  it("coerces only JSON-compatible numeric inputs", async () => {
    manifest(
      {
        decimal: { label: "Decimal" },
        scientific: { label: "Scientific" },
        retries: { label: "Retries" },
        hexadecimal: { label: "Hexadecimal" },
      },
      objectSchema({
        decimal: { type: "number" },
        scientific: { type: "number" },
        retries: { type: "integer" },
        hexadecimal: { type: "number" },
      }),
    );
    let result: OpenClawConfig | undefined;
    const session = new WizardSession(async (prompts) => {
      result = await configure(pluginConfig(), prompts);
    });
    try {
      const selection = (await session.next()).step!;
      await session.answer(selection.id, ["fixture"]);
      const note = (await session.next()).step!;
      await session.answer(note.id, null);
      for (const [invalid, corrected, error] of [
        ["not-a-number", "1.5", "Enter a valid JSON number."],
        ["1e999", "1e2", "Enter a valid JSON number."],
        ["1.5", "3", "Enter a JSON integer."],
        ["0x10", "16", "Enter a valid JSON number."],
      ]) {
        const step = (await session.next()).step!;
        await expect(session.answer(step.id, invalid)).resolves.toBe(error);
        expect((await session.next()).step?.id).toBe(step.id);
        await session.answer(step.id, corrected);
      }
      await session.whenSettled();
      expect(result?.plugins?.entries?.fixture?.config).toEqual({
        decimal: 1.5,
        scientific: 100,
        retries: 3,
        hexadecimal: 16,
      });
    } finally {
      session.cancel();
      await session.whenSettled();
    }
  });
});

const ensureOnboardingPluginInstalled = vi.hoisted(() =>
  vi.fn(async ({ cfg }: { cfg: Record<string, unknown> }) => ({
    cfg,
    installed: true,
    status: "installed",
  })),
);
vi.mock("../commands/onboarding-plugin-install.js", () => ({ ensureOnboardingPluginInstalled }));
import { setupOfficialPluginInstalls } from "./setup.official-plugins.js";

it("offers only unconfigured generic plugins and installs the selected plugin", async () => {
  const installPrompter = createWizardPrompter({
    multiselect: async <T>(params: WizardMultiSelectParams<T>): Promise<T[]> => {
      const ids = params.options.map(({ value }) => value);
      for (const excluded of ["acpx", "diagnostics-otel", "brave", "codex", "discord"]) {
        expect(ids).not.toContain(excluded);
      }
      return params.options
        .filter(({ value }) => value === "__skip__" || value === "diagnostics-prometheus")
        .map(({ value }) => value);
    },
  });
  const config = {
    plugins: {
      entries: { acpx: { enabled: true } },
      installs: {
        "diagnostics-otel": { source: "npm" as const, spec: "@openclaw/diagnostics-otel" },
      },
    },
  };
  const runtime = createNonExitingRuntime();
  await setupOfficialPluginInstalls({
    config,
    prompter: installPrompter,
    runtime,
    workspaceDir: "/tmp/workspace",
  });
  expect(ensureOnboardingPluginInstalled).toHaveBeenCalledExactlyOnceWith({
    cfg: config,
    prompter: installPrompter,
    runtime,
    workspaceDir: "/tmp/workspace",
    promptInstall: false,
    entry: expect.objectContaining({
      pluginId: "diagnostics-prometheus",
      trustedSourceLinkedOfficialInstall: true,
      install: expect.objectContaining({ npmSpec: "@openclaw/diagnostics-prometheus" }),
    }),
  });
});
