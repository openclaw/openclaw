import { expect, it } from "vitest";
import {
  assertCodeModeResponsesToolSurface as assertSurface,
  enforceCodeModeResponsesToolSurface as enforceSurface,
  filterCodeModePayloadTools as filterTools,
  resolveCodeModeResponsesVisibleToolNames as resolveVisibleNames,
} from "./openai-transport-params.js";

function withThrowingGetter(field: string): Record<string, unknown> {
  return Object.defineProperty({}, field, {
    enumerable: true,
    get() {
      throw new Error(`unexpected ${field} getter`);
    },
  }) as Record<string, unknown>;
}
const named = (name: string) => ({ name });
const fn = (name: string) => ({ type: "function", name });
const nestedFn = (name: string) => ({ type: "function", function: named(name) });
const hosted = (type: string) => ({ type });
const declaration = (name: string) => ({ name, parameters: { type: "object" } });
const payloadWith = (...tools: unknown[]) => ({ tools });
const visible = new Set(["exec", "wait", "computer"]);
const hostedTypes = new Set(["web_search"]);
function expectViolation(payload: unknown, allowed?: ReadonlySet<string>) {
  expect(() => assertSurface(payload, visible, allowed)).toThrow(/tool surface violation/);
}

it("uses only tool names declared in the current request", () => {
  const payload = payloadWith(
    named("exec"),
    { function: named("wait") },
    named("computer"),
    withThrowingGetter("name"),
    Object.create({ name: "rogue" }),
    null,
  );
  expect(
    resolveVisibleNames(payload as unknown as Parameters<typeof resolveVisibleNames>[0]),
  ).toEqual(new Set(["exec", "wait", "computer"]));
});
it.each(["functionDeclarations", "function_declarations"] as const)(
  "filters grouped %s without admitting provider-native tools",
  (field) => {
    const payload = payloadWith(
      fn("exec"),
      nestedFn("wait"),
      {
        [field]: [declaration("computer"), declaration("web_search"), withThrowingGetter("name")],
      },
      hosted("web_search"),
      withThrowingGetter("name"),
    );

    filterTools(payload, visible);

    expect(payload.tools).toEqual([
      fn("exec"),
      nestedFn("wait"),
      { [field]: [declaration("computer")] },
    ]);
  },
);

it("keeps only explicitly allowed hosted tools alongside visible client functions", () => {
  const payload = payloadWith(
    fn("exec"),
    fn("rogue"),
    hosted("web_search"),
    hosted("file_search"),
    { type: "web_search", name: "exec" },
    { type: "web_search", function: { name: "wait" } },
    { type: "web_search", functionDeclarations: [{ name: "exec" }] },
    fn("wait"),
  );

  filterTools(payload, visible, hostedTypes);
  enforceSurface(payload, visible, hostedTypes);

  expect(payload.tools).toEqual([fn("exec"), hosted("web_search"), fn("wait")]);
  expect(() => assertSurface(payload, visible, hostedTypes)).not.toThrow();
});

it("only admits the projected fetch pair when both the canonical tool and hosted type are allowed", () => {
  const type = "web_fetch_20250910";
  const server = { type, name: "web_fetch" };
  const local = { name: "web_fetch", input_schema: { type: "object" } };
  const alias = { ...local, name: "openclaw_web_fetch" };
  for (const admitted of [false, true]) {
    for (const permitted of [false, true]) {
      const payload = payloadWith(
        local,
        alias,
        server,
        { ...server, type: "web_fetch_future" },
        { ...server, input_schema: {} },
      );
      filterTools(
        payload,
        permitted ? new Set(["web_fetch"]) : new Set(),
        admitted ? new Set([type]) : new Set(),
      );
      expect(payload.tools).toEqual(permitted ? (admitted ? [alias, server] : [local]) : []);
    }
  }
});

it("requires the admitted Anthropic search type and its server tool name", () => {
  const type = "web_search_20250305";
  const search = { type, name: "web_search", max_uses: 2 };
  const tools = [
    fn("exec"),
    fn("wait"),
    search,
    hosted(type),
    { type, name: "exec" },
    { ...search, input_schema: { type: "object" } },
    { ...search, function: named("exec") },
    { ...search, function_declarations: [named("exec")] },
    { ...search, type: "web_search_other" },
    { name: "web_search", input_schema: { type: "object" } },
  ];

  for (const filter of [filterTools, enforceSurface]) {
    for (const admitted of [false, true]) {
      const allowed = admitted ? new Set([type]) : hostedTypes;
      const payload = payloadWith(...tools);
      filter(payload, visible, allowed);
      expect(payload.tools).toEqual([fn("exec"), fn("wait"), ...(admitted ? [search] : [])]);
      expect(() => assertSurface(payload, visible, allowed)).not.toThrow();
    }
  }
});

it.each(["functionDeclarations", "function_declarations"] as const)(
  "rejects and removes grouped %s from final-egress tools",
  (field) => {
    const payload = payloadWith(
      fn("exec"),
      nestedFn("wait"),
      { [field]: [named("computer"), named("rogue")] },
      hosted("web_search"),
      hosted("file_search"),
    );
    expectViolation(payload, hostedTypes);
    enforceSurface(payload, visible, hostedTypes);
    expect(payload.tools).toEqual([fn("exec"), nestedFn("wait"), hosted("web_search")]);
    expect(() => assertSurface(payload, visible, hostedTypes)).not.toThrow();
  },
);

it.each<[unknown[], ReadonlySet<string> | undefined]>([
  [[named("exec"), named("exec"), named("wait")], undefined],
  [[named("exec"), named("computer")], undefined],
  [[named("exec"), named("wait"), named("web_search")], undefined],
  [[fn("exec"), fn("wait"), hosted("web_search"), hosted("web_search")], hostedTypes],
  [[fn("exec"), fn("wait"), hosted("file_search")], hostedTypes],
])("rejects duplicate, missing, or undeclared tools: %j", (tools, allowed) => {
  expectViolation({ tools }, allowed);
});

it("fails closed when the asserted payload tools getter throws", () => {
  expectViolation(withThrowingGetter("tools"));
});
