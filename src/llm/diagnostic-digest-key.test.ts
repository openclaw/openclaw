import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shortHash } from "../../packages/ai/src/utils/hash.js";

const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const created: string[] = [];

afterEach(() => {
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
  for (const dir of created.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
  vi.resetModules();
});

/** Points the state dir at a path that does not exist yet, so it is created on first use. */
function useTempStateDir(): string {
  const parent = mkdtempSync(path.join(tmpdir(), "openclaw-digest-key-"));
  created.push(parent);
  const dir = path.join(parent, "state");
  process.env.OPENCLAW_STATE_DIR = dir;
  return dir;
}

/** Points the state dir at a regular file so no secret can ever be stored there. */
function useUnusableStateDir(): string {
  const parent = mkdtempSync(path.join(tmpdir(), "openclaw-digest-key-"));
  created.push(parent);
  const dir = path.join(parent, "state");
  writeFileSync(dir, "not a directory", "utf-8");
  process.env.OPENCLAW_STATE_DIR = dir;
  return dir;
}

async function loadDigestKeyModule(): Promise<typeof import("./diagnostic-digest-key.js")> {
  return await import("./diagnostic-digest-key.js");
}

describe("hashDiagnosticValue", () => {
  it("returns a stable digest for the same value within one install", async () => {
    useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    const first = hashDiagnosticValue("rejected buffer");
    const second = hashDiagnosticValue("rejected buffer");
    expect(first).toBeDefined();
    expect(first).toBe(second);
  });

  it("returns different digests for different values", async () => {
    useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    expect(hashDiagnosticValue("a")).not.toBe(hashDiagnosticValue("b"));
  });

  it("produces different digests for the same value on different installs", async () => {
    useTempStateDir();
    const first = (await loadDigestKeyModule()).hashDiagnosticValue("rejected buffer");
    // A second install means a second secret, so the same buffer digests differently.
    vi.resetModules();
    useTempStateDir();
    const second = (await loadDigestKeyModule()).hashDiagnosticValue("rejected buffer");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
  });

  it("does not expose the digested value", async () => {
    useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    const digest = hashDiagnosticValue("secret-value-in-the-buffer");
    expect(digest).toBeDefined();
    expect(digest).not.toContain("secret-value-in-the-buffer");
  });

  it("never publishes the plain content digest", async () => {
    useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    // The plain digest is what turns a published hash into a confirmation oracle.
    expect(hashDiagnosticValue("rejected buffer")).not.toBe(shortHash("rejected buffer"));
  });

  it("keeps the digest stable across a process restart on the same install", async () => {
    const dir = useTempStateDir();
    const first = (await loadDigestKeyModule()).hashDiagnosticValue("rejected buffer");
    // A fresh module instance reads the same install-scoped secret back from disk.
    vi.resetModules();
    const second = (await loadDigestKeyModule()).hashDiagnosticValue("rejected buffer");
    expect(first).toBe(second);
    expect(statSync(path.join(dir, "diagnostic-digest.key")).size).toBe(32);
  });

  it("keeps the secret unreadable by other users", async () => {
    const dir = useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    hashDiagnosticValue("rejected buffer");
    expect(statSync(path.join(dir, "diagnostic-digest.key")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("stays keyed when the install secret cannot be stored", async () => {
    useUnusableStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    const digest = hashDiagnosticValue("rejected buffer");
    // The degraded scope must still be a keyed digest, never the plain content hash.
    expect(digest).toBeDefined();
    expect(digest).not.toBe(shortHash("rejected buffer"));
    expect(digest.startsWith("p")).toBe(true);
  });

  it("never returns an empty digest when no secret can be stored", async () => {
    useUnusableStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    // An empty digest would be silently dropped by the logging boundary.
    expect(hashDiagnosticValue("rejected buffer")).not.toBe("");
  });

  it("keeps the digest inside the base-36 shape the logging boundary accepts", async () => {
    useTempStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    expect(hashDiagnosticValue("rejected buffer")).toMatch(/^[0-9a-z]{1,14}$/u);
  });

  it("keeps the digest inside the base-36 shape when the install secret cannot be stored", async () => {
    useUnusableStateDir();
    const { hashDiagnosticValue } = await loadDigestKeyModule();
    expect(hashDiagnosticValue("rejected buffer")).toMatch(/^[0-9a-z]{1,14}$/u);
  });
});
