import { describe, expect, it, beforeEach } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  applyVoicePass,
  mustKeepVerbatim,
  resetVoicePause,
  resolveVoiceSettings,
  shapeReplyText,
  voicePassPaused,
} from "./voice-core.js";

function cfgWith(agents: Record<string, unknown>): OpenClawConfig {
  return { agents } as unknown as OpenClawConfig;
}

describe("resolveVoiceSettings", () => {
  it("is off when nothing is configured", () => {
    expect(resolveVoiceSettings(cfgWith({}))).toBeNull();
  });

  it("is off without a model", () => {
    expect(resolveVoiceSettings(cfgWith({ defaults: { voice: { mode: "voice" } } }))).toBeNull();
  });

  it("is off when mode is off even with a model", () => {
    expect(
      resolveVoiceSettings(
        cfgWith({ defaults: { voice: { mode: "off", model: "ollama/clowy-lora:latest" } } }),
      ),
    ).toBeNull();
  });

  it("uses defaults with sane fallbacks", () => {
    expect(
      resolveVoiceSettings(
        cfgWith({ defaults: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } } }),
      ),
    ).toEqual({ model: "ollama/clowy-lora:latest", budgetMs: 6000, maxRewriteChars: 1500 });
  });

  it("lets the agent entry override the defaults", () => {
    const cfg = cfgWith({
      defaults: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } },
      entries: { main: { voice: { model: "ollama/other:latest", budgetMs: 2500 } } },
    });
    expect(resolveVoiceSettings(cfg, "main")).toEqual({
      model: "ollama/other:latest",
      budgetMs: 2500,
      maxRewriteChars: 1500,
    });
  });

  it("keeps other agents on their own settings", () => {
    const cfg = cfgWith({
      defaults: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } },
      entries: { main: { voice: { mode: "off" } } },
    });
    expect(resolveVoiceSettings(cfg, "main")).toBeNull();
    expect(resolveVoiceSettings(cfg, "other")?.model).toBe("ollama/clowy-lora:latest");
  });
});

describe("mustKeepVerbatim", () => {
  it("keeps empty answers", () => {
    expect(mustKeepVerbatim("   ")).toBe(true);
  });

  it("keeps long answers", () => {
    expect(mustKeepVerbatim("x".repeat(1501))).toBe(true);
    expect(mustKeepVerbatim("x".repeat(1500))).toBe(false);
  });

  it("keeps code, tables and link lists", () => {
    expect(mustKeepVerbatim("hier:\n```bash\nls\n```")).toBe(true);
    expect(mustKeepVerbatim("| a | b |\n| - | - |")).toBe(true);
    expect(mustKeepVerbatim("siehe https://a.de https://b.de https://c.de")).toBe(true);
  });

  it("lets plain prose through", () => {
    expect(mustKeepVerbatim("Der Dienst laeuft seit heute Morgen stabil.")).toBe(false);
    expect(mustKeepVerbatim("siehe https://a.de und https://b.de")).toBe(false);
  });

  it("honours a custom limit", () => {
    expect(mustKeepVerbatim("x".repeat(300), 200)).toBe(true);
    expect(mustKeepVerbatim("x".repeat(300), 400)).toBe(false);
  });
});

describe("shapeReplyText", () => {
  const cfg = cfgWith({
    entries: { main: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } } },
  });

  beforeEach(() => resetVoicePause());

  it("returns the shaped text", async () => {
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      { askModel: async () => "Laeuft stabil." },
    );
    expect(shaped).toBe("Laeuft stabil.");
  });

  it("keeps the original when the model returns nothing", async () => {
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      { askModel: async () => null },
    );
    expect(shaped).toBeNull();
  });

  it("keeps the original when the model returns the same text", async () => {
    const text = "Der Dienst laeuft stabil.";
    const shaped = await shapeReplyText(
      { text, cfg, agentId: "main" },
      { askModel: async () => text },
    );
    expect(shaped).toBeNull();
  });

  it("passes the configured model and budget to the model call", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await shapeReplyText(
      { text: "Kurz.", cfg, agentId: "main" },
      {
        askModel: async (params) => {
          seen.push({ ...params });
          return "Kuerzer.";
        },
      },
    );
    expect(seen[0]?.model).toBe("ollama/clowy-lora:latest");
    expect(seen[0]?.budgetMs).toBe(6000);
    expect(seen[0]?.agentId).toBe("main");
  });

  it("pauses after a failure instead of slowing every reply", async () => {
    await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      { askModel: async () => null },
    );
    expect(voicePassPaused()).toBe(true);

    let called = false;
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      {
        askModel: async () => {
          called = true;
          return "Laeuft stabil.";
        },
      },
    );
    expect(shaped).toBeNull();
    expect(called).toBe(false);
  });

  it("does not pause when the answer merely stays the same", async () => {
    const text = "Der Dienst laeuft stabil.";
    await shapeReplyText({ text, cfg, agentId: "main" }, { askModel: async () => text });
    expect(voicePassPaused()).toBe(false);
  });

  it("leaves answers alone when no voice model is configured", async () => {
    let called = false;
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg: cfgWith({}), agentId: "main" },
      {
        askModel: async () => {
          called = true;
          return "x";
        },
      },
    );
    expect(shaped).toBeNull();
    expect(called).toBe(false);
  });
});

describe("applyVoicePass", () => {
  const cfg = cfgWith({
    entries: { main: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } } },
  });

  beforeEach(() => resetVoicePause());

  it("only touches the final payload", async () => {
    let called = false;
    const payload = await applyVoicePass(
      { payload: { text: "Hallo." }, kind: "tool", sessionKey: "agent:main:x" },
      {
        askModel: async () => {
          called = true;
          return "Servus.";
        },
      },
    );
    expect(payload.text).toBe("Hallo.");
    expect(called).toBe(false);
  });

  it("keeps failure replies verbatim", async () => {
    const payload: { text?: string } = { text: "Fehler: Verbindung zum Anbieter verloren." };
    setReplyPayloadMetadata(payload as never, { runFailureReply: true });
    let called = false;
    const out = await applyVoicePass(
      { payload, kind: "final", sessionKey: "agent:main:x" },
      {
        cfg,
        askModel: async () => {
          called = true;
          return "Kurz gesagt ist etwas schiefgelaufen.";
        },
      },
    );
    expect(out.text).toBe("Fehler: Verbindung zum Anbieter verloren.");
    expect(called).toBe(false);
  });

  it("keeps the original payload when the pass fails", async () => {
    const payload = await applyVoicePass(
      { payload: { text: "Hallo." }, kind: "final", sessionKey: "agent:main:x" },
      {
        askModel: async () => {
          throw new Error("kaputt");
        },
      },
    );
    expect(payload.text).toBe("Hallo.");
  });
});

describe("operator model ceiling", () => {
  const cfg = cfgWith({
    entries: { main: { voice: { mode: "voice", model: "ollama/style:latest" } } },
  });

  beforeEach(() => resetVoicePause());

  function authority(allow: string[]) {
    return createAdmittedRunOperatorAuthority({
      profileId: "operator",
      canonicalIdentity: { profileId: "operator" },
      scopes: [],
      grant: {
        owner: false,
        automations: "none",
        skillAuthoring: false,
        questionReplace: false,
        commands: "none",
      },
      modelPolicy: prepareOperatorModelPolicy({
        cfg: cfgWith({}) as unknown as OpenClawConfig,
        policy: { allow },
        manifestPlugins: [],
      }),
    });
  }

  it("keeps the original and asks no model when the role denies the voice model", async () => {
    let called = false;
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      {
        operatorAuthority: authority(["ollama/allowed:latest"]),
        askModel: async () => {
          called = true;
          return "Kurz.";
        },
      },
    );
    expect(shaped).toBeNull();
    expect(called).toBe(false);
  });

  it("shapes the reply when the role allows the voice model", async () => {
    const shaped = await shapeReplyText(
      { text: "Der Dienst laeuft stabil.", cfg, agentId: "main" },
      {
        operatorAuthority: authority(["ollama/*"]),
        askModel: async () => "Laeuft stabil.",
      },
    );
    expect(shaped).toBe("Laeuft stabil.");
  });
});
