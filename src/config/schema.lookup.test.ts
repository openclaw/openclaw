import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildConfigSchemaCore,
  classifyConfigSchemaPathSegment,
  lookupConfigSchema,
} from "./schema.js";

const MOUNT = "plugins.entries.probe.config";

function probe(configSchema: Record<string, unknown>) {
  return buildConfigSchemaCore({ plugins: [{ id: "probe", configSchema }] });
}

function lookupProbe(configSchema: Record<string, unknown>, path: string) {
  return lookupConfigSchema(probe(configSchema), path ? `${MOUNT}.${path}` : MOUNT);
}

function describeProbe(configSchema: Record<string, unknown>, path: string) {
  const result = lookupProbe(configSchema, path);
  return (
    result && {
      schema: result.schema,
      children: result.children.map(({ hint: _hint, hintPath: _hintPath, ...child }) => child),
    }
  );
}

function lookupBundled(id: string, path: string) {
  const manifest = JSON.parse(
    fs.readFileSync(
      new URL(`../../extensions/${id}/openclaw.plugin.json`, import.meta.url),
      "utf8",
    ),
  ) as { configSchema: Record<string, unknown> };
  return lookupConfigSchema(
    buildConfigSchemaCore({ plugins: [{ id, configSchema: manifest.configSchema }] }),
    `plugins.entries.${id}.config.${path}`,
  );
}

describe("config schema lookup through plugin references", () => {
  it("describes the bundled IMAP account and its referenced settings", () => {
    const account = lookupBundled("imap", "accounts.main");
    expect(account?.schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(account?.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "host", type: "string", required: true }),
        expect.objectContaining({ key: "watch", type: "object", hasChildren: true }),
        expect.objectContaining({ key: "password", required: true, hasChildren: true }),
      ]),
    );
    expect(lookupBundled("imap", "accounts.main.watch.pollSeconds")?.schema).toEqual({
      type: "integer",
      minimum: 15,
    });
    expect(lookupBundled("imap", "accounts.main.password.source")?.schema).toMatchObject({
      enum: ["env", "file", "exec", "store"],
    });
    expect(lookupBundled("imap", "accounts.main.addressTokens.0.token")?.schema).toEqual({
      type: "string",
      minLength: 1,
    });
    expect(lookupBundled("imap", "accounts.main.unknown")).toBeNull();
  });

  it("resolves the bundled voice-call per-number tts reference to its sibling setting", () => {
    const shared = lookupBundled("voice-call", "tts");
    const perNumber = lookupBundled("voice-call", "numbers.+15550001234.tts");
    expect(shared?.children.length).toBeGreaterThan(0);
    expect(perNumber?.schema).toEqual(shared?.schema);
    expect(perNumber?.children.map(({ key }) => key)).toEqual(
      shared?.children.map(({ key }) => key),
    );
  });

  const text = { type: "string", minLength: 2 };
  const account = {
    type: "object",
    required: ["name"],
    properties: { name: text, tags: { type: "array", items: text } },
  };
  const compose = (ref: (name: "text" | "account") => Record<string, unknown>) => ({
    type: "object",
    properties: {
      direct: ref("account"),
      byId: { type: "object", additionalProperties: ref("account") },
      byPattern: { type: "object", patternProperties: { "^x-": ref("account") } },
      list: { type: "array", items: ref("account") },
      tuple: { type: "array", items: [{ type: "integer" }, ref("text")] },
      either: { anyOf: [{ type: "string" }, ref("account")] },
      one: { oneOf: [ref("account"), { type: "null" }] },
      all: { allOf: [ref("account"), { properties: { extra: ref("text") } }] },
    },
  });
  const referenced = {
    ...compose((name) => ({ $ref: `#/$defs/${name}` })),
    $defs: { text, account },
  };
  const inline = compose((name) => (name === "text" ? text : account));

  it.each([
    "",
    "direct",
    "direct.name",
    "direct.tags.0",
    "byId",
    "byId.main",
    "byId.main.name",
    "byPattern",
    "byPattern.x-a.tags",
    "list",
    "list.0",
    "list[*].name",
    "tuple",
    "tuple.0",
    "tuple.1",
    "either",
    "either.name",
    "one",
    "one.tags",
    "all",
    "all.name",
    "all.extra",
    "all.unknown",
  ])("matches the schema written in place at %j", (path) => {
    expect(describeProbe(referenced, path)).toEqual(describeProbe(inline, path));
  });

  it("follows reference chains, legacy definitions, and a referenced root", () => {
    const schema = {
      $ref: "#/definitions/root",
      definitions: {
        root: { type: "object", properties: { mode: { $ref: "#/definitions/alias" } } },
        alias: { $ref: "#/definitions/mode", $id: "#alias", description: "Alias text" },
        mode: { type: "string", enum: ["a", "b"], description: "Target text" },
      },
    };
    expect(lookupProbe(schema, "")?.children.map(({ key }) => key)).toEqual(["mode"]);
    expect(lookupProbe(schema, "mode")?.schema).toEqual({
      type: "string",
      enum: ["a", "b"],
      description: "Alias text",
    });
  });

  it("keeps references it cannot replace exactly as unresolved nodes", () => {
    const schema = {
      type: "object",
      properties: {
        constrained: { $ref: "#/$defs/text", maxLength: 4 },
        missing: { $ref: "#/$defs/missing" },
        cycle: { $ref: "#/$defs/loop" },
        remote: { $ref: "https://example.test/schema" },
        nested: {
          $id: "https://example.test/nested",
          type: "object",
          properties: { agents: { $ref: "#/properties/agents" } },
        },
      },
      $defs: { text, loop: { $ref: "#/$defs/loop" } },
    };
    expect(lookupProbe(schema, "constrained")?.schema).toEqual({ maxLength: 4 });
    for (const path of ["missing", "cycle", "remote", "nested.agents"]) {
      expect(lookupProbe(schema, path)).toMatchObject({ schema: {}, children: [] });
    }
  });

  it("keeps a nested resource's reference out of the config root", () => {
    const channel = { type: "object", properties: { token: text } };
    const alias = { $ref: "#/properties/channels/properties/chat" };
    const schema = {
      type: "object",
      properties: {
        nested: {
          $id: "https://example.test/nested",
          type: "object",
          properties: {
            channels: { type: "object", properties: { chat: { type: "boolean" } } },
            alias,
            either: { anyOf: [alias, { type: "null" }] },
          },
        },
        shared: { $ref: "#/$defs/holder/properties/inner" },
      },
      $defs: {
        holder: {
          $id: "https://example.test/holder",
          properties: { inner: { type: "object", properties: { alias } } },
        },
      },
    };
    const response = buildConfigSchemaCore({
      plugins: [{ id: "probe", configSchema: schema }],
      channels: [{ id: "chat", configSchema: channel }],
    });
    expect(lookupConfigSchema(response, "channels.chat.token")?.schema).toEqual(text);
    for (const path of ["nested.alias", "shared.alias"]) {
      expect(lookupConfigSchema(response, `${MOUNT}.${path}`)).toMatchObject({
        schema: {},
        children: [],
      });
    }
    expect(lookupConfigSchema(response, `${MOUNT}.nested.alias.token`)).toBeNull();
    expect(lookupConfigSchema(response, `${MOUNT}.nested.either.token`)).toBeNull();
  });

  it("follows only the references that schema composition rebased", () => {
    const schema = {
      type: "object",
      properties: {
        channels: { type: "object", properties: { mode: text } },
        plain: { $ref: "#/properties/channels" },
        encoded: { $ref: "#%2Fproperties%2Fchannels" },
      },
    };
    expect(lookupProbe(schema, "plain.mode")?.schema).toEqual(text);
    expect(lookupProbe(schema, "encoded")).toMatchObject({ schema: {}, children: [] });
    expect(lookupProbe(schema, "encoded.mode")).toBeNull();
  });

  it("limits how much referenced schemas can add to one reply", () => {
    const field = { type: "string", enum: ["x".repeat(20_000)] };
    const ref = { $ref: "#/$defs/shared" };
    const schema = {
      type: "object",
      properties: {
        ...Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`field${i}`, ref])),
        composed: { allOf: Array.from({ length: 2_000 }, () => ref) },
      },
      $defs: { shared: { type: "object", properties: { field }, additionalProperties: field } },
    };
    for (const path of ["", "composed"]) {
      const result = lookupProbe(schema, path);
      expect(result).not.toBeNull();
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1024 * 1024);
    }
    expect(lookupProbe(schema, "")?.children[0]).toMatchObject({ key: "field0", type: "object" });
    expect(lookupProbe(schema, "field1999")?.schema).toMatchObject({ type: "object" });
    expect(lookupProbe(schema, "field1999.field")?.schema).toEqual(field);
  });

  it("stops copying referenced schemas once the byte budget is used up exactly", () => {
    const padded = (length: number) => ({ type: "string", enum: ["x".repeat(length)] });
    const overhead = JSON.stringify(padded(0)).length;
    for (const [size, copies] of [
      [32 * 1024 + 2, 8],
      [32 * 1024 + 3, 7],
    ] as const) {
      const schema = {
        type: "object",
        properties: {
          composed: { allOf: Array.from({ length: 100 }, () => ({ $ref: "#/$defs/shared" })) },
        },
        $defs: { shared: padded(size - overhead) },
      };
      const allOf = lookupProbe(schema, "composed")?.schema.allOf as
        | { type?: string }[]
        | undefined;
      expect(allOf?.filter(({ type }) => type === "string")).toHaveLength(copies);
    }
  });

  it("keeps room for later references when one does not fit", () => {
    const large = { type: "string", enum: ["x".repeat(32 * 1024)] };
    const small = { type: "integer", minimum: 15 };
    const ref = (name: string, title?: string) => ({
      $ref: `#/$defs/${name}`,
      ...(title && { title }),
    });
    const anyOf = [
      ...Array.from({ length: 8 }, () => ref("large")),
      ref("small"),
      ref("large", "Large"),
      ref("small", "Small"),
    ];
    const schema = {
      type: "object",
      properties: { composed: { anyOf } },
      $defs: { large, small },
    };
    expect(lookupProbe(schema, "composed")?.schema.anyOf).toEqual([
      ...Array.from({ length: 7 }, () => large),
      {},
      small,
      { title: "Large" },
      { ...small, title: "Small" },
    ]);
  });

  it("counts only text that the reply contains toward the size limit", () => {
    const replaced = "r".repeat(140_000);
    const nested = "n".repeat(100_000);
    const schema = {
      type: "object",
      properties: {
        composed: {
          anyOf: [
            { $ref: "#/$defs/number", description: "First" },
            { $ref: "#/$defs/number", description: "Second" },
            { $ref: "#/$defs/outer" },
            { $ref: "#/$defs/outer" },
          ],
        },
      },
      $defs: {
        number: { type: "integer", minimum: 15, description: replaced },
        outer: { anyOf: [{ $ref: "#/$defs/number", description: nested }] },
      },
    };
    const number = { type: "integer", minimum: 15 };
    expect(lookupProbe(schema, "composed")?.schema.anyOf).toEqual([
      { ...number, description: "First" },
      { ...number, description: "Second" },
      { anyOf: [{ ...number, description: nested }] },
      { anyOf: [{ ...number, description: nested }] },
    ]);
  });

  it("bounds the work for large references that do not fit", () => {
    const names = Array.from({ length: 1_500 }, (_, i) => `field${i}`);
    const wide = {
      type: "object",
      properties: Object.fromEntries(names.map((name) => [name, { type: "string", title: name }])),
    };
    const anyOf = names.map((title) => ({ $ref: "#/$defs/wide", title }));
    const schema = { type: "object", properties: { composed: { anyOf } }, $defs: { wide } };
    const startedAt = performance.now();
    const result = lookupProbe(schema, "composed");
    expect(result?.schema.anyOf).toHaveLength(names.length);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1024 * 1024);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("describes every child however large the referenced schemas are", () => {
    const large = { type: "string", enum: ["x".repeat(32 * 1024)] };
    const refs = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`field${i}`, { $ref: "#/$defs/large" }]),
    );
    const watch = { type: "object", properties: { pollSeconds: { type: "integer" } } };
    const settings = {
      type: "object",
      additionalProperties: false,
      properties: {
        advanced: { type: "object", properties: refs },
        ...refs,
        watch: { $ref: "#/$defs/watch" },
        composed: { allOf: [...Object.values(refs), { $ref: "#/$defs/watch" }] },
      },
    };
    const schema = { type: "object", properties: { settings }, $defs: { large, watch } };
    const result = lookupProbe(schema, "settings");
    expect(result?.schema).toEqual({ type: "object", additionalProperties: false });
    expect(result?.children).toMatchObject([
      { key: "advanced", type: "object", hasChildren: true },
      ...Object.keys(refs).map((key) => ({ key, type: "string", hasChildren: false })),
      { key: "watch", type: "object", hasChildren: true },
      { key: "composed", hasChildren: true },
    ]);
  });

  it("bounds the work for aliases that share a wide schema", () => {
    const names = Array.from({ length: 1_400 }, (_, i) => `alias${i}`);
    const $defs = {
      ...Object.fromEntries(names.map((name) => [name, { $ref: "#/$defs/wide" }])),
      wide: { allOf: names.map((_, i) => ({ $ref: `#/$defs/leaf${i}` })) },
      ...Object.fromEntries(names.map((_, i) => [`leaf${i}`, text])),
    };
    const properties = Object.fromEntries(names.map((name) => [name, { $ref: `#/$defs/${name}` }]));
    const startedAt = performance.now();
    const result = lookupProbe(
      { type: "object", additionalProperties: false, properties, $defs },
      "",
    );
    expect(result?.children).toHaveLength(names.length);
    expect(result?.children.some(({ hasChildren }) => hasChildren)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it.each(["allOf", "anyOf", "oneOf"])(
    "keeps fields that %s already declares ahead of a referenced catch-all",
    (keyword) => {
      const timeout = { type: "integer", minimum: 1 };
      const watch = {
        type: "object",
        properties: { pollSeconds: { type: "integer", minimum: 15 } },
      };
      const declared = { type: "object", properties: { watch, timeout } };
      const schema = {
        type: "object",
        properties: {
          open: { [keyword]: [{ $ref: "#/$defs/open" }, declared] },
          typed: { [keyword]: [{ $ref: "#/$defs/typed" }, declared] },
        },
        $defs: {
          open: { type: "object", additionalProperties: {} },
          typed: { type: "object", additionalProperties: text },
        },
      };
      for (const path of ["open", "typed"]) {
        expect(lookupProbe(schema, `${path}.watch.pollSeconds`)?.schema).toEqual(
          watch.properties.pollSeconds,
        );
        expect(lookupProbe(schema, `${path}.timeout`)?.schema).toEqual(timeout);
      }
      expect(lookupProbe(schema, "open.other")?.schema).toEqual({});
      expect(lookupProbe(schema, "typed.other")?.schema).toEqual(text);
    },
  );

  it.each(["allOf", "anyOf", "oneOf"])(
    "finds fields declared behind a %s reference before any catch-all",
    (keyword) => {
      const pollSeconds = { type: "integer", minimum: 15 };
      const fallback = { type: "object", properties: { extra: text } };
      const refs = [{ $ref: "#/$defs/open" }, { $ref: "#/$defs/declared" }];
      const schema = {
        type: "object",
        properties: {
          open: { type: "object", additionalProperties: {}, [keyword]: [refs[1]] },
          typed: { type: "object", additionalProperties: fallback, [keyword]: [refs[1]] },
          refs: { [keyword]: refs },
          partial: { [keyword]: [refs[1], { properties: { watch: { title: "Watch" } } }] },
        },
        $defs: {
          open: { type: "object", additionalProperties: {} },
          declared: {
            type: "object",
            properties: { watch: { type: "object", properties: { pollSeconds } } },
          },
        },
      };
      expect(lookupProbe(schema, "partial.watch")?.schema).toEqual({ title: "Watch" });
      expect(lookupProbe(schema, "partial.watch.pollSeconds")?.schema).toEqual(pollSeconds);
      for (const path of ["open", "typed", "refs"]) {
        expect(lookupProbe(schema, `${path}.watch.pollSeconds`)?.schema).toEqual(pollSeconds);
        expect(lookupProbe(schema, `${path}.watch`)?.children).toMatchObject([
          { key: "pollSeconds", type: "integer" },
        ]);
      }
      expect(lookupProbe(schema, "open.other")?.schema).toEqual({});
      expect(lookupProbe(schema, "refs.other")?.schema).toEqual({});
      expect(lookupProbe(schema, "typed.other.extra")?.schema).toEqual(text);
      expect(lookupProbe(schema, "typed.watch.extra")?.schema).toEqual(text);
    },
  );

  it.each(["allOf", "anyOf", "oneOf"])(
    "keeps the first matching %s branch when an alias adds nothing for the field",
    (keyword) => {
      const entry = { type: "object", properties: { port: { type: "boolean" } } };
      const deadEnds = {
        cycle: { $ref: "#/$defs/cycle" },
        missing: { $ref: "#/$defs/nowhere" },
        remote: { $ref: "https://example.test/schema", description: "Remote" },
        encoded: { $ref: "#%2F$defs%2Fcycle" },
        nested: { $id: "nested", $anchor: "nested", $ref: "#/$defs/entry", description: "Nested" },
      };
      const definitions = {
        ...deadEnds,
        nestedChain: { $ref: "#/$defs/nested" },
        nestedLimit: { $id: "nested", $ref: "#/$defs/entry", minProperties: 1 },
        empty: {},
        unrelated: { type: "object", properties: { host: text } },
      };
      const branches = [
        { type: "object", additionalProperties: text },
        { type: "object", properties: { port: { type: "integer" } } },
      ];
      const schema = {
        type: "object",
        properties: Object.fromEntries(
          Object.keys(definitions).flatMap((name) => {
            const alias = { $ref: `#/$defs/${name}`, title: "Alias" };
            return [
              [name, { [keyword]: [...branches, alias] }],
              [`${name}Alias`, alias],
            ];
          }),
        ),
        $defs: { ...definitions, entry },
      };
      for (const name of Object.keys(definitions)) {
        expect(lookupProbe(schema, `${name}.port`)?.schema).toEqual(text);
        expect(lookupProbe(schema, `${name}.port.value`)).toBeNull();
      }
      for (const name of [...Object.keys(deadEnds), "nestedChain"]) {
        expect(lookupProbe(schema, `${name}Alias`)?.schema).toEqual({ title: "Alias" });
      }
    },
  );

  it.each(["allOf", "anyOf", "oneOf"])(
    "puts declared fields before a %s catch-all only if a reference declares the field",
    (keyword) => {
      const catchAll = { type: "object", additionalProperties: text };
      const port = { type: "object", properties: { value: { type: "integer" } } };
      const declared = { type: "object", properties: { port } };
      const schema = {
        type: "object",
        properties: {
          open: { [keyword]: [catchAll, declared, { $ref: "#/$defs/open" }] },
          declared: { [keyword]: [catchAll, { $ref: "#/$defs/declared" }] },
        },
        $defs: { open: { type: "object", additionalProperties: { type: "boolean" } }, declared },
      };
      expect(lookupProbe(schema, "open.port")?.schema).toEqual(text);
      expect(lookupProbe(schema, "open.port.value")?.schema).toEqual(port.properties.value);
      expect(lookupProbe(schema, "declared.port")?.children).toMatchObject([{ key: "value" }]);
      expect(lookupProbe(schema, "declared.other")?.schema).toEqual(text);
    },
  );

  it.each(["allOf", "anyOf", "oneOf"])(
    "tries every declaration of a field when %s contains references",
    (keyword) => {
      const pollSeconds = { type: "integer", minimum: 15 };
      const watch = (properties: Record<string, unknown>) => ({
        type: "object",
        properties: { watch: { type: "object", properties } },
      });
      const enabled = { type: "boolean" };
      const refs = [{ $ref: "#/$defs/first" }, { $ref: "#/$defs/second" }];
      const schema = {
        type: "object",
        properties: {
          refs: { [keyword]: refs },
          own: { ...watch({ enabled }), [keyword]: [refs[1]] },
          mixed: { [keyword]: [watch({ enabled }), refs[1]] },
          blocked: { type: "object", properties: { watch: false }, [keyword]: refs },
        },
        $defs: { first: watch({ enabled }), second: watch({ pollSeconds }) },
      };
      for (const path of ["refs", "own", "mixed"]) {
        expect(lookupProbe(schema, `${path}.watch.enabled`)?.schema).toEqual(enabled);
        expect(lookupProbe(schema, `${path}.watch.pollSeconds`)?.schema).toEqual(pollSeconds);
        expect(lookupProbe(schema, `${path}.watch.unknown`)).toBeNull();
      }
      expect(lookupProbe(schema, "blocked.watch")).toBeNull();
    },
  );

  it.each([
    [32, ["leaf"]],
    [33, []],
  ])("advertises only reachable children after a chain of %i references", (length, keys) => {
    const $defs: Record<string, unknown> = {
      [`link${length}`]: { type: "object", properties: { leaf: text } },
    };
    for (let link = 1; link < length; link += 1) {
      $defs[`link${link}`] = { $ref: `#/$defs/link${link + 1}` };
    }
    const chain = { $ref: "#/$defs/link1" };
    const schema = { type: "object", properties: { chain, list: { items: chain } }, $defs };
    for (const path of ["chain", "list.0"]) {
      expect(lookupProbe(schema, path)?.children.map(({ key }) => key)).toEqual(keys);
      expect(lookupProbe(schema, `${path}.leaf`)?.schema).toEqual(keys.length ? text : undefined);
    }
  });

  it("describes a constrained reference the same way through an alias as inline", () => {
    const constrained = {
      $ref: "#/$defs/base",
      type: "object",
      description: "constrained",
      properties: { mode: text },
    };
    const schema = {
      type: "object",
      properties: {
        inline: constrained,
        alias: { $ref: "#/$defs/constrained" },
        chained: { $ref: "#/$defs/hop", title: "Chained" },
        list: { type: "array", items: { $ref: "#/$defs/hop" } },
      },
      $defs: {
        base: { type: "object", properties: { id: text } },
        constrained,
        hop: { $ref: "#/$defs/constrained" },
      },
    };
    const direct = lookupProbe(schema, "inline");
    expect(direct?.children).toHaveLength(1);
    expect(lookupProbe(schema, "alias")?.schema).toEqual(direct?.schema);
    expect(lookupProbe(schema, "chained")?.schema).toEqual({ ...direct?.schema, title: "Chained" });
    for (const path of ["alias", "chained", "list.0"]) {
      expect(lookupProbe(schema, `${path}.mode`)?.schema).toEqual(text);
      expect(lookupProbe(schema, `${path}.id`)).toBeNull();
    }
  });

  it("searches inline fields of every branch that shares a constrained reference", () => {
    const branch = (name: string) => ({
      $ref: "#/$defs/base",
      properties: { [name]: { type: "string", description: name } },
    });
    const schema = {
      type: "object",
      properties: {
        setting: { allOf: [branch("name"), branch("label"), { $ref: "#/$defs/base" }] },
      },
      $defs: { base: { type: "object", properties: { id: text } } },
    };
    for (const name of ["name", "label"]) {
      expect(lookupProbe(schema, `setting.${name}`)?.schema).toEqual({
        type: "string",
        description: name,
      });
    }
    expect(lookupProbe(schema, "setting.id")?.schema).toEqual(text);
  });

  it("walks recursive references without expanding them forever", () => {
    const schema = {
      type: "object",
      properties: { tree: { $ref: "#/$defs/node" } },
      $defs: {
        node: {
          type: "object",
          properties: {
            name: text,
            next: { $ref: "#/$defs/node" },
            branches: { type: "array", items: { $ref: "#/$defs/node" } },
          },
        },
      },
    };
    const deep = lookupProbe(schema, "tree.next.branches.3.next");
    expect(deep?.children).toEqual([
      expect.objectContaining({ key: "name", type: "string", hasChildren: false }),
      expect.objectContaining({ key: "next", type: "object", hasChildren: true }),
      expect.objectContaining({ key: "branches", type: "array", hasChildren: true }),
    ]);
    expect(lookupProbe(schema, "tree.next.branches.3.next.name")?.schema).toEqual(text);
  });

  it("bounds the work for references that fan out", () => {
    const $defs: Record<string, unknown> = { level40: { properties: { leaf: text } } };
    for (let level = 0; level < 40; level += 1) {
      const next = { $ref: `#/$defs/level${level + 1}` };
      $defs[`level${level}`] = { allOf: Array.from({ length: 30 }, () => next) };
    }
    const schema = { type: "object", properties: { root: { $ref: "#/$defs/level0" } }, $defs };
    const startedAt = performance.now();
    expect(lookupProbe(schema, "root.leaf")?.schema).toEqual(text);
    expect(lookupProbe(schema, "root.unknown")).toBeNull();
    expect(lookupProbe(schema, "root")).not.toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("bounds the work for branches that declare the same field", () => {
    const names = Array.from({ length: 1_000 }, (_, index) => `branch${index}`);
    const branch = { type: "object", properties: { next: { $ref: "#/$defs/all" } } };
    const $defs = {
      ...Object.fromEntries(names.map((name) => [name, branch])),
      all: { allOf: names.map((name) => ({ $ref: `#/$defs/${name}` })) },
    };
    const schema = { type: "object", properties: { root: { $ref: "#/$defs/all" } }, $defs };
    const startedAt = performance.now();
    expect(lookupProbe(schema, "root.next.next.next.next")).not.toBeNull();
    expect(lookupProbe(schema, "root.next.next.next.next.unknown")).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("leaves path classification for config approvals unchanged", () => {
    const response = probe(referenced);
    const parent = [...MOUNT.split("."), "direct"];
    expect(classifyConfigSchemaPathSegment(response, parent, "name")).toBeNull();
  });
});
