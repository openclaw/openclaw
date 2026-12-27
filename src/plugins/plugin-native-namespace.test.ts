import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import {
  capturePluginNativeNamespace,
  finishPluginNativeNamespace,
  pluginNativeNamespaceIsCurrent,
  writablePluginNativeMember,
} from "./plugin-native-namespace.js";
import type { PluginNativeNamespaceFact } from "./plugin-source-admission.types.js";
import { createPluginNativeCaptureRoot } from "./plugin-source-capture-directory.js";
import {
  createPluginGenerationParent,
  createPluginPreparationOutputSelector,
} from "./plugin-source-capture-path.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

const originalBytes = Buffer.from("unchanged native companion\n");
const changedBytes = Buffer.from("different native companion\n");
const modifiedAt = new Date("2020-01-01T00:00:00Z");

it("avoids an inaccessible ordinary sibling until a package walk can reach it", () => {
  const root = fs.realpathSync(dirs.make("plugin-preparation-sibling-"));
  const stateDir = path.join(root, "state");
  const compact = createPluginGenerationParent(stateDir);
  const external = path.join(root, "external");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "index.js"), "export default {};");
  const select = createPluginPreparationOutputSelector(
    compact,
    { stateDir, placement: "state" },
    "win32",
  );
  const denied = Object.assign(new Error("fixture metadata access denied"), { code: "EACCES" });
  const metadata = vi.spyOn(fs, "lstatSync").mockImplementation(() => {
    throw denied;
  });
  expect([...select(external)]).toEqual([compact]);
  expect(metadata).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(external, "index.js"), "utf8")).toBe("export default {};");
  expect(() => select(stateDir)).toThrow(denied);
  expect(metadata).toHaveBeenCalledWith(path.join(stateDir, "tmp", "plugin-captures"), {
    throwIfNoEntry: false,
  });
});

it.each(["nested", "package root"] as const)(
  "keeps native admission usable with compact preparation and state at the %s",
  async (placement) => {
    const source = fs.realpathSync(dirs.make("plugin-native-coexistence-"));
    const stateDir = placement === "nested" ? path.join(source, ".state") : source;
    const compact = createPluginGenerationParent(stateDir);
    const storage = { stateDir, placement: "state" } as const;
    const companion = path.join(source, "addon.node");
    const adjacent = path.join(stateDir, "tmp", "package-data.txt");
    fs.writeFileSync(companion, originalBytes);
    fs.writeFileSync(adjacent, "package data");
    const existing = createPluginNativeCaptureRoot(stateDir, "state");
    try {
      const root = createPluginNativeCaptureRoot(stateDir, "state");
      try {
        const outputRoots = createPluginPreparationOutputSelector(
          compact,
          storage,
          "win32",
        )(source);
        const { fact } = capturePluginNativeNamespace({
          sourceDirectory: source,
          boundary: source,
          capturedRoot: root.directory,
          outputRoots,
          managed: false,
          copyOnly: true,
        });
        finishPluginNativeNamespace(fact);
        const captured = path.join(root.directory, "content");
        expect(fs.readFileSync(path.join(captured, "addon.node"))).toEqual(originalBytes);
        expect(fs.readFileSync(path.join(captured, path.relative(source, adjacent)), "utf8")).toBe(
          "package data",
        );
        for (const output of outputRoots) {
          expect(fs.existsSync(path.join(captured, path.relative(source, output)))).toBe(false);
        }
        expect(pluginNativeNamespaceIsCurrent(fact, source, outputRoots)).toBe(true);
        fs.writeFileSync(companion, changedBytes);
        expect(pluginNativeNamespaceIsCurrent(fact, source, outputRoots)).toBe(false);
      } finally {
        await root.disposeAsync();
      }
    } finally {
      await existing.disposeAsync();
    }
  },
);

it.each([
  { recapture: false, swap: false },
  { recapture: true, swap: false },
  { recapture: false, swap: true },
  { recapture: true, swap: true },
])(
  "verifies copy-like links (recapture: $recapture, source swap: $swap)",
  ({ recapture, swap }) => {
    const root = dirs.make("plugin-copying-link-");
    const sourceDirectory = path.join(root, "source");
    fs.mkdirSync(sourceDirectory);
    const source = path.join(sourceDirectory, "addon.node");
    fs.writeFileSync(source, originalBytes);
    const capture = (name: string, previous?: PluginNativeNamespaceFact) => {
      const capturedRoot = path.join(root, name);
      fs.mkdirSync(capturedRoot);
      const result = capturePluginNativeNamespace({
        sourceDirectory,
        boundary: sourceDirectory,
        capturedRoot,
        managed: true,
        copyOnly: false,
        previous,
      });
      finishPluginNativeNamespace(result.fact);
      return result;
    };
    const previous = recapture ? capture("previous").fact : undefined;
    const link = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      fs.copyFileSync(from, to);
      if (swap) {
        fs.renameSync(from, `${String(from)}.original`);
        fs.writeFileSync(from, changedBytes);
      }
    });
    if (swap) {
      expect(() => capture("next", previous)).toThrow(/Native plugin .*changed/);
    } else {
      const { fact, changed } = capture("next", previous);
      const captured = path.join(fact.capturedRoot, "content", "addon.node");
      expect(fs.readFileSync(captured)).toEqual(originalBytes);
      expect(fs.readFileSync(captured)).toEqual(fs.readFileSync(source));
      expect(fs.statSync(captured).ino).not.toBe(fs.statSync(source).ino);
      expect(changed.size).toBe(0);
      expect(pluginNativeNamespaceIsCurrent(fact, sourceDirectory)).toBe(true);
    }
    expect(link).toHaveBeenCalled();
  },
);

it.each(["nested", "enclosing"] as const)(
  "captures native companions when the output directory is %s",
  (placement) => {
    const fixture = namespaceFixture("fresh-copy", placement);
    const fact = fixture.finish();
    expect(fs.readdirSync(path.dirname(fixture.capturedFile))).toEqual(["LICENSE.md"]);
    expect(fs.readFileSync(fixture.capturedFile)).toEqual(originalBytes);
    expect(pluginNativeNamespaceIsCurrent(fact, fixture.sourceDirectory, fixture.outputRoots)).toBe(
      true,
    );
  },
);

function namespaceFixture(
  phase: "fresh-copy" | "dormant-finish" | "recapture",
  outputPlacement?: "nested" | "enclosing",
) {
  const root = dirs.make("plugin-native-namespace-");
  const sourceDirectory = path.join(root, "source");
  const outputRoot =
    outputPlacement && (outputPlacement === "nested" ? path.join(sourceDirectory, "output") : root);
  fs.mkdirSync(sourceDirectory);
  const sourceFile = path.join(sourceDirectory, "LICENSE.md");
  fs.writeFileSync(sourceFile, originalBytes);
  fs.utimesSync(sourceFile, modifiedAt, modifiedAt);
  const fixture = {
    sourceDirectory,
    sourceFile,
    outputRoots: outputRoot ? [outputRoot] : [],
    capturedFile: (name: string) => path.join(outputRoot ?? root, name, "content", "LICENSE.md"),
    capture(name: string, previous?: PluginNativeNamespaceFact) {
      const capturedRoot = path.join(outputRoot ?? root, name);
      fs.mkdirSync(capturedRoot, { recursive: true });
      return capturePluginNativeNamespace({
        sourceDirectory,
        boundary: sourceDirectory,
        capturedRoot,
        outputRoots: outputRoot ? [outputRoot] : [],
        managed: false,
        copyOnly: true,
        previous,
      }).fact;
    },
  };
  const previous = phase === "fresh-copy" ? undefined : fixture.capture("first");
  if (phase === "recapture") {
    finishPluginNativeNamespace(previous!);
  }
  const name = phase === "recapture" ? "second" : "first";
  return {
    ...fixture,
    previous,
    previousFile: fixture.capturedFile("first"),
    capturedFile: fixture.capturedFile(name),
    observedFile: phase === "fresh-copy" ? sourceFile : fixture.capturedFile(name),
    finish() {
      const fact = phase === "dormant-finish" ? previous! : fixture.capture(name, previous);
      finishPluginNativeNamespace(fact);
      return fact;
    },
  };
}

it.each(["dormant-finish", "recapture"] as const)(
  "preserves published member facts during %s",
  (phase) => {
    const fixture = namespaceFixture(phase);
    const prior = fixture.previous!;
    const members = freezeTrustedJsonSnapshot(structuredClone(prior.members));
    const before = structuredClone(members);
    prior.members = members;
    expect(writablePluginNativeMember(prior, "missing.bin")).toBeUndefined();
    expect(prior.members).toBe(members);
    const updated = fixture.finish();
    expect(updated.members["LICENSE.md"]?.contentHash).toBe(
      createHash("sha256").update(originalBytes).digest("hex"),
    );
    expect(prior.members).not.toBe(members);
    expect(members).toEqual(before);
  },
);

function changeOnRead(filename: string, change: "ctime" | "mtime" | "bytes") {
  const { readSync, statSync } = fs;
  let changed: fs.BigIntStats | undefined;
  vi.spyOn(fs, "readSync").mockImplementation((...args) => {
    const length = Reflect.apply(readSync, fs, args);
    const named = statSync(filename, { bigint: true, throwIfNoEntry: false });
    const opened = fs.fstatSync(args[0], { bigint: true });
    if (
      !changed &&
      named?.dev === opened.dev &&
      named?.ino === opened.ino &&
      length >= (change === "bytes" ? originalBytes.length : 1)
    ) {
      changed = opened;
      if (change === "bytes") {
        fs.writeFileSync(filename, changedBytes);
        fs.utimesSync(filename, modifiedAt, modifiedAt);
      }
    }
    return length;
  });
  vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
    if (typeof options !== "object" || !options?.bigint) {
      return statSync(file, options);
    }
    const stat =
      options.throwIfNoEntry === false
        ? statSync(file, { bigint: true, throwIfNoEntry: false })
        : statSync(file, { bigint: true });
    if (changed && stat?.dev === changed.dev && stat?.ino === changed.ino) {
      stat.ctimeNs += 1_000_000_000n;
      if (change === "mtime") {
        stat.mtimeNs += 1_000_000_000n;
      }
    }
    return stat;
  });
  return () => changed !== undefined;
}

it.each([
  { phase: "fresh-copy", change: "ctime" },
  { phase: "dormant-finish", change: "ctime" },
  { phase: "recapture", change: "ctime" },
  { phase: "fresh-copy", change: "bytes" },
  { phase: "recapture", change: "previous-bytes" },
  { phase: "fresh-copy", change: "mtime" },
  { phase: "dormant-finish", change: "mtime" },
  { phase: "recapture", change: "mtime" },
] as const)("admits only unchanged bytes during $phase ($change, #179923)", ({ phase, change }) => {
  const fixture = namespaceFixture(phase);
  let observed: (() => boolean) | undefined;
  if (change === "previous-bytes") {
    fs.writeFileSync(fixture.previousFile, changedBytes);
  } else {
    observed = changeOnRead(fixture.observedFile, change);
  }
  if (change === "ctime") {
    const fact = fixture.finish();
    expect(fs.readFileSync(fixture.capturedFile)).toEqual(originalBytes);
    expect(fact.members["LICENSE.md"]).toMatchObject({
      sizeBytes: originalBytes.length,
      contentHash: createHash("sha256").update(originalBytes).digest("hex"),
    });
    expect(pluginNativeNamespaceIsCurrent(fact, fixture.sourceDirectory)).toBe(true);
  } else {
    expect(() => fixture.finish()).toThrow(/Native plugin (?:directory|companion) changed/);
  }
  if (observed) {
    expect(observed()).toBe(true);
  }
  if (change === "bytes") {
    expect(fs.readFileSync(fixture.capturedFile)).toEqual(originalBytes);
    expect(fs.readFileSync(fixture.sourceFile)).toEqual(changedBytes);
    expect(fs.statSync(fixture.sourceFile, { bigint: true })).toMatchObject({
      size: BigInt(originalBytes.length),
      mtimeNs: BigInt(modifiedAt.getTime()) * 1_000_000n,
    });
  }
});
