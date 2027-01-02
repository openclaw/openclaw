import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { identifyInboundMedia } from "./inbound-media-identity.js";
import { ensureStagedInputDirectory, stagedInputDirectory } from "./staged-inputs.js";
import { getMediaDir } from "./store-path.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const inputDirectory = stagedInputDirectory("11111111-1111-4111-8111-111111111111");
const hostDirectory = "turn-input-22222222-2222-4222-8222-222222222222";
let workspace: string;

beforeEach(() => {
  const home = temporary.make("inbound-media-identity-");
  vi.stubEnv("OPENCLAW_HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, "config", "openclaw.json"));
  workspace = path.join(home, "workspace");
});
afterEach(() => vi.unstubAllEnvs());

async function stagedFixture(root = path.join(getMediaDir(), hostDirectory)) {
  const saved = path.join(getMediaDir(), "inbound", "photo.jpg");
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, "jpeg");
  await fs.mkdir(root, { recursive: true });
  await ensureStagedInputDirectory(root, inputDirectory);
  const file = path.join(root, inputDirectory, "input-photo.jpg");
  await fs.writeFile(file, "jpeg");
  return {
    saved,
    fact: {
      path: file,
      url: "media://inbound/photo.jpg",
      workspaceDir: root,
      fileName: "photo.jpg",
    },
  };
}

it("ignores per-turn host roots while retaining existing workspace identities", async () => {
  const host = await stagedFixture();
  const anotherHost = await stagedFixture(
    path.join(getMediaDir(), "turn-input-33333333-3333-4333-8333-333333333333"),
  );
  const local = await stagedFixture(workspace);
  const first = await identifyInboundMedia([host.fact], workspace);
  const second = await identifyInboundMedia([local.fact], workspace);
  expect(first?.identities).toEqual(
    (await identifyInboundMedia([anotherHost.fact], workspace))?.identities,
  );
  expect(first?.identities).toEqual([
    {
      metadata: { fileName: "photo.jpg" },
      sha256: "41e5787e9f28562d07b891b1816b492309d646c0f2829743fa4963a9f9cc1d61",
    },
  ]);
  expect(second?.identities).toEqual([
    {
      metadata: { fileName: "photo.jpg", workspaceDir: workspace },
      sha256: "41e5787e9f28562d07b891b1816b492309d646c0f2829743fa4963a9f9cc1d61",
    },
  ]);
  expect(first?.locations).toEqual([
    {
      path: host.fact.path,
      url: host.fact.url,
      workspaceDir: host.fact.workspaceDir,
    },
  ]);
  expect(second?.locations?.[0]?.workspaceDir).toBe(workspace);
  const direct = { path: host.saved, fileName: "photo.jpg" };
  const mixed = await identifyInboundMedia([direct, host.fact], workspace);
  const redelivered = await identifyInboundMedia([direct, anotherHost.fact], workspace);
  expect(mixed?.identities).toEqual(redelivered?.identities);
  expect(mixed?.legacyIdentities).toEqual([mixed?.identities[0], { exact: host.fact }]);
});

it.each([
  "missing marker",
  "wrong marker",
  "changed bytes",
  "unrelated root",
  "invalid root name",
  "malformed root",
])("keeps %s exact-only", async (failure) => {
  const root =
    failure === "unrelated root"
      ? path.join(workspace, hostDirectory)
      : failure === "invalid root name"
        ? path.join(getMediaDir(), "turn-input-not-a-uuid")
        : undefined;
  const { fact } = await stagedFixture(root);
  const marker = path.join(fact.workspaceDir, inputDirectory, ".gitignore");
  if (failure === "missing marker") {
    await fs.unlink(marker);
  }
  if (failure === "wrong marker") {
    await fs.writeFile(marker, "*\n");
  }
  if (failure === "changed bytes") {
    await fs.writeFile(fact.path, "abcd");
  }
  const candidate = failure === "malformed root" ? { ...fact, workspaceDir: 7 } : fact;
  expect(await identifyInboundMedia([candidate], workspace)).toBeUndefined();
});

it.skipIf(process.platform === "win32")(
  "rejects symlinked host roots and staged files",
  async () => {
    const outside = await stagedFixture(path.join(workspace, "outside"));
    const root = path.join(getMediaDir(), hostDirectory);
    await fs.symlink(outside.fact.workspaceDir, root);
    const fact = {
      ...outside.fact,
      workspaceDir: root,
      path: path.join(root, inputDirectory, "input-photo.jpg"),
    };
    expect(await identifyInboundMedia([fact], workspace)).toBeUndefined();
    await fs.unlink(root);
    const regular = await stagedFixture();
    await fs.unlink(regular.fact.path);
    await fs.symlink(regular.saved, regular.fact.path);
    expect(await identifyInboundMedia([regular.fact], workspace)).toBeUndefined();
  },
);
