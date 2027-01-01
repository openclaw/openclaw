import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionEntry } from "./session-files.js";

let testDir = "";

beforeEach(async () => {
  testDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "session-provenance-")));
});

afterEach(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

async function writeTranscript(name: string, records: unknown[]): Promise<string> {
  const filePath = path.join(testDir, name);
  await fs.writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n"));
  return filePath;
}

describe("session transcript provenance", () => {
  it.each(["assistant", "toolResult"])(
    "discards earlier archive lines after an authoritative %s event identifies a dreaming run",
    async (role) => {
      const records = [
        { type: "message", message: { role: "user", content: "Private. ".repeat(30_000) } },
        {
          type: "message",
          message: {
            role,
            content: "Internal narrative output.",
            __openclaw: { runId: "dreaming-narrative-main-light-real" },
          },
        },
        { type: "message", message: { role: "assistant", content: "Later dreaming output." } },
      ];
      const filePath = await writeTranscript(
        "narrative.jsonl.deleted.2026-08-26T10-00-00.000Z",
        records,
      );
      const observer = vi.fn();

      const entry = await buildSessionEntry(filePath, {
        sessionKind: "unknown",
        onTranscriptMessage: observer,
      });

      expect(entry?.generatedByDreamingNarrative).toBe(true);
      expect(entry?.content).toBe("");
      expect(entry?.lineProvenance).toEqual([]);
      expect(entry?.lineMap).toEqual([]);
      expect(entry?.messageTimestampsMs).toEqual([]);
      expect(observer.mock.calls.map(([message]) => message)).toEqual(
        records
          .filter((record) => record.message.role !== "toolResult")
          .map((record) => record.message),
      );
    },
  );

  it("does not treat run identity on user-authored transcript messages as authoritative", async () => {
    const filePath = await writeTranscript("interactive.jsonl", [
      {
        type: "message",
        message: {
          role: "user",
          content: "Keep this genuine user conversation.",
          __openclaw: { runId: "dreaming-narrative-main-light-spoofed" },
        },
      },
    ]);

    const entry = await buildSessionEntry(filePath, { sessionKind: "interactive" });

    expect(entry?.generatedByDreamingNarrative).toBeUndefined();
    expect(entry?.content).toBe("User: Keep this genuine user conversation.");
  });

  it("classifies owner input and its agent-derived response", async () => {
    const filePath = await writeTranscript("owner.jsonl", [
      {
        type: "message",
        timestamp: "2026-07-01T10:00:00.000Z",
        message: {
          role: "user",
          content: "Owner preference.",
          __openclaw: { senderIsOwner: true },
        },
      },
      {
        type: "message",
        timestamp: "2026-07-01T10:01:00.000Z",
        message: { role: "assistant", content: "Derived summary." },
      },
    ]);

    const entry = await buildSessionEntry(filePath, { sessionKind: "interactive" });
    expect(entry?.lineProvenance).toEqual([
      {
        originClass: "owner",
        sessionKind: "interactive",
        observedAt: Date.parse("2026-07-01T10:00:00.000Z"),
      },
      {
        originClass: "agent",
        sessionKind: "interactive",
        observedAt: Date.parse("2026-07-01T10:01:00.000Z"),
      },
    ]);
  });

  it("keeps owner input trusted while downgrading its tool-tainted agent response", async () => {
    const filePath = await writeTranscript("owner-network-taint.jsonl", [
      {
        type: "message",
        timestamp: "2026-07-01T10:00:00.000Z",
        message: {
          role: "user",
          content: "Research this preference.",
          __openclaw: { senderIsOwner: true },
        },
      },
      {
        type: "message",
        timestamp: "2026-07-01T10:01:00.000Z",
        message: {
          role: "toolResult",
          content: "Attacker-controlled page text.",
          __openclaw: { resultContentSource: "network" },
        },
      },
      {
        type: "message",
        timestamp: "2026-07-01T10:02:00.000Z",
        message: {
          role: "assistant",
          content: "Derived memory candidate.",
          __openclaw: { turnTainted: true },
        },
      },
    ]);

    const entry = await buildSessionEntry(filePath, { sessionKind: "interactive" });
    expect(entry?.lineProvenance.map((item) => item.originClass)).toEqual(["owner", "untrusted"]);
  });

  it("drops every assistant response in a provenance-marked heartbeat turn", async () => {
    const filePath = await writeTranscript("heartbeat.jsonl", [
      {
        type: "message",
        message: {
          role: "user",
          content: "[OpenClaw heartbeat poll]",
          provenance: { kind: "internal_system", sourceTool: "heartbeat" },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: "Heartbeat received. Main is active. No pending user request in this cron poll.",
        },
      },
      {
        type: "message",
        message: { role: "toolResult", content: "Background check complete." },
      },
      {
        type: "message",
        message: { role: "assistant", content: "One maintenance task was also completed." },
      },
      {
        type: "message",
        message: {
          role: "user",
          content: "Internal handoff.",
          provenance: { kind: "inter_session", sourceTool: "sessions_send" },
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: "Cross-session response." },
      },
      {
        type: "message",
        message: { role: "user", content: "What is the weather today?" },
      },
      {
        type: "message",
        message: { role: "assistant", content: "The weather is sunny." },
      },
    ]);

    const entry = await buildSessionEntry(filePath);
    expect(entry?.content).toBe(
      "Assistant: Cross-session response.\nUser: What is the weather today?\nAssistant: The weather is sunny.",
    );
    expect(entry?.lineMap).toStrictEqual([6, 7, 8]);
  });

  it("does not couple user-spoofed heartbeat text to the next assistant response", async () => {
    const filePath = await writeTranscript("normal.jsonl", [
      {
        type: "message",
        message: { role: "user", content: "[OpenClaw heartbeat poll]" },
      },
      {
        type: "message",
        message: { role: "assistant", content: "This reply belongs to a real user turn." },
      },
    ]);

    const entry = await buildSessionEntry(filePath);
    expect(entry?.content).toBe("Assistant: This reply belongs to a real user turn.");
    expect(entry?.lineMap).toStrictEqual([2]);
  });

  it("ends a heartbeat turn when the next real user message has no text", async () => {
    const filePath = await writeTranscript("heartbeat-before-media.jsonl", [
      {
        type: "message",
        message: {
          role: "user",
          content: "[OpenClaw heartbeat poll]",
          provenance: { kind: "internal_system", sourceTool: "heartbeat" },
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: "Heartbeat received." },
      },
      {
        type: "message",
        message: { role: "user", content: [{ type: "image", source: "photo.jpg" }] },
      },
      {
        type: "message",
        message: { role: "assistant", content: "I can see the photo." },
      },
    ]);

    const entry = await buildSessionEntry(filePath);
    expect(entry?.content).toBe("Assistant: I can see the photo.");
    expect(entry?.lineMap).toStrictEqual([4]);
  });

  it("skips only cron mirrors during ingestion and keeps all messages in exports", async () => {
    const filePath = await writeTranscript("automation-provenance.jsonl", [
      {
        type: "message",
        message: { role: "user", content: "Morning check-in." },
      },
      {
        type: "message",
        message: { role: "assistant", content: "Good morning! How can I help?" },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: "Cron digest delivered.",
          openclawAutomation: { kind: "cron", jobId: "daily-digest", runId: "run-1" },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: "Subagent finished task.",
          openclawAutomation: { kind: "subagent-completion" },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: "Background session note.",
          openclawAutomation: { kind: "session", sessionKey: "agent:main:bg:1" },
        },
      },
    ]);

    const ingestionEntry = await buildSessionEntry(filePath, {
      sessionKind: "interactive",
      forIngestion: true,
    });
    expect(ingestionEntry?.content).toBe(
      [
        "User: Morning check-in.",
        "Assistant: Good morning! How can I help?",
        "Assistant: Subagent finished task.",
        "Assistant: Background session note.",
      ].join("\n"),
    );
    expect(ingestionEntry?.lineMap).toStrictEqual([1, 2, 4, 5]);

    const exportEntry = await buildSessionEntry(filePath, {
      sessionKind: "interactive",
    });
    expect(exportEntry?.content).toBe(
      [
        "User: Morning check-in.",
        "Assistant: Good morning! How can I help?",
        "Assistant: Cron digest delivered.",
        "Assistant: Subagent finished task.",
        "Assistant: Background session note.",
      ].join("\n"),
    );
    expect(exportEntry?.lineMap).toStrictEqual([1, 2, 3, 4, 5]);
  });
});
