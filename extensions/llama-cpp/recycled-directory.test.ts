import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { prepareManagedLlamaServer } from "./src/managed-server.js";

const state = vi.hoisted(() => ({ active: false, capable: undefined as boolean | undefined }));
vi.mock("./src/llama-server-cuda-probe.js", async (get) => ({
  ...(await get<object>()),
  lookupLlamaServerCuda: () => state.capable,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (get) => ({
  ...(await get<object>()),
  hasManagedProviderLocalServices: () => state.active,
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);
let nextInode = 2n ** 60n;

afterEach(() => {
  state.active = false;
  state.capable = undefined;
});

// A filesystem may give a new directory the inode of a removed one. The times are set here, so
// the case is the same on every host: only the birth time tells the two directories apart.
it.each([
  { name: "a later birth time", times: { birthtimeNs: 30n, ctimeNs: 40n }, sameDirectory: false },
  { name: "no birth time", times: { birthtimeNs: 0n, ctimeNs: 40n }, sameDirectory: true },
  {
    name: "the change time as birth time",
    times: { birthtimeNs: 40n, ctimeNs: 40n },
    sameDirectory: true,
  },
])(
  "tells a new preset directory from a removed one with the same inode: $name",
  async ({ times, sameDirectory }) => {
    const root = dirs.make("directory-reuse-");
    const retired = path.join(root, "retired");
    const replacement = path.join(root, "new");
    const other = path.join(root, "other");
    const prepare = (cwd: string) =>
      prepareManagedLlamaServer({
        chatModel: { mode: "configure", id: "chat", path: "/m.gguf" },
        embeddingModelPath: "/e.gguf",
        localService: {
          command: path.join(root, "fixture"),
          cwd,
          args: ["--models-preset", "models.ini"],
        },
        port: 31977,
      });
    await fs.mkdir(retired);
    await fs.mkdir(other);
    // Inode numbers of their own per case: the suite's real directories recycle inodes too.
    const ino = nextInode;
    nextInode += 2n;
    const reported = new Map([
      [retired, { ino, birthtimeNs: 10n, ctimeNs: 20n }],
      [replacement, { ino, ...times }],
      [other, { ino: ino + 1n, birthtimeNs: 10n, ctimeNs: 20n }],
    ]);
    const stat = fs.stat.bind(fs) as (...args: unknown[]) => Promise<object>;
    const spy = vi.spyOn(fs, "stat").mockImplementation((async (...args: unknown[]) => {
      const result = await stat(...args);
      const fixed = reported.get(String(args[0]));
      return fixed && (args[1] as { bigint?: boolean } | undefined)?.bigint
        ? Object.assign(result, fixed)
        : result;
    }) as never);
    try {
      await prepare(retired);
      const initial = await fs.readFile(path.join(retired, "models.ini"), "utf8");
      await fs.rm(retired, { recursive: true });
      await fs.mkdir(replacement);
      await fs.writeFile(path.join(replacement, "models.ini"), initial);
      await fs.writeFile(path.join(other, "models.ini"), initial);
      // An unrelated router runs, and the capability answer is now known.
      state.active = true;
      state.capable = true;
      await prepare(replacement);
      await prepare(other);
      const updated = await fs.readFile(path.join(other, "models.ini"), "utf8");
      expect(updated).toContain("load-mode = dio");
      expect(await fs.readFile(path.join(replacement, "models.ini"), "utf8")).toBe(
        sameDirectory ? initial : updated,
      );
    } finally {
      spy.mockRestore();
    }
  },
);
