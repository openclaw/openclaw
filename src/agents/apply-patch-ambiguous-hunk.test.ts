import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { applyPatch, createMemoryPatchSandbox } from "./apply-patch.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function applyTo(source: string, hunk: string) {
  const memory = createMemoryPatchSandbox({ "source.txt": source });
  await applyPatch(
    `*** Begin Patch\n*** Update File: source.txt\n${hunk}\n*** End Patch`,
    memory.options,
  );
  return memory.files.get("/sandbox/source.txt");
}

describe("apply_patch ambiguous hunk matching", () => {
  it.each([
    ["exact", "target\ntarget", "target"],
    ["trim-end", "target  \ntarget\t", "target"],
    ["trim", "  target\n\ttarget", "target"],
    ["punctuation", "It\u2019s done\nIt\u2018s done", "It's done"],
  ])("refuses duplicate matches at the %s tier", async (_tier, lines, pattern) => {
    const source = `before\n${lines}\nafter\n`;
    await expect(applyTo(source, `@@\n-${pattern}`)).rejects.toThrow(
      /Found 2 occurrences.*include more surrounding lines/s,
    );
  });
  it("refuses an exact duplicate @@ context", async () => {
    const source = "function target() {\n  return 1;\n}\nfunction target() {\n  return 2;\n}\n";

    await expect(
      applyTo(source, "@@ function target() {\n-  return 2;\n+  return 3;"),
    ).rejects.toThrow(
      /Found 2 occurrences of context.* at lines 1, 4\..*more specific @@ context line/s,
    );
  });

  it("names the line of each ambiguous candidate", async () => {
    await expect(applyTo("before\ntarget\nmiddle\ntarget\n", "@@\n-target")).rejects.toThrow(
      /Found 2 occurrences of these lines in .* at lines 2, 4\./,
    );
  });

  it.each([
    ["inserted", "x".repeat(120), "42", "99"],
    ["a".repeat(131061), "foo", " bb", " ba"],
  ])(
    "shows only the observed staged prefix after an insertion (case %#)",
    async (inserted, prefix, actual, expected) => {
      const source = `header\n${prefix}${actual}\n`;
      const memory = createMemoryPatchSandbox({ "source.txt": source });
      const patch = `*** Begin Patch
*** Update File: source.txt
@@
-header
+header
+${inserted}
*** Update File: source.txt
@@
-${prefix}${expected}
+new
*** End Patch`;
      const error = await applyPatch(patch, memory.options).then(
        () => "",
        (err: unknown) => String(err),
      );
      expect(error).toContain("near line 3 in staged text");
      expect(error).toContain(`found:    "${prefix}"`);
      expect(error).not.toContain("offset=3");
      expect(error).toContain("matching prefix");
      expect(error).not.toContain("first difference");
      expect(memory.files.get("/sandbox/source.txt")).toBe(source);
    },
  );

  it("shows the closest file line when a hunk misses", async () => {
    await expect(
      applyTo(
        "def run():\n    value = compute(a, b)\n",
        "@@\n-    value = compute(a,b)\n+    value = 1",
      ),
    ).rejects.toThrow(
      /Failed to find expected lines.*Closest matching lines:\n {2}near line 2 .*found: {4}" {4}value = compute\(a, b\)"/s,
    );
  });

  it("caps the listed candidate lines", async () => {
    await expect(applyTo("x\n".repeat(12), "@@\n-x")).rejects.toThrow(
      /Found 12 occurrences of these lines in .* at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, \.\.\.\./,
    );
  });

  it("only suggests lines the hunk could still match", async () => {
    const source = "value = compute(a,b)\nsection B\nvalue = compute(a, b)\n";
    const error = await applyTo(source, "@@ section B\n-value = compute(a,b)\n+value = 1").then(
      () => "applied",
      (err: unknown) => String(err),
    );

    expect(error).toMatch(/Closest matching lines:\n {2}near line 3 /);
    expect(error).not.toMatch(/near line 1 /);
  });

  it("reports a hunk whose new lines are already present", async () => {
    await expect(
      applyTo("before\nnew\nafter\n", "@@\n before\n-old\n+new\n after"),
    ).rejects.toThrow(/new lines already appear at line 1; this hunk may already be applied/);
    await expect(
      applyTo("def f():\n    return 1\n", "@@\n-        return 0\n+        return 1"),
    ).rejects.not.toThrow(/may already be applied/);
    await expect(applyTo("section\n\nobsolete\n", "@@\n section\n-obsolete")).rejects.not.toThrow(
      /may already be applied/,
    );
    await expect(applyTo("unrelated\n", "@@\n-old\n-\n+")).rejects.not.toThrow(
      /may already be applied/,
    );
  });

  it("keeps the closest-line hint when a long hunk does not match", async () => {
    const removed = Array.from({ length: 300 }, (_, index) => `-old line ${index} value`).join(
      "\n",
    );
    const outcome = await applyTo("section\nold line 0 valve\n", `@@\n${removed}\n+new`).catch(
      (err: unknown) => err,
    );
    const error = String(outcome);

    expect(error.length).toBeLessThan(2_000);
    expect(error).toMatch(/Failed to find expected lines in [\s\S]*\.\.\. \(truncated\)/);
    expect(error).toContain("Closest matching lines:");
  });

  it("does not call a change from an earlier section of the same patch already applied", async () => {
    const memory = createMemoryPatchSandbox({ "notes.txt": "one\n" });
    const section = "*** Update File: notes.txt\n@@\n-one\n+two";
    const error = await applyPatch(
      `*** Begin Patch\n${section}\n${section}\n*** End Patch`,
      memory.options,
    ).catch((err: unknown) => String(err));

    expect(error).toMatch(/Failed to find expected lines/);
    expect(error).not.toMatch(/may already be applied/);
    expect(memory.files.get("/sandbox/notes.txt")).toBe("one\n");
  });

  it.each([
    ["exact", "target", "target"],
    ["trim-end", "target  ", "target"],
    ["trim", "  target", "target"],
    ["punctuation", "It\u2019s done", "It's done"],
  ])("applies a unique match at the %s tier", async (_tier, line, pattern) => {
    await expect(applyTo(`before\n${line}\nafter\n`, `@@\n-${pattern}`)).resolves.toBe(
      "before\nafter\n",
    );
  });

  it("prefers a unique exact match over broader tolerant lookalikes", async () => {
    const source = " target\ntarget\n\ttarget\n";

    await expect(applyTo(source, "@@\n-target")).resolves.toBe(" target\n\ttarget\n");
  });

  it("uses a unique @@ context to disambiguate repeated exact hunk text", async () => {
    const source = "function first() {\n  return 1;\n}\nfunction second() {\n  return 1;\n}\n";

    await expect(
      applyTo(source, "@@ function second() {\n-  return 1;\n+  return 2;"),
    ).resolves.toBe("function first() {\n  return 1;\n}\nfunction second() {\n  return 2;\n}\n");
  });

  it("keeps sequential hunk searches after the prior match", async () => {
    const source = "marker\ntarget\nmiddle\ntarget\n";

    await expect(
      applyTo(source, "@@\n marker\n-target\n+first\n@@\n-target\n+second"),
    ).resolves.toBe("marker\nfirst\nmiddle\nsecond\n");
  });

  it("keeps end-of-file matching anchored to the final candidate", async () => {
    const source = "\ttarget\nmiddle\n\ttarget\n";

    await expect(applyTo(source, "@@\n-  target\n+done\n*** End of File")).resolves.toBe(
      "\ttarget\nmiddle\ndone\n",
    );
  });

  it("leaves the file byte-identical when an ambiguous patch is refused", async () => {
    const dir = tempDirs.make("openclaw-patch-amb-");
    const file = path.join(dir, "source.txt");
    const source = "before\ntarget\ntarget\nafter\n";
    await fs.writeFile(file, source);

    const patch = `*** Begin Patch
*** Update File: source.txt
@@
-target
*** End Patch`;

    await expect(applyPatch(patch, { cwd: dir })).rejects.toThrow(
      /Found 2 occurrences.*include more surrounding lines/s,
    );
    await expect(fs.readFile(file, "utf8")).resolves.toBe(source);
  });
});
