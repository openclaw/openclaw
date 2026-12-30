import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withEnv } from "../test-utils/env.js";
import {
  configAuditScrubToHealthFinding,
  configAuditScrubToRepairEffect,
  detectConfigAuditScrubIssue,
  maybeScrubConfigAuditLog,
} from "./doctor-config-audit-scrub.js";

const mocks = vi.hoisted(() => ({ note: vi.fn(), noteCommandBlock: vi.fn() }));

// mock-isolation: Capture Doctor notices without writing to the real terminal.
vi.mock("../../packages/terminal-core/src/note.js", () => ({
  note: mocks.note,
  noteCommandBlock: mocks.noteCommandBlock,
}));

let tempRoot: string | null = null;

async function makeHome(): Promise<string> {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-config-audit-"));
  return tempRoot;
}

afterEach(async () => {
  mocks.note.mockClear();
  mocks.noteCommandBlock.mockClear();
  if (tempRoot !== null) {
    await fs.rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

describe("detectConfigAuditScrubIssue", () => {
  it("previews config-audit scrub work and rewrites only on repair", async () => {
    const home = await makeHome();
    const auditPath = path.join(home, ".openclaw", "logs", "config-audit.jsonl");
    await fs.mkdir(path.dirname(auditPath), { recursive: true, mode: 0o700 });
    const record = {
      ts: "2026-05-02T00:03:48.471Z",
      argv: ["node", "openclaw.mjs", "config", "set", "x", "xoxb-bad-token-1234567890abcdef"],
      execArgv: [],
    };
    await fs.writeFile(auditPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });

    const result = await detectConfigAuditScrubIssue({
      env: {} as NodeJS.ProcessEnv,
      homedir: () => home,
    });

    expect(result).toEqual({
      scanned: 1,
      rewritten: 1,
      skipped: 0,
      aborted: false,
      auditPath,
    });
    expect(await fs.readFile(auditPath, "utf8")).toBe(`${JSON.stringify(record)}\n`);
    const env = { OPENCLAW_STATE_DIR: path.join(home, ".openclaw") };
    await maybeScrubConfigAuditLog({ shouldRepair: true, env });
    expect(await fs.readFile(auditPath, "utf8")).not.toContain(record.argv[5]);
  });

  it("maps scrub work to structured findings and dry-run effects", () => {
    const auditPath = path.join(os.tmpdir(), ".openclaw", "logs", "config-audit.jsonl");
    const result = { scanned: 2, rewritten: 1, skipped: 0, aborted: false, auditPath };

    expect(configAuditScrubToHealthFinding(result)).toEqual(
      expect.objectContaining({
        checkId: "core/doctor/config-audit-scrub",
        severity: "warning",
        path: auditPath,
      }),
    );
    expect(configAuditScrubToRepairEffect(result)).toEqual({
      kind: "file",
      action: "would-scrub-config-audit-log",
      target: auditPath,
    });
  });

  it.each([
    [undefined, undefined, "openclaw doctor --fix"],
    ["work", undefined, "openclaw --profile work doctor --fix"],
    ["default", undefined, "openclaw --profile default doctor --fix"],
    ["dev", undefined, "openclaw --profile dev doctor --fix"],
    [undefined, "demo", "openclaw --container demo doctor --fix"],
  ])(
    "keeps the selected profile or container in the fix hint (profile=%s, container=%s)",
    (profile, container, expected) => {
      const auditPath = path.join(os.tmpdir(), ".openclaw", "logs", "config-audit.jsonl");
      const result = { scanned: 1, rewritten: 1, skipped: 0, aborted: false, auditPath };

      withEnv({ OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: container }, () => {
        const finding = configAuditScrubToHealthFinding(result);
        expect(finding.fixHint).toContain(`\`${expected}\``);
      });
    },
  );

  it.each([
    [undefined, undefined, "openclaw doctor --fix"],
    ["work", undefined, "openclaw --profile work doctor --fix"],
    ["dev", undefined, "openclaw --profile dev doctor --fix"],
    [undefined, "demo", "openclaw --container demo doctor --fix"],
  ])(
    "keeps the selected profile or container in the scrub notice (profile=%s, container=%s)",
    async (profile, container, expected) => {
      const home = await makeHome();
      const auditPath = path.join(home, ".openclaw", "logs", "config-audit.jsonl");
      await fs.mkdir(path.dirname(auditPath), { recursive: true, mode: 0o700 });
      const record = {
        ts: "2026-05-02T00:03:48.471Z",
        argv: ["node", "openclaw.mjs", "config", "set", "x", "xoxb-bad-token-1234567890abcdef"],
        execArgv: [],
      };
      await fs.writeFile(auditPath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      await maybeScrubConfigAuditLog({
        shouldRepair: false,
        env: {
          OPENCLAW_STATE_DIR: path.join(home, ".openclaw"),
          ...(profile !== undefined ? { OPENCLAW_PROFILE: profile } : {}),
          ...(container !== undefined ? { OPENCLAW_CONTAINER_HINT: container } : {}),
        } as NodeJS.ProcessEnv,
      });

      expect(mocks.noteCommandBlock).toHaveBeenCalledExactlyOnceWith(expected);
      expect(mocks.note).toHaveBeenCalledWith(
        expect.stringContaining("Run the following command"),
        "Config audit",
      );
    },
  );
});
