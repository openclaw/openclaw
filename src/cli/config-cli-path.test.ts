import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import {
  assertNonDestructiveReplacement,
  mergeAtPath,
  parseConfigSetPath,
  parseConfigSetValue,
  setAtPath,
} from "./config-cli-path.js";

function nestedRecord(depth: number, leaf: Record<string, unknown>): Record<string, unknown> {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) {
    value = { nested: value };
  }
  return value;
}

describe("setAtPath array indexes", () => {
  it("rejects an out-of-range leaf index without creating holes", () => {
    const root = { items: ["a", "b"] };

    expect(() => setAtPath(root, ["items", "5"], "z")).toThrow(
      "Array index 5 is out of range for an array of length 2. Use an index from 0 to 1 to update an existing item, or index 2 to append.",
    );
    expect(root.items).toEqual(["a", "b"]);
  });

  it("rejects an out-of-range intermediate index without creating holes", () => {
    const root = { items: ["a", "b"] };

    expect(() => setAtPath(root, ["items", "5", "name"], "z")).toThrow(
      "Array index 5 is out of range for an array of length 2. Use an index from 0 to 1 to update an existing item, or index 2 to append.",
    );
    expect(root.items).toEqual(["a", "b"]);
  });

  it("suggests the first index when appending to an empty array", () => {
    const root: { items: unknown[] } = { items: [] };

    expect(() => setAtPath(root, ["items", "2"], "z")).toThrow(
      "Array index 2 is out of range for an array of length 0. Use index 0 to append the first item.",
    );
    expect(root.items).toEqual([]);
  });

  it("appends at the current array length", () => {
    const root = { items: ["a", "b"] };

    setAtPath(root, ["items", "2"], "c");

    expect(root.items).toEqual(["a", "b", "c"]);
  });

  it("creates nested values at index zero in an empty array", () => {
    const root: { items: unknown[] } = { items: [] };

    setAtPath(root, ["items", "0", "name"], "new");

    expect(root.items).toEqual([{ name: "new" }]);
  });
});

describe("parseConfigSetValue", () => {
  it.each([
    { member: "fallbacks", value: ["backup"] },
    { member: "timeoutMs", value: 5000 },
  ])("does not promote unrelated plugin strings when setting $member", ({ member, value }) => {
    const root = { plugins: { entries: { demo: { config: { model: "opaque" } } } } };
    setAtPath(root, ["plugins", "entries", "demo", "config", "model", member], value);
    expect(root.plugins.entries.demo.config.model).toEqual({ [member]: value });
  });

  it.each([
    { raw: "1e999", label: "strict overflow exponent", strict: true },
    { raw: "1e999", label: "overflow exponent" },
    { raw: "{timeout:1e999}", label: "object with overflow exponent" },
    { raw: "[1e999]", label: "array with overflow exponent" },
  ])("rejects $label in value mode", ({ raw, strict = false }) => {
    expect(() => parseConfigSetValue(raw, strict)).toThrow("Value must be a finite number");
  });

  it("still reports JSON parse errors in strict JSON mode", () => {
    expect(() => parseConfigSetValue("not-json", true)).toThrow(
      expect.objectContaining({
        message: expect.stringContaining('Could not parse "not-json" as JSON for --strict-json.'),
        cause: expect.any(SyntaxError),
      }),
    );
  });

  it("merges deeply nested object values without an engine failure", () => {
    const depth = 20_000;
    const root = { value: nestedRecord(depth, { retained: true }) };

    mergeAtPath(root, ["value"], nestedRecord(depth, { added: true }));

    let cursor: unknown = root.value;
    for (let index = 0; index < depth; index += 1) {
      if (!isRecord(cursor)) {
        throw new Error(`missing nested record at depth ${index}`);
      }
      cursor = cursor.nested;
    }
    expect(cursor).toEqual({ retained: true, added: true });
  });
});

describe("protected entry maps", () => {
  it.each([
    {
      label: "agents.entries.<id>.models",
      path: ["agents", "entries", "main", "models"],
      root: {
        agents: { entries: { main: { models: { keep: {}, drop: {} } } } },
      },
    },
    {
      label: "agents.list[<index>].models",
      path: ["agents", "list", "0", "models"],
      root: {
        agents: { list: [{ id: "main", models: { keep: {}, drop: {} } }] },
      },
    },
    {
      label: "channels.<id>.accounts",
      path: ["channels", "matrix", "accounts"],
      root: { channels: { matrix: { accounts: { keep: {}, drop: {} } } } },
    },
    {
      label: "mcp.servers",
      path: ["mcp", "servers"],
      root: { mcp: { servers: { keep: {}, drop: {} } } },
    },
    {
      label: "secrets.providers",
      path: ["secrets", "providers"],
      root: { secrets: { providers: { keep: {}, drop: {} } } },
    },
  ])("refuses a $label replacement that would drop a sibling entry", ({ path, root }) => {
    expect(() =>
      assertNonDestructiveReplacement({
        root: root as Record<string, unknown>,
        path,
        value: { keep: {} },
        command: "set",
      }),
    ).toThrow(
      `Refusing to replace ${path.join(".")}; it would remove existing entries: drop. Use --merge to merge object values or --replace to replace intentionally.`,
    );
  });

  it("allows intentional replacement and replacements that keep every entry", () => {
    const root = { mcp: { servers: { keep: {}, drop: {} } } };
    expect(() =>
      assertNonDestructiveReplacement({
        root,
        path: ["mcp", "servers"],
        value: { keep: {} },
        allowReplace: true,
        command: "set",
      }),
    ).not.toThrow();
    expect(() =>
      assertNonDestructiveReplacement({
        root,
        path: ["mcp", "servers"],
        value: { keep: {}, drop: {}, added: {} },
        command: "set",
      }),
    ).not.toThrow();
    expect(() =>
      assertNonDestructiveReplacement({
        root: {},
        path: ["mcp", "servers"],
        value: { keep: {} },
        command: "set",
      }),
    ).not.toThrow();
  });

  it("merging preserves sibling entries", () => {
    const root: Record<string, unknown> = {
      mcp: { servers: { keep: { url: "https://example.com/keep" }, drop: {} } },
    };
    mergeAtPath(root, ["mcp", "servers"], { added: {} });
    expect(root).toEqual({
      mcp: {
        servers: { keep: { url: "https://example.com/keep" }, drop: {}, added: {} },
      },
    });
  });
});

describe("replacement guard advice", () => {
  const root = {
    models: {
      providers: {
        ollama: { models: [{ id: "llama3.2" }, { id: "qwen3" }] },
        "local.service": { models: [{ id: "llama3.1:70b" }, { id: "qwen3:8b" }] },
        "local]service": { models: [{ id: "llama3.1:70b" }, { id: "qwen3:8b" }] },
        "it's": { models: [{ id: "llama3.1:70b" }, { id: "qwen3:8b" }] },
        "it‘s": { models: [{ id: "llama3.1:70b" }, { id: "qwen3:8b" }] },
      },
    },
  } as Record<string, unknown>;

  function refusal(run: () => void): string {
    try {
      run();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("expected the replacement guard to refuse");
  }

  function replacePathArguments(message: string): string[] {
    return [...message.matchAll(/--replace-path (\S+)/g)].map((match) => match[1] ?? "");
  }

  function readShellArgument(token: string): string {
    let value = "";
    for (let index = 0; index < token.length; index += 1) {
      const character = token[index];
      if (character === "'") {
        const close = token.indexOf("'", index + 1);
        if (close === -1) {
          throw new Error(`advice left an unbalanced quote: ${token}`);
        }
        value += token.slice(index + 1, close);
        index = close;
      } else if (character === "\\") {
        value += token[index + 1];
        index += 1;
      } else {
        value += character;
      }
    }
    return value;
  }

  function readPowerShellArgument(token: string): string {
    let value = "";
    let quoted = false;
    for (let index = 0; index < token.length; index += 1) {
      const character = token[index];
      if (character !== "'") {
        value += character;
      } else if (quoted && token[index + 1] === "'") {
        value += "'";
        index += 1;
      } else {
        quoted = !quoted;
      }
    }
    return value;
  }

  it.each([
    { command: "patch" as const, flag: "--replace-path models.providers.ollama.models" },
    { command: "set" as const, flag: "--replace" },
  ])("names a $command flag when a merge cannot apply", ({ command, flag }) => {
    expect(() =>
      mergeAtPath(root, ["models", "providers", "ollama", "models"], {}, { command }),
    ).toThrow(`Cannot merge models.providers.ollama.models; use ${flag} to replace intentionally.`);
  });

  it.each([
    {
      key: "local.service",
      argument: 'models.providers["local.service"].models',
      token: `'models.providers["local.service"].models'`,
    },
    {
      key: "local]service",
      argument: 'models.providers["local]service"].models',
      token: `'models.providers["local]service"].models'`,
    },
  ])("suggests one $key retry that both shells deliver intact", ({ key, argument, token }) => {
    const path = ["models", "providers", key, "models"];
    const argumentsFromGuard = replacePathArguments(
      refusal(() =>
        assertNonDestructiveReplacement({
          root,
          path,
          value: [{ id: "qwen3:8b" }],
          command: "patch",
        }),
      ),
    );
    expect(argumentsFromGuard).toEqual([token]);
    expect(readShellArgument(token)).toBe(argument);
    expect(readPowerShellArgument(token)).toBe(argument);
    expect(parseConfigSetPath(readShellArgument(token))).toEqual(path);
    if (key === "local]service") {
      expect(() => parseConfigSetPath("models.providers[local]service].models")).toThrow(
        "Invalid path (missing separator after bracket): models.providers[local]service].models",
      );
    }
    expect(
      replacePathArguments(refusal(() => mergeAtPath(root, path, {}, { command: "patch" }))),
    ).toEqual(argumentsFromGuard);
  });

  it("names each shell's own spelling when the key holds an apostrophe", () => {
    const path = ["models", "providers", "it's", "models"];
    const argument = `models.providers["it's"].models`;
    const advice = refusal(() =>
      assertNonDestructiveReplacement({
        root,
        path,
        value: [{ id: "qwen3:8b" }],
        command: "patch",
      }),
    );
    const [posix, powershell] = replacePathArguments(advice);
    expect(advice).toContain("in bash and zsh, or --replace-path");
    expect(advice).toContain("in PowerShell to replace intentionally.");
    expect(posix).toBe(`'models.providers["it'\\''s"].models'`);
    expect(powershell).toBe(`'models.providers["it''s"].models'`);
    expect(readShellArgument(posix ?? "")).toBe(argument);
    expect(readPowerShellArgument(powershell ?? "")).toBe(argument);
    expect(parseConfigSetPath(readShellArgument(posix ?? ""))).toEqual(path);
    expect(parseConfigSetPath(readPowerShellArgument(powershell ?? ""))).toEqual(path);
    expect(readPowerShellArgument(posix ?? "")).not.toBe(argument);
    expect(readShellArgument(powershell ?? "")).not.toBe(argument);
  });

  it("names both spellings for a key holding a typographic quote", () => {
    const path = ["models", "providers", "it\u2018s", "models"];
    const advice = refusal(() =>
      assertNonDestructiveReplacement({
        root,
        path,
        value: [{ id: "qwen3:8b" }],
        command: "patch",
      }),
    );
    const [posix, powershell] = replacePathArguments(advice);
    expect(posix).toBe(`'models.providers["it\u2018s"].models'`);
    expect(powershell).toBe(`'models.providers["it\u2018\u2018s"].models'`);
    expect(parseConfigSetPath(readShellArgument(posix ?? ""))).toEqual(path);
  });
});
