import { expect, it } from "vitest";
import { validateConfigObjectWithPlugins } from "./validation.js";

it.each(["/", "//", "///", "  //  "])("rejects a root-equivalent hooks path %j", (path) => {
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
