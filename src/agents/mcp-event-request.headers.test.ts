import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { logWarn } from "../logger.js";
import { requestMcpEvent } from "./mcp-event-request.js";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  fetch: vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = { lookup: mocks.lookup };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});
// mock-isolation: Exercise the real guarded transport with deterministic external HTTP responses.
vi.mock("../infra/net/undici-runtime.js", () => ({
  createHttp1Agent: () => ({ close: async () => {}, destroy: async () => {}, dispatch: vi.fn() }),
  createHttp1EnvHttpProxyAgent: () => ({ close: async () => {}, destroy: async () => {} }),
  createHttp1ProxyAgent: () => ({ close: async () => {}, destroy: async () => {} }),
  loadUndiciRuntimeDeps: () => ({ fetch: mocks.fetch }),
}));
// mock-isolation: Transport diagnostics must not initialize global logging.
vi.mock("../logger.js", () => ({ logDebug: vi.fn(), logWarn: vi.fn() }));

const server = { url: "https://mcp.example.com/events", transport: "streamable-http" };
const inputSchema = {
  type: "object",
  properties: {
    region: { type: "string", "x-mcp-header": "Region" },
    severity: { type: "string" },
  },
};

beforeEach(() => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    vi.stubEnv(key, "");
    vi.stubEnv(key.toLowerCase(), "");
  }
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.fetch.mockImplementation(async (_url, init) => {
    assert(typeof init?.body === "string", "Expected a JSON string request body");
    const body = JSON.parse(init.body) as { id: string };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
      headers: { "content-type": "application/json" },
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function sentHeaders() {
  return Object.fromEntries(new Headers(mocks.fetch.mock.calls[0]![1]?.headers));
}

async function send(
  method: "events/subscribe" | "events/unsubscribe" | "events/list",
  requestParams: Record<string, unknown> | undefined,
  schema?: unknown,
) {
  mocks.fetch.mockClear();
  await requestMcpEvent({
    serverName: "incidents",
    server,
    method,
    params: requestParams,
    inputSchema: schema,
    assertCurrent: () => {},
  });
  return sentHeaders();
}

it.each(["events/subscribe", "events/unsubscribe"] as const)(
  "sends Mcp-Name and the annotated argument as Mcp-Param on %s",
  async (method) => {
    const headers = await send(
      method,
      { name: "incident.created", arguments: { region: "us-west1", severity: "high" } },
      inputSchema,
    );
    expect(headers).toMatchObject({
      "mcp-method": method,
      "mcp-name": "incident.created",
      "mcp-param-region": "us-west1",
    });
    expect(headers).not.toHaveProperty("mcp-param-severity");
  },
);

it("sends no event headers on events/list", async () => {
  const headers = await send("events/list", undefined);
  expect(headers).toMatchObject({ "mcp-method": "events/list" });
  expect(headers).not.toHaveProperty("mcp-name");
});

it("omits Mcp-Param for an annotated argument that has no value", async () => {
  for (const args of [{ region: null }, {}]) {
    const headers = await send(
      "events/subscribe",
      { name: "incident.created", arguments: args },
      inputSchema,
    );
    expect(headers["mcp-name"]).toBe("incident.created");
    expect(headers).not.toHaveProperty("mcp-param-region");
  }
});

it("encodes values and nested properties the way the Streamable HTTP transport does", async () => {
  const schema = {
    type: "object",
    properties: {
      tenant: { type: "string", "x-mcp-header": "Tenant" },
      page: { type: "integer", "x-mcp-header": "Page" },
      urgent: { type: "boolean", "x-mcp-header": "Urgent" },
      filter: {
        type: "object",
        properties: { team: { type: "string", "x-mcp-header": "Team" } },
      },
    },
  };
  const base64 = (text: string) => "=?base64?" + Buffer.from(text).toString("base64") + "?=";
  const headers = await send(
    "events/subscribe",
    {
      name: "caf\u00e9.opened",
      arguments: { tenant: "Zo\u00eb", page: 3, urgent: false, filter: { team: " core " } },
    },
    schema,
  );
  expect(headers).toMatchObject({
    "mcp-name": base64("caf\u00e9.opened"),
    "mcp-param-tenant": base64("Zo\u00eb"),
    "mcp-param-page": "3",
    "mcp-param-urgent": "false",
    "mcp-param-team": base64(" core "),
  });
});

it.each([
  ["a number property", { n: { type: "number", "x-mcp-header": "N" } }],
  ["a name that is not a token", { a: { type: "string", "x-mcp-header": "Bad Name" } }],
  [
    "names that differ only by case",
    {
      a: { type: "string", "x-mcp-header": "Same" },
      b: { type: "string", "x-mcp-header": "same" },
    },
  ],
  [
    "a property under items",
    { list: { type: "array", items: { type: "string", "x-mcp-header": "Item" } } },
  ],
])("refuses to send with an inputSchema that has %s", async (_label, properties) => {
  await expect(
    send(
      "events/subscribe",
      { name: "incident.created", arguments: {} },
      { type: "object", properties },
    ),
  ).rejects.toThrow("MCP event inputSchema is invalid");
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("sends unsubscribe with the valid headers and a warning when the schema has a forbidden annotation", async () => {
  const schema = {
    type: "object",
    properties: {
      region: { type: "string", "x-mcp-header": "Region" },
      score: { type: "number", "x-mcp-header": "Score" },
    },
  };
  const headers = await send(
    "events/unsubscribe",
    { name: "incident.created", arguments: { region: "us-west1", score: 1.5 } },
    schema,
  );
  expect(headers).toMatchObject({
    "mcp-name": "incident.created",
    "mcp-param-region": "us-west1",
  });
  expect(headers).not.toHaveProperty("mcp-param-score");
  expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("inputSchema is invalid"));
});

const integerSchema = {
  type: "object",
  properties: { ratio: { type: "integer", "x-mcp-header": "Ratio" } },
};

it("sends the ends of the JavaScript safe integer range as decimal strings", async () => {
  for (const [value, text] of [
    [Number.MAX_SAFE_INTEGER, "9007199254740991"],
    [Number.MIN_SAFE_INTEGER, "-9007199254740991"],
    [-7, "-7"],
  ] as const) {
    const headers = await send(
      "events/subscribe",
      { name: "incident.created", arguments: { ratio: value } },
      integerSchema,
    );
    expect(headers["mcp-param-ratio"]).toBe(text);
  }
});

it.each([
  ["a fractional number", { ratio: 1.5 }, "ratio"],
  ["2^53", { ratio: 2 ** 53 }, "ratio"],
  ["-2^53", { ratio: -(2 ** 53) }, "ratio"],
  ["a numeric string", { ratio: "3" }, "ratio"],
  ["a boolean", { ratio: true }, "ratio"],
])("refuses an integer argument given as %s and names the argument", async (_label, args, name) => {
  await expect(
    send("events/subscribe", { name: "incident.created", arguments: args }, integerSchema),
  ).rejects.toThrow('MCP event argument "' + name + '" must be an integer within the safe range');
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([
  ["a number under a string property", "string", 5],
  ["a string under a boolean property", "boolean", "true"],
  ["an object under a string property", "string", { a: 1 }],
])("refuses %s", async (_label, type, value) => {
  await expect(
    send(
      "events/subscribe",
      { name: "incident.created", arguments: { filter: { team: value } } },
      {
        type: "object",
        properties: {
          filter: { type: "object", properties: { team: { type, "x-mcp-header": "Team" } } },
        },
      },
    ),
  ).rejects.toThrow('MCP event argument "filter.team" must be a ' + type);
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("sends unsubscribe without the header of an invalid argument value and warns", async () => {
  const schema = {
    type: "object",
    properties: {
      region: { type: "string", "x-mcp-header": "Region" },
      ratio: { type: "integer", "x-mcp-header": "Ratio" },
    },
  };
  const headers = await send(
    "events/unsubscribe",
    { name: "incident.created", arguments: { region: "us-west1", ratio: 2 ** 53 } },
    schema,
  );
  expect(headers).toMatchObject({ "mcp-name": "incident.created", "mcp-param-region": "us-west1" });
  expect(headers).not.toHaveProperty("mcp-param-ratio");
  expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('argument "ratio"'));
});

it("treats name maps as maps of subschemas, not as keywords", async () => {
  const schema = {
    type: "object",
    properties: {
      "x-mcp-header": { type: "string" },
      region: { type: "string", "x-mcp-header": "Region" },
    },
    patternProperties: { "x-mcp-header": { type: "string" } },
    $defs: { "x-mcp-header": { type: "string" } },
    definitions: { "x-mcp-header": { type: "string" } },
    dependentSchemas: { "x-mcp-header": { type: "object" } },
    dependencies: { "x-mcp-header": ["region"] },
  };
  const headers = await send(
    "events/subscribe",
    { name: "incident.created", arguments: { "x-mcp-header": "v", region: "us-west1" } },
    schema,
  );
  expect(headers["mcp-param-region"]).toBe("us-west1");
  expect(Object.keys(headers).filter((key) => key.startsWith("mcp-param-"))).toEqual([
    "mcp-param-region",
  ]);
});

it("reads a property named x-mcp-header as a property name and still honors its own annotation", async () => {
  const headers = await send(
    "events/subscribe",
    { name: "incident.created", arguments: { "x-mcp-header": "v" } },
    {
      type: "object",
      properties: { "x-mcp-header": { type: "string", "x-mcp-header": "Named" } },
    },
  );
  expect(headers["mcp-param-named"]).toBe("v");
});

it.each(["patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"])(
  "still refuses an annotation inside a subschema under %s",
  async (keyword) => {
    await expect(
      send(
        "events/subscribe",
        { name: "incident.created", arguments: {} },
        {
          type: "object",
          [keyword]: { anything: { type: "string", "x-mcp-header": "Hidden" } },
        },
      ),
    ).rejects.toThrow("MCP event inputSchema is invalid");
    expect(mocks.fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["dependentRequired", { dependentRequired: { "x-mcp-header": ["region"] } }],
  ["required", { required: ["x-mcp-header"] }],
  ["const", { const: { "x-mcp-header": "Hidden" } }],
  ["enum", { enum: [{ "x-mcp-header": "Hidden" }] }],
  ["default", { default: { "x-mcp-header": "Hidden" } }],
  ["examples", { examples: [{ "x-mcp-header": "Hidden" }] }],
  ["an unknown vendor keyword", { "x-vendor-extension": { "x-mcp-header": "Hidden" } }],
])("ignores an x-mcp-header key inside %s because it is keyword data", async (_label, data) => {
  const headers = await send(
    "events/subscribe",
    { name: "incident.created", arguments: { region: "us-west1" } },
    {
      type: "object",
      properties: {
        region: { type: "string", "x-mcp-header": "Region", ...data },
      },
      ...data,
    },
  );
  expect(headers["mcp-param-region"]).toBe("us-west1");
  expect(Object.keys(headers).filter((key) => key.startsWith("mcp-param-"))).toEqual([
    "mcp-param-region",
  ]);
});

const annotated = { type: "string", "x-mcp-header": "Hidden" };
it.each([
  ["items", "items", annotated],
  ["items as an array", "items", [annotated]],
  ["prefixItems", "prefixItems", [annotated]],
  ["additionalItems", "additionalItems", annotated],
  ["additionalProperties", "additionalProperties", annotated],
  ["unevaluatedProperties", "unevaluatedProperties", annotated],
  ["unevaluatedItems", "unevaluatedItems", annotated],
  ["contains", "contains", annotated],
  ["propertyNames", "propertyNames", annotated],
  ["contentSchema", "contentSchema", annotated],
  ["not", "not", annotated],
  ["if", "if", annotated],
  ["then", "then", annotated],
  ["else", "else", annotated],
  ["allOf", "allOf", [annotated]],
  ["anyOf", "anyOf", [annotated]],
  ["oneOf", "oneOf", [annotated]],
])("refuses an annotation in a subschema under %s", async (_label, keyword, subschema) => {
  await expect(
    send(
      "events/subscribe",
      { name: "incident.created", arguments: {} },
      {
        type: "object",
        properties: { region: { type: "string", ...Object.fromEntries([[keyword, subschema]]) } },
      },
    ),
  ).rejects.toMatchObject({ kind: "invalid_routing_schema", argument: "region" });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("carries the argument path and header name on a refused argument, never its value", async () => {
  const error = await send(
    "events/subscribe",
    { name: "incident.created", arguments: { ratio: 9007199254740992 } },
    integerSchema,
  ).catch((caught: unknown) => caught);
  expect(error).toMatchObject({
    kind: "invalid_routing_argument",
    argument: "ratio",
    header: "Ratio",
  });
  assert(error instanceof Error);
  expect([error.message, ...Object.values(error)].join("|")).not.toContain("9007199254740992");
});

it("keeps an event type with an x-mcp-header map key in the events/list result", async () => {
  const mapKeyed = {
    name: "pattern.event",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      patternProperties: { "x-mcp-header": { type: "string" } },
      $defs: { "x-mcp-header": { type: "string" } },
    },
  };
  const offPath = {
    name: "hidden.event",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      patternProperties: { ".*": { type: "string", "x-mcp-header": "Hidden" } },
    },
  };
  mocks.fetch.mockImplementation(async (_url, init) => {
    assert(typeof init?.body === "string", "Expected a JSON string request body");
    const body = JSON.parse(init.body) as { id: string };
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { events: [mapKeyed, offPath] } }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const result = await requestMcpEvent({
    serverName: "incidents",
    server,
    method: "events/list",
    assertCurrent: () => {},
  });
  expect(result).toEqual({
    events: [mapKeyed],
    excludedEventTypes: [{ name: "hidden.event", argument: "(root)", header: "Hidden" }],
  });
});

it("leaves an event type with a forbidden annotation out of the events/list result and warns", async () => {
  const valid = { name: "incident.created", delivery: ["webhook"], inputSchema };
  const invalid = {
    name: "score.changed",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: { score: { type: "number", "x-mcp-header": "Score" } },
    },
  };
  mocks.fetch.mockImplementation(async (_url, init) => {
    assert(typeof init?.body === "string", "Expected a JSON string request body");
    const body = JSON.parse(init.body) as { id: string };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { events: [valid, invalid], nextCursor: "next" },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const result = await requestMcpEvent({
    serverName: "incidents",
    server,
    method: "events/list",
    assertCurrent: () => {},
  });
  // The excluded entry names the property path and header so a binding to that type can say what to fix.
  expect(result).toEqual({
    events: [valid],
    nextCursor: "next",
    excludedEventTypes: [{ name: "score.changed", argument: "score", header: "Score" }],
  });
  expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('"score.changed"'));
});

it("surfaces HeaderMismatch with its JSON-RPC code so a caller can re-list the event type", async () => {
  mocks.fetch.mockImplementation(async (_url, init) => {
    assert(typeof init?.body === "string", "Expected a JSON string request body");
    const body = JSON.parse(init.body) as { id: string };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32020, message: "HeaderMismatch" },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  });
  await expect(
    requestMcpEvent({
      serverName: "incidents",
      server,
      method: "events/subscribe",
      params: { name: "incident.created", arguments: {} },
      assertCurrent: () => {},
    }),
  ).rejects.toMatchObject({ code: -32020 });
});

// A property name that Object.prototype also carries must read as absent when the JSON
// arguments do not have it, and as present when they do.
const prototypeNames = ["toString", "constructor", "__proto__"] as const;
function schemaWithProperty(name: string, type: string) {
  // A computed key defines an own property, including for "__proto__".
  return { type: "object", properties: { [name]: { type, "x-mcp-header": "Label" } } };
}

it.each(prototypeNames)(
  "sends no header and does not refuse subscribe when an optional argument named %s is omitted",
  async (name) => {
    for (const type of ["string", "integer", "boolean"]) {
      const headers = await send(
        "events/subscribe",
        { name: "incident.created", arguments: {} },
        schemaWithProperty(name, type),
      );
      expect(headers["mcp-name"]).toBe("incident.created");
      expect(headers).not.toHaveProperty("mcp-param-label");
    }
  },
);

it.each(prototypeNames)(
  "encodes an argument named %s that the JSON arguments carry",
  async (name) => {
    const supplied: Record<string, unknown> = JSON.parse('{"' + name + '":"present"}');
    const headers = await send(
      "events/subscribe",
      { name: "incident.created", arguments: supplied },
      schemaWithProperty(name, "string"),
    );
    expect(headers["mcp-param-label"]).toBe("present");
  },
);

it("reads only own properties at every level of a nested path", async () => {
  const nested = {
    type: "object",
    properties: {
      constructor: {
        type: "object",
        properties: { toString: { type: "string", "x-mcp-header": "Deep" } },
      },
    },
  };
  const omitted = await send(
    "events/subscribe",
    { name: "incident.created", arguments: {} },
    nested,
  );
  expect(omitted).not.toHaveProperty("mcp-param-deep");
  const present = await send(
    "events/subscribe",
    {
      name: "incident.created",
      arguments: JSON.parse('{"constructor":{"toString":"deep-value"}}'),
    },
    nested,
  );
  expect(present["mcp-param-deep"]).toBe("deep-value");
});
