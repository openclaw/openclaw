import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeAll, describe, expect, it } from "vitest";
import { forceFullGc } from "../test-utils/retention.js";
import {
  buildConfigSchemaCore,
  isConfigSchemaPureRecordPath,
  isConfigSchemaStructuredValueMismatch,
  lookupConfigSchema,
  type PluginUiMetadata,
} from "./schema.js";
import { asSchemaObject } from "./schema.shared.js";
import { validateConfigObjectRaw } from "./validation.js";
import { ToolsSchema } from "./zod-schema.agent-runtime.js";
import { OpenClawSchema } from "./zod-schema.js";

const objectSchema = (properties: Record<string, unknown>) => ({ type: "object", properties });
const pluginSchema = (plugin: PluginUiMetadata) => buildConfigSchemaCore({ plugins: [plugin] });
const mcpConfig = (server: Record<string, unknown>) => ({ mcp: { servers: { docs: server } } });
const mcpUrl = "https://mcp.example.com/mcp";
const reviewerTools = (reviewer: Record<string, unknown>) => ({ exec: { reviewer } });
const accepts = (config: unknown) => OpenClawSchema.safeParse(config).success;
const acceptsTools = (tools: unknown) => ToolsSchema.safeParse(tools).success;
const tupleSchema = {
  schema: objectSchema({
    pair: { type: "array", items: [{ type: "string" }, { type: "number" }] },
  }),
  uiHints: {},
  version: "test",
  generatedAt: "test",
} as unknown as Parameters<typeof lookupConfigSchema>[0];

describe("config schema", () => {
  it("rebases local $ref pointers of embedded plugin and channel schemas", () => {
    const withDefs = {
      type: "object",
      properties: {
        account: { $ref: "#/$defs/account" },
        self: { type: "array", items: { $ref: "#" } },
        fallback: { type: "string", default: "#/$defs/not-a-ref" },
        inner: {
          $id: "https://example.test/inner",
          properties: { token: { $ref: "#/$defs/token" } },
          $defs: { token: { type: "string" } },
        },
      },
      $defs: {
        account: { type: "object", properties: { token: { $ref: "#/$defs/token" } } },
        token: { type: "string" },
      },
    };
    const { schema } = buildConfigSchemaCore({
      plugins: [{ id: "mail/box", configSchema: withDefs }],
      channels: [{ id: "chat", configSchema: withDefs }],
    });
    const resolve = (ref: string) =>
      ref
        .slice(2)
        .split("/")
        .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce<unknown>(
          (node, key) => (node as Record<string, unknown> | undefined)?.[key],
          schema,
        );
    const refs: string[] = [];
    JSON.stringify(schema, (key, value: unknown) => {
      if (key === "$ref" && typeof value === "string" && value.startsWith("#")) {
        refs.push(value);
      }
      return value;
    });
    const config = resolve(
      "#/properties/plugins/properties/entries/properties/mail~1box/properties/config",
    );
    const channel = resolve("#/properties/channels/properties/chat");

    for (const embedded of [config, channel] as Array<Record<string, any>>) {
      expect(resolve(embedded.properties.self.items.$ref)).toBe(embedded);
      expect(embedded.properties.fallback.default).toBe("#/$defs/not-a-ref");
      expect(embedded.properties.inner.properties.token.$ref).toBe("#/$defs/token");
    }
    const rebased = refs.filter((ref) => ref !== "#/$defs/token");
    expect(rebased).toHaveLength(6);
    for (const ref of rebased) {
      expect(resolve(ref), ref).toBeDefined();
    }
  });

  it("requires concrete Gateway policy identities and accepts an explicitly empty ceiling", () => {
    expect(acceptsTools({ gatewayPolicy: { allow: [] } })).toBe(true);
    expect(
      acceptsTools({
        gatewayPolicy: {
          allow: ["sessions"],
          actions: { sessions: ["list"] },
          automations: { scope: "caller", allowCommandJobs: false },
        },
      }),
    ).toBe(true);
    for (const gatewayPolicy of [
      {},
      { allow: ["*"] },
      { allow: ["group:plugins"] },
      { allow: ["sessions"], actions: { sessions: ["*"] } },
      { allow: [], automations: { scope: "admin" } },
      { allow: [], automations: { allowCommandJobs: "false" } },
      { allow: [], automations: { unknown: true } },
    ]) {
      expect(acceptsTools({ gatewayPolicy })).toBe(false);
    }
  });

  let baseSchema: ReturnType<typeof buildConfigSchemaCore>;
  beforeAll(() => {
    baseSchema = buildConfigSchemaCore();
  });

  it("accepts node-host MCP servers with the shared MCP server schema", () => {
    const result = OpenClawSchema.safeParse({
      nodeHost: mcpConfig({
        command: "node",
        args: ["server.mjs"],
        toolFilter: { include: ["read_*"] },
      }),
    });
    expect(result.success).toBe(true);
    const invalid = OpenClawSchema.safeParse({
      nodeHost: { mcp: { servers: { broken: { transport: "stdio" } } } },
    });
    expect(invalid.error?.issues[0]?.message).toBe(
      '"stdio" transport requires a non-empty command',
    );
  });

  it("rejects the reserved __proto__ MCP server name without tightening other names", () => {
    for (const raw of [
      '{"mcp":{"servers":{"__proto__":{"command":"server"}}}}',
      '{"nodeHost":{"mcp":{"servers":{"__proto__":{"command":"server"}}}}}',
    ]) {
      const result = OpenClawSchema.safeParse(JSON.parse(raw));
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({
          message: 'MCP server name "__proto__" is reserved; rename the server',
        }),
      );
    }

    for (const serverName of ["docs", "_internal"]) {
      expect(
        accepts({
          mcp: { servers: { [serverName]: { command: "server" } } },
          nodeHost: { mcp: { servers: { [serverName]: { command: "server" } } } },
        }),
      ).toBe(true);
    }
  });

  it("rejects reserved MCP server names from the pre-normalization config", () => {
    const sourceRaw = JSON.parse('{"mcp":{"servers":{"__proto__":{"command":"server"}}}}');
    const result = validateConfigObjectRaw({ mcp: { servers: {} } }, { sourceRaw });

    expect(result).toEqual({
      ok: false,
      issues: [
        expect.objectContaining({
          path: "mcp.servers.__proto__",
          message: 'MCP server name "__proto__" is reserved; rename the server',
        }),
      ],
    });

    const directResult = validateConfigObjectRaw(sourceRaw);
    expect(directResult.ok).toBe(false);
    if (!directResult.ok) {
      expect(
        directResult.issues.filter((issue) => issue.path === "mcp.servers.__proto__"),
      ).toHaveLength(1);
    }
  });

  it("rejects empty Codex MCP agent scopes", () => {
    for (const agents of [[], ["  "], ["!!!"]]) {
      expect(() =>
        OpenClawSchema.parse(
          mcpConfig({
            url: mcpUrl,
            transport: "streamable-http",
            codex: { agents },
          }),
        ),
      ).toThrow();
    }
  });

  it("validates MCP OAuth client metadata URLs against the SDK contract", () => {
    const configWithMetadataUrl = (clientMetadataUrl: string) =>
      mcpConfig({
        url: mcpUrl,
        transport: "streamable-http",
        auth: "oauth",
        oauth: { clientMetadataUrl },
      });
    expect(() =>
      OpenClawSchema.parse(configWithMetadataUrl("https://client.example.com/openclaw-mcp.json")),
    ).not.toThrow();
    for (const clientMetadataUrl of [
      "http://client.example.com/openclaw-mcp.json",
      "https://client.example.com/",
      "not a url",
      "https://[invalid]/openclaw-mcp.json",
      "",
    ]) {
      expect(validateConfigObjectRaw(configWithMetadataUrl(clientMetadataUrl))).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: "mcp.servers.docs.oauth.clientMetadataUrl",
            message: "Expected https:// URL with a non-root pathname",
          }),
        ]),
      });
    }
  });

  it("validates MCP OAuth credential identity", () => {
    for (const identity of ["shared", "per-requester"] as const) {
      expect(accepts(mcpConfig({ url: mcpUrl, auth: "oauth", oauth: { identity } }))).toBe(true);
    }

    const oauth = { identity: "per-requester" };
    const missingAuth = OpenClawSchema.safeParse(mcpConfig({ url: mcpUrl, oauth }));
    expect(missingAuth.error?.issues).toContainEqual(
      expect.objectContaining({
        message: 'oauth.identity "per-requester" requires auth: "oauth"',
        path: ["mcp", "servers", "docs", "oauth", "identity"],
      }),
    );

    for (const server of [
      { url: mcpUrl, oauth: { ...oauth, authProfileId: "docs:mcp" } },
      { command: "docs-mcp", oauth },
      { url: mcpUrl, command: "docs-mcp", oauth },
      { url: mcpUrl, transport: "stdio", oauth },
    ]) {
      expect(accepts(mcpConfig({ auth: "oauth", ...server }))).toBe(false);
    }
  });

  it("validates MCP OAuth pre-registered clients", () => {
    const client = { clientId: "docs-client", issuer: "https://auth.example.com" };
    const secretRef = { source: "env", provider: "default", id: "DOCS_MCP_CLIENT_SECRET" };
    const server = (oauth: Record<string, unknown>) =>
      mcpConfig({ url: mcpUrl, auth: "oauth", oauth });

    expect(accepts(server(client))).toBe(true);
    expect(accepts(server({ ...client, clientSecret: secretRef }))).toBe(true);
    expect(accepts(mcpConfig({ url: mcpUrl, oauth: client }))).toBe(false);
    for (const oauth of [
      { clientId: client.clientId },
      { issuer: client.issuer },
      { clientSecret: secretRef },
      { ...client, clientSecret: "plaintext" },
      { ...client, identity: "per-requester" },
      { ...client, clientMetadataUrl: "https://client.example/metadata" },
      { ...client, authProfileId: "docs:mcp" },
    ]) {
      expect(accepts(server(oauth)), JSON.stringify(oauth)).toBe(false);
    }

    for (const host of ["localhost", "127.0.0.1:8080", "[::1]:8080"]) {
      expect(accepts(server({ ...client, issuer: `http://${host}` })), host).toBe(true);
    }
    for (const clientSecret of [undefined, secretRef]) {
      for (const issuer of [
        "http://auth.example.com",
        "http://10.0.0.5",
        "http://127.0.0.1.nip.io",
      ]) {
        expect(
          validateConfigObjectRaw(server({ ...client, issuer, clientSecret })),
          issuer,
        ).toMatchObject({
          ok: false,
          issues: [
            {
              path: "mcp.servers.docs.oauth.issuer",
              message: expect.stringContaining("Expected https:// issuer URL"),
            },
          ],
        });
      }
    }
  });

  it("rejects pre-registered MCP OAuth clients where sign-in is unsupported", () => {
    const oauth = { clientId: "docs-client", issuer: "https://auth.example.com" };
    const http = { url: mcpUrl, transport: "streamable-http", auth: "oauth" };
    const clientIssue = () =>
      expect.objectContaining({
        message: expect.stringMatching(
          /shared remote server with an HTTP URL (?:in|to) mcp\.servers/,
        ),
        path: ["mcp", "servers", "docs", "oauth", "clientId"],
      });
    for (const unsupported of [
      { command: "docs-mcp" },
      { command: "docs-mcp", transport: "stdio" },
      { command: "docs-mcp", url: mcpUrl },
      { url: mcpUrl, transport: "stdio" },
      { transport: "streamable-http" },
      {},
    ]) {
      const server = { ...unsupported, auth: "oauth" };
      const result = OpenClawSchema.safeParse(mcpConfig({ ...server, oauth }));
      expect(result.error?.issues ?? [], JSON.stringify(server)).toContainEqual(clientIssue());
    }
    for (const { server, field } of [
      { server: { ...http, oauth }, field: "clientId" },
      { server: { ...http, oauth: { clientId: oauth.clientId } }, field: "clientId" },
      { server: { command: "docs-mcp", oauth: { issuer: oauth.issuer } }, field: "issuer" },
      {
        server: {
          ...http,
          oauth: {
            clientSecret: { source: "env", provider: "default", id: "DOCS_MCP_CLIENT_SECRET" },
          },
        },
        field: "clientSecret",
      },
    ]) {
      const result = OpenClawSchema.safeParse({ nodeHost: mcpConfig(server) });
      expect(result.error?.issues ?? [], JSON.stringify(server)).toContainEqual(
        expect.objectContaining({
          code: "unrecognized_keys",
          keys: expect.arrayContaining([field]),
          path: ["nodeHost", "mcp", "servers", "docs", "oauth"],
        }),
      );
    }

    expect(accepts(mcpConfig({ ...http, oauth }))).toBe(true);
    for (const oauthConfig of [
      { identity: "shared" },
      { authProfileId: "docs:mcp" },
      { scope: "docs.read" },
      { redirectUrl: "http://127.0.0.1:8989/oauth/callback" },
      { clientMetadataUrl: "https://client.example/metadata" },
    ]) {
      const server = { ...http, oauth: oauthConfig };
      expect(accepts(mcpConfig(server))).toBe(true);
      expect(accepts({ nodeHost: mcpConfig(server) })).toBe(true);
    }
    expect(
      accepts({
        nodeHost: mcpConfig({
          command: "docs-mcp",
          auth: "oauth",
          oauth: { scope: "docs.read" },
        }),
      }),
    ).toBe(true);
  });

  it("requires a bare HTTPS Gateway public origin except on loopback", () => {
    for (const publicOrigin of [
      "https://gateway.example.com",
      "https://gateway.example.com:443",
      "http://localhost:80",
      "http://localhost:18789/",
      "http://127.0.0.1:18789",
      "http://[::1]:18789",
    ]) {
      expect(accepts({ gateway: { publicOrigin } })).toBe(true);
    }
    const userinfoOrigin = new URL("https://gateway.example.com");
    userinfoOrigin.username = "operator";
    for (const publicOrigin of [
      "https://gateway.example.com/path",
      "https://gateway.example.com?query=1",
      "https://gateway.example.com/#fragment",
      "http://gateway.example.com",
      userinfoOrigin.href,
      "data:text/html,hello",
    ]) {
      expect(accepts({ gateway: { publicOrigin } })).toBe(false);
    }
  });

  it("rejects stdio transport with whitespace-only command", () => {
    const result = OpenClawSchema.safeParse(mcpConfig({ command: "   ", transport: "stdio" }));
    expect(result.success).toBe(false);
  });

  it("merges plugin ui hints", () => {
    const res = pluginSchema({
      id: "voice-call",
      name: "Voice Call",
      description: "Outbound voice calls",
      configUiHints: {
        provider: { label: "Provider" },
        "twilio.authToken": { label: "Original Token", sensitive: true },
        " .twilio.authToken ": { label: "Auth Token", help: "Twilio credential" },
      },
    });

    expect(res.uiHints["plugins.entries.voice-call"]?.label).toBe("Voice Call");
    expect(res.uiHints["plugins.entries.voice-call.config"]?.label).toBe("Voice Call Config");
    expect(res.uiHints["plugins.entries.voice-call.config.twilio.authToken"]).toMatchObject({
      label: "Auth Token",
      help: "Twilio credential",
      sensitive: true,
    });
  });

  it("keeps core channel settings discoverable with bundled metadata", () => {
    const schema = baseSchema;
    const channels = lookupConfigSchema(schema, "channels");
    expect(channels?.children.map((child) => child.key)).toEqual(
      expect.arrayContaining(["defaults", "modelByChannel", "matrix"]),
    );
    expect(channels?.children.map((child) => child.key)).not.toContain("*");
    expect(lookupConfigSchema(schema, "channels.unknownChannel")).toBeNull();
    expect(lookupConfigSchema(schema, "channels.defaults.groupPolicy")?.schema).toMatchObject({
      enum: ["open", "disabled", "allowlist"],
    });
    expect(
      lookupConfigSchema(schema, "channels.defaults.botLoopProtection.maxEventsPerWindow")?.schema,
    ).toMatchObject({ type: "integer" });
    expect(lookupConfigSchema(schema, "channels.modelByChannel.matrix.room")?.schema).toMatchObject(
      { type: "string" },
    );
  });

  it("omits later plugin schemas after the aggregate extension schema budget is exhausted", () => {
    const res = buildConfigSchemaCore({
      plugins: Array.from({ length: 40 }, (_, index) => ({
        id: `plugin-${index}`,
        configSchema: objectSchema({
          value: {
            type: "string",
            description: `schema-${index}-${"x".repeat(60_000)}`,
          },
        }),
      })),
    });

    const first = lookupConfigSchema(res, "plugins.entries.plugin-0.config.value");
    const last = lookupConfigSchema(res, "plugins.entries.plugin-39.config");
    expect(first?.schema).toMatchObject({ type: "string" });
    expect(last?.schema).toMatchObject({ type: "object", additionalProperties: true });
    expect(last?.schema?.description).toContain("omitted");
  });

  it("keeps merged plugin schema fragments independent of manifest metadata", () => {
    const value = { type: "string" };
    const result = pluginSchema({
      id: "independent-schema",
      configSchema: objectSchema({ value }),
    });
    value.type = "number";
    expect(
      lookupConfigSchema(result, "plugins.entries.independent-schema.config.value")?.schema.type,
    ).toBe("string");
  });

  it("releases merged schemas when their callers no longer retain them", async () => {
    const retired = new WeakRef(
      pluginSchema({
        id: "retired-schema-generation",
        configSchema: objectSchema({ previous: { type: "string" } }),
      }),
    );
    const current = pluginSchema({
      id: "retired-schema-generation",
      configSchema: objectSchema({ current: { type: "number" } }),
    });
    const control = new WeakRef({});
    await nextTurn();
    forceFullGc();
    expect(control.deref()).toBeUndefined();
    expect(retired.deref() === undefined).toBe(true);
    expect(
      lookupConfigSchema(current, "plugins.entries.retired-schema-generation.config.current")
        ?.schema.type,
    ).toBe("number");
  });

  it("refreshes sensitive hints when only a plugin's SecretInput paths change", () => {
    const plugin = {
      id: "secret-path-cache",
      configSchema: { type: "object", additionalProperties: true },
    };
    const build = (path: string) => pluginSchema({ ...plugin, configSecretInputPaths: [path] });
    const first = build("routes.*.credential");
    const second = build("routes.*.replacement");
    expect(
      first.uiHints["plugins.entries.secret-path-cache.config.routes.*.credential"]?.sensitive,
    ).toBe(true);
    expect(
      second.uiHints["plugins.entries.secret-path-cache.config.routes.*.replacement"]?.sensitive,
    ).toBe(true);
    expect(
      second.uiHints["plugins.entries.secret-path-cache.config.routes.*.credential"],
    ).toBeUndefined();
  });

  it("accepts exec reviewer model config in global and agent scopes", () => {
    const reviewer = ToolsSchema.parse(
      reviewerTools({
        model: { primary: "openrouter/anthropic/claude-sonnet-4-6" },
        thinking: "low",
        fastMode: true,
        timeoutMs: 15_000,
      }),
    )?.exec?.reviewer;
    expect(reviewer).toMatchObject({ thinking: "low", fastMode: true });
    expect(reviewer?.model).toEqual({
      primary: "openrouter/anthropic/claude-sonnet-4-6",
    });

    const tools = reviewerTools({ model: "openai/gpt-5.5", thinking: "high", fastMode: false });
    const config = OpenClawSchema.parse({ agents: { entries: { main: { tools } } } });
    expect(config.agents?.entries?.main?.tools?.exec?.reviewer).toMatchObject({
      model: "openai/gpt-5.5",
      thinking: "high",
      fastMode: false,
    });
    for (const invalid of [{ fastMode: "priority" }, { thinking: "turbo" }]) {
      expect(acceptsTools(reviewerTools(invalid))).toBe(false);
    }
  });

  it.each([
    { policy: { security: "full", ask: "off" }, mode: "ask" },
    { policy: { security: "full", ask: "on-miss" }, mode: "allowlist" },
    { policy: { ask: "off" }, mode: "auto" },
    { policy: { security: "full" }, mode: "deny" },
  ])(
    "rejects mixed exec policy while preserving requested mode=$mode: $policy",
    ({ policy, mode }) => {
      for (const scope of ["root", "agent"]) {
        const exec = { mode, ...policy };
        const result = OpenClawSchema.safeParse(
          scope === "root"
            ? { tools: { exec } }
            : { agents: { entries: { worker: { tools: { exec } } } } },
        );
        expect(result.success).toBe(false);
        expect(result.error?.issues).toEqual([
          expect.objectContaining({
            path:
              scope === "root"
                ? ["tools", "exec", "mode"]
                : ["agents", "entries", "worker", "tools", "exec", "mode"],
            message: expect.stringContaining(`Remove security/ask and keep mode="${mode}"`),
          }),
        ]);
        const message = result.error?.issues[0]?.message;
        expect(message).toContain("same exec object");
        expect(message).toContain("deploy script, template, or patch at this scope");
        expect(message).toContain('run "openclaw doctor --fix"');
        expect(message).not.toContain('mode="full"');
      }
    },
  );

  it("validates Tool Search selector fields and requires a nonempty selector", () => {
    for (const key of ["include", "exclude"]) {
      const selectors = [{ source: "mcp" }, { name: "github_*" }, { source: "client", name: "*" }];
      expect(ToolsSchema.parse({ toolSearch: { [key]: selectors } })?.toolSearch).toEqual({
        [key]: selectors,
      });
      expect(acceptsTools({ toolSearch: { [key]: [] } })).toBe(true);
      for (const selector of [
        {},
        { source: "plugin" },
        { name: "" },
        { name: "   " },
        { name: 1 },
        { source: "mcp", server: "github" },
        { source: null },
      ]) {
        expect(acceptsTools({ toolSearch: { [key]: [selector] } })).toBe(false);
      }
      expect(() => ToolsSchema.parse({ toolSearch: { [key]: [{}] } })).toThrow(
        "Tool Search selectors must specify source, name, or both.",
      );
      expect(acceptsTools({ toolSearch: { [key]: "mcp" } })).toBe(false);
    }
  });

  it("classifies container-only parsed paths without rejecting string alternatives", () => {
    const response = {
      ...tupleSchema,
      schema: objectSchema({
        records: {
          type: "object",
          additionalProperties: { type: "object", properties: { text: { type: "string" } } },
        },
        array: { type: "array", items: { type: "string" } },
        nullable: { anyOf: [{ type: "object" }, { type: "null" }] },
        union: { oneOf: [{ type: "string" }, { type: "object" }] },
        combined: { allOf: [{ description: "metadata" }, { type: "object" }] },
        mixed: { type: ["string", "object"] },
        number: { type: "number" },
        unknown: {},
      }),
    } as Parameters<typeof lookupConfigSchema>[0];
    for (const path of [
      ["records"],
      ["records", "name.with.dots"],
      ["array"],
      ["nullable"],
      ["combined"],
    ]) {
      expect(
        isConfigSchemaStructuredValueMismatch(response, path, "synthetic-shape-value"),
        path.join("/"),
      ).toBe(true);
    }
    for (const path of [
      ["records", "name.with.dots", "text"],
      ["array", "0"],
      ["union"],
      ["mixed"],
      ["number"],
      ["unknown"],
      ["absent"],
      ["constructor"],
    ]) {
      expect(
        isConfigSchemaStructuredValueMismatch(response, path, "synthetic-shape-value"),
        path.join("/"),
      ).toBe(false);
    }
    for (const path of [
      ["mcp", "servers", "docs"],
      ["nodeHost", "mcp", "servers", "docs"],
      ["security", "installPolicy", "exec"],
    ]) {
      expect(
        isConfigSchemaStructuredValueMismatch(baseSchema, path, "synthetic-shape-value"),
        path.join("/"),
      ).toBe(true);
    }
    expect(
      isConfigSchemaStructuredValueMismatch(baseSchema, ["messages", "usageTemplate"], "ordinary"),
    ).toBe(false);
    expect(isConfigSchemaStructuredValueMismatch(response, ["records"], [])).toBe(true);
    expect(isConfigSchemaStructuredValueMismatch(response, ["records"], {})).toBe(false);
    expect(isConfigSchemaStructuredValueMismatch(response, ["array"], {})).toBe(true);
    expect(isConfigSchemaStructuredValueMismatch(response, ["array"], [])).toBe(false);
    expect(isConfigSchemaStructuredValueMismatch(response, ["nullable"], null)).toBe(false);
    expect(isConfigSchemaStructuredValueMismatch(response, ["nullable"], [])).toBe(true);
    expect(isConfigSchemaStructuredValueMismatch(response, ["union"], "ordinary")).toBe(false);
    expect(
      isConfigSchemaStructuredValueMismatch(baseSchema, ["messages", "responsePrefix"], {
        source: "exec",
        provider: "default",
        id: "synthetic",
      }),
    ).toBe(true);
  });

  it("retains every reachable structural-shape alternative", () => {
    const object = { type: "object" };
    const string = { type: "string" };
    const branch = (value: unknown) => objectSchema({ settings: value });
    const mismatch = (schema: unknown, path: string[], value: unknown) =>
      isConfigSchemaStructuredValueMismatch(
        { ...tupleSchema, schema } as Parameters<typeof lookupConfigSchema>[0],
        path,
        value,
      );
    for (const key of ["anyOf", "oneOf"]) {
      for (const variants of [
        [branch(object), branch(string)],
        [branch(string), branch(object)],
      ]) {
        expect(mismatch({ [key]: variants }, ["settings"], "ordinary")).toBe(false);
        expect(mismatch({ [key]: variants }, ["settings"], {})).toBe(false);
      }
      expect(mismatch({ [key]: [branch(object), {}] }, ["settings"], "ordinary")).toBe(false);
      expect(
        mismatch({ [key]: [branch(object), branch({ type: "null" })] }, ["settings"], null),
      ).toBe(false);
      expect(
        mismatch({ [key]: [branch(object), branch({ type: "array" })] }, ["settings"], "invalid"),
      ).toBe(true);
    }
    for (const variants of [
      [branch({ type: ["object", "string"] }), branch(object)],
      [branch(object), branch({ type: ["object", "string"] })],
    ]) {
      expect(mismatch({ allOf: variants }, ["settings"], "invalid")).toBe(true);
      expect(mismatch({ allOf: variants }, ["settings"], {})).toBe(false);
    }
    const nested = {
      anyOf: [
        objectSchema({ records: { type: "object", additionalProperties: branch(object) } }),
        objectSchema({
          records: { type: "object", patternProperties: { "^safe": branch(string) } },
        }),
      ],
    };
    expect(mismatch(nested, ["records", "safe.name", "settings"], "ordinary")).toBe(false);
    expect(
      mismatch(
        {
          allOf: [
            objectSchema({ item: object }),
            { patternProperties: { "^item$": { type: "array" } } },
          ],
        },
        ["item"],
        "invalid",
      ),
    ).toBe(true);
    expect(
      mismatch(
        {
          anyOf: [
            objectSchema({ list: { type: "array", items: branch(object) } }),
            objectSchema({ list: { type: "array", items: [branch(string)] } }),
          ],
        },
        ["list", "0", "settings"],
        "ordinary",
      ),
    ).toBe(false);
    expect(mismatch({ anyOf: [branch(object), branch(string)] }, ["constructor"], "ordinary")).toBe(
      false,
    );
    expect(mismatch(objectSchema({ nested: object }), Array(33).fill("nested"), "ordinary")).toBe(
      false,
    );
    expect(
      lookupConfigSchema(
        { ...tupleSchema, schema: { oneOf: [branch(object), branch(string)] } } as Parameters<
          typeof lookupConfigSchema
        >[0],
        "settings",
      )?.schema.type,
    ).toBe("object");
  });

  it("keeps numeric record keys separate from array item constraints", () => {
    const object = { type: "object" };
    const string = { type: "string" };
    const mismatch = (schema: unknown, value: unknown) =>
      isConfigSchemaStructuredValueMismatch(
        { ...tupleSchema, schema } as Parameters<typeof lookupConfigSchema>[0],
        ["0"],
        value,
      );
    for (const type of [
      ["array", "object"],
      ["object", "array"],
    ]) {
      const schema = { type, items: object, additionalProperties: string };
      expect(mismatch(schema, "ordinary-record")).toBe(false);
      expect(mismatch(schema, {})).toBe(false);
    }
    expect(mismatch({ type: "object", items: object, additionalProperties: string }, "label")).toBe(
      false,
    );
    expect(mismatch({ type: "array", items: object, additionalProperties: string }, "label")).toBe(
      true,
    );
    expect(mismatch({ type: "array", items: object, additionalProperties: string }, {})).toBe(
      false,
    );
    expect(
      mismatch(
        {
          type: "object",
          properties: { "0": { type: ["object", "string"] } },
          patternProperties: { "^0$": object },
        },
        "label",
      ),
    ).toBe(true);
    expect(mismatch({ items: object, additionalProperties: string }, "ordinary-record")).toBe(
      false,
    );
  });

  it("classifies pure record parents without building config help", () => {
    const response = {
      ...tupleSchema,
      schema: objectSchema({
        records: {
          type: "object",
          additionalProperties: { type: "object", properties: { token: { type: "string" } } },
        },
        mixed: {
          type: "object",
          properties: { fixed: { type: "string" } },
          additionalProperties: { type: "string" },
        },
        empty: { type: "object", additionalProperties: {} },
        unrenderable: { type: "object", additionalProperties: { $ref: "#/definitions/value" } },
        boolean: { type: "object", additionalProperties: true },
        composed: {
          anyOf: [
            {
              type: "object",
              properties: { child: { type: "object", additionalProperties: { type: "string" } } },
            },
          ],
        },
      }),
    } as Parameters<typeof lookupConfigSchema>[0];
    expect(isConfigSchemaPureRecordPath(response, ["records"])).toBe(true);
    for (const path of [
      [],
      ["mixed"],
      ["empty"],
      ["unrenderable"],
      ["boolean"],
      ["constructor"],
      ["records", "__proto__"],
    ]) {
      expect(isConfigSchemaPureRecordPath(response, path)).toBe(false);
    }
    expect(isConfigSchemaPureRecordPath(response, ["composed", "child"])).toBe(true);
    expect(isConfigSchemaPureRecordPath(response, ["records", "name.with.dots"])).toBe(false);
  });

  it("looks up root config schema children without returning the full schema tree", () => {
    const lookup = lookupConfigSchema(baseSchema, ".");
    expect(lookup?.path).toBe(".");
    expect(lookup?.children.map((child) => child.key)).toContain("gateway");
    expect(lookup?.children.find((child) => child.key === "gateway")?.path).toBe("gateway");
    const schema = lookup?.schema as { properties?: unknown } | undefined;
    expect(schema?.properties).toBeUndefined();
  });

  it("explains named custom providers through schema lookup before configuration", () => {
    const providers = expectDefined(
      lookupConfigSchema(baseSchema, "models.providers"),
      "providers",
    );
    expect(providers.hint?.help).toContain("Custom entries must include baseUrl and models");
    expect(providers.children.find((child) => child.key === "*")?.hint?.help).toContain(
      "Replace * with your chosen ID",
    );

    for (const id of ["*", "gpu-a"]) {
      const entry = expectDefined(
        lookupConfigSchema(baseSchema, `models.providers.${id}`),
        "provider",
      );
      expect(entry.hintPath).toBe("models.providers.*");
      expect(entry.hint?.help).toContain("before a custom ID is configured");
      const api = expectDefined(
        lookupConfigSchema(baseSchema, `models.providers.${id}.api`),
        "API",
      );
      expect(api.schema.enum).toEqual(
        expect.arrayContaining([
          "openai-completions",
          "openai-responses",
          "anthropic-messages",
          "ollama",
        ]),
      );
    }
  });

  it("includes reload metadata when a resolver is provided", () => {
    const lookup = lookupConfigSchema(baseSchema, "gateway", () => ({ kind: "restart" }));

    expect(lookup?.reloadKind).toBe("restart");
    for (const path of ["gateway.port", "gateway.auth"]) {
      expect(lookup?.children.find((child) => child.path === path)?.reloadKind).toBe("restart");
    }
  });

  it("keeps scoped record entry schemas for form editing", () => {
    const lookup = lookupConfigSchema(baseSchema, "agents.entries");
    expect(lookup?.schema).toHaveProperty("additionalProperties");
    const entry = asSchemaObject(lookup?.schema?.additionalProperties);
    expect(entry?.properties).toHaveProperty("runtime");
    const runtimeVariants = entry?.properties?.runtime?.anyOf ?? [];
    expect(runtimeVariants.length).toBeGreaterThan(0);
    expect(runtimeVariants.some((variant) => variant.properties?.type)).toBe(true);
  });

  it("uses the indexed tuple item schema for positional array lookups", () => {
    const lookup = lookupConfigSchema(tupleSchema, "pair.1");
    expect(lookup?.path).toBe("pair.1");
    expect(lookup?.schema?.type).toBe("number");
    expect((lookup?.schema as { items?: unknown } | undefined)?.items).toBeUndefined();
  });

  it("rejects impractical numeric tuple lookup indexes", () => {
    expect(lookupConfigSchema(tupleSchema, "pair.4294967294")).toBeNull();
  });

  it("rejects prototype-chain lookup segments", () => {
    expect(lookupConfigSchema(baseSchema, "constructor")).toBeNull();
    expect(lookupConfigSchema(baseSchema, "__proto__.polluted")).toBeNull();
  });

  it("rejects overly deep lookup paths", () => {
    const deepPathSegments = Array.from({ length: 33 }, (_, index) => `a${index}`);
    const deepSchema = {
      schema: deepPathSegments.reduceRight<Record<string, unknown>>(
        (node, key) => objectSchema({ [key]: node }),
        { type: "string" },
      ),
      uiHints: {},
      version: "test",
      generatedAt: "test",
    } as unknown as Parameters<typeof lookupConfigSchema>[0];

    expect(lookupConfigSchema(deepSchema, deepPathSegments.join("."))).toBeNull();
  });
});
