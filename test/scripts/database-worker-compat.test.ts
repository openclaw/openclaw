import * as ts from "typescript/ast";
import { API, Checker } from "typescript/sync";
import { expect, it, vi } from "vitest";
import { inspectDatabaseWorkerBoundaries } from "../../scripts/lib/database-worker-compat.mts";

const legacyFile = "src/plugin-sdk/sqlite-runtime-legacy.ts";
const secondFile = "src/sessions/session-upstream-links.ts";
const first = "sdkExecuteSqliteQueryTakeFirstSync";
const second = "deleteSessionUpstreamLink";
const barrelFile = "src/plugin-sdk/barrel.ts";
const barrel = `export { ${first} as oldQuery } from './sqlite-runtime-legacy.js';`;
const kernelFile = "src/session-kernel.ts";
const kernel = `export function readKernel() { return 1; }`;
type Inspection = ReturnType<typeof inspectDatabaseWorkerBoundaries>;
type InspectOptions = Parameters<typeof inspectDatabaseWorkerBoundaries>;

function inspectSources(
  sources: Record<string, string>,
  nonRuntime?: InspectOptions[2],
  entry?: InspectOptions[3],
) {
  return inspectDatabaseWorkerBoundaries(
    process.cwd(),
    new Map(Object.entries(sources)),
    nonRuntime,
    entry,
  );
}

function deprecated(body: string, imported = "readKernel", module = "../session-kernel.js") {
  return `import { ${imported} } from '${module}';
    /** @deprecated Use workers. */
    export function ${second}() { ${body} }`;
}

function expectLive(result: Inspection, ...files: string[]) {
  for (const file of files) {
    expect(result.operations.has(file)).toBe(false);
  }
}

function expectViolations(result: Inspection, ...messages: (string | RegExp)[]) {
  expect(result.violations).toEqual(
    messages.map((message) =>
      typeof message === "string"
        ? expect.stringContaining(message)
        : expect.stringMatching(message),
    ),
  );
}

function expectClosed(result: Inspection, file?: string, names: string[] = []) {
  expectViolations(result);
  expect(result.operations.get(kernelFile)).toEqual(new Set(["readKernel"]));
  if (file) {
    expect(result.operations.get(file)).toEqual(new Set(names));
  }
}

function expectConsumerRejected(result: Inspection, ...files: string[]) {
  expectLive(result, ...files);
  expectViolations(result, "src/consumer.ts:");
}
const legacy = `
/** @deprecated Use the worker API; removal follows a stable deprecation window. */
export function ${first}(): number;
export function ${first}() { return 1; }
`;
const owner = `
import { ${first} } from '../plugin-sdk/sqlite-runtime-legacy.js';
/** @deprecated Use the worker API; removal follows a stable deprecation window. */
export function ${second}() { return ${first}(); }
`;

function inspect(extra: Record<string, string>, source = legacy) {
  return inspectSources({ [legacyFile]: source, [secondFile]: owner, ...extra });
}

function inspectKernel(extra: Record<string, string>) {
  return inspect({ [kernelFile]: kernel, ...extra });
}

function inspectBarrel(consumer: string, source = barrel) {
  return inspect({ [barrelFile]: source, "src/consumer.ts": consumer });
}

function fromBarrel(body: string, binding = "{ oldQuery }") {
  return `import ${binding} from './plugin-sdk/barrel.js'; ${body}`;
}

function dynamicBarrel(binding: string, body: string) {
  return `const ${binding} = await import('./plugin-sdk/barrel.js'); ${body}`;
}

function fromReceiver(
  body: string,
  binding = second,
  module = "./sessions/session-upstream-links.js",
) {
  return `import { ${binding} } from '${module}'; ${body}`;
}

function kernelResult(source: string, consumer?: string, file = secondFile) {
  return inspectKernel({ [file]: source, ...(consumer ? { "src/consumer.ts": consumer } : {}) });
}

it("batches independent alias resolutions before classifying callers", () => {
  const observed = new Map<string, number>();
  const consumers = Array.from({ length: 257 }, (_, index) => `src/consumer-${index}.ts`);
  const result = inspectDatabaseWorkerBoundaries(
    process.cwd(),
    new Map([
      [legacyFile, legacy],
      ...consumers.map((file, index): [string, string] => [
        file,
        `import { ${first} as renamed${index} } from './plugin-sdk/sqlite-runtime-legacy.js'; renamed${index}();`,
      ]),
    ]),
    undefined,
    undefined,
    false,
    (phase, facts) => {
      if (typeof facts?.requestCount === "number") {
        observed.set(phase, facts.requestCount);
      }
    },
  );
  expect(result.violations).toHaveLength(consumers.length);
  for (const file of consumers) {
    expect(result.violations).toContainEqual(expect.stringContaining(`${file}:1:`));
  }
  const requests = observed.get("caller-classification")! - observed.get("reference-prefetch")!;
  console.info("alias classification requests", requests);
  expect(requests).toBeGreaterThan(0);
  expect(requests).toBeLessThan(16);
});

it("batches shorthand values without losing callback escapes", () => {
  const observed = new Map<string, number>();
  const callbacks = Array.from({ length: 257 }, () => "  { oldQuery },").join("\n");
  const result = inspectDatabaseWorkerBoundaries(
    process.cwd(),
    new Map([
      [legacyFile, legacy],
      [
        "src/consumer.ts",
        `import { ${first} as oldQuery } from './plugin-sdk/sqlite-runtime-legacy.js';
export const callbacks = [
${callbacks}
];`,
      ],
      ["src/unrelated.ts", "function oldQuery() {} export const callbacks = [{ oldQuery }];"],
      ["src/unresolved.ts", "export const callbacks = [{ oldQuery }];"],
    ]),
    undefined,
    undefined,
    false,
    (phase, facts) => {
      if (typeof facts?.requestCount === "number") {
        observed.set(phase, facts.requestCount);
      }
    },
  );
  expect(result.violations).toHaveLength(257);
  expect(result.violations.every((violation) => violation.startsWith("src/consumer.ts:"))).toBe(
    true,
  );
  expect(result.operations.has(legacyFile)).toBe(false);
  const requests = observed.get("caller-classification")! - observed.get("reference-prefetch")!;
  console.info("shorthand classification requests", requests);
  expect(requests).toBeGreaterThan(0);
  expect(requests).toBeLessThan(16);
});

it("retains deprecated-only operations through pure reexports and type-only references", () => {
  const result = inspect({
    [barrelFile]: barrel,
    "src/types.ts": `
      import type { oldQuery } from './plugin-sdk/barrel.js';
      import { ${second} } from './sessions/session-upstream-links.js';
      export type Query = typeof oldQuery;
      export type OtherQuery = typeof ${second};
      export function unrelated(${first}: () => number) { return ${first}(); }
    `,
  });
  expect(result.violations).toEqual([]);
  expect(result.operations.get(legacyFile)).toEqual(new Set([first]));
  expect(result.operations.get(secondFile)).toEqual(new Set([second]));
});

it.each([
  ["aliased barrel call", fromBarrel("read();", "{ oldQuery as read }")],
  ["namespace call", fromBarrel("legacy.oldQuery();", "* as legacy")],
  ["namespace element call", fromBarrel("legacy['oldQuery']();", "* as legacy")],
  ["dynamic namespace import", dynamicBarrel("legacy", "legacy.oldQuery();")],
  ["dynamic namespace rest binding", dynamicBarrel("{ ...legacy }", "legacy.oldQuery();")],
  ["dynamic nested namespace binding", dynamicBarrel("{ nested: { oldQuery } }", "oldQuery();")],
  [
    "dynamic computed namespace binding",
    `const key = 'oldQuery'; ${dynamicBarrel("{ [key]: read }", "read();")}`,
  ],
  ["escaped callback", fromBarrel("export function callback() { return oldQuery; }")],
  ["shorthand callback escape", fromBarrel("export const callbacks = { oldQuery };")],
  ["property value escape", fromBarrel("export const callbacks = { query: oldQuery };")],
  ["computed property call", fromBarrel("export const values = { [oldQuery()]: 1 };")],
  ["escaped namespace", fromBarrel("export const api = legacy;", "* as legacy")],
  [
    "unregistered deprecated wrapper",
    fromBarrel(`
     /** @deprecated Use workers. */
     export function wrapper() { return oldQuery(); }`),
  ],
])("rejects a bundled %s without allowing it to hide the live operation", (_name, consumer) => {
  const result = inspectBarrel(consumer);
  expectViolations(result, /src\/consumer.ts:\d+:\d+: bundled runtime reference/);
  expect(result.operations.has(legacyFile)).toBe(false);
  expect(result.operations.get(secondFile)).toEqual(new Set([second]));
});

it("checks same-file calls and propagates reachability through reviewed wrappers", () => {
  const result = inspect(
    {
      "extensions/plugin/runtime.ts": `import { ${second} } from '../../src/sessions/session-upstream-links.js'; ${second}();`,
    },
    `${legacy}\nimport { ${second} } from '../sessions/session-upstream-links.js';
    function bundled() { return ${second}(); }`,
  );
  expect(result.operations.size).toBe(0);
  expectViolations(
    result,
    "extensions/plugin/runtime.ts:",
    `${legacyFile}:`,
    `${legacyFile}:${first}: reviewed compatibility operation is reachable`,
  );
});

it("permits a deprecated API only from an exact reviewed one-shot entry", () => {
  const doctorFile = "src/flows/doctor-tool-schema-projection.ts";
  const doctor = `import { ${first} } from '../plugin-sdk/sqlite-runtime-legacy.js';
    export function collectAgentRuntimeToolSchemaFindings() { return ${first}(); }`;
  const inspectDoctor = (file: string, source: string) =>
    inspectSources(
      { [legacyFile]: legacy, [file]: source },
      (candidate) => candidate === doctorFile,
      (candidate, operation) =>
        candidate === doctorFile && operation === "collectAgentRuntimeToolSchemaFindings"
          ? "T3"
          : undefined,
    );
  expect(inspectDoctor(doctorFile, doctor).violations).toEqual([]);
  expect(
    inspectDoctor(
      doctorFile,
      `export async function collectAgentRuntimeToolSchemaFindings() {
        const { ${first} } = await import('../plugin-sdk/sqlite-runtime-legacy.js');
        return ${first}();
      }`,
    ).violations,
  ).toEqual([]);
  for (const [file, source] of [
    [doctorFile, doctor.replace("collectAgentRuntimeToolSchemaFindings", "unreviewed")],
    ["src/flows/unreviewed.ts", doctor],
    [doctorFile, doctor.replace(`return ${first}()`, `return () => ${first}()`)],
  ] as const) {
    expectViolations(inspectDoctor(file, source), "bundled runtime reference");
  }
});

const mixedReceiverFile = "src/gateway/model-account-connect.ts";
const mixedReceiver = `
  import { readKernel } from '../session-kernel.js';
  export function createModelAccountConnectService() {
    const readLegacy = () => readKernel();
    return {
      /** @deprecated Await listLinksAsync. */
      listLinks() { return readLegacy(); },
      async listLinksAsync() { return executeSqliteQuerySync(query); },
    };
  }
`;

it.each([
  ["direct call", "service.listLinks();"],
  ["escaped member", "register(service.listLinks);"],
])("rejects a bundled %s to a reviewed deprecated member", (_label, use) => {
  const result = inspectKernel({
    [mixedReceiverFile]: mixedReceiver,
    "src/consumer.ts": `import { createModelAccountConnectService } from './gateway/model-account-connect.js';
      const service = createModelAccountConnectService(); ${use}`,
  });
  expectConsumerRejected(result, kernelFile, mixedReceiverFile);
});

it("requires the reviewed member itself to remain deprecated", () => {
  const result = inspectKernel({
    [mixedReceiverFile]: mixedReceiver.replace("@deprecated", "Legacy:"),
  });
  expect(result.operations.has(kernelFile)).toBe(false);
  expect(result.violations).toEqual([
    `${mixedReceiverFile}:createModelAccountConnectService.listLinks: reviewed compatibility operation must be @deprecated`,
  ]);
});

it("keeps a local legacy helper live when an async sibling calls it", () => {
  const result = inspectKernel({
    [mixedReceiverFile]: mixedReceiver.replace(
      "async listLinksAsync() { return executeSqliteQuerySync(query); }",
      "async listLinksAsync() { return readLegacy(); }",
    ),
  });
  expect(result.operations.has(kernelFile)).toBe(false);
  expect(result.operations.get(mixedReceiverFile)?.has("createModelAccountConnectService")).toBe(
    false,
  );
});

it("isolates reviewed members when a legacy wrapper and live factory share their receiver", () => {
  const result = inspectKernel({
    [mixedReceiverFile]: mixedReceiver,
    [secondFile]: `
      import { createModelAccountConnectService } from '../gateway/model-account-connect.js';
      /** @deprecated Use the worker API. */
      export function ${second}() { return createModelAccountConnectService(); }
    `,
    "src/consumer.ts": `
      import { createModelAccountConnectService } from './gateway/model-account-connect.js';
      createModelAccountConnectService().listLinksAsync();
    `,
  });
  expectClosed(result, mixedReceiverFile, [
    "createModelAccountConnectService.listLinks",
    "createModelAccountConnectService.readLegacy",
  ]);
});

const bindingServiceFile = "src/infra/outbound/session-binding-service.ts";
const bindingService = `
  import { readKernel } from '../../session-kernel.js';
  type LegacyService = { listBySession: () => number };
  type Service = LegacyService & { listBySessionAsync: () => Promise<number> };
  const DEFAULT_SESSION_BINDING_SERVICE: Service = {
    /** @deprecated Await listBySessionAsync. */
    listBySession: () => readKernel(),
    listBySessionAsync: async () => 1,
  };
  export function getService(): Service { return DEFAULT_SESSION_BINDING_SERVICE; }
`;

it("isolates a typed singleton's deprecated member while its async API stays live", () => {
  const result = inspectKernel({
    [bindingServiceFile]: bindingService,
    "src/consumer.ts": `
      import { getService } from './infra/outbound/session-binding-service.js';
      getService().listBySessionAsync();
    `,
  });
  expectClosed(result, bindingServiceFile, ["DEFAULT_SESSION_BINDING_SERVICE.listBySession"]);
});

const pluginStateLegacyFile = "src/plugin-state/plugin-state-store.legacy.ts";
const legacyStoreMethods = ["lookupMany", "consume", "clear"];
const legacyStore = `
  import { readKernel } from '../session-kernel.js';
  export type Store<T> = {
    ${legacyStoreMethods.map((name) => `${name}?: (value: T) => number;`).join("\n")}
    lookup(): number;
    entries(): number;
  };
  export function createSyncKeyedStore<T>(): Required<Store<T>> {
    return {
      ${legacyStoreMethods
        .map(
          (name) =>
            `/** @deprecated Await the V2 store. */ ${name}(value) { return readKernel(); },`,
        )
        .join("\n")}
      lookup() { return 1; },
      entries() { return 1; },
    };
  }
  export declare const runtime: { openSyncKeyedStore<T>(): Store<T> };
`;

function inspectStore(consumer: string) {
  return kernelResult(legacyStore, consumer, pluginStateLegacyFile);
}

it.each([
  ["Required factory", "createSyncKeyedStore<number>()"],
  ["runtime contract", "runtime.openSyncKeyedStore<number>()"],
])("guards every legacy store member through the %s", (_label, factory) => {
  for (const escape of [false, true]) {
    const result = inspectStore(`
        import { createSyncKeyedStore, runtime } from './plugin-state/plugin-state-store.legacy.js';
        const store = ${factory};
        ${legacyStoreMethods.map((name) => (escape ? `retain(store.${name});` : `store.${name}(1);`)).join("\n")}
      `);
    expect(result.operations.has(kernelFile)).toBe(false);
    expect(result.violations).toHaveLength(legacyStoreMethods.length);
    for (const name of legacyStoreMethods) {
      expect(result.violations).toContainEqual(
        expect.stringContaining(`createSyncKeyedStore.${name}`),
      );
    }
  }
});

it("batches shorthand receiver types while rejecting typed receiver and parameter escapes", () => {
  const batches = vi.spyOn(API.prototype, "batch");
  const queries: ts.Node[] = [];
  const facts = new Map<string, Readonly<Record<string, string | number>>>();
  const symbolNodes: ts.Node[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(Checker.prototype, "getTypeAtLocation")!;
  const symbolDescriptor = Object.getOwnPropertyDescriptor(
    Checker.prototype,
    "getSymbolAtLocation",
  )!;
  try {
    Object.defineProperty(Checker.prototype, "getSymbolAtLocation", {
      ...symbolDescriptor,
      get(this: Checker) {
        const query: Checker["getSymbolAtLocation"] = symbolDescriptor.get!.call(this);
        const observed = Object.assign(
          ((input: ts.Node | readonly ts.Node[]) => {
            symbolNodes.push(...(Array.isArray(input) ? input : [input as ts.Node]));
            return Array.isArray(input) ? query(input) : query(input as ts.Node);
          }) as Checker["getSymbolAtLocation"],
          { gen: query.gen.bind(query) },
        );
        Object.defineProperty(this, "getSymbolAtLocation", { configurable: true, value: observed });
        return observed;
      },
    });
    Object.defineProperty(Checker.prototype, "getTypeAtLocation", {
      ...descriptor,
      get(this: Checker) {
        const query: Checker["getTypeAtLocation"] = descriptor.get!.call(this);
        const record = (input: ts.Node | readonly ts.Node[]) => {
          const nodes = Array.isArray(input) ? input : [input as ts.Node];
          queries.push(...nodes.filter(ts.isObjectBindingPattern));
        };
        const observed = Object.assign(
          ((input: ts.Node | readonly ts.Node[]) => {
            record(input);
            return Array.isArray(input) ? query(input) : query(input as ts.Node);
          }) as Checker["getTypeAtLocation"],
          {
            *gen(input: ts.Node | readonly ts.Node[]) {
              record(input);
              return yield* Array.isArray(input) ? query.gen(input) : query.gen(input as ts.Node);
            },
          },
        );
        Object.defineProperty(this, "getTypeAtLocation", { configurable: true, value: observed });
        return observed;
      },
    });
    const consumers = Array.from({ length: 337 }, (_, index) => `src/consumer-${index}.ts`);
    const result = inspectDatabaseWorkerBoundaries(
      process.cwd(),
      new Map([
        [kernelFile, kernel],
        [pluginStateLegacyFile, legacyStore],
        [
          "src/consumer.ts",
          `import { createSyncKeyedStore, type Store } from './plugin-state/plugin-state-store.legacy.js';
          const { lookupMany, consume, clear } = createSyncKeyedStore<number>();
          consume(1);
          export function receive({ lookupMany, consume, clear }: Store<number>) {
            retain(lookupMany, consume, clear);
          }`,
        ],
        ...consumers.map((file): [string, string] => [
          file,
          `import type { Store } from './plugin-state/plugin-state-store.legacy.js';
          export function receive({ lookupMany, consume, clear }: Store<number>) {
            retain(lookupMany, consume, clear);
          }`,
        ]),
        [
          "src/unrelated.ts",
          `export function unrelated({ consume, clear }: { consume: () => void; clear: () => void }) {
            consume(); clear();
          }
          export function missing({ lookupMany }: {}) { lookupMany(); }`,
        ],
      ]),
      undefined,
      undefined,
      false,
      (phase, observed) => {
        if (observed) {
          facts.set(phase, observed);
        }
      },
    );
    const methods = legacyStoreMethods.map((name) => `createSyncKeyedStore.${name}`);
    expect(result.violations).toHaveLength((consumers.length + 2) * methods.length);
    for (const file of ["src/consumer.ts", ...consumers]) {
      for (const method of methods) {
        expect(result.violations).toContainEqual(
          expect.stringMatching(new RegExp(`^${file.replaceAll(".", "\\.")}:.*${method}$`)),
        );
      }
    }
    expect(result.operations.has(kernelFile)).toBe(false);
    expect(queries).toHaveLength(consumers.length + 4);
    expect(new Set(queries).size).toBe(queries.length);
    const members = queries
      .filter(ts.isObjectBindingPattern)
      .flatMap((pattern) =>
        pattern.elements.flatMap((element) => (element.name ? [element.name] : [])),
      );
    expect(members).toHaveLength((consumers.length + 2) * methods.length + 3);
    const memberNodes = new Set<ts.Node>(members);
    const unresolved = symbolNodes.filter((node) => memberNodes.has(node));
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]?.getText()).toBe("lookupMany");
    expect(unresolved[0]?.getSourceFile().fileName).toMatch(/unrelated\.ts$/);
    const project = facts.get("project")!;
    const sourceRegistration = facts.get("sources-registration")!;
    const before = facts.get("binding-forwarding")!;
    const after = facts.get("reference-prefetch")!;
    const complete = facts.get("graph-classification")!;
    expect(before.timingSample).toBe("current");
    expect(after.timingSample).toBe("current");
    expect(complete.timingSample).toBe("current");
    const sourceRequests = Number(sourceRegistration.requestCount) - Number(project.requestCount);
    const referenceRequests = Number(after.requestCount) - Number(before.requestCount);
    console.info(
      "database member query work",
      JSON.stringify({
        patterns: queries.length,
        members: members.length,
        sourceRequests,
        referenceRequests,
        sourceRegistration,
        complete,
      }),
    );
    expect(sourceRequests).toBeLessThan(consumers.length);
    expect(referenceRequests).toBeLessThan(consumers.length);
    expect(
      batches.mock.calls.every((generators: readonly unknown[]) => generators.length <= 256),
    ).toBe(true);
  } finally {
    batches.mockRestore();
    Object.defineProperty(Checker.prototype, "getTypeAtLocation", descriptor);
    Object.defineProperty(Checker.prototype, "getSymbolAtLocation", symbolDescriptor);
  }
});

it("keeps scalar authority and unguarded projection reads independent of guarded store members", () => {
  const result = inspectStore(`
      import { createSyncKeyedStore } from './plugin-state/plugin-state-store.legacy.js';
      const store = createSyncKeyedStore<number>();
      const { lookup } = store;
      lookup();
      store.entries();
    `);
  expectClosed(
    result,
    pluginStateLegacyFile,
    legacyStoreMethods.map((name) => `createSyncKeyedStore.${name}`),
  );
});

it("does not trust a same-named deprecated member on another factory", () => {
  const result = inspectKernel({
    [mixedReceiverFile]: `${mixedReceiver}
      export function createOtherService() {
        return {
          /** @deprecated Await listLinksAsync. */
          listLinks() { return readKernel(); },
        };
      }`,
  });
  expect(result.operations.has(kernelFile)).toBe(false);
  expect(result.operations.get(mixedReceiverFile)?.has("createOtherService.listLinks")).toBe(false);
});

it.each([
  [
    "namespace binding",
    `const { queryAsync } = await import('./plugin-sdk/barrel.js'); await queryAsync();`,
  ],
  ["inline property", `await (await import('./plugin-sdk/barrel.js')).queryAsync();`],
  ["inline element", `await (await import('./plugin-sdk/barrel.js'))['queryAsync']();`],
])("allows a statically selected async dynamic import via %s", (_label, consumer) => {
  const result = inspectBarrel(
    consumer,
    `${barrel}\nexport async function queryAsync() { return 1; }`,
  );
  expect(result.violations).toEqual([]);
});

it.each([".oldQuery", "['oldQuery']", "[key]"])(
  "rejects a legacy or computed member from an inline dynamic import: %s",
  (selector) => {
    const result = inspectBarrel(
      `const key = 'oldQuery'; (await import('./plugin-sdk/barrel.js'))${selector}();`,
    );
    expectConsumerRejected(result);
  },
);

it("follows renamed namespace reexports and default exports", () => {
  const result = inspectBarrel(
    `
      import query, { old as api } from './plugin-sdk/barrel.js';
      api.${first}();
      query();
    `,
    `export * as old from './sqlite-runtime-legacy.js';
      export { ${second} as default } from '../sessions/session-upstream-links.js';`,
  );
  expect(result.operations.size).toBe(0);
  expect(result.violations).toHaveLength(2);
});

it.each(["openclaw/plugin-sdk", "@openclaw/plugin-sdk"])(
  "resolves the root SDK alias %s",
  (specifier) => {
    const result = inspect({
      "src/plugin-sdk/index.ts": `export { ${first} as oldQuery } from './sqlite-runtime-legacy.js';`,
      "src/consumer.ts": `import { oldQuery } from '${specifier}'; oldQuery();`,
    });
    expectViolations(result, "src/consumer.ts:");
  },
);

it("does not read missing compatibility files from the current checkout", () => {
  expect(inspectDatabaseWorkerBoundaries(process.cwd(), new Map())).toEqual({
    operations: new Map(),
    callLocations: new Map(),
    nonRuntimeOperations: new Map(),
    nonRuntimeCallLocations: new Map(),
    violations: [],
  });
});

const sharedOwner = deprecated("return readKernel();");
function receiverOwner(read = "read() { return readKernel(); }", extra = "") {
  return deprecated(`return { ${read}, ${extra} };`);
}

it("proves a transitive mixed kernel with only worker and deprecated callers", () => {
  const result = inspect({
    [secondFile]: sharedOwner,
    [kernelFile]: `import { leaf } from './leaf.js';
      export function readKernel() { return leaf(); }`,
    "src/leaf.ts": `export function leaf() { return 1; }`,
    "src/reader.worker.ts": `import { readKernel as read } from './session-kernel.js'; read();`,
  });
  expectClosed(result);
  expect(result.operations.get("src/leaf.ts")).toEqual(new Set(["leaf"]));
});

function deprecatedClass(member: string, heritage = "") {
  return `import { readKernel } from '../session-kernel.js';
      class Base {}
      /** @deprecated Use workers. */
      export class ${second} ${heritage} { ${member} }`;
}

it.each([
  ["worker callback", "register(readKernel)", false],
  ["worker arrow", "register(() => readKernel())", false],
  ["deprecated callback", "register(() => readKernel())", true],
  ["returned registration", "return register(() => readKernel())", true],
])("keeps an escaped %s live", (_label, registration, isDeprecated) => {
  const result = inspectKernel({
    [secondFile]: isDeprecated ? deprecated(`${registration};`) : sharedOwner,
    ...(isDeprecated
      ? {}
      : {
          "src/reader.worker.ts": `import { readKernel } from './session-kernel.js';
      ${registration};`,
        }),
  });
  expect(result.operations.has(kernelFile)).toBe(false);
});

it.each([
  ["object method", deprecated("return { read() { return readKernel(); } };")],
  ["arrow property", deprecated("return { read: () => readKernel() };")],
  ["function property", deprecated("return { read: function () { return readKernel(); } };")],
  ["returned arrow", deprecated("return () => readKernel();")],
  ["returned function", deprecated("return function () { return readKernel(); };")],
  [
    "class receiver",
    deprecatedClass(`constructor() { readKernel(); }
        read() { return readKernel(); }`),
  ],
])("proves kernels reached only through a deprecated %s", (_label, source) => {
  const result = kernelResult(source);
  expectClosed(result);
  expect(result.operations.get(secondFile)?.has(second)).toBe(true);
});

it.each([
  ["direct factory call", fromReceiver(`${second}().read();`)],
  ["aliased factory call", fromReceiver("create().read();", `${second} as create`)],
  [
    "reexported factory call",
    fromReceiver("create().read();", "create", "./plugin-sdk/receivers.js"),
  ],
  [
    "SDK subpath factory call",
    fromReceiver("create().read();", "create", "openclaw/plugin-sdk/receivers"),
  ],
  [
    "scoped SDK subpath factory call",
    fromReceiver("create().read();", "create", "@openclaw/plugin-sdk/receivers"),
  ],
  [
    "dynamic factory call",
    `const { create } = await import('./plugin-sdk/receivers.js'); create().read();`,
  ],
  ["returned object escape", fromReceiver(`register(${second}());`)],
])("keeps a receiver family live after a bundled %s", (_label, consumer) => {
  const result = inspectKernel({
    [secondFile]: receiverOwner(),
    "src/plugin-sdk/receivers.ts": `export { ${second} as create } from '../sessions/session-upstream-links.js';`,
    "src/consumer.ts": consumer,
  });
  expectConsumerRejected(result, kernelFile, secondFile);
});

it.each<[string, string, Record<string, string>]>([
  ...[
    ["arrow", "read: () => readKernel()"],
    ["function", "read: function () { return readKernel(); }"],
  ].map(([kind, read]): [string, string, Record<string, string>] => [
    `escaped ${kind} property`,
    secondFile,
    { [secondFile]: receiverOwner(read, "start() { register(this.read); }") },
  ]),
  [
    "unregistered nondeprecated factory",
    "src/receiver.ts",
    {
      "src/receiver.ts": `import { readKernel } from './session-kernel.js';
      export function createReceiver() { return { read() { return readKernel(); } }; }`,
    },
  ],
  [
    "receiver escaped by a deprecated wrapper",
    secondFile,
    {
      [secondFile]: receiverOwner(),
      [legacyFile]: `import { ${second} } from '../sessions/session-upstream-links.js';
      /** @deprecated Use workers. */
      export function ${first}() {
        const receiver = ${second}();
        register(receiver.read);
      }`,
    },
  ],
])("keeps the %s live without inventing a factory caller", (_label, file, sources) => {
  const result = inspectKernel(sources);
  expectLive(result, kernelFile, file);
  expect(result.violations).toEqual([]);
});

it.each([
  ["construction", "new Receiver().read();"],
  ["inheritance", "export class ActiveReceiver extends Receiver {}"],
])("rejects bundled %s of a deprecated class receiver", (_label, consumer) => {
  const result = kernelResult(
    deprecatedClass("read() { return readKernel(); }"),
    fromReceiver(consumer, `${second} as Receiver`),
  );
  expectConsumerRejected(result, kernelFile, secondFile);
});

it.each([
  ["inheritance", "extends Base", "read() { return readKernel(); }"],
  ["field initializer", "", "read = () => readKernel();"],
  ["computed member name", "", "[readKernel()]() { return readKernel(); }"],
  ["static block", "", "static { readKernel(); } read() { return readKernel(); }"],
  ["decorated member", "", "@decorate read() { return readKernel(); }"],
  [
    "decorated parameter",
    "",
    "constructor(@decorate value: unknown) {} read() { return readKernel(); }",
  ],
])("keeps deprecated classes with %s live", (_label, heritage, member) => {
  const result = kernelResult(deprecatedClass(member, heritage));
  expectLive(result, kernelFile, secondFile);
  expect(result.violations).toEqual([]);
});

it("rejects a deprecated factory reached through a live receiver method", () => {
  const result = inspectKernel({
    [secondFile]: deprecated("return createReceiver();", "createReceiver", "../receiver.js"),
    "src/receiver.ts": `import { readKernel } from './session-kernel.js';
      import { ${first} } from './plugin-sdk/sqlite-runtime-legacy.js';
      export function createReceiver() {
        return { read() { ${first}(); return readKernel(); } };
      }
      export async function createReceiverAsync() { return createReceiver(); }`,
  });
  expectLive(result, kernelFile, "src/receiver.ts", legacyFile);
  expect(result.operations.get(secondFile)).toEqual(new Set([second]));
  expectViolations(result, `${legacyFile}:${first}:`);
});

it("records SQL inside a closed receiver method as compatibility-only", () => {
  const result = inspect({
    [secondFile]: `/** @deprecated Use workers. */
export function ${second}() {
  return { read() { return executeSqliteQuerySync(query); } };
}`,
  });
  expect(result.operations.get(secondFile)?.has(`${second}.read`)).toBe(true);
  expect(result.callLocations.get(secondFile)).toEqual(new Set(["3:28"]));
  expect(result.violations).toEqual([]);
});

it("rejects a reviewed API escaped by a discovered helper", () => {
  const result = inspect({
    [secondFile]: deprecated("helper();", "helper", "../helper.js"),
    "src/helper.ts": `import { ${first} } from './plugin-sdk/sqlite-runtime-legacy.js';
      export function helper() { register(${first}); }`,
  });
  expect(result.operations.has(legacyFile)).toBe(false);
  expectViolations(result, "src/helper.ts:");
});

it("records direct call locations but excludes nested callback SQL", () => {
  const result = inspect(
    {},
    `/** @deprecated Use workers. */
export function ${first}() {
  executeSqliteQuerySync(query);
  register(() => executeSqliteQuerySync(query));
}`,
  );
  expect(result.callLocations.get(legacyFile)).toEqual(new Set(["3:3", "4:3"]));
});

it("records profile reads inside the exact synchronous alias resolver", () => {
  const profileFile = "src/state/user-profiles-internal.ts";
  const result = inspect(
    {
      [profileFile]: `function readResolvedUserProfile(id, read) { return read(id); }
export function selectResolvedUserProfile() {
  return readResolvedUserProfile('id', (id) => executeSqliteQueryTakeFirstSync(db, query));
}`,
    },
    `import { selectResolvedUserProfile } from '../state/user-profiles-internal.js';
/** @deprecated Use workers. */
export function ${first}() { return selectResolvedUserProfile(); }`,
  );
  expect(result.violations).toEqual([]);
  expect(result.callLocations.get(profileFile)).toEqual(new Set(["1:53", "3:10", "3:48"]));
});

it.each([
  ["readPluginState", true],
  ["writePluginState", true],
  ["runSqliteDeferredTransactionSync", false],
  ["runSqliteReadSnapshotSync", false],
] as const)(
  "follows inline callbacks through %s but keeps escaped callbacks live",
  (scope, plugin) => {
    const transactionFile = "src/infra/sqlite-transaction.ts";
    const pluginStateFile = "src/plugin-state/plugin-state-store.sqlite.ts";
    const entryFile = plugin ? pluginStateFile : "src/transaction-reader.ts";
    const entry = plugin ? "accessPluginState" : "read";
    const inspectCallback = (callback: string, otherArgument = plugin ? "'failed'" : "db") =>
      inspect(
        {
          [kernelFile]: kernel,
          ...(!plugin && {
            [transactionFile]: `export function ${scope}(db, callback) { return callback(); }`,
          }),
          [entryFile]: plugin
            ? `import { readKernel } from '../session-kernel.js';
function ${scope}(operation, message, callback) { return callback(); }
export function accessPluginState() { return ${scope}('lookup', ${otherArgument}, ${callback}); }`
            : `const { ${scope}: enterScope } = await import('./infra/sqlite-transaction.js');
import { readKernel } from './session-kernel.js';
export function read() { return enterScope(${otherArgument}, ${callback}); }`,
        },
        `import { ${entry} } from '../${entryFile.slice(4).replace(/\.ts$/, ".js")}';
/** @deprecated Use workers. */
export function ${first}() { return ${entry}(); }`,
      );

    const callback = "() => { readKernel(); readKernel(); return readKernel(); }";
    expectClosed(inspectCallback(callback));
    const misplaced = inspectCallback(callback, "() => readKernel()");
    expect(misplaced.operations.has(kernelFile)).toBe(false);
    expect(misplaced.callLocations.get(entryFile)?.size).toBe(plugin ? 5 : 4);
    expect(inspectCallback("() => () => readKernel()").operations.has(kernelFile)).toBe(false);
  },
);

it("reuses raw compiler symbols across graph phases without freezing forwarded bindings", () => {
  const counts = new Map<ts.Node, number>();
  const batches: (readonly ts.Node[])[] = [];
  const unresolved = new Set<ts.Node>();
  const descriptor = Object.getOwnPropertyDescriptor(Checker.prototype, "getSymbolAtLocation")!;
  try {
    Object.defineProperty(Checker.prototype, "getSymbolAtLocation", {
      ...descriptor,
      get(this: Checker) {
        const query: Checker["getSymbolAtLocation"] = descriptor.get!.call(this);
        const observed = Object.assign(
          ((input: ts.Node | readonly ts.Node[]) => {
            const nodes = Array.isArray(input) ? input : [input as ts.Node];
            batches.push(nodes);
            const result = Array.isArray(input) ? query(input) : query(input as ts.Node);
            const symbols = Array.isArray(result) ? result : [result];
            for (const [index, node] of nodes.entries()) {
              counts.set(node, (counts.get(node) ?? 0) + 1);
              if (!symbols[index]) {
                unresolved.add(node);
              }
            }
            return result;
          }) as Checker["getSymbolAtLocation"],
          { gen: query.gen.bind(query) },
        );
        Object.defineProperty(this, "getSymbolAtLocation", { configurable: true, value: observed });
        return observed;
      },
    });
    const scan = (body: string, observer?: InspectOptions[5]) =>
      inspectDatabaseWorkerBoundaries(
        process.cwd(),
        new Map(
          Object.entries({
            [kernelFile]: kernel,
            "src/infra/sqlite-transaction.ts":
              "export function runSqliteReadSnapshotSync(db, callback) { return callback(); }",
            "src/transaction-reader.ts": `const { runSqliteReadSnapshotSync: enterScope } = await import('./infra/sqlite-transaction.js');
import { readKernel } from './session-kernel.js';
export function read() { return enterScope(db, () => { ${body} }); }`,
            [legacyFile]: `import { read } from '../transaction-reader.js';
/** @deprecated Use workers. */
export function ${first}() { return read(); }`,
          }),
        ),
        undefined,
        undefined,
        false,
        observer,
      );
    const phases: string[] = [];
    expectClosed(
      scan(
        'void [{ readKernel: 1 }, { "readKernel": 2 }]; readKernel(); return readKernel();',
        (phase) => {
          phases.push(phase);
          throw new Error("observer failed");
        },
      ),
    );
    expect(phases).toEqual([
      "inputs",
      "project",
      "sources-prefetch",
      "sources-registration",
      "closure-expansion",
      "binding-forwarding",
      "reference-prefetch",
      "caller-classification",
      "graph-classification",
      "close",
    ]);
    expect(scan("readKernel(); missing(() => ({ readKernel }));").operations.has(kernelFile)).toBe(
      false,
    );
    expect(
      [...counts.keys()].some(
        (node) => node.parent && ts.isShorthandPropertyAssignment(node.parent),
      ),
    ).toBe(false);
    expect(
      [...counts.keys()].filter(
        (node) => node.parent && ts.isPropertyAssignment(node.parent) && node.parent.name === node,
      ),
    ).toEqual([]);
    expect(
      [...counts.keys()].filter((node) => node.getText() === "readKernel").length,
    ).toBeGreaterThan(1);
    expect([...unresolved].some((node) => node.getText() === "missing")).toBe(true);
    const consumers = Array.from({ length: 257 }, (_, index) => `src/reader-${index}.ts`);
    const result = inspectDatabaseWorkerBoundaries(
      process.cwd(),
      new Map([
        [legacyFile, legacy],
        ...consumers.map((file): [string, string] => [
          file,
          `import { ${first} } from './plugin-sdk/sqlite-runtime-legacy.js'; ${first}(); missing.${first}();`,
        ]),
      ]),
      undefined,
      undefined,
      false,
    );
    expect(result.violations).toHaveLength(consumers.length);
    const credentialResult = inspectSources({
      "src/state/user-model-accounts.ts": "export function connectUserModelAccount() {}",
      "src/credential-consumer.ts": `
        const accounts = await import('./state/user-model-accounts.js');
        accounts.connectUserModelAccount();
      `,
    });
    expect(credentialResult.violations).toEqual([
      expect.stringContaining("unreviewed personal credential writer reference"),
    ]);
    expect(batches.every((nodes) => nodes.length <= 256)).toBe(true);
    expect(
      batches.some(
        (nodes) =>
          new Set(
            nodes
              .filter(ts.isPropertyAccessExpression)
              .map((node) => node.getSourceFile().fileName),
          ).size > 1,
      ),
    ).toBe(true);
    expect([...counts.values()]).toEqual([...counts.values()].map(() => 1));
    expect(
      inspectStore(`declare const store: {}; const { consume } = store; consume(1);`).violations,
    ).toEqual([]);
    expect(
      [...counts.keys()].filter(
        (node) =>
          ts.isIdentifier(node) && node.text === "consume" && ts.isBindingElement(node.parent),
      ),
    ).toHaveLength(1);
  } finally {
    Object.defineProperty(Checker.prototype, "getSymbolAtLocation", descriptor);
  }
});

it("does not confuse a nested function path with a live top-level namesake", () => {
  const result = inspect({
    [secondFile]: deprecated("wrapper();", "wrapper", "../wrapper.js"),
    "src/wrapper.ts": `export function wrapper() {
      const local = () => { function same() { return 1; } return 1; };
      return local;
    }
    export function same() { return 2; }`,
  });
  expect(result.operations.get("src/wrapper.ts")?.has("same")).toBe(false);
});

const maintenanceFile = "src/state/openclaw-state-db-maintenance.ts";
const maintenanceSource = `
export function writeCurrentStateSchemaMetadata() { return persistSchema(); }
function persistSchema() { return executeSqliteQuerySync(query); }
export function runStateSchemaMigrationTransaction(db, path, operation) { return operation(); }
`;
const doctorSource = `
  import { writeCurrentStateSchemaMetadata, runStateSchemaMigrationTransaction } from '../state/openclaw-state-db-maintenance.js';
  export function doctor() {
    return runStateSchemaMigrationTransaction(db, path, () => writeCurrentStateSchemaMetadata());
  }
`;
const workerSchemaWrite = `import { writeCurrentStateSchemaMetadata } from './state/openclaw-state-db-maintenance.js';
      writeCurrentStateSchemaMetadata();`;

function schemaCaller(name: string, body = "write()") {
  return `import { writeCurrentStateSchemaMetadata as write } from '../state/openclaw-state-db-maintenance.js';
    export function ${name}() { return ${body}; }`;
}

function inspectMaintenance(extra: Record<string, string> = {}) {
  return inspectSources(
    { [maintenanceFile]: maintenanceSource, "src/commands/doctor.ts": doctorSource, ...extra },
    (file) =>
      file.startsWith("src/commands/") || file.includes("migration") || file.endsWith(".worker.ts"),
    (file) =>
      file === "src/commands/doctor.ts"
        ? "T3"
        : file === "src/read.worker.ts" || file === "src/state/user-github-connections.worker.ts"
          ? "W"
          : undefined,
  );
}

it("proves maintenance-only kernels through the exact synchronous migration scope", () => {
  const result = inspectMaintenance({
    "src/read.worker.ts": workerSchemaWrite,
  });
  expect(result.violations).toEqual([]);
  expect(result.operations.size).toBe(0);
  expect(result.nonRuntimeOperations.get(maintenanceFile)).toEqual(
    new Map([
      ["writeCurrentStateSchemaMetadata", "T3"],
      ["persistSchema", "T3"],
    ]),
  );
  expect(result.nonRuntimeCallLocations.get(maintenanceFile)).toEqual(new Set(["2:60", "3:35"]));
});

it.each([
  ["Gateway caller", "src/gateway/consumer.ts", schemaCaller("handle")],
  ["escaped Doctor callback", "src/commands/doctor.ts", schemaCaller("doctor", "() => write()")],
  ["migration filename lead", "src/infra/state-migrations.unreviewed.ts", schemaCaller("migrate")],
  [
    "SDK reexport",
    "src/plugin-sdk/schema.ts",
    `export { writeCurrentStateSchemaMetadata } from '../state/openclaw-state-db-maintenance.js';`,
  ],
  [
    "same-named callback scope from another module",
    "src/commands/doctor.ts",
    doctorSource.replace(
      "writeCurrentStateSchemaMetadata, runStateSchemaMigrationTransaction",
      "writeCurrentStateSchemaMetadata",
    ) + `import { runStateSchemaMigrationTransaction } from '../impostor.js';`,
    {
      "src/impostor.ts": `export function runStateSchemaMigrationTransaction(db, path, operation) { return operation; }`,
    },
  ],
  [
    "unreviewed worker-named wrapper called by the Gateway",
    "src/unregistered.worker.ts",
    `import { writeCurrentStateSchemaMetadata } from './state/openclaw-state-db-maintenance.js';
      export function writeSchema() { return writeCurrentStateSchemaMetadata(); }`,
    {
      "src/gateway/consumer.ts": `import { writeSchema } from '../unregistered.worker.js';
      export function handle() { return writeSchema(); }`,
    },
  ],
] satisfies [string, string, string, Record<string, string>?][])(
  "keeps maintenance candidates live after a %s",
  (_label, file, source, extra?: Record<string, string>) => {
    const result = inspectMaintenance({ [file]: source, ...extra });
    expect(result.violations).toEqual([]);
    expect(result.nonRuntimeOperations.has(maintenanceFile)).toBe(false);
  },
);

it("classifies a shared kernel with exclusively worker callers as worker-owned", () => {
  const result = inspectMaintenance({
    "src/commands/doctor.ts": "export {};",
    "src/read.worker.ts": workerSchemaWrite,
  });
  expect(result.nonRuntimeOperations.get(maintenanceFile)).toEqual(
    new Map([
      ["writeCurrentStateSchemaMetadata", "W"],
      ["persistSchema", "W"],
    ]),
  );
});

it.each([
  {
    entryFile: "src/state/user-profiles.ts",
    entry: "ensureProfileForTailscaleIdentity",
    workerFile: "src/state/user-profiles.worker.ts",
    kernelFile: "src/state/user-profile-mutation.ts",
    kernel: "runUserProfileWriteTransaction",
    source: `import { runUserProfileWriteTransaction } from './user-profile-mutation.js';
      export function ensureProfileForTailscaleIdentity() { return runUserProfileWriteTransaction(); }`,
    kernelSource: `export function runUserProfileWriteTransaction() { return executeSqliteQuerySync(query); }`,
  },
  {
    entryFile: "src/state/user-profile-github-identity.ts",
    entry: "readUserProfileGitHubCommand",
    workerFile: "src/state/user-profile-read.worker.ts",
    kernelFile: "src/state/user-profile-github-identity.ts",
    kernel: "selectStoredGitHubIdentities",
    source: `function selectStoredGitHubIdentities() { return executeSqliteQuerySync(query); }
      function resolveCachedGitHubIdentityInDatabase() { return selectStoredGitHubIdentities(); }
      export function readUserProfileGitHubCommand() { return resolveCachedGitHubIdentityInDatabase(); }`,
    kernelSource: undefined,
  },
])("proves the profile worker chain through $entry", (fixture) => {
  const sources = {
    [fixture.entryFile]: fixture.source,
    [fixture.workerFile]: `import { ${fixture.entry} } from './${fixture.entryFile.split("/").at(-1)!.replace(".ts", ".js")}';
        export const handlers = { run: () => ${fixture.entry}() };`,
  };
  if (fixture.kernelSource) {
    sources[fixture.kernelFile] = fixture.kernelSource;
  }
  const inspectProfileChain = () =>
    inspectSources(
      sources,
      () => false,
      (file) => (file === fixture.workerFile ? "W" : undefined),
    );
  expect(
    inspectProfileChain().nonRuntimeOperations.get(fixture.kernelFile)?.get(fixture.kernel),
  ).toBe("W");

  sources["src/gateway/handler.ts"] =
    `import { ${fixture.entry} } from '../state/${fixture.entryFile.split("/").at(-1)!.replace(".ts", ".js")}';
      export function handle() { return ${fixture.entry}(); }`;
  expect(
    inspectProfileChain().nonRuntimeOperations.get(fixture.kernelFile)?.has(fixture.kernel),
  ).not.toBe(true);
});

it("uses reviewed worker ownership for its complete handler table", () => {
  const file = "src/state/user-github-connections.worker.ts";
  const handler = `import { writeCurrentStateSchemaMetadata } from './openclaw-state-db-maintenance.js';
    export const userGitHubConnectionOperations = {
      "userGitHubConnections.mutate": () => writeCurrentStateSchemaMetadata(),
    } satisfies Handlers;`;
  const result = inspectMaintenance({ "src/commands/doctor.ts": "export {};", [file]: handler });
  expect(
    result.nonRuntimeOperations.get(maintenanceFile)?.get("writeCurrentStateSchemaMetadata"),
  ).toBe("W");
  for (const [caller, source] of [
    [file, handler.replace("userGitHubConnections.mutate", "unregistered")],
    [file, handler.replace("userGitHubConnectionOperations", "unregistered")],
    ["src/state/unregistered.worker.ts", handler],
  ] as const) {
    const escaped = inspectMaintenance({
      "src/commands/doctor.ts": "export {};",
      [caller]: source,
    });
    expect(escaped.nonRuntimeOperations.has(maintenanceFile)).toBe(caller === file);
  }
});

const channelAuthorityFile = "src/gateway/channel-operator-authority.ts";
const profileEmailsFile = "src/state/user-profiles-internal.ts";
const adminReceiver = "captureLinkedOperatorAdmin";
const adminCaller = "resolveChannelOperatorAdminAuthority";

function identityCaller(caller: string, call: string) {
  return `export function ${caller}() {
      const prepared = resolveChannelOperatorIdentityFacts();
      return ${call};
    }`;
}

function inspectChannelAuthority(source: string, extra: Record<string, string> = {}) {
  return inspectSources(
    {
      [profileEmailsFile]: `export function selectUserProfileEmails() { return executeSqliteQuerySync(query); }`,
      [channelAuthorityFile]: `import { selectUserProfileEmails } from '../state/user-profiles-internal.js';
          function resolveChannelOperatorIdentityFacts() {
            return { isCurrent: () => selectUserProfileEmails() };
          }
          ${source}`,
      ...extra,
    },
    () => false,
    (file, operation) =>
      file === channelAuthorityFile &&
      [
        "resolveChannelOperatorAdminAuthority",
        "resolveUpdateChannelOperatorAdminIdentityAuthority",
      ].includes(operation)
        ? "T3"
        : undefined,
  );
}

it.each([
  [adminCaller, adminReceiver],
  ["resolveUpdateChannelOperatorAdminIdentityAuthority", "captureLinkedOperatorAdminIdentity"],
])("proves the retained identity callback at %s", (caller, receiver) => {
  const source = `
    function ${receiver}(cfg, linked, isCurrent) { return { isCurrent }; }
    ${identityCaller(caller, `${receiver}(null, null, prepared.isCurrent)`)}
  `;
  const result = inspectChannelAuthority(source);
  expect(result.nonRuntimeOperations.get(profileEmailsFile)?.get("selectUserProfileEmails")).toBe(
    "T3",
  );
  const liveSibling = inspectChannelAuthority(`${source}
    export function handle() { return resolveChannelOperatorIdentityFacts().isCurrent; }
  `);
  expect(liveSibling.nonRuntimeOperations.has(profileEmailsFile)).toBe(false);
});

it.each([
  ["runtime caller", "handle", `${adminReceiver}(null, null, prepared.isCurrent)`],
  ["wrong argument", adminCaller, `${adminReceiver}(null, prepared.isCurrent, null)`],
  ["unknown consumer", adminCaller, "save(prepared.isCurrent)"],
])("keeps an identity callback live after a %s", (_label, caller, call) => {
  const result = inspectChannelAuthority(`
    function ${adminReceiver}(cfg, linked, isCurrent) { return { isCurrent }; }
    function save(value) { return value; }
    ${identityCaller(caller, call)}
  `);
  expect(result.nonRuntimeOperations.has(profileEmailsFile)).toBe(false);
});

it("rejects a same-named identity consumer from another module", () => {
  const result = inspectChannelAuthority(
    `import { ${adminReceiver} } from './unreviewed.js';
    ${identityCaller(adminCaller, `${adminReceiver}(null, null, prepared.isCurrent)`)}`,
    {
      "src/gateway/unreviewed.ts": `export function captureLinkedOperatorAdmin(cfg, linked, isCurrent) { return isCurrent; }`,
    },
  );
  expect(result.nonRuntimeOperations.has(profileEmailsFile)).toBe(false);
});
