import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import * as http from "../../infra/net/fetch-guard.js";
import * as ports from "../../infra/ports-inspect.js";
import * as loggingConfig from "../../logging/config.js";
import { capturePluginRegistration } from "../../plugins/captured-registration.js";
import * as registry from "../../plugins/setup-registry.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { whenAdmittedWizardSessionSettled } from "./setup-admission.js";
import {
  answerWizard,
  callWizardNext,
  invoke,
  makeContext,
} from "./system-agent-setup.test-support.js";

async function runLlamaPrepare(scenario: "download" | "network" | "denied") {
  const home = await createTempHomeEnv("llama-prepare-");
  const { context, wizardSessions } = makeContext();
  const sessionId = randomUUID();
  try {
    const plugin = await loadBundledPluginFacade<{
      default: Parameters<typeof capturePluginRegistration>[0];
    }>({ pluginId: "llama-cpp", artifactBasename: "index.ts" });
    const provider = expectDefined(
      capturePluginRegistration(plugin.default).providers.find(({ id }) => id === "llama-app"),
      "Llama provider",
    );
    using setup = vi.spyOn(registry, "resolvePluginSetupProviderCore").mockReturnValue(provider);
    using listener = vi.spyOn(ports, "localListenerHasArgument").mockResolvedValue(true);
    const data: unknown[] = [];
    using fetch = vi.spyOn(http, "fetchWithSsrFGuard").mockImplementation(async ({ url }) => ({
      finalUrl: url,
      release: async () => {},
      response: url.endsWith("/health")
        ? Response.json({ status: "ok" })
        : Response.json({ object: "list", data }),
    }));
    await invoke("openclaw.setup.prepare.start", context, { sessionId, authChoice: "llama-app" });
    let frame = await callWizardNext(context, { sessionId });
    expect(frame).toMatchObject({ step: { type: "note", title: "Connect Llama" } });
    frame = await answerWizard(context, sessionId, frame);
    expect(frame.step?.type).toBe("text");
    frame = await answerWizard(context, sessionId, frame, "");
    expect(frame.step?.type).toBe("confirm");
    if (scenario === "network") {
      fetch.mockRejectedValueOnce(new Error("connection refused"));
      expect(await answerWizard(context, sessionId, frame, false)).toMatchObject({
        done: true,
        status: "error",
        reason: "network",
        error: expect.stringContaining("could not be reached"),
      });
      return;
    }
    frame = await answerWizard(context, sessionId, frame, false);
    expect(frame).not.toHaveProperty("reason");
    expect(frame).toMatchObject({
      step: {
        type: "select",
        message: expect.stringContaining("download"),
        executor: "client",
        initialValue: "retry-empty",
        options: [
          { value: "retry-empty", label: "Check for models" },
          { value: "cancel", label: "Cancel" },
        ],
      },
    });
    expect(setup).toHaveBeenCalled();
    expect(listener).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ flag: "--models-preset" }),
      expect.anything(),
    );
    if (scenario === "denied") {
      listener.mockResolvedValueOnce(false);
      frame = await answerWizard(context, sessionId, frame, "retry-empty");
      expect(frame.step?.message).toContain("lost its connection");
      using redaction = vi.spyOn(loggingConfig, "readLoggingConfig");
      redaction.mockReturnValue({
        redactPatterns: ["127\\.0\\.0\\.1:9931"],
      });
      fetch.mockImplementationOnce(async ({ url }) => ({
        finalUrl: url,
        release: async () => {},
        response: new Response(null, { status: 401 }),
      }));
      const denied = await answerWizard(context, sessionId, frame, "retry");
      expect(denied.error).not.toContain("127.0.0.1:9931");
      expect(denied).toMatchObject({
        done: true,
        status: "error",
        reason: "grant_rejected",
        error: expect.stringContaining("API key"),
      });
      return;
    }
    const id = "Qwen/Qwen3-4B-GGUF:Q8_0";
    const status = { value: "downloading" };
    data.push({ id, status, architecture: { output_modalities: ["text"] } });
    frame = await answerWizard(context, sessionId, frame, "retry-empty");
    expect(frame).toMatchObject({
      step: {
        type: "select",
        message: expect.stringContaining("downloading"),
        initialValue: "retry",
      },
    });
    status.value = "unloaded";
    frame = await answerWizard(context, sessionId, frame, "retry");
    expect(frame).toMatchObject({
      step: {
        type: "select",
        executor: "client",
        message: expect.stringContaining(id),
        initialValue: "cancel",
        options: [
          { value: "use", label: "Use Qwen3 4B" },
          { value: "cancel", label: "Cancel" },
        ],
      },
    });
    expect(await answerWizard(context, sessionId, frame, "cancel")).toMatchObject({
      done: true,
      status: "cancelled",
    });
    for (const [request] of fetch.mock.calls) {
      expect(request.url).toMatch(/^http:\/\/127\.0\.0\.1:9931\/(health|models)$/);
      expect(request.init?.method ?? "GET").toBe("GET");
    }
  } finally {
    const session = wizardSessions.get(sessionId);
    if (session) {
      session.cancel();
      await whenAdmittedWizardSessionSettled(session);
    }
    await home.restore();
  }
}

it(
  "guides the Llama prepare wizard through a user-owned download before model consent",
  () => runLlamaPrepare("download"),
  30000,
);
it(
  "distinguishes an unreachable Llama server from a missing model",
  () => runLlamaPrepare("network"),
  30000,
);
it(
  "reports rejected Llama access after losing and rechecking the listener",
  () => runLlamaPrepare("denied"),
  30000,
);
