import { describe, expect, it } from "vitest";
import { formatTomlConfigOverride, serializeTomlInlineValue } from "./toml-inline.js";

describe("toml-inline", () => {
  it("escapes TOML basic-string control characters, quotes, and backslashes", () => {
    expect(serializeTomlInlineValue('a\\b"c\bd\te\nf\fg\rh\u0000i\u0007j\u001fk\u007f')).toBe(
      '"a\\\\b\\"c\\bd\\te\\nf\\fg\\rh\\u0000i\\u0007j\\u001fk\\u007f"',
    );
    expect(serializeTomlInlineValue("plain café 🚀")).toBe('"plain café 🚀"');
  });

  it("escapes control characters in quoted table keys, nested overrides, and config values", () => {
    expect(serializeTomlInlineValue({ "key\n\t\u007f": "val\r\n" })).toBe(
      '{ "key\\n\\t\\u007f" = "val\\r\\n" }',
    );
    expect(
      formatTomlConfigOverride("mcp_servers", {
        demo: {
          command: "node",
          args: ["server.mjs", "line1\nline2"],
          env: { PEM_KEY: "-----BEGIN-----\nbody\r\n-----END-----\u007f" },
        },
      }),
    ).toBe(
      'mcp_servers={ demo = { command = "node", args = ["server.mjs", "line1\\nline2"], env = { PEM_KEY = "-----BEGIN-----\\nbody\\r\\n-----END-----\\u007f" } } }',
    );
  });
});
