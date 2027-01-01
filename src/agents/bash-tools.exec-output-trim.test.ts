import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { planExecOutputTrim, renderExecOutputTrim } from "./bash-tools.exec-output-trim.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { buildExecForegroundResult } from "./bash-tools.exec-support.js";
import { createCoreCodingTools } from "./core-coding-tools.js";

function distinctTag(index: number): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const a = letters[index % 26]!;
  const b = letters[Math.floor(index / 26) % 26]!;
  const c = letters[Math.floor(index / 676) % 26]!;
  return `${c}${b}${a}`;
}

afterEach(() => {
  resetProcessRegistryForTests();
});

describe("bash-tools exec output trim (0 ms condensation + head/tail + spill)", () => {
  it("skips small outputs below the threshold", () => {
    const small = "ok line\n".repeat(100);
    expect(small.length).toBeLessThan(4_000);
    expect(planExecOutputTrim(small, { command: "pnpm test" })).toBeUndefined();
  });

  it("enforces the minimum-benefit gate for outputs just above threshold", () => {
    const barelyOver = Array.from(
      { length: 62 },
      (_, i) => `unique-${distinctTag(i)}-entry: ${"x".repeat(48)}`,
    ).join("\n");
    expect(barelyOver.length).toBeGreaterThan(4_000);
    expect(barelyOver.length).toBeLessThan(4_200);
    expect(planExecOutputTrim(barelyOver, { command: "pnpm test" })).toBeUndefined();
  });

  it("bypasses explicit file-read commands (including chained/absolute paths) but trims piped commands", () => {
    const big = Array.from(
      { length: 300 },
      (_, i) => `line ${distinctTag(i)}: ${"a".repeat(60)}`,
    ).join("\n");
    for (const cmd of [
      "cat src/index.ts",
      "cat src/index.ts;",
      "/bin/cat src/index.ts",
      "cd src && cat index.ts",
      "sed -n '1,200p' foo.ts",
      "head -n 100 README.md",
      "tail -n 200 app.log",
      "git show HEAD:src/index.ts",
    ]) {
      expect(planExecOutputTrim(big, { command: cmd })).toBeUndefined();
    }
    expect(planExecOutputTrim(big, { command: "cat build.log | grep -i error" })).toBeDefined();
    expect(planExecOutputTrim(big, { command: "pnpm test" })).toBeDefined();
  });

  it("strips ANSI, collapses repetitive non-error runs, and preserves error lines verbatim", () => {
    const lines = [
      "\x1b[32mStarting test suite...\x1b[0m",
      ...Array.from(
        { length: 120 },
        (_, i) => `\x1b[32m✓\x1b[0m case ${i + 1} passed (${10 + (i % 7)}ms)`,
      ),
      "ERROR: assertion failed in auth.test.ts:42",
      "ERROR: assertion failed in auth.test.ts:43",
      "ERROR: assertion failed in auth.test.ts:44",
      "ERROR: assertion failed in auth.test.ts:45",
      "Summary: 120 passed, 4 failed",
    ];
    const raw = lines.join("\n");
    const plan = planExecOutputTrim(raw, { command: "pnpm vitest run" });
    expect(plan).toBeDefined();
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-test.log" });
    expect(rendered).not.toContain("\x1b[32m");
    expect(rendered).toContain("118 similar lines omitted; raw lines 3-120");
    expect(rendered).toContain("ERROR: assertion failed in auth.test.ts:42");
    expect(rendered).toContain("ERROR: assertion failed in auth.test.ts:45");
    expect(rendered).toContain("Full output: /tmp/openclaw-exec-test.log");
    expect(rendered.length).toBeLessThan(raw.length * 0.4);
  });

  it("preserves structured JSON and git diff outputs verbatim", () => {
    const jsonLines = [
      "[",
      ...Array.from(
        { length: 200 },
        (_, i) => `  {"id": ${i}, "key": "${distinctTag(i)}", "status": "ok"}${i < 199 ? "," : ""}`,
      ),
      "]",
    ];
    expect(
      planExecOutputTrim(jsonLines.join("\n"), {
        command: "gh api /repos/openclaw/openclaw/pulls",
      }),
    ).toBeUndefined();

    const diffLines = [
      "diff --git a/src/a.ts b/src/a.ts",
      ...Array.from({ length: 200 }, (_, i) => `+export const v_${distinctTag(i)} = ${i};`),
    ];
    expect(planExecOutputTrim(diffLines.join("\n"), { command: "git diff" })).toBeUndefined();
  });

  it("uses a generic middle-fold marker for ultra-long short-multiline outputs", () => {
    const tenLongLines = Array.from(
      { length: 10 },
      (_, i) => `row-${distinctTag(i)}:${"x".repeat(1_000)}`,
    ).join("\n");
    const plan = planExecOutputTrim(tenLongLines, { command: "pnpm build" });
    expect(plan?.middleFolded).toBe(true);
    expect(plan?.foldedRange).toBeUndefined();
    const rendered = renderExecOutputTrim(plan!, {
      path: "/tmp/dir-$&/openclaw-exec-longlines.log",
    });
    expect(rendered).toContain(
      "middle output folded — Full output: /tmp/dir-$&/openclaw-exec-longlines.log",
    );
    expect(rendered).not.toContain("__EXEC_FOLD__");
    expect(rendered).not.toMatch(/lines \d+-\d+ folded/);
  });

  it("suppresses all relative line references when retention cap already dropped earlier output", () => {
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => `worker ${i + 1} heartbeat ok (${i}ms)`),
      ...Array.from({ length: 300 }, (_, i) => `unique-${distinctTag(i)}-${"z".repeat(45)}`),
    ];
    const raw = lines.join("\n");
    const plan = planExecOutputTrim(raw, { command: "pnpm build", retentionCapDropped: true });
    expect(plan?.foldedRange).toBeDefined();
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-capped.log" });
    expect(rendered).toContain("middle output folded");
    expect(rendered).toContain("similar lines omitted]");
    expect(rendered).not.toMatch(/raw lines \d+-\d+/);
    expect(rendered).not.toMatch(/lines \d+-\d+ folded/);
  });

  it("keeps distinct error lines from the folded middle with their raw line numbers", () => {
    const lines = Array.from(
      { length: 300 },
      (_, i) => `step-${distinctTag(i)}: ${"x".repeat(50)}`,
    );
    lines[149] = "src/auth.ts(12,3): error TS2322: Type 'string' is not assignable";
    lines[159] = "TypeError: session is undefined";
    const raw = lines.join("\n");
    const plan = planExecOutputTrim(raw, { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-errors.log" });
    expect(rendered).toContain("[2 of 2 possible errors from the folded output:]");
    expect(rendered).toContain(`  150: ${lines[149]}`);
    expect(rendered).toContain(`  160: ${lines[159]}`);
    expect(rendered).toMatch(/lines \d+-\d+ folded/);
    expect(rendered.length).toBeLessThan(raw.length * 0.35);

    const capped = planExecOutputTrim(raw, { command: "pnpm build", retentionCapDropped: true });
    const cappedText = renderExecOutputTrim(capped!, { path: "/tmp/openclaw-exec-errors.log" });
    expect(cappedText).toContain("TypeError: session is undefined");
    expect(cappedText).not.toContain("160: TypeError");
  });

  it("bounds folded error lines when most of the output is errors", () => {
    const raw = Array.from(
      { length: 600 },
      (_, i) => `ERROR ${distinctTag(i)}: ${"y".repeat(60)}`,
    ).join("\n");
    const plan = planExecOutputTrim(raw, { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-many.log" });
    expect(rendered).toMatch(/\[\d+ of \d+ possible errors/);
    expect(rendered.length).toBeLessThanOrEqual(12_500);
  });

  it("keeps an error buried inside a long folded line", () => {
    const lines = Array.from(
      { length: 10 },
      (_, i) => `row-${distinctTag(i)}:${"x".repeat(1_000)}`,
    );
    lines[5] = `${"a".repeat(600)} fatal: disk full ${"b".repeat(600)}`;
    const plan = planExecOutputTrim(lines.join("\n"), { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-long.log" });
    expect(rendered).toMatch(/ {2}6: ….*fatal: disk full/);
    expect(rendered).not.toContain(lines[5]);
  });

  it.each([1_394, 1_397])("keeps an error that crosses the character cut (at %i)", (lead) => {
    const line = `${"x".repeat(lead)} fatal: disk full ${"y".repeat(5_000)}`;
    const plan = planExecOutputTrim(line, { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-cut.log" });
    expect(rendered).toContain("fatal: disk full");
  });

  // The second lead puts "0 failed" in the part hidden only after making room for errors.
  it.each([1_000, 1_200])("keeps every hidden error on one long line (at %i)", (lead) => {
    const line = `${"x".repeat(lead)} 0 failed ${"y".repeat(2_000)} fatal: disk full ${"z".repeat(3_000)}`;
    const plan = planExecOutputTrim(line, { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-prefer.log" });
    expect(rendered).toContain("fatal: disk full");
  });

  it("does not let repeated errors on one line crowd out a different one", () => {
    const repeated = `progress ERROR ${"x".repeat(85)}`.repeat(30);
    const line = `${repeated} fatal: disk full ${"z".repeat(3_000)}`;
    const plan = planExecOutputTrim(line, { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-repeat.log" });
    expect(rendered).toContain("fatal: disk full");
  });

  it("keeps errors that differ only in numbers or after a long shared prefix", () => {
    const lines = Array.from(
      { length: 300 },
      (_, i) => `step-${distinctTag(i)}: ${"x".repeat(50)}`,
    );
    const prefix = `ERROR in ${"packages/shared/".repeat(6)}`;
    const longPrefix = `ERROR in ${"packages/generated/".repeat(20)}`;
    lines.splice(150, 0, "ERROR: HTTP 401", "ERROR: HTTP 503", `${prefix}a.ts`, `${prefix}b.ts`);
    lines.splice(160, 0, "ERROR: HTTP 401", `${longPrefix}first.ts`, `${longPrefix}second.ts`);
    const plan = planExecOutputTrim(lines.join("\n"), { command: "pnpm build" });
    const rendered = renderExecOutputTrim(plan!, { path: "/tmp/openclaw-exec-distinct.log" });
    expect(rendered).toContain("[6 of 7 possible errors");
    for (const error of ["ERROR: HTTP 401", "ERROR: HTTP 503", `${prefix}a.ts`, `${prefix}b.ts`]) {
      expect(rendered.split(error)).toHaveLength(2);
    }
    expect(rendered).toContain("/first.ts");
    expect(rendered).toContain("/second.ts");
  });

  it("keeps errors within the size limit when the first line is oversized", () => {
    const lines = [
      `start ${"z".repeat(11_500)}`,
      ...Array.from({ length: 600 }, (_, i) => `ERROR ${distinctTag(i)}: ${"y".repeat(60)}`),
      "done",
    ];
    const plan = planExecOutputTrim(lines.join("\n"), { command: "pnpm build" });
    expect(plan!.templateText.length).toBeLessThanOrEqual(12_050);
    expect(plan!.templateText).toMatch(/\[\d+ of \d+ possible errors/);
  });

  it("never trims foreground output when no spill file exists or when the spill file hit its limit", () => {
    const raw = Array.from(
      { length: 300 },
      (_, i) => `step-${distinctTag(i)}: ${"x".repeat(50)}`,
    ).join("\n");
    const baseOutcome = {
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 120,
      aggregated: raw,
      timedOut: false as const,
    };

    const partial = buildExecForegroundResult({
      outcome: baseOutcome,
      warningText: "A warning",
      session: {
        command: "pnpm test",
        totalOutputChars: raw.length + 1,
        output: { length: raw.length },
        aggregated: raw,
        logPath: "record.log",
      },
    });
    expect(partial.details).toMatchObject({
      warningText: "A warning\n\n[earlier output omitted]",
      aggregated: raw,
    });
    const noSpill = buildExecForegroundResult({
      outcome: baseOutcome,
      session: {
        command: "pnpm test",
        totalOutputChars: raw.length,
        output: { length: raw.length },
        aggregated: raw,
      },
    });
    expect(noSpill.content[0]?.type === "text" && noSpill.content[0].text).toBe(raw);

    const truncatedSpill = buildExecForegroundResult({
      outcome: baseOutcome,
      session: {
        command: "pnpm test",
        totalOutputChars: raw.length,
        output: { length: raw.length },
        aggregated: raw,
        outputFile: {
          path: "/tmp/openclaw-exec-partial.log",
          bytes: 64 * 1024 * 1024,
          limitReached: true,
          write: () => {},
          close: async () => true,
          remove: async () => {},
        },
      },
    });
    expect(truncatedSpill.content[0]?.type === "text" && truncatedSpill.content[0].text).toBe(raw);
  });

  it.runIf(process.platform !== "win32")(
    "spills large noisy exec output to a 0600 file and recovers the exact folded middle range via read",
    async () => {
      const spillOwner = { agentId: "main", sessionId: randomUUID() };
      const script = [
        'const alpha = "abcdefghijklmnopqrstuvwxyz";',
        "const tag = (n) => alpha[Math.floor(n / 676) % 26] + alpha[Math.floor(n / 26) % 26] + alpha[n % 26];",
        'console.log("HEADER: starting integration suite");',
        "for (let i = 1; i <= 260; i++) {",
        "  if (i === 130) {",
        '    console.log("NEEDLE_IN_MIDDLE: token=abc123def456 failure_code=E_TIMEOUT");',
        "  } else if (i === 140) {",
        '    console.log("ERROR: upload returned HTTP 503");',
        "  } else {",
        '    console.log(`log-${tag(i)} worker-${tag(i * 3)} payload-${"q".repeat(65)}-${tag(i * 7)}`);',
        "  }",
        "}",
        'console.log("FOOTER: suite finished with 1 failure");',
        "process.exitCode = 1;",
      ].join("\n");

      const handle = await runExecProcess({
        command: `${quoteCliArg(process.execPath)} -e ${quoteCliArg(script)}`,
        spillOwner,
        workdir: process.cwd(),
        env: {
          HOME: process.env.HOME ?? "/tmp",
          PATH: process.env.PATH ?? "/usr/bin:/bin",
        },
        usePty: false,
        warnings: [],
        maxOutput: 200_000,
        pendingMaxOutput: 200_000,
        notifyOnExit: false,
        timeoutSec: 15,
      });

      const outcome = await handle.promise;
      expect(outcome.status).toBe("completed");
      expect(outcome.exitCode).toBe(1);

      const result = buildExecForegroundResult({ outcome, session: handle.session });
      const visibleText = result.content[0]?.type === "text" ? result.content[0].text : "";
      const spillPath =
        result.details && "spill" in result.details ? result.details.spill?.path : undefined;
      expect(spillPath).toBeTruthy();
      onTestFinished(() => rm(spillPath!, { force: true }));

      // Verify owner-only permissions on the spilled file
      const info = await stat(spillPath!);
      expect(info.mode & 0o777).toBe(0o600);

      // Verify significant reduction + head/tail + exit code + exact line-range pointer
      expect(visibleText.length).toBeLessThan(handle.session.aggregated.length * 0.5);
      expect(visibleText).toContain("HEADER: starting integration suite");
      expect(visibleText).toContain("FOOTER: suite finished with 1 failure");
      expect(visibleText).toContain("(Command exited with code 1)");
      expect(visibleText).toContain(`Full output: ${spillPath}`);

      expect(visibleText).toContain("  141: ERROR: upload returned HTTP 503");

      const rangeMatch = /lines (\d+)-(\d+) folded/.exec(visibleText);
      expect(rangeMatch).not.toBeNull();
      const startLine = Number(rangeMatch![1]);
      const endLine = Number(rangeMatch![2]);
      expect(startLine).toBeLessThanOrEqual(131);
      expect(endLine).toBeGreaterThanOrEqual(131);

      // Recover the exact folded middle range through the real `read` tool under workspaceOnly
      const root = await mkdtemp(path.join(tmpdir(), "exec-trim-e2e-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const read = createCoreCodingTools({
        codingRoot: root,
        containmentRoot: root,
        includeBaseCodingTools: true,
        shellTools: "disabled",
        workspaceOnly: true,
        readOnly: true,
        applyPatchEnabled: false,
        applyPatchWorkspaceOnly: true,
        execDefaults: {},
        processDefaults: {},
        spillOwner,
      }).find((tool) => tool.name === "read")!;

      const page = await read.execute("read-folded-middle", {
        path: spillPath!,
        offset: startLine,
        limit: endLine - startLine + 1,
      });
      expect(JSON.stringify(page.content)).toContain(
        "NEEDLE_IN_MIDDLE: token=abc123def456 failure_code=E_TIMEOUT",
      );
    },
  );
});
