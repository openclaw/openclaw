import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createDiagnosticSourceValuePredicate } from "../../packages/ai/src/utils/diagnostic-source.js";
import { compileConfigRegex } from "../security/config-regex.js";
import * as loggingConfig from "./config.js";
import { parseRedactPatternSource } from "./redact-pattern-runtime.js";
import {
  AWS_SECRET_ACCESS_KEY_MATCHER,
  createBackendRedactPatterns,
  DEFAULT_REDACT_PATTERNS,
} from "./redact-patterns.js";
import {
  redactDiagnosticSupportBundleFile,
  redactSensitiveFieldValue,
  redactSensitiveText,
  resolveRedactOptions,
} from "./redact.js";

describe("default pattern table", () => {
  it("keeps an explicit CONFIG source on the configured masking path", () => {
    const { configAssignment } = createBackendRedactPatterns(createDiagnosticSourceValuePredicate);
    const source = "class State(NamedTuple):\n    token: int\n";
    expect(redactSensitiveText(source, { mode: "tools" })).toBe(source);
    for (const pattern of [
      configAssignment.source,
      new RegExp(...parseRedactPatternSource(configAssignment.source)),
    ]) {
      expect(redactSensitiveText(source, { mode: "tools", patterns: [pattern] })).not.toContain(
        "token: int",
      );
    }
  });

  it("bounds comparison checks across padded input", () => {
    const loaderUrl = new URL("../../scripts/tsx.mjs", import.meta.url).href;
    const sourceUrl = new URL("./redact.ts", import.meta.url).href;
    const script = `
      process.stderr.write("body-entered\\n");
      const { redactSensitiveText } = await import(${JSON.stringify(sourceUrl)});
      process.stderr.write("import-complete\\n");
      const input = " ".repeat(128 * 1_024) + "token = opaque-padded-credential";
      const started = performance.now();
      const output = redactSensitiveText(input, { mode: "tools" });
      process.stderr.write("redaction-complete " + (performance.now() - started) + "\\n");
      process.stdout.write(output.includes("opaque-padded-credential") ? "failed" : "masked");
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

  it("bounds annotation parsing inside a dictionary default", () => {
    const entries = 1_000;
    const input = `token = 0\ndef decode(value={${"token: int, ".repeat(entries)}}): pass`;
    // oxlint-disable-next-line typescript/unbound-method -- Every call supplies the original string receiver below.
    const original = String.prototype.startsWith;
    let typeChecks = 0;
    // Count parser work through the real logger instead of timing machine speed.
    const scan = vi.spyOn(String.prototype, "startsWith").mockImplementation(function (
      this: string,
      search,
      position,
    ) {
      if (search === "int") {
        typeChecks++;
      }
      return original.call(this, search, position);
    });
    try {
      expect(redactSensitiveText(input, { mode: "tools" })).not.toContain("token: int");
    } finally {
      scan.mockRestore();
    }
    expect(typeChecks).toBeLessThanOrEqual(entries * 8);
  });

  it.each(["\n", "\r\n"])("bounds line scans across repeated assignments with %j", (newline) => {
    for (const line of [
      "token = opaque-credential-1234567890",
      "token = lexicon.tokens[token_id]",
    ]) {
      const input = `${line}${newline}`.repeat(1_000);
      // oxlint-disable-next-line typescript/unbound-method -- Every call supplies the original string receiver below.
      const original = String.prototype.lastIndexOf;
      let scannedUnits = 0;
      const scan = vi.spyOn(String.prototype, "lastIndexOf").mockImplementation(function (
        this: string,
        search,
        position,
      ) {
        const result = original.call(this, search, position);
        if (this === input && (search === "\n" || search === "\r")) {
          scannedUnits += Math.max(
            0,
            Math.min(position ?? input.length, input.length - 1) - result,
          );
        }
        return result;
      });
      let output: string;
      try {
        output = redactSensitiveText(input, { mode: "tools" });
      } finally {
        scan.mockRestore();
      }
      expect(scannedUnits).toBeLessThanOrEqual(input.length * 4);
      expect(output.split(newline)).toHaveLength(1_001);
      if (line.includes("lexicon")) {
        expect(output).toBe(input);
      } else {
        expect(output).not.toContain("opaque-credential-1234567890");
      }
    }
  });

  it.each([
    { mediaType: "application/json", extraPatterns: 0 },
    { mediaType: "application/x-ndjson", extraPatterns: 0 },
    { mediaType: "application/json", extraPatterns: 300 },
    { mediaType: "application/x-ndjson", extraPatterns: 300 },
  ])(
    "applies configured contextual masks before built-ins in $mediaType with $extraPatterns other rules",
    ({ mediaType, extraPatterns }) => {
      const pattern = String.raw`token = opaque-first-secret\\nmarker: (opaque-context-secret)`;
      const config = vi.spyOn(loggingConfig, "readLoggingConfig").mockReturnValue({
        redactPatterns: [
          pattern,
          ...Array.from({ length: extraPatterns }, (_, index) => `unused-${index}`),
        ],
      });
      try {
        const content = JSON.stringify({
          message: "token = opaque-first-secret\nmarker: opaque-context-secret",
        });
        const exported = redactDiagnosticSupportBundleFile({
          path: "fixture.json",
          mediaType,
          content,
        });
        expect(JSON.parse(exported.content).message).not.toContain("opaque-context-secret");
        expect(JSON.parse(exported.content).message).not.toContain("opaque-first-secret");
      } finally {
        config.mockRestore();
      }
    },
  );

  it.each(["\n", "\r\n"])("preserves indexed source assignments across %j exports", (newline) => {
    const message = `    token = lexicon.id_to_token[int(token_id)]${newline}    return token${newline}`;
    expect(redactSensitiveText(message, { mode: "tools" })).toBe(message);
    for (const mediaType of ["application/json", "application/x-ndjson"]) {
      const content = JSON.stringify({ message });
      const exported = redactDiagnosticSupportBundleFile({
        path: "fixture.json",
        mediaType,
        content,
      });
      expect(JSON.parse(exported.content).message).toBe(message);
    }
    expect(
      redactSensitiveText(message, {
        mode: "tools",
        patterns: [String.raw`token = (lexicon\.id_to_token\[int\(token_id\)\])`],
      }),
    ).not.toBe(message);
  });

  it("still masks literal and ambiguous source assignment values", () => {
    for (const assignment of ["token = int", "password = str"]) {
      expect(
        redactSensitiveText(`class State(NamedTuple):\n    ${assignment}`, { mode: "tools" }),
      ).not.toContain(assignment);
    }
    for (const value of [
      '"lexicon.id_to_token[token_id]"',
      "opaque-credential-1234567890",
      "=opaque-credential-1234567890",
      "lexicon.id_to_token['secret']",
    ]) {
      const input = `token = ${value}\nreturn token`;
      expect(redactSensitiveText(input, { mode: "tools" })).not.toContain(value);
    }
  });

  it("preserves spaced equality comparisons while masking credential assignments", () => {
    for (const input of ["token == self.unk_token", "token === other"]) {
      expect(redactSensitiveText(input, { mode: "tools" })).toBe(input);
    }
    for (const input of [
      "token = opaque-secret-1234567890",
      "token = =opaque-secret-1234567890",
      "token ==opaque-secret-1234567890",
      "token ===opaque-secret-1234567890",
      "token\t=opaque-secret-1234567890",
      "token==opaque-secret-1234567890",
    ]) {
      expect(redactSensitiveText(input, { mode: "tools" })).not.toContain(
        "opaque-secret-1234567890",
      );
    }
  });

  it.each([
    { mediaType: "application/json", indent: undefined },
    { mediaType: "application/json", indent: 2 },
    { mediaType: "application/x-ndjson", indent: undefined },
  ])("preserves prose in support $mediaType (indent=$indent)", ({ mediaType, indent }) => {
    const message = "The checks now pass: all outputs match.";
    const secret = "opaque-credential-1234567890";
    const payload = { message, detail: `user=bot pass: ${secret}`, password: secret };
    const content = JSON.stringify(payload, null, indent);
    const exported = redactDiagnosticSupportBundleFile({
      path: "fixture.json",
      mediaType,
      content,
    });
    const parsed = JSON.parse(exported.content);
    expect(parsed.message).toBe(message);
    expect(parsed.detail).toBe("user=bot pass: opaque…7890");
    expect(parsed.password).not.toContain(secret);
  });

  it.each(["--token", "--password", "--api-key", "--security-code"])(
    "masks a standalone spaced %s argument without another field delimiter",
    (flag) => {
      const input = `${flag} fixtureValue1234567890`;
      const expected = `${flag} fixtur…7890`;
      expect(redactSensitiveText(input, { mode: "tools" })).toBe(expected);
      expect(redactSensitiveFieldValue("content", input, { mode: "tools" })).toBe(expected);
    },
  );
  it("compiles every default string pattern under the safe-regex guard", () => {
    for (const raw of DEFAULT_REDACT_PATTERNS) {
      if (typeof raw !== "string") {
        continue;
      }
      const compiled = compileConfigRegex(...parseRedactPatternSource(raw));
      expect(compiled?.regex, raw).not.toBeNull();
    }
  });

  it.each([
    "At 17:34 the review found one thing for the UX pass: the screen shows two buttons.",
    "11:1x Builder done, first pass: the batch is complete.",
    "250:- Second pass: retry is fine.",
    "At 7:04:09 the review finished, first pass: the screen is ready.",
    "At 17:xx the review finished, first pass: the screen is ready.",
    "At 17:34 the review finished.\n250:- Second pass: retry is fine.",
  ])("keeps clock- and grep-prefixed prose intact: %s", (input) => {
    expect(redactSensitiveText(input, { mode: "tools" })).toBe(input);
  });

  it("distinguishes bare pass assignments from prose across record and chunk boundaries", () => {
    const value = "opaque-pass-secret-1234567890";
    const token = "a".repeat(200_000);
    const prefix = "prose ".repeat(4096).slice(0, 16_384 - "the tests now ".length);
    const chunked = `${prefix}the tests now pass: older clients receive compatible speed values. ${"more prose ".repeat(2000)}`;
    expect(chunked.length).toBeGreaterThan(32_768);
    expect(chunked.indexOf("pass:")).toBe(16_384);
    for (const input of [
      "The boundary tests now pass: older clients receive compatible speed values. All checks pass: lint, types.",
      "Use the bypass: it keeps the compass: north.",
      "Release notes: all suites pass: nothing else changed. Both pass: done.",
      "The boundary tests now pass:\nolder clients receive compatible values.",
      "Suite result: 12 pass: 0 fail, 1 skipped.",
      chunked,
      `${token} pass: still prose`,
    ]) {
      expect(redactSensitiveText(input, { mode: "tools" })).toBe(input);
    }
    const assignments: [string, string][] = [
      ["smtp.pass: ", ""],
      ["db-pass: ", ""],
      ['pass: "', '"'],
      ["pass = ", ""],
      ["pass= ", ""],
      ["pass: ", ""],
      ["smtp:\n  pass: ", "\n  user: bot"],
      ["{ user: bot, pass: ", " }"],
      ["accounts:\n  - pass: ", "\n  - user: bot"],
      ["user=bot; pass: ", ""],
      ["user: bot\rpass: ", ""],
      ["user=bot pass: ", ""],
      ["user = bot pass: ", ""],
      ["user= bot pass: ", ""],
      ["user =     bot pass: ", ""],
      [`key=${"v".repeat(300)} pass: `, ""],
      ["user\tpass: ", ""],
      ["bypass:\n  pass: ", ""],
      ["? pass\n: ", ""],
      ["host:db.example.test pass: ", ""],
      ["17:34 pass: ", ""],
      ["user:bot pass: ", ""],
      ["At 17:34 user=bot first pass: ", ""],
      ["At 17:34 user:bot first pass: ", ""],
      ["host17:34 first pass: ", ""],
      ["17:34suffix first pass: ", ""],
      ["login (pass: ", ")"],
      ["smtp:\n  pass:\n    ", "\n  user: bot"],
      [`${token}=v pass: `, ""],
    ];
    const cases: [string, string][] = assignments.map(([start, end]) => [
      `${start}${value}${end}`,
      `${start}opaque…7890${end}`,
    ]);
    for (const start of [
      "pass: ",
      "smtp.pass: ",
      "pass:\n  ",
      "db_pass: ",
      "smtp.pass:\n  ",
      "password: ",
    ]) {
      cases.push([
        `${start}opaque-first-value-abcdefghij pass: opaque-second-value-klmnopqrst`,
        `${start}opaque…ghij pass: opaque…qrst`,
      ]);
    }
    cases.push(
      [`pass: ${value} pass: ${value}`, "pass: opaque…7890 pass: opaque…7890"],
      [
        "Authorization: Bearer opaque-bearer-token-value-1234567890 pass: opaque-second-value-klmnopqrst",
        "Authorization: Bearer opaque…7890 pass: opaque…qrst",
      ],
      [
        "pass: prefix/pass:embedded\npass: opaque-second-value-klmnopqrst",
        "pass: prefix…dded\npass: opaque…qrst",
      ],
    );
    for (const [input, expected] of cases) {
      expect(redactSensitiveText(input, { mode: "tools" }), input).toBe(expected);
    }
  });
});

describe("AWS candidate prefilter", () => {
  it("agrees with the original value rule on seeded credential and noncredential text", () => {
    const original =
      /(?=[A-Za-z0-9/+=]{0,39}[A-Z])(?=[A-Za-z0-9/+=]{0,39}[a-z])(?=[A-Za-z0-9/+=]{0,39}[0-9/+=])(?=[A-Za-z0-9/+=]{0,39}[G-Zg-z/+=])[A-Za-z0-9/+=]{40}/u;
    let seed = 0x5eed;
    const random = (max: number) => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed % max;
    };
    const alphabets = [
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+=",
      "0123456789abcdefABCDEF",
      "abcdefghijklmnopqrstuvwxyz0123456789",
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "Aa/+=",
    ];
    const separators = " _-:@\n\0ſK🦞\ud800";
    for (const alphabet of alphabets) {
      for (const length of [0, 2, 18, 39, 40, 41, 80, 200]) {
        for (let sample = 0; sample < 125; sample++) {
          const run = Array.from({ length }, () => alphabet.charAt(random(alphabet.length))).join(
            "",
          );
          const split = random(run.length + 1);
          const separator = separators.charAt(random(separators.length + 1));
          const text = `${run.slice(0, split)}${separator}${run.slice(split)}`;
          expect(AWS_SECRET_ACCESS_KEY_MATCHER.couldMatch(text), text).toBe(original.test(text));
        }
      }
    }
  });
});

describe("base64-safe vendor token patterns", () => {
  it("keeps a large plus-joined run linear through the data-URL guard", () => {
    const input = `${"a+".repeat(50_000)}pass\u200Bword=opaque-value-1234567890`;
    const started = performance.now();
    expect(redactSensitiveText(input, { mode: "tools" })).toBe(input);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("owner-boundary counterexamples", () => {
  it("keeps configured vendor regexes on their own path so data-URL content stays masked", () => {
    const configured = /(^|[^A-Za-z0-9])(AKIA[A-Z0-9]{16})/g;
    const dataUrl = `data:text/plain;base64,AKIA${"A".repeat(16)}`;
    const output = redactSensitiveText(dataUrl, { mode: "tools", patterns: [configured] });
    expect(output).not.toBe(dataUrl);
    const guarded = redactSensitiveText(dataUrl, { mode: "tools" });
    expect(guarded).toBe(dataUrl);
  });

  it("masks a built-in token crossing the former chunk boundary under combined policies", () => {
    const prefix = "x".repeat(16_380);
    const text = `${prefix} glpat-${"a".repeat(24)}`;
    const output = redactSensitiveText(text, {
      mode: "tools",
      patterns: [...DEFAULT_REDACT_PATTERNS, /unrelated-config-key-[a-z]+/g],
    });
    expect(output).not.toContain("a".repeat(24));
  });
});

describe("repeat rewrite atom boundaries", () => {
  it("leaves non-unicode astral quantifiers unchanged so their language is preserved", () => {
    const configured = "^(😀{1,})$";
    const options = resolveRedactOptions({
      mode: "tools",
      patterns: [configured],
    });
    const resolved = options.patterns[0];
    expect(resolved).toBeDefined();
    expect(resolved instanceof RegExp).toBe(true);
    expect((resolved as RegExp).test("😀")).toBe(true);
  });
});

describe("configured source language preservation", () => {
  it.each([
    ["property identity escape", "^\\p{L}{1,}$"],
    ["named backreference without captures", "^\\k<word>{1,}$"],
    ["control escape", "^\\c1{1,}$"],
    ["octal numeric escape", "^\\1234{1,}$"],
    ["incomplete unicode escape", "^\\u12{1,}$"],
  ])("preserves the legacy language of %s", (_name, configured) => {
    const resolved = resolveRedactOptions({ mode: "tools", patterns: [configured] });
    const pattern = resolved.patterns[0];
    expect(pattern instanceof RegExp).toBe(true);
    expect((pattern as RegExp).source).toBe(configured);
  });

  it("preserves verified legacy matching semantics for escape-shaped sources", () => {
    const matching: Array<[string, string]> = [
      ["^\\p{L}{1,}$", "p{L}}"],
      ["^\\k<word>{1,}$", "k<word>"],
      ["^\\1234{1,}$", "S44"],
      ["^\\u12{1,}$", "u122"],
    ];
    for (const [configured, input] of matching) {
      const resolved = resolveRedactOptions({ mode: "tools", patterns: [configured] });
      const pattern = resolved.patterns[0] as RegExp;
      expect(pattern.test(input)).toBe(true);
    }
  });

  it("keeps valid and default redaction with malformed patterns and warns only once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("diagnostic sink unavailable");
    });
    try {
      const config = vi.spyOn(loggingConfig, "readLoggingConfig");
      try {
        for (const redactPatterns of ["malformed", { invalid: true }]) {
          config.mockReturnValue({
            // @ts-expect-error Simulate persisted settings before schema validation.
            redactPatterns,
          });
          for (const mediaType of ["application/json", "application/x-ndjson"]) {
            const content = JSON.stringify({ message: "token = opaque-config-secret" });
            const exported = redactDiagnosticSupportBundleFile({
              path: "fixture.json",
              mediaType,
              content,
            });
            expect(JSON.parse(exported.content).message).not.toContain("opaque-config-secret");
          }
        }
      } finally {
        config.mockRestore();
      }
      for (const patterns of [
        "[1]",
        "[null]",
        '[false, {}, {"exec": 1}, [], "[", "customer-[0-9]+"]',
        '"customer-[0-9]+"',
        '{"length": 1}',
      ]) {
        const options = JSON.parse(`{"mode":"tools","patterns":${patterns}}`);
        expect(redactSensitiveText("ghp_abcdefghijklmnopqrstuvwxyz123456", options)).toBe(
          "ghp_ab…3456",
        );
      }
      const mixed = JSON.parse('{"patterns":[1,null,"customer-[0-9]+"]}');
      expect(redactSensitiveText("customer-1234567890", mixed)).toBe("custom…7890");
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("logging.redactPatterns"),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
