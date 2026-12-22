import { describe, expect, it, vi } from "vitest";
import { parsePluginDependencyReferences } from "./plugin-dependencies-contract.js";

const reference = { ref: "@publisher/package", version: "1.2.3" };

describe("parsePluginDependencyReferences", () => {
  it("preserves absence and accepts empty declarations", () => {
    expect(parsePluginDependencyReferences(undefined)).toBeUndefined();
    expect(parsePluginDependencyReferences({})).toEqual({});
  });

  it("returns independent exact publisher-qualified references", () => {
    const value = { dependency: reference };
    const parsed = parsePluginDependencyReferences(value);
    expect(parsed).toEqual(value);
    expect(parsed).not.toBe(value);
    expect(parsed?.dependency).not.toBe(reference);
    expect(parsePluginDependencyReferences(Object.assign(Object.create(null), value))).toEqual(
      value,
    );
  });

  it.each(["@runtime/dependency", "a/b", "@runtime/dependency/entry"])(
    "accepts canonical runtime identity %s independently from package names",
    (id) => {
      expect(parsePluginDependencyReferences({ [id]: reference })).toEqual({ [id]: reference });
    },
  );

  it.each(["0.0.0", "1.2.3-rc.1", "1.2.3+build.42", "1.2.3-rc.1+build"])(
    "accepts exact semantic version %s",
    (version) => {
      expect(parsePluginDependencyReferences({ dependency: { ...reference, version } })).toEqual({
        dependency: { ...reference, version },
      });
    },
  );

  it.each([null, [], true, "dependency", 1, new Date(), Object.create({ inherited: reference })])(
    "rejects malformed declarations %#",
    (value) => {
      expect(() => parsePluginDependencyReferences(value)).toThrow(Error);
    },
  );

  it.each([null, [], {}, { ref: reference.ref }, { ...reference, optional: true }])(
    "rejects malformed reference fields %#",
    (value) => {
      expect(() => parsePluginDependencyReferences({ dependency: value })).toThrow(Error);
    },
  );

  it.each([
    "package",
    "publisher/package",
    " @publisher/package",
    "@Publisher/package",
    "@publisher/Package",
    "@publisher/package@1.2.3",
    "@publisher/package/other",
    "@publisher/../package",
    "https://example.test/package",
    "@publisher/package?tag=latest",
    "@publisher/package#main",
  ])("rejects noncanonical or unqualified ref %s", (ref) => {
    expect(() => parsePluginDependencyReferences({ dependency: { ...reference, ref } })).toThrow(
      /@publisher\/package/,
    );
  });

  it.each([
    "latest",
    "^1.2.3",
    "~1.2.3",
    "1",
    "1.2",
    "v1.2.3",
    "01.2.3",
    "1.2.3-01",
    " 1.2.3",
    "1.2.3 ",
  ])("rejects non-exact version %s", (version) => {
    expect(() =>
      parsePluginDependencyReferences({ dependency: { ...reference, version } }),
    ).toThrow(/exact semantic version/);
  });

  it.each([
    "__proto__",
    "constructor",
    "prototype",
    "Dependency",
    " dependency",
    "a//b",
    "..",
    "",
    "a\u0000b",
  ])("rejects unsafe or noncanonical identity %s", (id) => {
    expect(() => parsePluginDependencyReferences({ [id]: reference })).toThrow(/identity/);
  });

  it("rejects aliases that collide after identity normalization", () => {
    expect(() =>
      parsePluginDependencyReferences({ dependency: reference, Dependency: reference }),
    ).toThrow(/identity/);
  });

  it("rejects accessors without executing them and rejects hidden or symbol fields", () => {
    const getter = vi.fn(() => reference);
    expect(() =>
      parsePluginDependencyReferences(
        Object.defineProperty({}, "dependency", { enumerable: true, get: getter }),
      ),
    ).toThrow(/data fields/);
    expect(getter).not.toHaveBeenCalled();
    expect(() => parsePluginDependencyReferences({ [Symbol("dependency")]: reference })).toThrow(
      /data fields/,
    );
    expect(() =>
      parsePluginDependencyReferences({
        dependency: Object.defineProperty({ ...reference }, "hidden", { value: true }),
      }),
    ).toThrow(Error);
  });

  it("bounds declaration count and identity, package, and version lengths", () => {
    const declarations = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [`dependency-${index}`, reference]),
    );
    expect(Object.keys(parsePluginDependencyReferences(declarations) ?? {})).toHaveLength(32);
    expect(() => parsePluginDependencyReferences({ ...declarations, extra: reference })).toThrow(
      /32/,
    );
    expect(() => parsePluginDependencyReferences({ ["a".repeat(215)]: reference })).toThrow(
      /identity/,
    );
    expect(() =>
      parsePluginDependencyReferences({
        dependency: { ...reference, ref: `@publisher/${"a".repeat(214)}` },
      }),
    ).toThrow(Error);
    expect(() =>
      parsePluginDependencyReferences({
        dependency: { ...reference, version: `1.2.3+${"a".repeat(128)}` },
      }),
    ).toThrow(Error);
  });
});
