import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ConfigUiHints } from "./schema.hints.js";
import { buildConfigSchemaCore } from "./schema.js";
import {
  classifyConfigSchemaPathSegment,
  lookupConfigSchema,
  resolveLookupChildSchema,
} from "./schema.lookup.js";
import type { ConfigJsonSchemaObject, ConfigSchemaResponse } from "./schema.shared.js";

function schemaResponse(schema: ConfigJsonSchemaObject): ConfigSchemaResponse {
  return { schema, uiHints: {}, version: "test", generatedAt: "test" };
}

describe("plugin config schema lookup", () => {
  it("exposes referenced IMAP account fields with their bounds and sensitive hints", () => {
    const imapManifest: {
      id: string;
      configSchema: ConfigJsonSchemaObject;
      uiHints: ConfigUiHints;
    } = JSON.parse(
      readFileSync(new URL("../../extensions/imap/openclaw.plugin.json", import.meta.url), "utf8"),
    );
    const response = buildConfigSchemaCore({
      plugins: [
        {
          id: imapManifest.id,
          configSchema: imapManifest.configSchema,
          configUiHints: imapManifest.uiHints,
        },
      ],
    });
    const accountPath = "plugins.entries.imap.config.accounts.main";
    const account = lookupConfigSchema(response, accountPath);

    expect(account?.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "host", type: "string", required: true }),
        expect.objectContaining({ key: "watch", type: "object", hasChildren: true }),
        expect.objectContaining({
          key: "password",
          hasChildren: true,
          hint: expect.objectContaining({ sensitive: true }),
        }),
      ]),
    );
    expect(lookupConfigSchema(response, `${accountPath}.watch.pollSeconds`)?.schema).toMatchObject({
      type: "integer",
      minimum: 15,
    });
    expect(lookupConfigSchema(response, `${accountPath}.senderAuth.min`)?.schema).toMatchObject({
      type: "string",
      enum: ["verified", "asserted", "unverified", "mutable"],
    });
    expect(
      lookupConfigSchema(response, `${accountPath}.addressTokens.0.token`)?.schema,
    ).toMatchObject({
      type: "string",
      minLength: 1,
    });
    expect(lookupConfigSchema(response, `${accountPath}.password.source`)?.schema).toMatchObject({
      type: "string",
      enum: ["env", "file", "exec", "store"],
    });
    expect(lookupConfigSchema(response, `${accountPath}.notAField`)).toBeNull();
    expect(lookupConfigSchema(response, `${accountPath}.watch.notAField`)).toBeNull();
    expect(lookupConfigSchema(response, `${accountPath}.host.nested`)).toBeNull();
    expect(classifyConfigSchemaPathSegment(response, accountPath.split("."), "watch")).toBe(
      "property",
    );
    expect(
      classifyConfigSchemaPathSegment(response, `${accountPath}.addressTokens`.split("."), "0"),
    ).toBe("array-index");
    expect(
      classifyConfigSchemaPathSegment(
        response,
        "plugins.entries.imap.config.accounts".split("."),
        "bad.name",
      ),
    ).toBe("invalid-record-key");
    expect(
      lookupConfigSchema(response, "plugins.entries.imap.config.accounts")?.schema,
    ).toMatchObject({
      additionalProperties: {
        properties: { watch: { properties: { pollSeconds: { type: "integer", minimum: 15 } } } },
      },
    });
  });

  it.each(["$defs", "definitions"])("keeps %s aliases scoped to their plugin fragment", (key) => {
    const response = schemaResponse({
      properties: {
        otherPlugin: {
          [key]: { value: { type: "boolean" } },
          properties: { setting: { $ref: `#/${key}/value` } },
        },
        plugin: {
          [key]: {
            value: { type: "string", minLength: 3 },
            alias: { $ref: `#/${key}/value` },
          },
          properties: { setting: { $ref: `#/${key}/alias`, description: "Plugin setting" } },
        },
      },
    });

    expect(lookupConfigSchema(response, "plugin.setting")?.schema).toEqual({
      type: "string",
      minLength: 3,
      description: "Plugin setting",
    });
    expect(lookupConfigSchema(response, "otherPlugin.setting")?.schema).toEqual({
      type: "boolean",
    });
    expect(response.schema.properties).toMatchObject({
      plugin: { properties: { setting: { $ref: `#/${key}/alias` } } },
    });
  });

  it.each(["$defs", "definitions"])("does not let nested %s shadow the fragment root", (key) => {
    const response = schemaResponse({
      [key]: { list: { type: "array", items: { type: "string" } } },
      properties: {
        block: {
          [key]: { list: { type: "object", properties: { note: { type: "number" } } } },
          properties: { values: { $ref: `#/${key}/list` } },
        },
      },
    });

    expect(lookupConfigSchema(response, "block")?.children).toEqual([
      expect.objectContaining({ key: "values", type: "array", hasChildren: true }),
    ]);
    expect(lookupConfigSchema(response, "block.values")?.schema).toEqual({
      type: "array",
      items: { type: "string" },
    });
    expect(lookupConfigSchema(response, "block.values.0")?.schema).toEqual({ type: "string" });
    expect(classifyConfigSchemaPathSegment(response, ["block", "values"], "0")).toBe("array-index");
    expect(lookupConfigSchema(response, "block.values.note")).toBeNull();
  });

  it("uses a nested resource's $id as its reference root", () => {
    const response = schemaResponse({
      $defs: { value: { type: "boolean" } },
      properties: {
        resource: {
          $id: "https://example.test/config.json",
          $defs: { value: { type: "string" } },
          properties: { setting: { $ref: "#/$defs/value" } },
        },
      },
    });

    expect(lookupConfigSchema(response, "resource.setting")?.schema).toEqual({ type: "string" });
  });

  it("leaves missing and cyclic references unresolved without hiding valid siblings", () => {
    const response = schemaResponse({
      $defs: {
        first: { $ref: "#/$defs/second" },
        second: { $ref: "#/$defs/first" },
        choice: {
          anyOf: [{ $ref: "#/$defs/choice" }, { properties: { value: { type: "number" } } }],
        },
      },
      properties: {
        missing: { $ref: "#/$defs/missing" },
        cyclic: { $ref: "#/$defs/first" },
        malformed: { $ref: "#/$defs/%", description: "Unsupported reference" },
        choice: { $ref: "#/$defs/choice" },
      },
    });

    expect(lookupConfigSchema(response, "missing")).toBeNull();
    expect(lookupConfigSchema(response, "cyclic")).toBeNull();
    expect(lookupConfigSchema(response, "malformed.value")).toBeNull();
    expect(lookupConfigSchema(response, "choice.value")?.schema).toEqual({ type: "number" });
    expect(classifyConfigSchemaPathSegment(response, ["choice"], "value")).toBe("property");
  });

  it("projects recursive definitions finitely while allowing concrete child lookups", () => {
    const response = schemaResponse({
      $defs: {
        node: {
          type: "object",
          properties: { label: { type: "string" }, next: { $ref: "#/$defs/node" } },
        },
      },
      properties: {
        nodes: { type: "object", additionalProperties: { $ref: "#/$defs/node" } },
      },
    });

    expect(lookupConfigSchema(response, "nodes")?.schema).toEqual({
      type: "object",
      additionalProperties: {
        type: "object",
        properties: { label: { type: "string" }, next: {} },
      },
    });
    expect(lookupConfigSchema(response, "nodes.main.next.label")?.schema).toEqual({
      type: "string",
    });
    expect(lookupConfigSchema(response, "nodes.main")?.children).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "next", hasChildren: true })]),
    );
  });

  it("applies constraints from both a reference and its siblings", () => {
    const response = schemaResponse({
      $defs: {
        token: { type: "string", minLength: 10, maxLength: 64, description: "Shared token" },
        account: {
          type: "object",
          required: ["host"],
          properties: { host: { type: "string" }, port: { type: "integer", minimum: 1 } },
        },
      },
      properties: {
        token: { $ref: "#/$defs/token", minLength: 1, maxLength: 32, description: "API token" },
        account: {
          $ref: "#/$defs/account",
          required: ["user"],
          properties: { user: { type: "string" }, port: { maximum: 65535 } },
        },
      },
    });

    expect(lookupConfigSchema(response, "token")?.schema).toEqual({
      type: "string",
      description: "API token",
      minLength: 10,
      maxLength: 32,
    });
    const account = lookupConfigSchema(response, "account");
    expect(account?.children.map(({ key, required }) => [key, required])).toEqual([
      ["host", true],
      ["port", false],
      ["user", true],
    ]);
    expect(lookupConfigSchema(response, "account.port")?.schema).toEqual({
      type: "integer",
      minimum: 1,
      maximum: 65535,
    });
  });

  it("applies sibling constraints to nested fields of a closed referenced object", () => {
    const response = schemaResponse({
      $defs: {
        account: {
          type: "object",
          additionalProperties: false,
          properties: {
            host: { type: "string" },
            watch: {
              type: "object",
              properties: { pollSeconds: { type: "integer", minimum: 15 } },
            },
          },
        },
      },
      properties: {
        accounts: {
          type: "object",
          additionalProperties: {
            $ref: "#/$defs/account",
            properties: {
              watch: { properties: { pollSeconds: { minimum: 60 } } },
              user: { type: "string" },
            },
          },
        },
      },
    });

    expect(lookupConfigSchema(response, "accounts.main.watch.pollSeconds")?.schema).toEqual({
      type: "integer",
      minimum: 60,
    });
    expect(lookupConfigSchema(response, "accounts.main.user")?.schema).toEqual({
      type: "string",
      not: {},
    });
    expect(lookupConfigSchema(response, "accounts")?.schema).toEqual({
      type: "object",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        properties: {
          host: { type: "string" },
          watch: { type: "object", properties: { pollSeconds: { type: "integer", minimum: 15 } } },
        },
        allOf: [
          {
            properties: {
              watch: { properties: { pollSeconds: { minimum: 60 } } },
              user: { type: "string" },
            },
          },
        ],
      },
    });
  });

  it("gives fields that a closed referenced object forbids no usable descendants", () => {
    const response = schemaResponse({
      $defs: {
        account: {
          type: "object",
          additionalProperties: false,
          properties: { host: { type: "string" } },
          anyOf: [{ properties: { alias: { type: "string" } } }],
        },
        locked: { type: "object", properties: { name: { type: "string" } }, allOf: [false] },
      },
      properties: {
        locked: { $ref: "#/$defs/locked" },
        accounts: {
          type: "object",
          additionalProperties: {
            $ref: "#/$defs/account",
            properties: { user: { type: "object", properties: { name: { type: "string" } } } },
            additionalProperties: { type: "string" },
          },
        },
      },
    });

    expect(
      lookupConfigSchema(response, "accounts.main")?.children.map(({ key, hasChildren }) => [
        key,
        hasChildren,
      ]),
    ).toEqual([
      ["host", false],
      ["user", false],
      ["alias", false],
    ]);
    expect(lookupConfigSchema(response, "accounts.main.user")).toMatchObject({
      schema: { type: "object", not: {} },
      children: [],
    });
    expect(lookupConfigSchema(response, "accounts.main.user.name")).toBeNull();
    expect(classifyConfigSchemaPathSegment(response, ["accounts", "main", "user"], "name")).toBe(
      null,
    );
    expect(lookupConfigSchema(response, "accounts.main.alias")?.schema).toEqual({
      type: "string",
      not: {},
    });
    expect(lookupConfigSchema(response, ".")?.children[0]).toMatchObject({
      key: "locked",
      hasChildren: false,
    });
    expect(lookupConfigSchema(response, "locked")?.schema).toEqual({
      type: "object",
      allOf: [{ not: {} }],
    });
    expect(classifyConfigSchemaPathSegment(response, ["locked"], "name")).toBeNull();
  });

  it("prefers declared fields to record fallbacks beside a reference and keeps union order", () => {
    const response = schemaResponse({
      $defs: { labels: { type: "object", additionalProperties: { type: "string" } } },
      properties: {
        direct: {
          $ref: "#/$defs/labels",
          properties: { label: { type: "string", description: "Label" } },
        },
        union: {
          anyOf: [
            { $ref: "#/$defs/labels" },
            { type: "object", properties: { label: { type: "integer" } } },
          ],
        },
      },
    });

    expect(classifyConfigSchemaPathSegment(response, ["direct"], "label")).toBe("property");
    expect(classifyConfigSchemaPathSegment(response, ["direct"], "other")).toBe("record-key");
    expect(lookupConfigSchema(response, "direct.label")?.schema).toEqual({
      type: "string",
      description: "Label",
    });
    expect(classifyConfigSchemaPathSegment(response, ["union"], "label")).toBe("record-key");
    expect(lookupConfigSchema(response, "union.label")?.schema).toEqual({ type: "string" });
  });

  it("resolves a union branch's field without first expanding later branches", () => {
    const response = schemaResponse({
      $defs: {
        name: { type: "string", minLength: 1 },
        other: { type: "object", properties: { id: { type: "integer" } } },
      },
      properties: {
        entry: {
          anyOf: [
            { type: "object", properties: { name: { $ref: "#/$defs/name" } } },
            ...Array.from({ length: 300 }, () => ({ $ref: "#/$defs/other" })),
          ],
        },
        nested: {
          anyOf: [
            { allOf: [{ properties: { name: { $ref: "#/$defs/name" } } }] },
            ...Array.from({ length: 300 }, () => ({ $ref: "#/$defs/other" })),
          ],
        },
      },
    });

    expect(lookupConfigSchema(response, "entry.name")?.schema).toEqual({
      type: "string",
      minLength: 1,
    });
    expect(lookupConfigSchema(response, "entry.id")?.schema).toEqual({ type: "integer" });
    expect(classifyConfigSchemaPathSegment(response, ["entry"], "name")).toBe("property");
    expect(lookupConfigSchema(response, "nested.name")?.schema).toEqual({
      type: "string",
      minLength: 1,
    });
  });

  it("applies every allOf branch that constrains a referenced field", () => {
    const response = schemaResponse({
      $defs: {
        account: {
          type: "object",
          allOf: [
            { properties: { watch: { $ref: "#/$defs/watch" } } },
            {
              required: ["watch"],
              properties: { watch: { properties: { pollSeconds: { minimum: 60 } } } },
            },
          ],
        },
        watch: { type: "object", properties: { pollSeconds: { type: "integer", minimum: 15 } } },
      },
      properties: {
        account: { $ref: "#/$defs/account" },
        shared: {
          allOf: [
            { $ref: "#/$defs/account" },
            {
              $ref: "#/$defs/account",
              properties: { watch: { properties: { pollSeconds: { minimum: 90 } } } },
            },
          ],
        },
      },
    });

    expect(lookupConfigSchema(response, "account.watch.pollSeconds")?.schema).toEqual({
      type: "integer",
      minimum: 60,
    });
    expect(lookupConfigSchema(response, "shared.watch.pollSeconds")?.schema).toEqual({
      type: "integer",
      minimum: 90,
    });
    expect(
      lookupConfigSchema(response, "account")?.children.map(({ key, required }) => [key, required]),
    ).toEqual([["watch", true]]);
  });

  it("resolves a reference and its siblings in their own resources", () => {
    const response = schemaResponse({
      $defs: {
        value: { type: "string" },
        nested: {
          $id: "https://example.test/nested.json",
          $defs: { value: { type: "integer" } },
          type: "object",
          properties: { own: { $ref: "#/$defs/value" } },
        },
      },
      properties: {
        setting: { $ref: "#/$defs/nested", properties: { sibling: { $ref: "#/$defs/value" } } },
      },
    });

    expect(lookupConfigSchema(response, "setting.sibling")?.schema).toEqual({ type: "string" });
    expect(lookupConfigSchema(response, "setting.own")?.schema).toEqual({ type: "integer" });
    expect(
      lookupConfigSchema(response, "setting")?.children.map(({ key, type }) => [key, type]),
    ).toEqual([
      ["own", "integer"],
      ["sibling", "string"],
    ]);
  });

  it("keeps fields that reference boolean schemas", () => {
    const response = schemaResponse({
      $defs: { Any: true, Never: false },
      properties: {
        setting: { $ref: "#/$defs/Any", description: "Any value" },
        blocked: { $ref: "#/$defs/Never" },
        missing: { $ref: "#/$defs/Missing" },
      },
    });

    expect(lookupConfigSchema(response, ".")?.children.map(({ key }) => key)).toEqual([
      "setting",
      "blocked",
    ]);
    expect(lookupConfigSchema(response, "setting")?.schema).toEqual({ description: "Any value" });
    expect(lookupConfigSchema(response, "blocked")?.schema).toEqual({ not: {} });
    expect(lookupConfigSchema(response, "missing")).toBeNull();
  });

  it("keeps conflicting sibling constraints instead of replacing the referenced ones", () => {
    const response = schemaResponse({
      $defs: { mode: { type: "string", enum: ["fast", "safe", "off"], pattern: "^[a-z]+$" } },
      properties: { mode: { $ref: "#/$defs/mode", enum: ["safe", "off"] } },
    });

    expect(lookupConfigSchema(response, "mode")?.schema).toEqual({
      type: "string",
      enum: ["fast", "safe", "off"],
      pattern: "^[a-z]+$",
      allOf: [{ enum: ["safe", "off"] }],
    });
  });

  it("bounds the projection of shared references that fan out", () => {
    const depth = 40;
    const $defs: Record<string, ConfigJsonSchemaObject> = { level40: { type: "string" } };
    for (let level = depth - 1; level >= 0; level -= 1) {
      const next = { $ref: `#/$defs/level${level + 1}` };
      $defs[`level${level}`] = { type: "array", items: [next, next] };
    }
    const response = schemaResponse({ $defs, properties: { tree: { $ref: "#/$defs/level0" } } });

    const started = performance.now();
    const result = lookupConfigSchema(response, "tree");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result?.schema.type).toBe("array");
    expect(JSON.stringify(result).length).toBeLessThan(100_000);
    expect(lookupConfigSchema(response, "tree.0.1.0.1.0.1.0.1.0.1.0.1.0.1.0.1")?.schema).toEqual(
      expect.objectContaining({ type: "array" }),
    );
  });

  it("bounds path resolution through unions of shared references", () => {
    const depth = 30;
    const $defs: Record<string, ConfigJsonSchemaObject> = {
      [`level${depth}`]: { type: "object", properties: { name: { type: "string" } } },
    };
    for (let level = depth - 1; level >= 0; level -= 1) {
      const next = { $ref: `#/$defs/level${level + 1}` };
      $defs[`level${level}`] = { anyOf: [next, next] };
    }
    const response = schemaResponse({ $defs, properties: { tree: { $ref: "#/$defs/level0" } } });

    const started = performance.now();
    expect(lookupConfigSchema(response, "tree.unknown")).toBeNull();
    expect(classifyConfigSchemaPathSegment(response, ["tree"], "unknown")).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(lookupConfigSchema(response, "tree.name")?.schema).toEqual({ type: "string" });
    expect(classifyConfigSchemaPathSegment(response, ["tree"], "name")).toBe("property");
  });

  it("resolves references reached through patternProperties", () => {
    const response = schemaResponse({
      $defs: { endpoint: { type: "object", properties: { url: { type: "string" } } } },
      properties: {
        endpoints: {
          type: "object",
          patternProperties: { "^[a-z]+$": { $ref: "#/$defs/endpoint" } },
        },
      },
    });

    expect(lookupConfigSchema(response, "endpoints")?.schema).toEqual({
      type: "object",
      patternProperties: {
        "^[a-z]+$": { type: "object", properties: { url: { type: "string" } } },
      },
    });
    expect(lookupConfigSchema(response, "endpoints.primary.url")?.schema).toEqual({
      type: "string",
    });
  });

  it("keeps searching union branches after one forbids the field", () => {
    const response = schemaResponse({
      $defs: {
        named: { properties: { name: { type: "string" } } },
        Never: false,
        entry: {
          anyOf: [{ properties: { name: false } }, { properties: { name: { type: "string" } } }],
        },
        choice: { oneOf: [{ properties: { name: false } }, { $ref: "#/$defs/named" }] },
        blocked: {
          anyOf: [
            { properties: { name: false } },
            { properties: { name: { $ref: "#/$defs/Never" } } },
          ],
        },
        open: {
          anyOf: [{ properties: { name: false } }, { properties: { id: { type: "string" } } }],
        },
        closed: {
          anyOf: [
            { properties: { name: false } },
            { type: "object", additionalProperties: false, properties: { id: {} } },
            false,
          ],
        },
        undeclared: {
          anyOf: [
            { type: "object", additionalProperties: false, properties: { id: {} } },
            { type: "object", additionalProperties: false },
          ],
        },
      },
      properties: Object.fromEntries(
        ["entry", "choice", "blocked", "open", "closed", "undeclared"].map((key) => [
          key,
          { $ref: `#/$defs/${key}` },
        ]),
      ),
    });

    expect(lookupConfigSchema(response, "entry.name")?.schema).toEqual({ type: "string" });
    expect(lookupConfigSchema(response, "choice.name")?.schema).toEqual({ type: "string" });
    expect(lookupConfigSchema(response, "blocked.name")?.schema).toEqual({ not: {} });
    expect(lookupConfigSchema(response, "open.name")).toBeNull();
    expect(lookupConfigSchema(response, "closed.name")?.schema).toEqual({ not: {} });
    expect(lookupConfigSchema(response, "closed.id")?.schema).toEqual({});
    expect(lookupConfigSchema(response, "undeclared.name")).toBeNull();
  });

  it("applies matching pattern constraints to a declared referenced field", () => {
    const server: ConfigJsonSchemaObject = {
      type: "object",
      properties: { port: { type: "integer", minimum: 1 } },
      patternProperties: { "^port$": { minimum: 1024 }, "^p": { maximum: 65535 } },
    };
    const response = schemaResponse({
      $defs: { server },
      properties: { server: { $ref: "#/$defs/server" } },
    });

    expect(lookupConfigSchema(response, "server.port")?.schema).toEqual({
      type: "integer",
      minimum: 1024,
      maximum: 65535,
    });
    expect(resolveLookupChildSchema(server, "port")).toBe(server.properties?.port);
  });

  it("resolves conjunctions over many distinct definitions and leaves missing ones unresolved", () => {
    const names = Array.from({ length: 2_048 }, (_, index) => `empty${index}`);
    const refs = () => names.map((name) => ({ $ref: `#/$defs/${name}` }));
    const named = { type: "object", properties: { name: { type: "string" } } };
    const response = schemaResponse({
      $defs: {
        ...Object.fromEntries(names.map((name) => [name, {}])),
        Never: false,
        text: { type: "string" },
      },
      properties: {
        setting: { ...named, allOf: refs() },
        locked: { ...named, allOf: [...refs(), { $ref: "#/$defs/Never" }] },
        field: {
          type: "object",
          allOf: [
            ...refs(),
            { properties: { name: { $ref: "#/$defs/text" } } },
            { properties: { name: { $ref: "#/$defs/Never" } } },
          ],
        },
        missing: { ...named, allOf: [...refs(), { $ref: "#/$defs/Missing" }] },
      },
    });

    const started = performance.now();
    expect(lookupConfigSchema(response, "setting.name")?.schema).toEqual({ type: "string" });
    expect(classifyConfigSchemaPathSegment(response, ["setting"], "name")).toBe("property");
    expect(lookupConfigSchema(response, "locked")?.schema.allOf).toContainEqual({ not: {} });
    expect(lookupConfigSchema(response, "locked.name")).toBeNull();
    expect(lookupConfigSchema(response, "field.name")?.schema).toEqual({
      type: "string",
      not: {},
    });
    expect(lookupConfigSchema(response, "missing")).toBeNull();
    expect(lookupConfigSchema(response, "missing.name")).toBeNull();
    expect(
      lookupConfigSchema(response, ".")?.children.map(({ key, hasChildren }) => [key, hasChildren]),
    ).toEqual([
      ["setting", true],
      ["locked", false],
      ["field", true],
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("bounds path resolution through shared conjunctions and cyclic unions", () => {
    const depth = 30;
    const ref = (level: number) => ({ $ref: `#/$defs/level${level}` });
    const named = { properties: { name: { type: "string" } } };
    const conjunctions: Record<string, unknown> = { [`level${depth}`]: named };
    const cycle: Record<string, unknown> = { [`level${depth}`]: { anyOf: [ref(0), named] } };
    for (let level = depth - 1; level >= 0; level -= 1) {
      conjunctions[`level${level}`] = {
        allOf: [ref(level + 1), ref(level + 1), { anyOf: [ref(level + 1), ref(level + 1)] }],
      };
      cycle[`level${level}`] = {
        allOf: [{ anyOf: [ref(level + 1), ref(level + 1)] }],
        anyOf: [ref(level + 1), { allOf: [ref(level + 1), ref(0)] }],
      };
    }
    const tree = (schema: Record<string, unknown>) =>
      schemaResponse({
        $defs: schema as Record<string, ConfigJsonSchemaObject>,
        properties: { tree: ref(0) },
      });
    const self = schemaResponse({
      $defs: {
        node: { allOf: [{ $ref: "#/$defs/node" }], anyOf: [{ $ref: "#/$defs/node" }, named] },
      },
      properties: { node: { $ref: "#/$defs/node" } },
    });

    const started = performance.now();
    for (const response of [tree(conjunctions), tree(cycle)]) {
      expect(lookupConfigSchema(response, "tree.name")?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, "tree.unknown")).toBeNull();
      expect(classifyConfigSchemaPathSegment(response, ["tree"], "name")).toBe("property");
      expect(lookupConfigSchema(response, "tree")?.children).toEqual([
        expect.objectContaining({ key: "name", type: "string" }),
      ]);
    }
    expect(lookupConfigSchema(self, "node.name")?.schema).toEqual({ type: "string" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("projects allOf members one level down with their declared fields", () => {
    const closed = () => ({
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string" } },
    });
    const minName = () => ({ properties: { name: { minLength: 1 } } });
    const response = schemaResponse({
      $defs: { closed: closed() },
      properties: {
        plain: { type: "object", allOf: [closed(), minName()] },
        member: { allOf: [{ $ref: "#/$defs/closed" }, minName()] },
        sibling: { $ref: "#/$defs/closed", allOf: [minName()] },
      },
    });

    expect(lookupConfigSchema(response, "plain")?.schema).toEqual({
      type: "object",
      allOf: [closed(), minName()],
    });
    expect(lookupConfigSchema(response, "member")?.schema).toEqual({
      allOf: [closed(), minName()],
    });
    expect(lookupConfigSchema(response, "sibling")?.schema).toEqual({
      type: "object",
      additionalProperties: false,
      allOf: [minName()],
    });
    for (const path of ["member", "sibling"]) {
      expect(lookupConfigSchema(response, path)?.children).toEqual([
        expect.objectContaining({ key: "name", type: "string" }),
      ]);
      expect(lookupConfigSchema(response, `${path}.name`)?.schema).toEqual({
        type: "string",
        minLength: 1,
      });
    }
    expect(lookupConfigSchema(response, "plain")?.children).toEqual([]);
    expect(lookupConfigSchema(response, "plain.name")?.schema).toEqual({ type: "string" });
  });

  it("charges references inside allOf members to the projection budget", () => {
    const width = 40;
    const depth = 4;
    const $defs: Record<string, ConfigJsonSchemaObject> = { [`level${depth}`]: { type: "string" } };
    for (let level = depth - 1; level >= 0; level -= 1) {
      $defs[`level${level}`] = {
        type: "array",
        items: Array.from({ length: width }, () => ({
          allOf: [{ $ref: `#/$defs/level${level + 1}` }],
        })),
      };
    }
    const response = schemaResponse({ $defs, properties: { tree: { $ref: "#/$defs/level0" } } });

    const started = performance.now();
    const result = lookupConfigSchema(response, "tree");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result?.schema.type).toBe("array");
    expect(JSON.stringify(result).length).toBeLessThan(100_000);
    expect(lookupConfigSchema(response, "tree.39.0.39.0")?.schema).toEqual({
      allOf: [{ type: "string" }],
    });

    const strings = {
      type: "array",
      items: Array.from({ length: 40 }, () => ({ type: "string" })),
    };
    const wide = schemaResponse({
      $defs: { table: { type: "array", items: Array.from({ length: 40 }, () => strings) } },
      properties: {
        wide: { allOf: Array.from({ length: 200 }, () => ({ $ref: "#/$defs/table" })) },
      },
    });
    expect(JSON.stringify(lookupConfigSchema(wide, "wide")).length).toBeLessThan(100_000);
  });

  it("does not apply object keywords from another conjunct to array items", () => {
    const strings = { type: "array", items: { type: "string" } };
    const response = schemaResponse({
      $defs: { strings },
      properties: {
        closed: { allOf: [strings, { additionalProperties: false }] },
        record: { allOf: [strings, { additionalProperties: { type: "number" } }] },
        pattern: { allOf: [strings, { patternProperties: { "^[0-9]+$": { type: "number" } } }] },
        referenced: { $ref: "#/$defs/strings", additionalProperties: false },
        nested: {
          allOf: [{ anyOf: [strings, { type: "null" }] }, { additionalProperties: false }],
        },
        nestedRef: {
          allOf: [
            { oneOf: [{ type: "null" }, { $ref: "#/$defs/strings" }] },
            { additionalProperties: false },
          ],
        },
        keys: {
          allOf: [
            { type: "object", additionalProperties: { type: "string" } },
            { additionalProperties: false },
          ],
        },
        typed: {
          allOf: [
            { type: "object", additionalProperties: { type: "number" } },
            { items: { type: "string" } },
          ],
        },
      },
    });

    for (const path of ["closed", "record", "pattern", "referenced"]) {
      expect(lookupConfigSchema(response, `${path}.0`)?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, `${path}.*`)?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, path)?.children).toEqual(
        path === "referenced" ? [expect.objectContaining({ key: "*", type: "string" })] : [],
      );
    }
    for (const path of ["nested", "nestedRef"]) {
      expect(lookupConfigSchema(response, `${path}.0`)?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, `${path}.*`)?.schema).toEqual({ type: "string" });
    }
    expect(lookupConfigSchema(response, "keys.0")?.schema).toEqual({ type: "string" });
    expect(lookupConfigSchema(response, "keys")?.children).toEqual([]);
    expect(lookupConfigSchema(response, "typed.0")?.schema).toEqual({ type: "number" });
  });

  it("keeps object keywords out of array items reached through a union", () => {
    const number = { type: "number" };
    const listOrNull = { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] };
    const response = schemaResponse({
      properties: {
        record: { allOf: [listOrNull, { additionalProperties: number }] },
        pattern: { allOf: [listOrNull, { patternProperties: { "^[0-9]+$": number } }] },
        named: { allOf: [listOrNull, { properties: { "0": number } }] },
      },
    });

    for (const path of ["record", "pattern", "named"]) {
      expect(lookupConfigSchema(response, `${path}.0`)?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, `${path}.*`)?.schema).toEqual({ type: "string" });
      expect(lookupConfigSchema(response, path)?.children).toEqual([]);
      expect(classifyConfigSchemaPathSegment(response, [path], "0")).toBe("array-index");
    }
  });

  it("classifies an index with the reading lookup uses", () => {
    const number = { type: "number" };
    const text = { type: "string" };
    const response = schemaResponse({
      properties: {
        typed: { allOf: [{ type: "object", additionalProperties: number }, { items: text }] },
        recordOrList: {
          anyOf: [
            { type: "object", additionalProperties: number },
            { type: "array", items: text },
          ],
        },
        recordFirst: { allOf: [{ additionalProperties: number }, { items: text }] },
        keyFirst: { type: ["object", "array"], properties: { "0": number }, items: text },
        nestedItems: { allOf: [{ additionalProperties: number, allOf: [{ items: text }] }] },
      },
    });

    for (const [path, schema, kind] of [
      ["typed", number, "record-key"],
      ["recordOrList", number, "record-key"],
      ["recordFirst", number, "record-key"],
      ["keyFirst", number, "property"],
      ["nestedItems", text, "array-index"],
    ] as const) {
      expect(lookupConfigSchema(response, `${path}.0`)?.schema).toEqual(schema);
      expect(classifyConfigSchemaPathSegment(response, [path], "0")).toBe(kind);
    }
    expect(lookupConfigSchema(response, "keyFirst.1")?.schema).toEqual(text);
    expect(classifyConfigSchemaPathSegment(response, ["keyFirst"], "1")).toBe("array-index");
    expect(lookupConfigSchema(response, "keyFirst")?.children).toEqual([
      expect.objectContaining({ key: "0", type: "number" }),
      expect.objectContaining({ key: "*", type: "string" }),
    ]);
  });

  it("reads an index the way the union branch that resolves it does", () => {
    const text = { type: "string" };
    const paths = ["setting", "member", "forbidFirst", "noItems", "late"];
    const response = schemaResponse({
      $defs: {
        list: { type: "array", items: text },
        other: { type: "object" },
        setting: {
          anyOf: [{ type: "object", properties: { "0": false } }, { $ref: "#/$defs/list" }],
        },
        member: {
          anyOf: [
            {
              allOf: [
                { type: "object", additionalProperties: { type: "number" } },
                { properties: { "0": false } },
              ],
            },
            { type: "array", items: text },
          ],
        },
        forbidFirst: {
          allOf: [{ anyOf: [{ properties: { "0": false } }, false] }, { items: text }],
        },
        noItems: { anyOf: [{ items: { not: {} } }, { additionalProperties: false }] },
        late: {
          anyOf: [
            ...Array.from({ length: 200 }, () => ({ $ref: "#/$defs/other" })),
            { $ref: "#/$defs/list" },
          ],
        },
      },
      properties: Object.fromEntries(paths.map((path) => [path, { $ref: `#/$defs/${path}` }])),
    });

    for (const path of ["setting", "member", "forbidFirst", "late"]) {
      expect(lookupConfigSchema(response, `${path}.0`)?.schema).toEqual(text);
      expect(classifyConfigSchemaPathSegment(response, [path], "0")).toBe("array-index");
    }
    expect(lookupConfigSchema(response, "setting.*")?.schema).toEqual(text);
    expect(lookupConfigSchema(response, "noItems.0")).toBeNull();
  });

  it("keeps boolean subschemas in projected unions and items", () => {
    const response = schemaResponse({
      $defs: {
        choice: { oneOf: [true, { type: "string" }] },
        never: { allOf: [false, { type: "string" }] },
        settings: {
          type: "object",
          properties: {
            inline: { anyOf: [false, { type: "string" }] },
            empty: { type: "array", items: false },
          },
        },
      },
      properties: {
        referenced: { $ref: "#/$defs/choice" },
        blocked: { $ref: "#/$defs/never" },
        settings: { $ref: "#/$defs/settings" },
      },
    });

    expect(lookupConfigSchema(response, "referenced")?.schema).toEqual({
      oneOf: [{}, { type: "string" }],
    });
    expect(lookupConfigSchema(response, "settings.inline")?.schema).toEqual({
      anyOf: [{ not: {} }, { type: "string" }],
    });
    expect(lookupConfigSchema(response, "blocked")?.schema).toEqual({
      allOf: [{ not: {} }, { type: "string" }],
    });
    expect(lookupConfigSchema(response, "settings.empty")?.schema).toEqual({
      type: "array",
      items: { not: {} },
    });
  });

  it("skips union branches whose type rules out the segment's reading", () => {
    const list = () => ({
      allOf: [
        { type: "array", items: { type: "string" } },
        {
          anyOf: [
            { type: "object", items: { minLength: 10 } },
            { type: "array", items: { minLength: 1 } },
          ],
        },
      ],
    });
    const record = () => ({
      allOf: [
        { type: "object", additionalProperties: { type: "string" } },
        {
          anyOf: [
            { type: "array", additionalProperties: { minLength: 10 } },
            { type: "object", additionalProperties: { minLength: 1 } },
          ],
        },
      ],
    });
    const response = schemaResponse({
      $defs: { list: list(), record: record() },
      properties: {
        inlineList: list(),
        list: { $ref: "#/$defs/list" },
        record: { $ref: "#/$defs/record" },
      },
    });

    expect(lookupConfigSchema(response, "inlineList.0")?.schema).toEqual({ type: "string" });
    for (const path of ["list.0", "record.key"]) {
      expect(lookupConfigSchema(response, path)?.schema).toEqual({ type: "string", minLength: 1 });
    }
  });

  it("keeps main's answers for schemas whose lookup reads no reference", () => {
    const counts = () => ({ type: "object", additionalProperties: { type: "integer" } });
    const named = () => ({ type: "object", properties: { name: { type: "string" } } });
    const response = schemaResponse({
      $defs: { counts: counts(), union: { anyOf: [counts(), named()] } },
      properties: {
        inline: { anyOf: [counts(), named()] },
        referenced: { $ref: "#/$defs/union" },
        laterReference: { anyOf: [counts(), named(), { $ref: "#/$defs/counts" }] },
      },
    });

    for (const path of ["inline", "referenced", "laterReference"]) {
      expect(lookupConfigSchema(response, `${path}.name`)?.schema).toEqual({ type: "integer" });
      expect(classifyConfigSchemaPathSegment(response, [path], "name")).toBe("record-key");
    }
  });

  it("applies every allOf member to a field whose own schema is a reference", () => {
    const response = schemaResponse({
      $defs: { text: { type: "string" } },
      properties: {
        setting: {
          allOf: [
            { properties: { name: { $ref: "#/$defs/text" } } },
            { properties: { name: { minLength: 10 } } },
          ],
        },
      },
    });

    expect(lookupConfigSchema(response, "setting.name")?.schema).toEqual({
      type: "string",
      minLength: 10,
    });
    expect(lookupConfigSchema(response, "setting")?.children).toEqual([
      expect.objectContaining({ key: "name", type: "string" }),
    ]);
    expect(classifyConfigSchemaPathSegment(response, ["setting"], "name")).toBe("property");
  });

  it("charges repeated references to one definition once", () => {
    const response = schemaResponse({
      $defs: { Any: {} },
      properties: {
        setting: {
          type: "object",
          properties: { name: { type: "string" } },
          allOf: Array.from({ length: 257 }, () => ({ $ref: "#/$defs/Any" })),
        },
      },
    });

    expect(lookupConfigSchema(response, "setting.name")?.schema).toEqual({ type: "string" });
    expect(lookupConfigSchema(response, "setting")?.children).toEqual([
      expect.objectContaining({ key: "name", type: "string" }),
    ]);
    expect(classifyConfigSchemaPathSegment(response, ["setting"], "name")).toBe("property");
  });

  it("keeps a forbidding items keyword in a referenced conjunction", () => {
    const response = schemaResponse({
      $defs: { list: { allOf: [{ type: "array", items: false }, { items: { type: "string" } }] } },
      properties: { list: { $ref: "#/$defs/list" } },
    });

    expect(lookupConfigSchema(response, "list")?.schema).toEqual({
      allOf: [{ type: "array", items: { not: {} } }, { items: { type: "string" } }],
    });
    for (const path of ["list.0", "list.*"]) {
      expect(lookupConfigSchema(response, path)?.schema).toEqual({ type: "string", not: {} });
    }
    expect(lookupConfigSchema(response, "list.0.x")).toBeNull();
    expect(lookupConfigSchema(response, "list")?.children).toEqual([]);
    expect(classifyConfigSchemaPathSegment(response, ["list"], "0")).toBe("array-index");
  });

  it("classifies a referenced field by the union branch that resolves it", () => {
    const response = schemaResponse({
      $defs: {
        entry: {
          anyOf: [{ properties: { name: false } }, { additionalProperties: { type: "string" } }],
        },
      },
      properties: { entry: { $ref: "#/$defs/entry" } },
    });

    expect(lookupConfigSchema(response, "entry.name")?.schema).toEqual({ type: "string" });
    expect(classifyConfigSchemaPathSegment(response, ["entry"], "name")).toBe("record-key");
    expect(lookupConfigSchema(response, "entry")?.children).toEqual([
      expect.objectContaining({ key: "name", type: "string" }),
      expect.objectContaining({ key: "*", type: "string" }),
    ]);
  });
});
