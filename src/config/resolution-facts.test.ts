import { describe, expect, it } from "vitest";
import { resolveConfigForRead } from "./io.read-helpers.js";
import {
  collectEnvSecretRefIds,
  copyConfigResolutionFactsThroughRewrite,
  createConfigResolutionFacts,
  getAuthoredConfigSecretRef,
  getConfigResolutionFacts,
  getResolvedConfigEnvSecretRef,
  hasUnresolvedConfigPath,
  restoreConfigResolutionFacts,
  serializeConfigResolutionFacts,
  setConfigResolutionFacts,
} from "./resolution-facts.js";

describe("resolution facts through config rewrites", () => {
  const array = () => ({ items: [{ key: "value" }] });
  const record = () => ({ items: { "0": { key: "value" } } });
  it.each<[string, string, object, object, boolean]>([
    ["array item", "items[0].key", array(), array(), true],
    ["array changed to record", "items[0].key", array(), record(), false],
    ["record changed to array", 'items["0"].key', record(), array(), false],
    ["two missing paths", "missing", {}, {}, false],
    ["undefined own values", "key", { key: undefined }, { key: undefined }, true],
    ["removed undefined value", "key", { key: undefined }, {}, false],
    ["inherited source", "key", Object.create({ key: "value" }), { key: "value" }, false],
    ["inherited target", "key", { key: "value" }, Object.create({ key: "value" }), false],
    ["sparse arrays", "items[0]", { items: Array(1) }, { items: Array(1) }, false],
    ["malformed path", "items[0]tail", { items: ["value"] }, { items: ["value"] }, false],
    [
      "blocked path",
      "constructor.key",
      { constructor: { key: "value" } },
      { constructor: { key: "value" } },
      false,
    ],
  ])("handles %s without retaining stale provenance", (_name, path, source, target, survives) => {
    setConfigResolutionFacts(
      source,
      createConfigResolutionFacts([], new Map(), "default", new Map([[path, "REWRITE_KEY"]])),
    );
    copyConfigResolutionFactsThroughRewrite(source, target);
    expect(getResolvedConfigEnvSecretRef(target, path)?.id ?? null).toBe(
      survives ? "REWRITE_KEY" : null,
    );
    expect(collectEnvSecretRefIds(target)).toEqual(new Set(survives ? ["REWRITE_KEY"] : []));
    expect(collectEnvSecretRefIds(source)).toEqual(new Set(["REWRITE_KEY"]));
    expect(getConfigResolutionFacts(target)).not.toBeNull();
  });

  it.each(
    [false, true].flatMap((isArray) =>
      [0, 1, 2, 3].flatMap((available) =>
        [0, 1, 2, 3].map((retained) => ({ isArray, available, retained })),
      ),
    ),
  )(
    "retains authored env provenance (isArray=$isArray available=$available retained=$retained)",
    ({ isArray, available, retained }) => {
      const fields = {
        keep: "${KEEP}",
        drop: "${DROP}",
        literal: "$${DECOY}",
        structured: { source: "env", provider: "default", id: "STRUCTURED" },
      };
      const authored = { items: isArray ? ([fields] as [typeof fields]) : fields };
      const env: NodeJS.ProcessEnv = {};
      if (available & 1) {
        env.KEEP = "keep-value";
      }
      if (available & 2) {
        env.DROP = "drop-value";
      }
      const resolution = resolveConfigForRead(authored, env);
      const source = resolution.resolvedConfigRaw as typeof authored;
      setConfigResolutionFacts(source, resolution.resolutionFacts);
      expect(collectEnvSecretRefIds(source)).toEqual(new Set(["KEEP", "DROP", "STRUCTURED"]));

      const target = structuredClone(source);
      const targetFields = Array.isArray(target.items) ? target.items[0] : target.items;
      if (!(retained & 1)) {
        Reflect.deleteProperty(targetFields, "keep");
      }
      if (!(retained & 2)) {
        Reflect.deleteProperty(targetFields, "drop");
      }
      copyConfigResolutionFactsThroughRewrite(source, target);

      expect(collectEnvSecretRefIds(target)).toEqual(
        new Set([
          "STRUCTURED",
          ...(retained & 1 ? ["KEEP"] : []),
          ...(retained & 2 ? ["DROP"] : []),
        ]),
      );
      expect(targetFields.literal).toBe("${DECOY}");
      expect(getConfigResolutionFacts(target)).not.toBeNull();
      for (const [key, id, bit] of [
        ["keep", "KEEP", 1],
        ["drop", "DROP", 2],
      ] as const) {
        const present = Boolean(retained & bit);
        const resolved = Boolean(available & bit);
        const path = `${isArray ? "items[0]" : "items"}.${key}`;
        const ref = { source: "env", provider: "default", id };
        expect(Object.hasOwn(targetFields, key)).toBe(present);
        if (present) {
          expect(Reflect.get(targetFields, key)).toBe(resolved ? `${key}-value` : `\${${id}}`);
        }
        expect(hasUnresolvedConfigPath(target, path)).toBe(present && !resolved);
        expect(getAuthoredConfigSecretRef(target, path)).toEqual(present && !resolved ? ref : null);
        expect(getResolvedConfigEnvSecretRef(target, path)).toEqual(
          present && resolved ? ref : null,
        );
      }
      expect(collectEnvSecretRefIds(source)).toEqual(new Set(["KEEP", "DROP", "STRUCTURED"]));
    },
  );

  it("tracks inline env template references through rewrites and serialization", () => {
    const authored = {
      headers: {
        authorization: "Bearer ${INLINE_KEY} and ${FALLBACK_KEY:-fallback}",
        escaped: "$${ESCAPED_KEY}",
        kept: "Token ${KEPT_KEY}",
      },
    };
    const resolution = resolveConfigForRead(authored, {
      INLINE_KEY: "inline-value",
      FALLBACK_KEY: "fallback-value",
      KEPT_KEY: "kept-value",
    });
    const source = resolution.resolvedConfigRaw as typeof authored;
    setConfigResolutionFacts(source, resolution.resolutionFacts);
    expect(source.headers.escaped).toBe("${ESCAPED_KEY}");
    expect(collectEnvSecretRefIds(source)).toEqual(
      new Set(["INLINE_KEY", "FALLBACK_KEY", "KEPT_KEY"]),
    );
    expect(collectEnvSecretRefIds(authored)).toEqual(
      new Set(["INLINE_KEY", "FALLBACK_KEY", "KEPT_KEY"]),
    );

    const changed = structuredClone(source);
    changed.headers.authorization = "Bearer rotated";
    copyConfigResolutionFactsThroughRewrite(source, changed);
    expect(collectEnvSecretRefIds(changed)).toEqual(new Set(["KEPT_KEY"]));

    const unchanged = structuredClone(source);
    copyConfigResolutionFactsThroughRewrite(source, unchanged);
    expect(collectEnvSecretRefIds(unchanged)).toEqual(
      new Set(["INLINE_KEY", "FALLBACK_KEY", "KEPT_KEY"]),
    );

    const restored = structuredClone(source);
    restoreConfigResolutionFacts(restored, serializeConfigResolutionFacts(source));
    expect(collectEnvSecretRefIds(restored)).toEqual(
      new Set(["INLINE_KEY", "FALLBACK_KEY", "KEPT_KEY"]),
    );
  });

  it("clears target facts when the source has no authoritative resolution", () => {
    const target = { key: "value" };
    setConfigResolutionFacts(
      target,
      createConfigResolutionFacts([], new Map(), "default", new Map([["key", "OLD_KEY"]])),
    );
    copyConfigResolutionFactsThroughRewrite({ key: "value" }, target);
    expect(getConfigResolutionFacts(target)).toBeNull();
  });
});
