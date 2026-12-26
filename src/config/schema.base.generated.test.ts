import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { computeBaseConfigSchemaResponse } from "./schema-base.js";

type TestJsonSchema = {
  additionalProperties?: TestJsonSchema | boolean;
  allOf?: TestJsonSchema[];
  anyOf?: TestJsonSchema[];
  const?: unknown;
  enum?: unknown[];
  items?: TestJsonSchema | TestJsonSchema[];
  oneOf?: TestJsonSchema[];
  properties?: Record<string, TestJsonSchema>;
  type?: unknown;
};

const BASE_CONFIG_SCHEMA = computeBaseConfigSchemaResponse({
  generatedAt: "2026-05-05T00:00:00.000Z",
});
const BASE_SCHEMA = BASE_CONFIG_SCHEMA.schema as TestJsonSchema;

const METADATA_KEYS = new Set(["default", "description", "nullable", "tags", "title", "x-tags"]);

function hasOnlyMetadataKeys(schema: TestJsonSchema): boolean {
  return Object.keys(schema).every((key) => METADATA_KEYS.has(key));
}

function collectMetadataOnlyCompositionBranches(
  schema: TestJsonSchema,
  path: string[] = [],
  hits: string[] = [],
): string[] {
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    for (const [index, branch] of (schema[keyword] ?? []).entries()) {
      const branchPath = `${path.join(".") || "<root>"}.${keyword}[${index}]`;
      if (hasOnlyMetadataKeys(branch)) {
        hits.push(branchPath);
      }
      collectMetadataOnlyCompositionBranches(branch, [branchPath], hits);
    }
  }

  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    collectMetadataOnlyCompositionBranches(child, [...path, key], hits);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    collectMetadataOnlyCompositionBranches(schema.additionalProperties, [...path, "*"], hits);
  }
  const items = Array.isArray(schema.items) ? schema.items : schema.items ? [schema.items] : [];
  for (const [index, child] of items.entries()) {
    collectMetadataOnlyCompositionBranches(child, [...path, `items[${index}]`], hits);
  }

  return hits;
}

function schemaChild(schema: TestJsonSchema, segment: string): TestJsonSchema | undefined {
  const direct =
    segment === "*"
      ? typeof schema.additionalProperties === "object"
        ? schema.additionalProperties
        : undefined
      : schema.properties?.[segment];
  if (direct) {
    return direct;
  }
  for (const branch of [
    ...(schema.allOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
  ]) {
    const child = schemaChild(branch, segment);
    if (child) {
      return child;
    }
  }
  return undefined;
}

function schemaAtPath(path: string): TestJsonSchema | undefined {
  return path
    .split(".")
    .reduce<TestJsonSchema | undefined>(
      (schema, segment) => schema && schemaChild(schema, segment),
      BASE_SCHEMA,
    );
}

describe("base config schema", () => {
  it("returns independent schema and hint trees for a fixed generatedAt timestamp", () => {
    const response = computeBaseConfigSchemaResponse({
      generatedAt: BASE_CONFIG_SCHEMA.generatedAt,
    });
    expect(response).toEqual(BASE_CONFIG_SCHEMA);
    delete (response.schema.properties as Record<string, unknown>).logging;
    const hint = expectDefined(response.uiHints["mcp.servers.*.url"], "URL hint");
    hint.help = "Changed by caller";
    hint.tags?.push("caller-tag");
    expect(
      computeBaseConfigSchemaResponse({ generatedAt: BASE_CONFIG_SCHEMA.generatedAt }),
    ).toEqual(BASE_CONFIG_SCHEMA);
  });

  it("publishes the screen reader option for config clients", () => {
    expect(BASE_SCHEMA.properties?.ui?.properties?.tui).toMatchObject({
      additionalProperties: false,
      properties: { screenReader: { type: "boolean", title: "Screen Reader Mode" } },
    });
    expect(BASE_CONFIG_SCHEMA.uiHints["ui.tui.screenReader"]?.label).toBe("Screen Reader Mode");
  });

  it("does not publish metadata-only composition branches", () => {
    expect(collectMetadataOnlyCompositionBranches(BASE_SCHEMA)).toEqual([]);
  });

  it("publishes fixed OAuth client inputs only for Gateway MCP servers", () => {
    const gatewayOAuth = expectDefined(schemaAtPath("mcp.servers.*.oauth"), "Gateway MCP OAuth");
    const nodeHostOAuth = expectDefined(
      schemaAtPath("nodeHost.mcp.servers.*.oauth"),
      "node-host MCP OAuth",
    );
    const fixedClientFields = ["issuer", "clientId", "clientSecret"];

    for (const field of fixedClientFields) {
      expect(gatewayOAuth.properties).toHaveProperty(field);
    }
    expect(nodeHostOAuth.additionalProperties).toBe(false);
    expect(Object.keys(nodeHostOAuth.properties ?? {}).toSorted()).toEqual(
      ["identity", "authProfileId", "scope", "redirectUrl", "clientMetadataUrl"].toSorted(),
    );
  });
});
