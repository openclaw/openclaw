import { afterEach, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import { createConfigReadError, createInvalidConfigError } from "../config/io.invalid-config.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { GatewayCredentialsRequiredError, GatewayTransportError } from "../gateway/call.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-record.js";
import {
  captureSecretRedactionRegistrySnapshot,
  registerSecretValueForRedaction,
} from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { UpdateSchemaRefusalError } from "../state/openclaw-update-schema-refusal.js";
import { createCommandSecretError } from "./command-secret-failure.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import {
  formatCliFailureLines,
  formatCliJsonFailure,
  formatCliOperatorError,
  toPluginCommandFailure,
} from "./failure-output.js";

function failure(error: unknown, argv?: string[], debug = false) {
  return formatCliFailureLines({
    title: "The CLI command failed.",
    error,
    argv: argv ? ["node", "openclaw", ...argv] : undefined,
    env: debug ? { OPENCLAW_DEBUG: "1" } : {},
  });
}

it.each(["setup", "onboard"])(
  "names a blocked PostgreSQL reader during %s without disclosing unrelated failures",
  (command) => {
    const blocked = new Error(
      "PostgreSQL reader blocked: unreachable. Check database.postgres.readConnection and replication.",
    );
    const lines = failure(new Error("Setup failed", { cause: blocked }), [command]);
    expect(lines.join("\n")).toContain("PostgreSQL reader blocked: unreachable");
    expect(lines.join("\n")).toContain("database.postgres.readConnection");
    expect(
      failure(new Error("Cannot open PostgreSQL connection: writer failure"), [command]).join("\n"),
    ).not.toContain("readConnection");
    expect(
      failure(new Error("PostgreSQL reader blocked: invalid detail"), [command]).join("\n"),
    ).not.toContain("invalid detail");
  },
);

it("explains a failed writer on status --deep without exposing the connection detail", () => {
  const lines = failure(
    new Error(
      "Cannot open PostgreSQL connection: internal network detail; verify database.postgres.connection and server availability.",
    ),
    ["status", "--deep"],
  );
  expect(lines.join("\n")).toContain("database.postgres.connection");
  expect(lines.join("\n")).not.toContain("internal network detail");
  expect(lines.join("\n")).not.toContain("readConnection");
});

const initialConfig = runtimeConfigPublication.current;
afterEach(() => {
  vi.unstubAllEnvs();
  resetSecretRedactionRegistryForTest();
  runtimeConfigPublication.current = initialConfig;
});
it.each([
  [Object.assign(new Error("already reported"), { name: "ExitError" }), false, "0"],
  [new Error("action failed"), false, "1"],
  [Object.assign(new Error("invalid limit"), { code: "commander.invalidArgument" }), true, "1"],
])(
  "preserves plugin failure identity except Commander-coded failures: %s",
  (error, wrapped, debug) => {
    vi.stubEnv("OPENCLAW_DEBUG", debug);
    const result = toPluginCommandFailure(error);
    if (wrapped) {
      expect(result).toBeInstanceOf(ExpectedCliError);
    } else {
      expect(result).toBe(error);
    }
  },
);

it.each<{
  requestDispatched: boolean;
  kind: "closed" | "timeout";
  socketCode?: string;
  url: string;
  urlSource: string;
  startHint: boolean;
}>([
  {
    requestDispatched: false,
    kind: "closed",
    socketCode: "ECONNREFUSED",
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    startHint: true,
  },
  {
    requestDispatched: true,
    kind: "closed",
    socketCode: "ECONNREFUSED",
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    startHint: false,
  },
  {
    requestDispatched: false,
    kind: "closed",
    socketCode: "ECONNREFUSED",
    url: "ws://gateway.example.com:18789",
    urlSource: "config gateway.remote.url",
    startHint: false,
  },
  {
    requestDispatched: false,
    kind: "timeout",
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    startHint: false,
  },
  {
    requestDispatched: false,
    kind: "closed",
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    startHint: false,
  },
  {
    requestDispatched: false,
    kind: "closed",
    socketCode: "ECONNREFUSED",
    url: "ws://127.0.0.1:18789",
    urlSource: "config gateway.remote.url",
    startHint: false,
  },
  {
    requestDispatched: false,
    kind: "closed",
    socketCode: "ECONNRESET",
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    startHint: false,
  },
])(
  "keeps connection diagnostics out of normal output (sent=$requestDispatched kind=$kind socket=$socketCode url=$url source=$urlSource)",
  ({ requestDispatched, kind, socketCode, url, urlSource, startHint }) => {
    const diagnostic = "gateway closed (1006): PRIVATE_CANARY\nConfig: /state/openclaw.json";
    const error = new GatewayTransportError({
      kind,
      message: diagnostic,
      requestDispatched,
      ...(socketCode ? { socketCode } : {}),
      matchesLocalGatewayConfig: urlSource === "local loopback",
      connectionDetails: { url, urlSource, message: diagnostic },
    });
    const output = failure(error, ["agent"]).join("\n");
    expect(output).toContain("openclaw gateway status");
    expect(output).not.toMatch(/PRIVATE_CANARY|\/state\//u);
    expect(output.includes("may have completed")).toBe(requestDispatched);
    expect(output.includes("openclaw gateway run")).toBe(startHint);
    expect(output.includes("openclaw gateway start")).toBe(startHint);
    expect(formatCliJsonFailure(error, { env: {} }).error.message).toBe(diagnostic);
    const debug = failure(error, ["agent"], true).join("\n");
    expect(debug).toContain(diagnostic);
    expect(debug.includes("openclaw gateway run")).toBe(startHint);
    if (startHint) {
      expect(failure(error, ["gateway", "call", "health"], true).join("\n")).toBe(diagnostic);
      expect(failure(error, ["gateway", "call", "health"]).join("\n")).not.toContain("Start it");
      const profiled = formatCliFailureLines({
        title: "The CLI command failed.",
        error,
        argv: ["node", "openclaw", "--profile", "work", "gateway", "health"],
        env: { OPENCLAW_PROFILE: "work" },
      }).join("\n");
      expect(profiled).toContain("openclaw --profile work gateway run");
    }
  },
);

it("preserves the typed schema refusal when a runner migration fails before Doctor starts", () => {
  const databases = [
    {
      kind: "state" as const,
      path: "/state/openclaw.sqlite",
      foundVersion: 15,
      supportedVersion: 16,
    },
  ];
  const error = new UpdateSchemaRefusalError(databases, "2026.9.2", {
    targetVersion: "2026.9.4",
    cause: new Error("content migration failed"),
  });
  const output = failure(error, ["update", "--json"]).join("\n");
  expect(output).toContain("[openclaw] OpenClaw needs a manual recovery step.");
  expect(output).toContain("Let the updater restore the previous package and exit");
  expect(output).toContain("openclaw doctor --fix");
  expect(formatCliJsonFailure(error, { env: {} })).toMatchObject({
    ok: false,
    error: {
      type: "cli_error",
      code: "update-schema-bump-unfenced",
      updaterVersion: "2026.9.2",
      message: expect.stringContaining("Deferral failed: content migration failed"),
      databases,
      commands: expect.arrayContaining(["openclaw gateway stop", "openclaw doctor --fix"]),
    },
  });
});

it("shows provider-authored recovery copy while retaining diagnostics for debug", () => {
  const copy = "Run the provider's recovery command. api_key=sk-fixture1234567890abcdefghijklmnop";
  const error = new FailoverError("404 PRIVATE_PROVIDER_BODY", {
    reason: "model_not_found",
    userMessage: copy,
    providerAuthoredUserMessage: true,
  });
  const message = formatCliOperatorError(error, { argv: [], env: {} });
  expect(message).toContain("Run the provider's recovery command.");
  expect(message).not.toMatch(/PRIVATE_PROVIDER_BODY|sk-fixture/);
  expect(formatCliJsonFailure(error, { argv: [], env: {} }).error.message).toBe(message);
  expect(formatCliOperatorError(error, { argv: [], env: { OPENCLAW_DEBUG: "1" } })).toBe(
    "404 PRIVATE_PROVIDER_BODY",
  );
  expect(error.message).toBe("404 PRIVATE_PROVIDER_BODY");
});

it.each([
  new FailoverError("original failure", { reason: "unknown", userMessage: "unmarked copy" }),
  Object.assign(new Error("original failure"), {
    userMessage: "untyped copy",
    providerAuthoredUserMessage: true,
  }),
])("keeps other failures on the existing CLI path: %s", (error) => {
  expect(formatCliOperatorError(error, { argv: [], env: {} })).toBe("original failure");
});

it.each([
  ["cli-literal-credential", "***"],
  ["1", "1"],
  ["abcde", "abcde"],
  ["abcdef", "***"],
])("keeps short bare CLI values intact for %s", (literal, displayed) => {
  const token = "sk-abcdefghijklmnopqrstuv";
  const credential = "cli-prefixed-credential";
  runtimeConfigPublication.current = {
    config: {
      tools: { media: { image: { request: { headers: { "X-Proxy-Auth": `Key ${literal}` } } } } },
    },
    revision: {},
  };
  registerSecretValueForRedaction(`Key ${credential}`);
  registerSecretValueForRedaction("soft 1");
  const error = Object.assign(
    new Error(
      `HTTP 401: ${credential} ${literal}; used 1; header=Key ${literal}\nAuthorization: Bearer ${token}`,
    ),
    { code: credential },
  );
  const payload = formatCliJsonFailure(error);
  expect(payload).toEqual({
    ok: false,
    error: {
      type: "cli_error",
      message: expect.stringContaining("Authorization: Bearer"),
    },
  });
  expect(payload.error.message).not.toContain(token);
  expect(payload.error.message).not.toContain(credential);
  expect(payload.error.message).toContain(`HTTP 401: *** ${displayed}; used 1; header=***`);
  expect(formatCliOperatorError(error)).toBe(payload.error.message);
  expect(error.message).toContain(credential);
  expect(error.code).toBe(credential);
  expect(captureSecretRedactionRegistrySnapshot().values).not.toContain(credential);
});
it("keeps nested causes behind the debug gate", () => {
  const error = new Error("Promotion is not available.", {
    cause: new Error("ClawHub /api/v1/promotions/nope failed (404)"),
  });

  expect(formatCliJsonFailure(error, { env: {} }).error.message).toBe(
    "Promotion is not available.",
  );
  expect(formatCliJsonFailure(error, { env: { OPENCLAW_DEBUG: "1" } }).error.message).toBe(
    "Promotion is not available. | ClawHub /api/v1/promotions/nope failed (404)",
  );
});

it.each(["gateway", "gateway run", "gateway start", "daemon start", "node run"])(
  "prints the redacted service startup reason without debug: %s",
  (args) => {
    const token = "sk-abcdefghijklmnopqrstuv";
    const output = failure(
      new Error(`Gateway startup failed. Authorization: Bearer ${token}`, {
        cause: new Error("private nested diagnostic"),
      }),
      args.split(" "),
    ).join("\n");
    expect(output).toContain("[openclaw] Reason: Gateway startup failed.");
    expect(output).not.toMatch(/sk-abcdefghijklmnopqrstuv|private nested diagnostic|Stack:/u);
  },
);

it.each(["Error", "GatewayClientRequestError"])("shows Gateway refusal reasons: %s", (name) => {
  const error = Object.assign(new Error("internal detail"), { name });
  expect(failure(error, ["gateway", "status"])).toEqual([
    "[openclaw] The CLI command failed.",
    ...(name === "GatewayClientRequestError" ? ["[openclaw] Reason: internal detail"] : []),
    "[openclaw] For help, run `openclaw doctor`.",
  ]);
});

it("keeps an agents add owner refusal on one terminal line and preserves its JSON message", () => {
  const message = 'Invalid --workspace: "file\nname"';
  const error = Object.assign(new Error(message), {
    name: "LocalStateOwnerError",
    code: "OWNER_REFUSED",
  });
  expect(failure(error, ["agents", "add"])).toEqual(['Invalid --workspace: "file\\nname"']);
  expect(formatCliJsonFailure(error).error.message).toBe(message);
});

it("emits expected guidance only when not already written even with debug output", () => {
  const options = {
    message: "bad input",
    humanOutput: "\u001B[31mfirst\u001B[39m\nsecond\n",
    machineOutput: "first\nsecond\n",
  };
  const pending = new ExpectedCliError(options);
  const written = new ExpectedCliError({
    ...options,
    humanOutputWritten: true,
  });

  expect(failure(pending, undefined, true)).toEqual(["\u001B[31mfirst\u001B[39m", "second"]);
  expect(failure(written, undefined, true)).toEqual([]);
});

it.each([
  [
    new StateDatabaseAdmissionPendingError("/fixture/state.sqlite", "waiting for a schema lock"),
    "waiting for a schema lock",
    false,
  ],
  [
    new StateDatabaseOfflineMaintenanceError(
      "/tmp/openclaw.sqlite",
      "offline maintenance; retry when it finishes.",
    ),
    "offline maintenance; retry when it finishes.",
    false,
  ],
  [
    new StateDatabaseMaintenanceScopeError("/fixture/state.sqlite"),
    "Internal state ownership error at /fixture/state.sqlite: this process holds maintenance ownership without an active schema lease or maintenance scope. Retry the command",
    false,
  ],
  [
    Object.assign(
      createInvalidConfigError("/custom/openclaw.json", "- gateway.port: Expected a number"),
      { diagnosticEmitted: false },
    ),
    "Invalid config at /custom/openclaw.json:\n- gateway.port: Expected a number",
    true,
  ],
  [createConfigReadError({ path: "/c", issues: [] }), "Config could not be read at /c", false],
])("keeps actionable refusal details without leaking diagnostics: %s", (error, reason, doctor) => {
  Object.assign(error, {
    message: `${error.message} Authorization: Bearer sk-abcdefghijklmnopqrstuv`,
    cause: new Error("private nested diagnostic"),
  });
  const lines = failure(error, []);
  const output = lines.join("\n");
  expect(lines[0]).toBe("[openclaw] The CLI command failed.");
  expect(lines[1]).toContain(reason);
  expect(lines).toHaveLength(doctor ? 3 : 2);
  expect(output.includes("openclaw doctor")).toBe(doctor);
  expect(output).not.toMatch(/sk-abcdefghijklmnopqrstuv|private nested diagnostic|Stack:/u);
});

it("routes missing gateway credentials through the expected-condition predicate without crash framing", () => {
  const error = new GatewayCredentialsRequiredError({
    method: "device.pair.list",
    configPath: "/tmp/openclaw.json",
  });

  const lines = failure(error, undefined, true);

  expect(lines).toEqual(error.message.split("\n"));
  const output = lines.join("\n");
  expect(output).not.toMatch(
    /\[openclaw\] (?:The CLI command failed\.|Reason:)|OPENCLAW_DEBUG|Stack:|openclaw doctor/u,
  );
});

it.each([false, true])(
  "gates root stack details across the child terminator (child=%s)",
  (child) => {
    const error = child
      ? new Error("boom")
      : new Error("boom", { cause: new Error("transport detail") });
    const lines = failure(error, ["proxy", "run", ...(child ? ["--", "child"] : []), "--verbose"]);
    if (child) {
      expect(lines).not.toContain("[openclaw] Stack:");
      expect(lines).toContain("[openclaw] For help, run `openclaw doctor`.");
    } else {
      expect(lines).toContain("[openclaw] Reason: boom | transport detail");
      expect(lines).toContain("[openclaw] Stack:");
      expect(lines).toContain("[openclaw] Error: boom");
    }
  },
);

it.each([
  {
    gateway: undefined,
    reason:
      "Couldn't resolve models.providers.openrouter.apiKey. Make the environment variable, file, or other secret source available where you run this command, then try again.",
  },
  {
    gateway: "unsupported",
    reason:
      "Couldn't resolve models.providers.openrouter.apiKey, and the running Gateway doesn't support resolving secrets for this command. Update the Gateway or make the environment variable, file, or other secret source available where you run this command, then try again.",
  },
  {
    gateway: "failed",
    reason:
      "Couldn't resolve models.providers.openrouter.apiKey, and the request to the Gateway failed. Check the Gateway connection or make the environment variable, file, or other secret source available where you run this command, then try again.",
  },
] as const)(
  "names the unresolved secret and its recovery with Gateway state $gateway",
  ({ gateway, reason }) => {
    const message = "models status: failed (transport detail)";
    const error = createCommandSecretError(message, {
      paths: ["models.providers.openrouter.apiKey"],
      gateway,
      cause: new Error("transport cause"),
    });
    expect(failure(error, ["models", "status"])).toEqual([
      "[openclaw] The CLI command failed.",
      `[openclaw] Reason: ${reason}`,
      "[openclaw] For help, run `openclaw doctor`.",
    ]);
    expect(formatCliJsonFailure(error).error.message).toBe(message);
    expect(failure(error, ["models", "status"], true).join("\n")).toContain("transport cause");
  },
);
