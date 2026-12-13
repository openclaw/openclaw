// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import * as json5Runtime from "../json5-runtime.ts";
import { configRawForDisplay } from "./config-draft-model.ts";
import { configSnapshot } from "./config-snapshot.test-support.ts";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigServerMock,
  createDeferredSetServerMock,
  createConfigCapabilityHarness,
} from "./config-test-harness.ts";
import { loadHarness, makeSnapshot, mockRequest } from "./config-write.test-support.ts";

async function formEditor(read: () => unknown, properties?: Record<string, unknown>) {
  const request = mockRequest({
    "config.get": read,
    "config.schema": () => ({ schema: { type: "object", properties }, uiHints: {} }),
    "config.set": (params) => ({
      config: JSON.parse((params as { raw: string }).raw),
      hash: "hash-2",
    }),
  });
  const { runtimeConfig } = createConfigCapabilityHarness(request);
  await Promise.all([
    runtimeConfig.ensureLoaded(),
    properties && runtimeConfig.ensureSchemaLoaded(),
  ]);
  async function saveForm() {
    await expect(runtimeConfig.save()).resolves.toBe(true);
    const submission = request.mock.calls.find(([method]) => method === "config.set")?.[1];
    expect(submission).toMatchObject({ baseHash: "hash-1", raw: expect.any(String) });
    return JSON.parse((submission as { raw: string }).raw);
  }
  return { runtimeConfig, saveForm };
}

function validationError(issues: { path: string; message: string }[]) {
  return new GatewayRequestError({
    code: "INVALID_REQUEST",
    message: `invalid config: ${issues.map(({ path, message }) => `${path}: ${message}`).join("; ")}`,
    details: { issues },
  });
}

describe("config draft model", () => {
  it("keeps scalar form edits bounded before and after autosave replay", async () => {
    vi.useFakeTimers();
    const config = {
      messages: { usageTemplate: "x".repeat(2_500_000) },
      gateway: { port: 18789 },
    };
    const { request, firstSet } = createDeferredSetServerMock();
    await request("config.apply", { raw: JSON.stringify(config), baseHash: "hash-1" });
    const firstWriteStarted = deferred();
    const { runtimeConfig } = createConfigCapabilityHarness((method, params) => {
      const response = request(method, params);
      if (method === "config.set") {
        firstWriteStarted.resolve();
      }
      return response;
    });
    await runtimeConfig.ensureLoaded();
    expect(runtimeConfig.state.configForm).toEqual(config);
    const savedConfig = runtimeConfig.state.configSnapshot?.config;
    const acknowledged = deferred();
    const stop = runtimeConfig.subscribe((state) => {
      if (state.configDraftBaseHash === "hash-3") {
        acknowledged.resolve();
      }
    });
    const clone = vi.spyOn(globalThis, "structuredClone");
    const stringify = vi.spyOn(JSON, "stringify");

    try {
      for (const port of [18790, 18791, 18789]) {
        clone.mockClear();
        stringify.mockClear();
        runtimeConfig.patchForm(["gateway", "port"], port);
        expect({
          fullDocumentClones: clone.mock.calls.filter(
            ([value]) => value !== null && typeof value === "object" && "messages" in value,
          ).length,
          fullDocumentSerializations: stringify.mock.calls.filter(
            ([value]) => value !== null && typeof value === "object" && "messages" in value,
          ).length,
        }).toEqual({ fullDocumentClones: 0, fullDocumentSerializations: 0 });
        expect(runtimeConfig.state.configForm?.gateway).toEqual({ port });
        expect(runtimeConfig.state.configFormDirty).toBe(port !== 18789);
        expect(savedConfig?.gateway).toEqual({ port: 18789 });
        expect(JSON.parse(configRawForDisplay(runtimeConfig.state)).gateway).toEqual({ port });
      }

      runtimeConfig.patchForm(["gateway", "port"], 18790);
      const flush = runtimeConfig.flushFormChanges();
      await firstWriteStarted.promise;
      runtimeConfig.patchForm(["gateway", "port"], 18791);
      firstSet.resolve({});
      await acknowledged.promise;

      const messages = runtimeConfig.state.configForm?.messages;
      const keys = vi.spyOn(Object, "keys");
      runtimeConfig.patchForm(["gateway", "port"], 18792);
      expect(keys.mock.calls.filter(([value]) => value === messages)).toHaveLength(0);
      keys.mockRestore();
      expect(runtimeConfig.state.configForm?.gateway).toEqual({ port: 18792 });
      await expect(flush).resolves.toBe(true);
      expect(runtimeConfig.state.configSnapshot?.config?.gateway).toEqual({ port: 18792 });
      expect(runtimeConfig.state.configFormDirty).toBe(false);
    } finally {
      stop();
      runtimeConfig.dispose();
      vi.restoreAllMocks();
    }
  });

  it.each([
    { edit: "delete", dispose: false, unavailable: false },
    { edit: "revert", dispose: true, unavailable: true },
  ])(
    "config.set replays $edit (dispose: $dispose, JSON5 unavailable: $unavailable)",
    async ({ edit, dispose, unavailable }) => {
      vi.useFakeTimers();
      const canonical = { count: 2, ui: { prefs: { locale: "fr" } } };
      const { request, submissions, firstSet } = createDeferredSetServerMock(canonical);
      if (unavailable) {
        vi.spyOn(json5Runtime, "parseJson5Text").mockImplementation(JSON.parse);
        vi.spyOn(json5Runtime, "warmJson5").mockRejectedValue(new Error("Chunk unavailable"));
        request.mockResolvedValueOnce(
          configSnapshot({ count: 1 }, "hash-1", '// operator comment\n{"count":1}'),
        );
      }
      const { runtimeConfig } = await loadHarness(request);
      runtimeConfig.patchForm(["count"], 2);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      if (edit === "revert") {
        runtimeConfig.patchForm(["count"], 1);
      } else {
        runtimeConfig.removeFormValue(["count"]);
      }
      if (dispose) {
        runtimeConfig.dispose();
      }
      firstSet.resolve({});
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);

      expect(submissions).toHaveLength(2);
      expect(submissions[1]?.baseHash).toBe("hash-2");
      expect(submissions.map(({ raw }) => JSON.parse(raw))).toEqual([
        { count: 2 },
        { ...(edit === "revert" ? { count: 1 } : {}), ui: canonical.ui },
      ]);
      if (!dispose) {
        expect(runtimeConfig.state.configFormDirty).toBe(false);
        expect(runtimeConfig.state.configAutoSaveStatus).toBe("saved");
      }
      runtimeConfig.dispose();
      vi.restoreAllMocks();
    },
  );

  it("config.set adopts its revision and rejects stale raw comments by content", async () => {
    const raw = "{\n  // Keep this note.\n  count: 2,\n}\n";
    vi.useFakeTimers();
    const canonical = { count: 2, ui: { prefs: { locale: "fr" } } };
    const { request, submissions, firstSet } = createDeferredSetServerMock(canonical);
    const { runtimeConfig } = await loadHarness(request);
    runtimeConfig.patchForm(["count"], 2);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.setRaw(raw);
    firstSet.resolve({});
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);

    expect(runtimeConfig.state.configRaw).toBe(raw);
    expect(runtimeConfig.state.configFormDirty).toBe(true);
    expect(runtimeConfig.state.configDraftBaseHash).toBe("hash-2");
    expect(runtimeConfig.state.configSnapshot).toMatchObject({
      config: canonical,
      hash: "hash-2",
    });
    await expect(runtimeConfig.save()).resolves.toBe(false);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("conflict");
    expect(submissions).toHaveLength(1);
    runtimeConfig.dispose();
  });

  it("config.set retains a redacted object's child deletion during teardown", async () => {
    vi.useFakeTimers();
    const canonical = {
      count: 1,
      channels: { googlechat: { serviceAccount: "__OPENCLAW_REDACTED__" } },
      ui: { prefs: { locale: "fr" } },
    };
    const { request, submissions, firstSet } = createDeferredSetServerMock(canonical);
    const { runtimeConfig } = await loadHarness(request);
    const account = { project_id: "fixture-project", client_email: "before@example.invalid" };
    const path = ["channels", "googlechat", "serviceAccount"];
    runtimeConfig.patchForm(path, account);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.removeFormValue([...path, "client_email"]);
    runtimeConfig.dispose();
    firstSet.resolve({});
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);

    expect(submissions).toHaveLength(2);
    expect(submissions[1]?.baseHash).toBe("hash-2");
    expect(submissions.map(({ raw }) => JSON.parse(raw))).toEqual([
      { count: 1, channels: { googlechat: { serviceAccount: account } } },
      {
        ...canonical,
        channels: {
          googlechat: {
            serviceAccount: {
              project_id: "fixture-project",
            },
          },
        },
      },
    ]);
    runtimeConfig.dispose();
  });

  it("config.set serializes schema-coerced form values with the draft base hash", async () => {
    let reads = 0;
    const { runtimeConfig, saveForm } = await formEditor(
      () =>
        ++reads === 1
          ? makeSnapshot({
              config: { count: 1, composedCount: 2, enabled: false, tags: [1], label: "ok" },
            })
          : makeSnapshot({ config: {}, hash: "hash-2" }),
      {
        count: { type: "number" },
        composedCount: { type: "number", allOf: [{ minimum: 2 }] },
        enabled: { type: "boolean" },
        tags: { type: "array", items: { type: "integer" } },
        label: { type: "string", minLength: 1 },
        ownMap: {
          type: "object",
          properties: { keep: { type: "boolean" } },
          additionalProperties: { type: "number" },
        },
      },
    );
    runtimeConfig.patchForm(["count"], "42.5");
    runtimeConfig.patchForm(["composedCount"], "8.5");
    runtimeConfig.patchForm(["enabled"], "true");
    runtimeConfig.patchForm(["tags"], ["7", ""]);
    runtimeConfig.patchForm(["label"], "");
    runtimeConfig.patchForm(["ownMap"], {
      keep: true,
      constructor: "12",
      prototype: "13",
      ["__proto__"]: "14",
    });

    const saved = await saveForm();
    expect(saved).toEqual({
      count: 42.5,
      composedCount: 8.5,
      enabled: true,
      tags: [7],
      ownMap: { keep: true, constructor: 12, prototype: 13, ["__proto__"]: 14 },
    });
    runtimeConfig.dispose();
  });

  it("removes a restored optional override from config.set while preserving siblings", async () => {
    const { runtimeConfig, saveForm } = await formEditor(
      () => makeSnapshot({ config: { runtime: { keep: true, mode: "custom" } } }),
      {
        runtime: {
          type: "object",
          properties: {
            keep: { type: "boolean" },
            mode: { type: "string", default: "balanced" },
          },
        },
      },
    );
    runtimeConfig.removeFormValue(["runtime", "mode"]);

    const saved = await saveForm();
    expect(saved).toEqual({ runtime: { keep: true } });
    runtimeConfig.dispose();
  });

  it("config.set submits only decimal numeric spellings as numbers", async () => {
    const { runtimeConfig, saveForm } = await formEditor(() => makeSnapshot({ config: {} }), {
      hex: { type: "number" },
      binary: { type: "integer" },
      explicitPlus: { type: "number" },
      separator: { type: "number" },
      nonFinite: { type: "number" },
      scientific: { type: "number" },
      decimal: { type: "number" },
      fractionalInteger: { type: "integer" },
      unionRadix: { anyOf: [{ type: "integer" }, { type: "string" }] },
      unionScientific: { anyOf: [{ type: "integer" }, { type: "string" }] },
      unionDigits: {
        oneOf: [{ type: "integer" }, { type: "string", pattern: "^[0-9]+$" }],
      },
      unionEnum: {
        anyOf: [
          { type: "number", const: 60 },
          { type: "string", enum: ["60"] },
        ],
      },
      unionConstOnly: { anyOf: [{ const: "60" }, { type: "number" }] },
      unionEnumOnly: { oneOf: [{ enum: ["60"] }, { type: "number" }] },
      unionBooleanConstOnly: {
        anyOf: [{ const: "true" }, { type: "boolean" }],
      },
    });
    runtimeConfig.patchForm(["hex"], "0x10");
    runtimeConfig.patchForm(["binary"], "0b1010");
    runtimeConfig.patchForm(["explicitPlus"], "+5");
    runtimeConfig.patchForm(["separator"], "1_000");
    runtimeConfig.patchForm(["nonFinite"], "Infinity");
    runtimeConfig.patchForm(["scientific"], "-2.5E-3");
    runtimeConfig.patchForm(["decimal"], ".5");
    runtimeConfig.patchForm(["fractionalInteger"], "42.5");
    runtimeConfig.patchForm(["unionRadix"], "0o17");
    runtimeConfig.patchForm(["unionScientific"], "1e5");
    runtimeConfig.patchForm(["unionDigits"], "00123");
    runtimeConfig.patchForm(["unionEnum"], "60");
    runtimeConfig.patchForm(["unionConstOnly"], "60");
    runtimeConfig.patchForm(["unionEnumOnly"], "60");
    runtimeConfig.patchForm(["unionBooleanConstOnly"], "true");

    const saved = await saveForm();
    expect(saved).toEqual({
      hex: "0x10",
      binary: "0b1010",
      explicitPlus: "+5",
      separator: "1_000",
      nonFinite: "Infinity",
      scientific: -0.0025,
      decimal: 0.5,
      fractionalInteger: "42.5",
      unionRadix: "0o17",
      // String-capable unions keep the text input; the Gateway owns constraints.
      unionScientific: "1e5",
      unionDigits: "00123",
      unionEnum: "60",
      unionConstOnly: "60",
      unionEnumOnly: "60",
      unionBooleanConstOnly: "true",
    });
    runtimeConfig.dispose();
  });

  it("config.set preserves 64-bit id strings through the form submit roundtrip", async () => {
    const { runtimeConfig, saveForm } = await formEditor(
      () =>
        makeSnapshot({
          config: { allowFrom: { discord: ["1048113311314608148", 42] }, label: "before" },
        }),
      {
        allowFrom: {
          type: "object",
          additionalProperties: {
            type: "array",
            items: {
              oneOf: [
                {
                  type: "string",
                  allOf: [{ pattern: "^[0-9]+$" }],
                  not: { const: "never" },
                },
                { type: "number" },
              ],
            },
          },
        },
        bigInteger: { type: "integer" },
        label: { type: "string" },
      },
    );
    // Only the unrelated label is edited; the untouched allowFrom entry must
    // come back byte-identical instead of collapsing to Number precision.
    runtimeConfig.patchForm(["label"], "after");
    runtimeConfig.patchForm(["bigInteger"], "10481133113146081487");

    const saved = await saveForm();
    expect(saved).toEqual({
      allowFrom: { discord: ["1048113311314608148", 42] },
      // Beyond 2^53 an unsafe integer parse must not happen even for pure
      // integer fields; the string is kept for the gateway to reject loudly.
      bigInteger: "10481133113146081487",
      label: "after",
    });
    runtimeConfig.dispose();
  });

  it("config.set stages inherited agent overrides and the default through the public capability", async () => {
    const { runtimeConfig, saveForm } = await formEditor(() => ({
      hash: "hash-1",
      valid: true,
      issues: [],
      sourceConfig: {
        agents: {
          ownership: "explicit",
          defaults: { systemAgent: { agentId: "reviewer" } },
          entries: {
            MAIN: {},
            reviewer: {},
          },
        },
      },
    }));

    const newAgent = runtimeConfig.agentEntry("new-agent", { ensure: true });
    expect(newAgent).toEqual({
      path: ["agents", "entries", "new-agent"],
      entry: {},
    });
    runtimeConfig.patchForm([...newAgent!.path, "model"], "openai/gpt-5.4");
    expect(runtimeConfig.stageDefaultAgent("main")).toBe(true);
    const expected = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "MAIN" } },
        entries: {
          MAIN: {},
          reviewer: {},
          "new-agent": { model: "openai/gpt-5.4" },
        },
      },
    };
    expect(runtimeConfig.state.configForm).toEqual(expected);
    const saved = await saveForm();
    expect(saved).toEqual(expected);
    expect(saved.agents).not.toHaveProperty("list");
    runtimeConfig.dispose();
  });

  it("refuses to create blocked agent entry paths", async () => {
    const request = vi.fn(async (method: string) =>
      method === "config.get"
        ? {
            sourceConfig: { agents: { entries: { main: {} } } },
            hash: "hash-1",
            valid: true,
            issues: [],
          }
        : {},
    );
    const { runtimeConfig } = await loadHarness(request);

    expect(runtimeConfig.agentEntry("__proto__", { ensure: true })).toBeNull();
    expect(runtimeConfig.agentEntry(" ", { ensure: true })).toBeNull();
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { entries: { main: {} } },
    });
    runtimeConfig.dispose();
  });

  it("formats the rejected apply validation path without changing the Gateway issue", async () => {
    const providerId = "a.models.3";
    vi.useFakeTimers();
    const issue = {
      path: `models.providers.${providerId}.models.3.name`,
      message: "Invalid model name",
    };
    const rejection = validationError([issue]);
    const config = {
      models: {
        providers: {
          [providerId]: {
            models: [{ name: "First" }, { name: "Second" }, { name: "Third" }, { name: "Fourth" }],
          },
        },
      },
    };
    const fail = () => {
      throw rejection;
    };
    const request = mockRequest({
      "config.get": () => configSnapshot(config),
      "config.set": fail,
      "config.apply": fail,
    });
    const { runtimeConfig } = await loadHarness(request);
    expect(runtimeConfig.state.configSchema).toBeNull();

    await expect(runtimeConfig.apply()).resolves.toBe(false);

    expect(runtimeConfig.state.configSnapshot?.valid).toBe(true);
    expect(runtimeConfig.state.configIssues).toEqual([]);
    expect(runtimeConfig.state.lastError).toBe(
      `GatewayRequestError: invalid config: models.providers.${providerId}.models.#4.name: Invalid model name`,
    );
    expect(issue.path).toBe(`models.providers.${providerId}.models.3.name`);
    expect(rejection.message).toBe(
      `invalid config: models.providers.${providerId}.models.3.name: Invalid model name`,
    );
    expect(rejection.details).toEqual({ issues: [issue] });
    runtimeConfig.dispose();
  });

  it("preserves raw validation paths when dotted draft keys have multiple interpretations", async () => {
    const issue = {
      path: "models.providers.a.models.3.name",
      message: "Invalid model name",
    };
    const config = {
      models: {
        providers: {
          a: {
            models: [{ name: "First" }, { name: "Second" }, { name: "Third" }, { name: "Fourth" }],
          },
          "a.models.3.name": { models: [{ name: "Ambiguous provider" }] },
        },
      },
    };
    const request = mockRequest({
      "config.get": () => configSnapshot(config),
      "config.set": () => {
        throw validationError([issue]);
      },
    });
    const { runtimeConfig } = await loadHarness(request);
    runtimeConfig.patchForm(["models", "providers", "a", "models", 3, "name"], "");

    await expect(runtimeConfig.save()).resolves.toBe(false);
    expect(runtimeConfig.state.lastError).toBe(
      "GatewayRequestError: invalid config: models.providers.a.models.3.name: Invalid model name",
    );
    expect(issue.path).toBe("models.providers.a.models.3.name");
    runtimeConfig.dispose();
  });

  it("rewrites only complete validation fields when issue paths overlap", async () => {
    const issues = [
      { path: "foo.items.0.name", message: "Invalid numeric record" },
      { path: "items.0.name", message: "Invalid array item" },
    ];
    const config = {
      foo: { items: { "0": { name: "Record" } } },
      items: [{ name: "Array" }],
    };
    const request = mockRequest({
      "config.get": () => configSnapshot(config),
      "config.set": () => {
        throw validationError(issues);
      },
    });
    const { runtimeConfig } = await loadHarness(request);
    runtimeConfig.patchForm(["items", 0, "name"], "");

    await expect(runtimeConfig.save()).resolves.toBe(false);
    expect(runtimeConfig.state.lastError).toBe(
      "GatewayRequestError: invalid config: foo.items.0.name: Invalid numeric record; items.#1.name: Invalid array item",
    );
    expect(issues.map((issue) => issue.path)).toEqual(["foo.items.0.name", "items.0.name"]);
    runtimeConfig.dispose();
  });

  it("formats rejected apply paths against the submitted draft after a mid-flight edit", async () => {
    vi.useFakeTimers();
    const pendingWrite = deferred<unknown>();
    const issue = {
      path: "models.providers.a.models.3.models.3.name",
      message: "Invalid model name",
    };
    const config = {
      models: {
        providers: {
          "a.models.3": {
            models: [{ name: "First" }, { name: "Second" }, { name: "Third" }, { name: "Fourth" }],
          },
        },
      },
    };
    const request = mockRequest({
      "config.get": () => configSnapshot(config),
      "config.set": () => pendingWrite.promise,
      "config.apply": () => pendingWrite.promise,
    });
    const { runtimeConfig } = await loadHarness(request);

    const write = runtimeConfig.apply();
    expect(request).toHaveBeenCalledWith("config.apply", expect.any(Object));

    runtimeConfig.patchForm(["models", "providers", "a"], {
      models: [{}, {}, {}, { models: [{}, {}, {}, { name: "Overlapping provider" }] }],
    });
    pendingWrite.reject(validationError([issue]));
    await expect(write).resolves.toBe(false);

    expect(runtimeConfig.state.lastError).toBe(
      "GatewayRequestError: invalid config: models.providers.a.models.3.models.#4.name: Invalid model name",
    );
    runtimeConfig.dispose();
  });

  it("refuses form patches while an unparseable raw draft is pending", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const { runtimeConfig } = await loadHarness(server.request);

    const brokenRaw = '{\n  "count": broken';
    runtimeConfig.setRaw(brokenRaw);
    runtimeConfig.patchForm(["count"], 7);

    // The raw draft stays authoritative; the form edit is rejected loudly.
    expect(runtimeConfig.state.configRaw).toBe(brokenRaw);
    expect(runtimeConfig.state.configFormMode).toBe("raw");
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");
    expect(runtimeConfig.state.lastError).toContain("Raw editor");
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(server.submissions).toHaveLength(0);
    runtimeConfig.dispose();
  });

  it("clears a failure when raw editing reverts the draft clean", async () => {
    vi.useFakeTimers();
    let setCalls = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "config.get") {
        return configSnapshot({ count: 1 }, "hash-1", '{\n  "count": 1\n}\n');
      }
      if (method === "config.set") {
        setCalls += 1;
        throw new Error("disk full");
      }
      return {};
    });
    const { runtimeConfig } = await loadHarness(request);

    runtimeConfig.patchForm(["count"], 2);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");

    // Reverting to the original makes the failure moot.
    runtimeConfig.setRaw(runtimeConfig.state.configRawOriginal);
    expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("idle");
    expect(runtimeConfig.state.lastError).toBeNull();
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(setCalls).toBe(1);
    runtimeConfig.dispose();
  });

  it("refuses apply while a raw draft is dirty", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const { runtimeConfig } = await loadHarness(server.request);

    runtimeConfig.setRaw('{\n  "count": 9\n}\n');
    await expect(runtimeConfig.apply()).resolves.toBe(false);

    // Raw stays explicit-save-only: nothing was written, the user is told to
    // resolve the raw draft first.
    expect(server.submissions).toHaveLength(0);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");
    expect(runtimeConfig.state.lastError).toContain("Raw editor");
    runtimeConfig.dispose();
  });
});
