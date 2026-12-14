import path from "node:path";
import { expect, it } from "vitest";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { isAnchoredSecretFileProviderPath, listSecretsFileProviderPaths } from "./storage-paths.js";

it("projects anchored file providers without inventing env or exec storage", async () => {
  const home = path.resolve("synthetic-home");
  const base = path.resolve("synthetic-user-base");
  const absolute = path.resolve("synthetic-file-store");
  await withEnvAsync({ HOME: home, USERPROFILE: home, OPENCLAW_HOME: home }, async () => {
    withUserPathBaseDirectory(base, () => {
      expect(
        listSecretsFileProviderPaths({
          secrets: {
            providers: {
              absolute: { source: "file", path: absolute, mode: "json" },
              home: { source: "file", path: "~/unused-store", mode: "singleValue" },
              environment: { source: "env" },
              command: { source: "exec", command: path.resolve("unused-command") },
            },
          },
        }),
      ).toEqual([absolute, path.join(home, "unused-store")]);
    });
  });
});

it.each(["relative-store", " ./relative-store ", "../relative-store"])(
  "refuses an ambiguous retained file provider path %j",
  (pathname) => {
    expect(() =>
      listSecretsFileProviderPaths({
        secrets: { providers: { retained: { source: "file", path: pathname } } },
      }),
    ).toThrow("Set an absolute or home-relative (~/) path");
  },
);

it.each(["~", "~\\retained-store"])("keeps runtime home-prefix syntax %j", (pathname) => {
  expect(() =>
    listSecretsFileProviderPaths({
      secrets: { providers: { retained: { source: "file", path: pathname } } },
    }),
  ).not.toThrow();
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
  ["~/private.json", true],
  ["~\\private.json", true],
] as const)("classifies Windows credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredSecretFileProviderPath(pathname, path.win32)).toBe(anchored);
});

it.each([
  ["/workspace/private.json", true],
  ["workspace/private.json", false],
  ["\\workspace\\private.json", false],
  ["~/private.json", true],
] as const)("classifies POSIX credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredSecretFileProviderPath(pathname, path.posix)).toBe(anchored);
});
