import { describe, expect, it } from "vitest";
import { pluginConfigSchema, pluginEntryValue } from "./settings-model.ts";

const schema = {
  type: "object",
  properties: {
    plugins: {
      type: "object",
      properties: {
        entries: {
          type: "object",
          properties: {
            workboard: {
              type: "object",
              properties: {
                config: { type: "object", properties: { token: { type: "string" } } },
              },
            },
          },
          additionalProperties: {
            type: "object",
            properties: { config: { type: "object" } },
          },
        },
      },
    },
  },
};

describe("plugin settings model", () => {
  it("resolves named plugin configuration schemas only", () => {
    expect(pluginConfigSchema(schema, "workboard")?.properties).toHaveProperty("token");
    expect(pluginConfigSchema(schema, "other")).toEqual({
      type: "object",
      additionalProperties: false,
    });
    expect(pluginConfigSchema(null, "other")).toBeNull();
  });

  it("never reads inherited plugin ids from schema or config", () => {
    expect(pluginConfigSchema(schema, "__proto__")).toEqual({
      type: "object",
      additionalProperties: false,
    });
    expect(
      pluginEntryValue(
        { plugins: { entries: Object.create({ workboard: { config: { token: "inherited" } } }) } },
        "workboard",
      ),
    ).toEqual({});
  });
});
