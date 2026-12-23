import { describe, expect, it } from "vitest";
import { readMaynaTranscript } from "./mayna-audio.js";
import {
  buildMaynaRealtimeUrl,
  toMaynaEndpointing,
} from "./mayna-realtime-transcription-provider.js";
import {
  normalizeMaynaKeyterms,
  normalizeMaynaLanguage,
  normalizeMaynaLanguageList,
} from "./mayna-shared.js";

const AUTH_ID = "MAXXXXXXXXXXXXXXXXXX";

describe("Mayna languages", () => {
  it("drops region tags and accepts multi", () => {
    expect(normalizeMaynaLanguage("en-IN")).toBe("en");
    expect(normalizeMaynaLanguage("HI")).toBe("hi");
    expect(normalizeMaynaLanguage("multi")).toBe("multi");
    expect(normalizeMaynaLanguage(undefined)).toBeUndefined();
  });

  it("rejects languages Mayna doesn't support", () => {
    expect(() => normalizeMaynaLanguage("fr")).toThrow(/Unsupported Mayna language/);
  });

  it("limits code-switching to four languages", () => {
    expect(normalizeMaynaLanguageList("hi,en")).toEqual(["hi", "en"]);
    expect(() => normalizeMaynaLanguageList(["hi", "en", "ta", "te", "bn"])).toThrow(/at most 4/);
  });

  it("splits key terms", () => {
    expect(normalizeMaynaKeyterms("Plivo, Koyal")).toEqual(["Plivo", "Koyal"]);
    expect(normalizeMaynaKeyterms("")).toBeUndefined();
  });
});

describe("Mayna realtime URL", () => {
  it("sends phone audio as 8 kHz mu-law with key terms", () => {
    const url = new URL(
      buildMaynaRealtimeUrl({
        authId: AUTH_ID,
        model: "mayna-v1",
        language: "en",
        keyterms: ["Plivo", "Koyal"],
        encoding: "mulaw",
        sampleRate: 8000,
        interimResults: true,
        endpointing: 192,
      }),
    );
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("api.plivo.com");
    expect(url.pathname).toBe(`/v1/Account/${AUTH_ID}/STT/Realtime/`);
    expect(url.searchParams.get("encoding")).toBe("mulaw");
    expect(url.searchParams.get("sample_rate")).toBe("8000");
    expect(url.searchParams.get("keyterm")).toBe("Plivo,Koyal");
    expect(url.searchParams.get("utterance_end_ms")).toBe("1000");
  });

  it("requires a language list for multi", () => {
    expect(() =>
      buildMaynaRealtimeUrl({
        authId: AUTH_ID,
        model: "mayna-v1",
        language: "multi",
        encoding: "mulaw",
        sampleRate: 8000,
        interimResults: false,
        endpointing: 192,
      }),
    ).toThrow(/needs a languages list/);
  });

  it("rounds endpointing to Mayna's steps", () => {
    expect(toMaynaEndpointing(undefined)).toBe(192);
    expect(toMaynaEndpointing(800)).toBe(192);
    expect(toMaynaEndpointing(100)).toBe(96);
    expect(toMaynaEndpointing(false)).toBe(false);
  });
});

describe("Mayna batch transcript", () => {
  it("joins channel transcripts", () => {
    expect(
      readMaynaTranscript({ channels: [{ transcript: " Hello " }, { transcript: "World" }] }),
    ).toBe("Hello\n\nWorld");
  });

  it("returns undefined when there is no channel list", () => {
    expect(readMaynaTranscript({ message: "transcription queued" })).toBeUndefined();
  });

  it("rejects malformed channels", () => {
    expect(() => readMaynaTranscript({ channels: [{ transcript: 3 }] })).toThrow(/malformed/);
  });
});

describe("Plivo credentials from one key", () => {
  it("accepts id:token, an ID with the env token, or a token with the env ID", async () => {
    const { resolvePlivoCredentialsFromApiKey } = await import("./mayna-shared.js");
    const saved = { id: process.env.PLIVO_AUTH_ID, token: process.env.PLIVO_AUTH_TOKEN };
    try {
      process.env.PLIVO_AUTH_ID = AUTH_ID;
      process.env.PLIVO_AUTH_TOKEN = "env-token";
      expect(resolvePlivoCredentialsFromApiKey(`${AUTH_ID}:key-token`)).toEqual({
        authId: AUTH_ID,
        authToken: "key-token",
      });
      expect(resolvePlivoCredentialsFromApiKey(AUTH_ID)).toEqual({
        authId: AUTH_ID,
        authToken: "env-token",
      });
      expect(resolvePlivoCredentialsFromApiKey("only-token")).toEqual({
        authId: AUTH_ID,
        authToken: "only-token",
      });
      delete process.env.PLIVO_AUTH_ID;
      expect(resolvePlivoCredentialsFromApiKey("only-token")).toBeUndefined();
    } finally {
      process.env.PLIVO_AUTH_ID = saved.id;
      process.env.PLIVO_AUTH_TOKEN = saved.token;
      if (saved.id === undefined) {
        delete process.env.PLIVO_AUTH_ID;
      }
      if (saved.token === undefined) {
        delete process.env.PLIVO_AUTH_TOKEN;
      }
    }
  });
});
