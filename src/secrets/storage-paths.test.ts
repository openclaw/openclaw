import path from "node:path";
import { expect, it } from "vitest";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { isAnchoredSecretFileProviderPath, listSecretsFileProviderPaths } from "./storage-paths.js";

it("projects literal file providers without inventing env or exec storage", () => {
  const base = path.resolve("synthetic-user-base");
  const absolute = path.resolve("synthetic-file-store");
  withUserPathBaseDirectory(base, () => {
    expect(
      listSecretsFileProviderPaths({
        secrets: {
          providers: {
            absolute: { source: "file", path: absolute, mode: "json" },
            single: { source: "file", path: path.join(absolute, "single"), mode: "singleValue" },
            environment: { source: "env" },
            shared: { source: "store" },
            command: { source: "exec", command: path.resolve("unused-command") },
          },
        },
      }),
    ).toEqual([absolute, path.join(absolute, "single")]);
  });
});

it.each([
  "relative-store",
  " ./relative-store ",
  "../relative-store",
  "~",
  "~/retained-store",
  "~\\retained-store",
])("refuses an ambiguous retained file provider path %j", (pathname) => {
  expect(() =>
    listSecretsFileProviderPaths({
      secrets: { providers: { retained: { source: "file", path: pathname } } },
    }),
  ).toThrow("Set a literal fully qualified path");
});

it.each(["\\workspace\\private.json", "/workspace/private.json"])(
  "rejects a Windows rooted path that still depends on the caller's drive: %j",
  (pathname) => {
    expect(path.win32.isAbsolute(pathname)).toBe(true);
    expect(path.win32.parse(pathname).root).toHaveLength(1);
    expect(path.win32.resolve("C:\\gateway", pathname)).not.toBe(
      path.win32.resolve("D:\\cli", pathname),
    );
    expect(isAnchoredSecretFileProviderPath(pathname, path.win32)).toBe(false);
  },
);

it.each([
  ["C:\\workspace\\private.json", true],
  ["D:/workspace/private.json", true],
  ["\\\\server\\share\\private.json", true],
  ["//server/share/private.json", true],
  ["C:workspace\\private.json", false],
  ["workspace\\private.json", false],
  ["~/private.json", false],
  ["~\\private.json", false],
] as const)("classifies Windows credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredSecretFileProviderPath(pathname, path.win32)).toBe(anchored);
});

it.each([
  ["/workspace/private.json", true],
  ["workspace/private.json", false],
  ["\\workspace\\private.json", false],
  ["~/private.json", false],
] as const)("classifies POSIX credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredSecretFileProviderPath(pathname, path.posix)).toBe(anchored);
});

it.each(["${CLEANUP_SECRET_FILE}", "${CLEANUP_SECRET_FILE:-fallback}"])(
  "refuses authored provider path substitutions %s",
  (token) => {
    expect(() =>
      listSecretsFileProviderPaths({
        secrets: {
          providers: {
            retained: { source: "file", path: path.join(path.resolve("literal-prefix"), token) },
          },
        },
      }),
    ).toThrow("Set a literal fully qualified path");
  },
);

it("materializes an escaped provider path without consulting the environment", () => {
  const directory = path.resolve("literal-prefix");
  expect(
    listSecretsFileProviderPaths({
      secrets: {
        providers: {
          retained: { source: "file", path: path.join(directory, "$${CLEANUP_LITERAL}") },
        },
      },
    }),
  ).toEqual([path.join(directory, "${CLEANUP_LITERAL}")]);
});
