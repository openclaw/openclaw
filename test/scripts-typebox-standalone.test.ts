import vm from "node:vm";
import { build, transform } from "esbuild";
import { Type } from "typebox";
import { Build, type XSchema } from "typebox/schema";
import { describe, expect, it, vi } from "vitest";
import {
  compileStandaloneValidators,
  emitStandaloneValidatorSource,
  type StandaloneValidatorOptions,
} from "../scripts/lib/typebox-standalone.mts";

async function standaloneCheck(schema: XSchema, options?: StandaloneValidatorOptions) {
  const source = await compileStandaloneValidators([{ name: "check", schema }], options);
  const compiled = await transform(source, { format: "cjs", loader: "js" });
  const sandbox = { module: { exports: {} }, TextEncoder, TextDecoder };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  expect(() => vm.runInContext('Function("return 1")()', context)).toThrow(
    "Code generation from strings disallowed",
  );
  new vm.Script(compiled.code).runInContext(context);
  const check: unknown = Reflect.get(sandbox.module.exports, "check");
  if (typeof check !== "function") {
    throw new Error("Standalone validator did not export its check");
  }
  return (value: unknown): boolean => check(value) === true;
}

const prototypeValue = (beta = 2) => ({ ["__proto__"]: { kind: "data" }, alpha: 1, beta });
const literals = [
  "Guard.CodePointCount",
  "Hashing.Hash",
  "Function('return 1')",
  "import('example')",
];
const sharedOptions = { shareSchemaFunctions: true, hoistSchemaFunctions: true };
const cases: Array<[name: string, schema: XSchema, accepted: unknown[], rejected: unknown[]]> = [
  ["decimal multiples", Type.Number({ multipleOf: 0.01 }), [0, 1.2, 0.29], [0.001, 1.234, "1.20"]],
  [
    "structural constants and own prototype-looking keys independent of property order",
    { const: prototypeValue() },
    [prototypeValue(), { beta: 2, alpha: 1, ["__proto__"]: { kind: "data" } }],
    [
      prototypeValue(3),
      { ...prototypeValue(), extra: true },
      { __proto__: { kind: "data" }, alpha: 1, beta: 2 },
    ],
  ],
  [
    "literal data containing compiler helper names",
    Type.Union([
      ...literals.map((literal) => Type.Literal(literal)),
      Type.String({ pattern: "^Guard\\.NotAHelper$" }),
    ]),
    [...literals, "Guard.NotAHelper"],
    ["CodePointCount", "Hash", "NotAHelper"],
  ],
  [
    "Unicode length and escaped regular-expression literals",
    Type.String({ pattern: String.raw`^(?:/|\n|\u2028|🐚)+$`, minLength: 1, maxLength: 4 }),
    ["/", "\n", "\u2028", "🐚🐚🐚🐚"],
    ["", "x", "🐚🐚🐚🐚🐚"],
  ],
  [
    "built-in format assertions",
    Type.String({ format: "uuid" }),
    ["337c6f6a-39aa-4c69-b969-e6c2d9d309c8"],
    ["not-a-uuid", 42],
  ],
  [
    "local reference targets",
    {
      type: "object",
      $defs: { word: { type: "string", minLength: 2 } },
      properties: { word: { $ref: "#/$defs/word" } },
      required: ["word"],
      additionalProperties: false,
    },
    [{ word: "ok" }],
    [{ word: "x" }, { word: 42 }, { word: "ok", extra: true }],
  ],
  [
    "references into nested legacy resources",
    {
      $id: "https://example.test/root",
      $defs: { word: { $id: "word", type: "string", minLength: 2 } },
      type: "object",
      properties: { word: { $ref: "word" } },
      required: ["word"],
      additionalProperties: false,
    },
    [{ word: "ok" }],
    [{ word: "x" }, { word: 42 }, { word: "ok", extra: true }],
  ],
  [
    "recursive resource references",
    {
      $id: "https://example.test/tree",
      type: "object",
      properties: { value: { type: "string" }, next: { $ref: "#" } },
      required: ["value"],
      additionalProperties: false,
    },
    [{ value: "leaf" }, { value: "root", next: { value: "leaf" } }],
    [{ value: 42 }, { value: "root", next: { value: 42 } }],
  ],
  [
    "structural array uniqueness",
    Type.Array(Type.Object({ value: Type.Number() }), { uniqueItems: true }),
    [[{ value: 1 }, { value: 2 }]],
    [[{ value: 1 }, { value: 1 }]],
  ],
  [
    "exactly-one union counts",
    {
      oneOf: [
        { type: "number", minimum: 0 },
        { type: "number", maximum: 10 },
      ],
    },
    [-1, 11],
    [5, "5"],
  ],
  [
    "bounded contains counts",
    { type: "array", contains: { const: 1 }, minContains: 2, maxContains: 3 },
    [
      [1, 1],
      [1, 0, 1, 1],
    ],
    [[1], [1, 1, 1, 1], [0, 0]],
  ],
  [
    "unevaluated properties without leaking evaluation state between inputs",
    {
      allOf: [{ type: "object", properties: { value: { type: "number" } } }],
      unevaluatedProperties: false,
    },
    [{ value: 1 }],
    [{ value: 1, extra: true }, { value: "wrong" }],
  ],
];

describe("standalone TypeBox checks", () => {
  it("avoids rescanning the shared definition graph for every local reference", async () => {
    const entries = Array.from({ length: 32 }, (_, index) => ({
      name: `check${index}`,
      schema: Type.Object({ kind: Type.Literal(index), value: Type.String() }),
    }));
    const ownNames = Object.getOwnPropertyNames;
    let graphWalks = 0;
    const names = vi.spyOn(Object, "getOwnPropertyNames").mockImplementation((value) => {
      if (value && typeof value === "object" && "$defs" in value && "$ref" in value) {
        graphWalks++;
      }
      return ownNames(value);
    });
    let source: string;
    try {
      source = await compileStandaloneValidators(entries, sharedOptions);
    } finally {
      names.mockRestore();
    }
    expect(source).toContain("check31");
    expect(graphWalks).toBeLessThanOrEqual(2);
  });

  it("emits the same shared module regardless of earlier compilations", async () => {
    const entries = [{ name: "check", schema: Type.Array(Type.Number(), { minItems: 1 }) }];
    const first = await compileStandaloneValidators(entries, sharedOptions);
    expect(await compileStandaloneValidators(entries, sharedOptions)).toBe(first);
    Build(Type.Object({}, { propertyNames: { type: "string" } }));
    expect(await compileStandaloneValidators(entries, sharedOptions)).toBe(first);
  });

  it("lets consumers tree-shake unused checks from a shared schema pool", async () => {
    const marker = "unused-predicate-must-not-load";
    const source = await compileStandaloneValidators(
      [
        { name: "keep", schema: Type.String() },
        { name: "discard", schema: Type.Literal(marker) },
      ],
      sharedOptions,
    );
    expect(source).toContain(marker);
    const bundled = await build({
      stdin: { contents: 'export { keep } from "validators";', loader: "js" },
      bundle: true,
      format: "esm",
      write: false,
      plugins: [
        {
          name: "generated-validators",
          setup(builder) {
            builder.onResolve({ filter: /^validators$/ }, () => ({
              path: "validators",
              namespace: "generated",
            }));
            builder.onLoad({ filter: /.*/, namespace: "generated" }, () => ({
              contents: source,
              loader: "js",
            }));
          },
        },
      ],
    });
    expect(bundled.outputFiles[0]?.text).not.toContain(marker);
  });

  it.each(cases)(
    "preserves %s with runtime code generation disabled",
    async (_name, schema, accepted, rejected) => {
      for (const options of [{}, { shareSchemaFunctions: true }, sharedOptions]) {
        const check = await standaloneCheck(schema, options);
        for (const value of accepted) {
          expect(check(value)).toBe(true);
        }
        for (const value of rejected) {
          expect(check(value)).toBe(false);
        }
      }
    },
  );

  it("counts matches without writing reducer parameters", async () => {
    const schema: XSchema = {
      type: "array",
      contains: { oneOf: [{ const: 1 }, { type: "integer", minimum: 1 }] },
      minContains: 1,
      maxContains: 2,
      uniqueItems: true,
    };
    for (const options of [{}, sharedOptions]) {
      const source = await compileStandaloneValidators([{ name: "check", schema }], options);
      expect(source).toContain("?result+1:result,0)");
      expect(source).not.toContain("++result");
    }
    const schemaWithCapture = Type.Refine(Type.Integer(), (value) => value >= 0);
    await expect(
      compileStandaloneValidators([{ name: "check", schema: schemaWithCapture }], {
        externals: new Map([
          [
            schemaWithCapture["~refine"][0],
            "{ check: value => { let result = value; return ++result > 0; } }",
          ],
        ]),
      }),
    ).rejects.toThrow("Unsupported TypeBox counting reducer shape");
  });

  it("requires a static owner for refinement captures instead of dropping their constraint", async () => {
    const schema = Type.Refine(Type.Integer(), (value) => value >= 0);
    await expect(compileStandaloneValidators([{ name: "check", schema }])).rejects.toThrow(
      "unsupported standalone external value",
    );
    await expect(
      compileStandaloneValidators([{ name: "check", schema }], {
        externals: new Map([
          [schema["~refine"][0], "{ check: new Function('value', 'return value >= 0') }"],
        ]),
      }),
    ).rejects.toThrow("codegen-free");
    const check = await standaloneCheck(schema, {
      shareSchemaFunctions: true,
      externals: new Map([[schema["~refine"][0], "{ check: value => value >= 0 }"]]),
    });
    expect(check(0)).toBe(true);
    expect(check(-1)).toBe(false);
    expect(check(0.5)).toBe(false);
  });

  it("rejects cyclic captures instead of emitting a different data constraint", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(() => emitStandaloneValidatorSource("check", "", [cycle], "value => true")).toThrow(
      "unsupported standalone external value",
    );
  });

  it("shares schema functions when all entries reference the same context object and rejects distinct contexts", async () => {
    const sharedContext: Record<string, XSchema> = {
      SharedPayload: Type.Object(
        { id: Type.String({ minLength: 1 }) },
        { additionalProperties: false },
      ),
    };
    const entries = [
      { name: "first", schema: Type.Ref("SharedPayload"), context: sharedContext },
      { name: "second", schema: Type.Ref("SharedPayload"), context: sharedContext },
    ];
    const sharedSource = await compileStandaloneValidators(entries, sharedOptions);
    const unsharedSource = await compileStandaloneValidators(entries);
    expect(sharedSource.length).toBeLessThan(unsharedSource.length);
    const compiled = await transform(sharedSource, { format: "cjs", loader: "js" });
    const sandbox = { module: { exports: {} }, TextEncoder, TextDecoder };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    new vm.Script(compiled.code).runInContext(ctx);
    const first = Reflect.get(sandbox.module.exports, "first") as (value: unknown) => boolean;
    const second = Reflect.get(sandbox.module.exports, "second") as (value: unknown) => boolean;
    expect(first({ id: "a" })).toBe(true);
    expect(second({ id: "b" })).toBe(true);
    expect(first({ id: "" })).toBe(false);
    expect(second({ id: "a", extra: 1 })).toBe(false);

    await expect(
      compileStandaloneValidators(
        [
          { name: "first", schema: Type.Ref("SharedPayload"), context: sharedContext },
          { name: "second", schema: Type.Ref("SharedPayload"), context: { ...sharedContext } },
        ],
        sharedOptions,
      ),
    ).rejects.toThrow("without distinct per-entry contexts");
  });
});
