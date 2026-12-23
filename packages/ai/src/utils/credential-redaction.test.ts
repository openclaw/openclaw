import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import {
  projectPreparedDiagnosticValue as projectPrepared,
  projectDiagnosticValue as project,
  redactDiagnosticText,
} from "./credential-redaction.js";

it("bounds rejection of a padded unsupported annotation", () => {
  const loaderUrl = new URL("../../../../scripts/tsx.mjs", import.meta.url).href;
  const sourceUrl = new URL("./credential-redaction.ts", import.meta.url).href;
  const script = `
    process.stderr.write("body-entered\\n");
    const { projectDiagnosticValue } = await import(${JSON.stringify(sourceUrl)});
    process.stderr.write("import-complete\\n");
    const input = "class State(NamedTuple):\\n    token: int" + " ".repeat(10_000) + "# rejected-tail";
    const started = performance.now();
    const result = projectDiagnosticValue(input, { unbounded: true });
    process.stderr.write("redaction-complete " + (performance.now() - started) + "\\n");
    process.stdout.write(typeof result === "string" && !result.includes("rejected-tail") ? "masked" : "failed");
  `;
  const result = spawnSync(
    process.execPath,
    [
      ...(process.versions.bun ? ["--no-install"] : ["--import", loaderUrl]),
      "--input-type=module",
      "-e",
      script,
    ],
    {
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  expect(
    result.error,
    JSON.stringify({
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status,
      signal: result.signal,
    }),
  ).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("masked");
}, 10_000);

it("bounds source-context scans across a long computed mapping line", () => {
  const input = `return [${Array.from({ length: 1_000 }, () => '{"token": lexicon.tokens[index]}').join(",")}]`;
  // oxlint-disable-next-line typescript/unbound-method -- Every call supplies the original string receiver below.
  const original = String.prototype.lastIndexOf;
  let scannedUnits = 0;
  const scan = vi.spyOn(String.prototype, "lastIndexOf").mockImplementation(function (
    this: string,
    search,
    position,
  ) {
    const result = original.call(this, search, position);
    if (this === input && search === "\n") {
      scannedUnits += Math.max(0, Math.min(position ?? input.length, input.length - 1) - result);
    }
    return result;
  });
  let output: unknown;
  try {
    output = project(input, { unbounded: true });
  } finally {
    scan.mockRestore();
  }
  expect(scannedUnits).toBeLessThanOrEqual(input.length * 4);
  expect(output).toBe(input);
});

it("preserves declared Python token types and computed mapping values", () => {
  const sources = [
    "class DecoderState(NamedTuple):\n    previous_token: int\n    window: tuple[int, ...]\n",
    "def logits(\n    self, previous_token: int, state: int\n) -> int:\n    return state\n",
    'def metrics(values):\n    return {\n        "mean_per_token": (\n            sum(values) / len(values)\n        ),\n    }\n',
    'def tokens(ids):\n    return [{"token": lexicon.id_to_token[token_id]} for token_id in ids]\n',
    "if token == self.unknown_token:\n    return token\n",
    "def decode(token: int) -> str:\n    return str(token)\n",
    "def decode(token: int):\r\n    return token\r\n",
    "def decode(\n    token: int,\n):\n    return token\n",
    "def decode(token: int, other: float,):\n    return token\n",
  ];
  for (const source of sources) {
    expect(project(source, { unbounded: true })).toBe(source);
    expect(projectPrepared(source, { unbounded: true })).toBe(source);
  }
});

it("preserves exact tokenizer sentinel pairs without exempting credential fields", () => {
  for (const [key, sentinel] of Object.entries({
    pad_token: "<pad>",
    bos_token: "<bos>",
    eos_token: "<eos>",
    unk_token: "<unk>",
  })) {
    for (const input of [{ [key]: sentinel }, { name: key, value: sentinel }]) {
      expect(project(input)).toEqual(input);
      expect(projectPrepared(structuredClone(input))).toEqual(input);
      expect(project(JSON.stringify(input))).toBe(JSON.stringify(input));
    }
    expect(project({ [key]: "opaque-secret" })).not.toHaveProperty(key);
  }
  expect(project({ pad_token: "<eos>" })).not.toHaveProperty("pad_token");
  expect(project({ token: "<eos>" })).not.toHaveProperty("token");
  for (const source of [
    "previous_token: opaque-secret\n",
    'return {"token": "opaque-secret.id_to_token[token_id]"}',
    'return {"token": ("opaque-secret")}',
    'return {"token": lexicon.tokens[index] + "opaque-secret"}',
    'return {"token": (lookup("opaque-secret"))}',
    'def logits(token: str = "opaque-secret"):\n    return token',
    "class DecoderState(NamedTuple):\n    token: opaque-secret\n",
    "def decode(token: integer-opaque-secret):\n    pass",
    "def decode(token: int.foo-opaque-secret):\n    pass",
    "def decode(token: int = opaque-secret):\n    pass",
    "def decode(token: int) opaque-secret\n    pass",
    "def logits(\n    token: opaque-secret\n):\n    pass\n",
    "if token == self.unknown_token:\n    return token\napi_token: opaque-secret",
    '{"pad_token":"<eos>","token":"opaque-secret"}',
  ]) {
    expect(project(source, { unbounded: true })).not.toContain("opaque-secret");
  }
  for (const source of [
    "class DecoderState(NamedTuple):\n    token: ghp_opaqueCredential123\n",
    "def logits(\n    token: ghp_opaqueCredential123\n):\n    pass\n",
  ]) {
    expect(project(source, { unbounded: true })).not.toContain("ghp_opaqueCredential123");
  }
});

it("preserves compared string literals without hiding adjacent credentials", () => {
  for (const policy of [{}, { unbounded: true }]) {
    for (const input of [
      'if mode == "mean_token": return score',
      'elif mode != "mean_token": return score',
      'if mode ==\t"mean_token": return score',
      "  if mode == 'mean_token': return score",
    ]) {
      expect(project(input, policy)).toBe(input);
    }
    for (const input of [
      'if mode == "mean_token": {"previous_token":"opaque-secret-123"}',
      'if mode == "mean_token": token="opaque-secret-1234567890"',
      'if mode == "mean_token": Authorization: Bearer opaque-secret-1234567890',
      'payload=YWJjZA== "api_key":"opaque-secret-1234567890"',
    ]) {
      expect(project(input, policy)).not.toContain("opaque-secret");
    }
    expect(project('{"previous_token":"opaque-secret-123"}', policy)).not.toContain(
      "opaque-secret",
    );
  }
  expect(project("x == data:QUJDRA==")).toBe("[Malformed diagnostic JSON redacted]");
});

it("redacts parsed diagnostic JSON without probing its records as foreign objects", () => {
  const descriptors = vi.spyOn(Object, "getOwnPropertyDescriptor");
  const headers = vi.spyOn(Headers.prototype, "has");
  descriptors.mockClear();
  let projected: string;
  let descriptorReads: number;
  let headerProbes: number;
  try {
    projected = redactDiagnosticText(
      'payload {"error":{"code":"overloaded","details":[{"safe":"kept"}]},"type":"video","data":"QUJDRA=="}',
    );
    descriptorReads = descriptors.mock.calls.length;
    headerProbes = headers.mock.calls.length;
  } finally {
    descriptors.mockRestore();
    headers.mockRestore();
  }
  expect(projected).toBe(
    'payload {"data":{"bytes":4,"redacted":"<redacted>"},"error":{"code":"overloaded","details":[{"safe":"kept"}]},"type":"video"}',
  );
  expect(descriptorReads).toBe(0);
  expect(headerProbes).toBe(0);
});

it("projects prepared producer records exactly like the descriptor walk", () => {
  const plain = {
    name: "apiKey",
    value: "secret-value",
    providerReplay: { kept: false },
    type: "input_image",
    data: "aGVsbG8=",
    items: [{ mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "text", 3],
    authorization: "Bearer abcdefghijklmnop",
    url: "data:image/png;base64,aGk=",
  };
  for (const policy of [
    {},
    { redactCredentials: false, omitField: (key: string) => key === "providerReplay" },
  ]) {
    const expected = {
      name: "apiKey",
      value: policy.redactCredentials === false ? "secret-value" : "<redacted>",
      ...(policy.omitField ? {} : { providerReplay: { kept: false } }),
      type: "input_image",
      data: { redacted: "<redacted>", bytes: 5 },
      items: [{ mimeType: "image/png", bytes: { redacted: "<redacted>", bytes: 3 } }, "text", 3],
      ...(policy.redactCredentials === false ? { authorization: "Bearer abcdefghijklmnop" } : {}),
      url: "<redacted>",
    };
    expect(projectPrepared(structuredClone(plain), policy)).toEqual(expected);
    expect(project(structuredClone(plain), policy)).toEqual(expected);
  }
});

it("consumes prepared arrays but copies public and omission-policy arrays", () => {
  const input = [{ type: "image", data: "aGVsbG8=" }, "kept"];
  const prepared = structuredClone(input);
  expect(projectPrepared(prepared)).toBe(prepared);
  expect(prepared).toEqual([{ type: "image", data: { redacted: "<redacted>", bytes: 5 } }, "kept"]);
  expect(project(input)).toEqual(prepared);
  expect(input).toEqual([{ type: "image", data: "aGVsbG8=" }, "kept"]);
  const omitted = ["kept", "drop"];
  expect(projectPrepared(omitted, { omitField: (key) => key === "1" })).toEqual(["kept"]);
  expect(omitted).toEqual(["kept", "drop"]);
});

it("keeps changed prototypes and reentrant public projections getter-safe", () => {
  const getter = vi.fn(() => "must not be read");
  const value = Object.defineProperty({ safe: "kept" }, "secret", {
    enumerable: true,
    get: getter,
  });
  Object.setPrototypeOf(value, { inherited: "ignored" });
  expect(projectPrepared(value)).toEqual({ safe: "kept" });
  Object.setPrototypeOf(value, Object.prototype);
  const omitField = () => {
    expect(project(value)).toEqual({ safe: "kept" });
    return false;
  };
  expect(projectPrepared({ outer: "kept" }, { omitField })).toEqual({ outer: "kept" });
  expect(getter).not.toHaveBeenCalled();
});

it("keeps media and credential classification isolated through reentrant policy callbacks", () => {
  const nested: unknown[] = [];
  const value = {
    outer: { mime_type: "image/png", DATA: "QUJDRA==", "api-key": "synthetic" },
    second: { Password: "synthetic", "safe-label": "kept" },
  };
  const projected = project(value, {
    omitField(key) {
      if (key === "outer") {
        nested.push(project({ "Access-Token": "synthetic", visible_key: "inner" }));
      }
      return false;
    },
    projectMedia(key, media) {
      nested.push(project({ input_image_url: "https://media.invalid", safe: "media" }));
      return { [key]: { redacted: true, bytes: media.bytes } };
    },
  });
  expect(projected).toEqual({
    outer: { mime_type: "image/png", DATA: { redacted: true, bytes: 4 } },
    second: { "safe-label": "kept" },
  });
  expect(nested).toEqual([
    { visible_key: "inner" },
    { input_image_url: "<redacted>", safe: "media" },
  ]);
});

it("snapshots siblings before visiting shared children in numeric key order", () => {
  const target: Record<string, unknown> = {};
  const shared = new Proxy(
    { detail: "safe" },
    {
      ownKeys(child) {
        target.later = "after traversal";
        return Reflect.ownKeys(child);
      },
    },
  );
  Object.assign(target, {
    tail: shared,
    2: shared,
    1: shared,
    "01": shared,
    later: "before traversal",
  });
  const value = new Proxy(target, { ownKeys: () => ["tail", "2", "1", "01", "later"] });
  expect(JSON.stringify(project(value))).toBe(
    '{"1":{"detail":"safe"},"2":"[Circular]","tail":"[Circular]","01":"[Circular]","later":"before traversal"}',
  );
});

it("counts symbols toward the field cap before reading a late credential discriminator", () => {
  const descriptorKeys: PropertyKey[] = [];
  const fields = { name: "password", value: "synthetic" };
  const value = new Proxy(
    {},
    {
      ownKeys: () => [...Array.from({ length: 63 }, () => Symbol("field")), "value", "name"],
      getOwnPropertyDescriptor(_target, key) {
        descriptorKeys.push(key);
        return { configurable: true, enumerable: true, value: Reflect.get(fields, key) };
      },
    },
  );

  expect(project(value)).toEqual({ value: "<redacted>" });
  expect(descriptorKeys).toEqual(["value"]);
});

it("does not read credential discriminators when only media projection is enabled", () => {
  const input = { name: "password", value: "kept", type: "image", data: "QUJDRA==" };
  const hasOwn = vi.spyOn(Object, "hasOwn");
  let projected: unknown;
  let credentialReads: number;
  try {
    projected = projectPrepared(input, { redactCredentials: false });
    credentialReads = hasOwn.mock.calls.filter(
      ([value, key]) => value === input && (key === "name" || key === "key"),
    ).length;
  } finally {
    hasOwn.mockRestore();
  }
  expect(projected).toEqual({
    name: "password",
    value: "kept",
    type: "image",
    data: { redacted: "<redacted>", bytes: 4 },
  });
  expect(credentialReads).toBe(0);
});

it("redacts credential headers behind a long id-like run in linear time", () => {
  const run = "-a".repeat(32_000);
  const started = performance.now();
  expect(redactDiagnosticText(run)).toBe(run);
  expect(redactDiagnosticText(`${run}-token: abc123`)).toBe(`${run}-token: <redacted>`);
  expect(performance.now() - started).toBeLessThan(500);
  expect(redactDiagnosticText("x-api-key : sk-1\napi_token:v")).toBe(
    "x-api-key: <redacted>\napi_token: <redacted>",
  );
});

it("keeps oversized and unparsed JSON text whole when unbounded without leaking credential pairs", () => {
  const large = JSON.stringify({ rows: Array.from({ length: 4_000 }, (_, index) => index) });
  const script = 'const rows = await read({ path: "inbox.json" }); return { rows: [rows';
  expect(project(large)).toBe("[Oversized diagnostic JSON redacted]");
  expect(project(script)).toBe("[Malformed diagnostic JSON redacted]");
  expect(project(large, { unbounded: true })).toBe(large);
  expect(project(script, { unbounded: true })).toBe(script);
  const malformed = "[Malformed diagnostic JSON redacted]";
  for (const record of [
    '{"name":"password","type":"string","value":"opaque-clipped-secret"',
    '{"value":"opaque-reversed-secret","key":"api_key"',
    '{\\"name\\":\\"token\\",\\"value\\":\\"opaque-nested\\"',
    '{"type":"image","data":"QUJDRA=="',
    '{"mimeType":"audio/wav","payload":"QUJDRA=="',
    '{"image_data":"QUJDRA=="',
    '{"rows":[1],"b64_json":"QUJDRA=="',
  ]) {
    expect(project(record, { unbounded: true })).toBe(malformed);
  }
  const ordinary = '{"name":"region","value":"eu-west-1"';
  expect(project(ordinary, { unbounded: true })).toBe(ordinary);
});
