import { expect, it } from "vitest";
import { normalizeHooksBasePath } from "./hooks-base-path.js";
import { validateConfigObjectWithPlugins } from "./validation.js";

it.each([
  [undefined, "/hooks"],
  ["/", null],
  ["//", null],
  ["/hooks/..", null],
  ["/.", null],
  ["/..", null],
  ["/%2e%2e", null],
  ["/%2E%2E", null],
  ["/.%2e", null],
  ["/hooks/./x", null],
  ["/a/../b", null],
  ["/hooks/.", null],
  ["/hooks\\x", null],
  ["//hooks/x", null],
  ["/hooks", "/hooks"],
  ["/hooks/", "/hooks"],
  ["/api/hooks", "/api/hooks"],
  ["/hooks//x", "/hooks//x"],
  ["/hooks%2Fx", "/hooks%2Fx"],
  ["/hooks%2fx", "/hooks%2fx"],
  ["/.well-known/hooks", "/.well-known/hooks"],
  ["/hooks.v2", "/hooks.v2"],
  ["/a..b", "/a..b"],
] as const)("classifies hooks base path %j", (path, expected) => {
  expect(normalizeHooksBasePath(path)).toBe(expected);
});

it.each(["/", "//", "///", "  //  ", "/hooks/.."])("rejects an invalid hooks path %j", (path) => {
  expect(validateConfigObjectWithPlugins({ hooks: { enabled: true, path } })).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([expect.objectContaining({ path: "hooks.path" })]),
  });
});

it("accepts a dedicated hooks path with a trailing slash", () => {
  expect(validateConfigObjectWithPlugins({ hooks: { enabled: true, path: "/hooks/" } }).ok).toBe(
    true,
  );
});

it("does not reject a dormant path while hooks are disabled", () => {
  expect(validateConfigObjectWithPlugins({ hooks: { enabled: false, path: "/" } }).ok).toBe(true);
});

function validateMapping(mapping: Record<string, unknown>) {
  return validateConfigObjectWithPlugins({
    agents: { entries: { openclaw: {} } },
    hooks: { mappings: [{ action: "agent", messageTemplate: "card update", ...mapping }] },
  });
}

it.each(["/tmp/transform.mjs", "../escape.mjs"])("rejects unsafe transform module %s", (module) => {
  expect(validateMapping({ transform: { module } })).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([
      expect.objectContaining({ path: "hooks.mappings.0.transform.module" }),
    ]),
  });
});

it("rejects retired hooks.internal.handlers registrations", () => {
  expect(
    validateConfigObjectWithPlugins({
      agents: { entries: { openclaw: {} } },
      hooks: {
        internal: {
          enabled: true,
          handlers: [{ event: "command:new", module: "hooks/handler.mjs" }],
        },
      },
    }),
  ).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([expect.objectContaining({ path: "hooks.internal" })]),
  });
});

it("accepts persistent mappings with a transform-provided session key", () => {
  expect(
    validateMapping({ sessionMode: "persistent", transform: { module: "card-update.ts" } }).ok,
  ).toBe(true);
});

it("rejects persistent mappings without a stable session key source", () => {
  expect(validateMapping({ sessionMode: "persistent" })).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([
      expect.objectContaining({ path: "hooks.mappings.0.sessionKey" }),
    ]),
  });
});
