import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PinnedPackage, RuntimeArch } from "./runtime-assets.js";

const mocks = vi.hoisted(() => ({
  fetchWithSsrFGuard: vi.fn(),
  packages: [] as PinnedPackage[],
  prebuilds: { arm64: [], x64: [] } as Record<
    RuntimeArch,
    Array<{ name: string; size: number; sha256: string }>
  >,
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuard,
}));
vi.mock("./runtime-assets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-assets.js")>()),
  PINNED_PACKAGES: mocks.packages,
  SDK_PREBUILDS: mocks.prebuilds,
}));

const { installFoundryRuntime, isRuntimeInstalled } = await import("./runtime-install.js");

const NATIVE = Buffer.from("sdk native library");
const DLL_PATH = "runtimes/win-arm64/native/onnxruntime.dll";
const DLL = Buffer.from("onnx runtime dll");

let root: string;
let sdkPrebuildDir: string;
let runtimeDir: string;
let nupkg: Buffer;

function serveNupkg(): void {
  mocks.fetchWithSsrFGuard.mockImplementation(async () => ({
    response: new Response(new Uint8Array(nupkg)),
    release: vi.fn(),
  }));
}

function install() {
  return installFoundryRuntime({ arch: "arm64", sdkPrebuildDir, runtimeDir });
}

async function writeDamagedRuntime(): Promise<void> {
  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.writeFile(path.join(runtimeDir, "openclaw-runtime.json"), "{}");
  await fs.writeFile(path.join(runtimeDir, "previous.txt"), "previous install");
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "foundry-runtime-install-"));
  sdkPrebuildDir = path.join(root, "prebuilds");
  runtimeDir = path.join(root, "tools", "sdk-2.5.0-win32-arm64");
  await fs.mkdir(sdkPrebuildDir);
  await fs.writeFile(path.join(sdkPrebuildDir, "foundry_local.dll"), NATIVE);
  nupkg = await new JSZip().file(DLL_PATH, DLL).generateAsync({ type: "nodebuffer" });
  mocks.prebuilds.arm64.splice(0, Infinity, {
    name: "foundry_local.dll",
    size: NATIVE.byteLength,
    sha256: createHash("sha256").update(NATIVE).digest("hex"),
  });
  mocks.packages.splice(0, Infinity, {
    id: "Test.Runtime 1.0.0",
    url: "https://nuget.example/test.runtime.1.0.0.nupkg",
    size: nupkg.byteLength,
    sha512: createHash("sha512").update(nupkg).digest("base64"),
    entries: { arm64: [{ path: DLL_PATH, size: DLL.byteLength }], x64: [] },
  });
  serveNupkg();
});

afterEach(async () => {
  vi.restoreAllMocks();
  mocks.fetchWithSsrFGuard.mockReset();
  await fs.rm(root, { recursive: true, force: true });
});

async function leftovers(): Promise<string[]> {
  return (await fs.readdir(path.dirname(runtimeDir))).filter(
    (name) => name.startsWith(".staging-") || name.includes(".recovery-"),
  );
}

describe("installFoundryRuntime", () => {
  it("publishes a verified runtime once and never re-downloads an installed one", async () => {
    await install();
    expect(await isRuntimeInstalled(runtimeDir, "arm64")).toBe(true);
    expect(await fs.readFile(path.join(runtimeDir, "onnxruntime.dll"))).toEqual(DLL);
    await install();
    expect(mocks.fetchWithSsrFGuard).toHaveBeenCalledTimes(1);
    expect(await leftovers()).toEqual([]);
  });

  it("rejects mismatched SDK prebuilds before downloading", async () => {
    await fs.writeFile(path.join(sdkPrebuildDir, "foundry_local.dll"), "tampered native");
    await expect(install()).rejects.toMatchObject({ code: "dependency-unavailable" });
    expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
  });

  it("rejects a package whose hash does not match its pin and publishes nothing", async () => {
    mocks.packages[0] = { ...mocks.packages[0]!, sha512: "AAAA" };
    await expect(install()).rejects.toThrow("SHA-512 does not match");
    await expect(fs.lstat(runtimeDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await leftovers()).toEqual([]);
  });

  it("restores the previous directory when publication fails", async () => {
    await writeDamagedRuntime();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === runtimeDir && path.basename(String(from)).startsWith(".staging-")) {
        throw Object.assign(new Error("simulated publication failure"), { code: "EPERM" });
      }
      return rename(from, to);
    });
    await expect(install()).rejects.toThrow("previous directory was left in place");
    expect(await fs.readFile(path.join(runtimeDir, "previous.txt"), "utf8")).toBe(
      "previous install",
    );
    expect(await leftovers()).toEqual([]);
  });

  it("reports a locked directory instead of deleting it", async () => {
    await writeDamagedRuntime();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === runtimeDir) {
        throw Object.assign(new Error("simulated lock"), { code: "EBUSY" });
      }
      return rename(from, to);
    });
    await expect(install()).rejects.toThrow("in use or locked");
    expect(await fs.readFile(path.join(runtimeDir, "previous.txt"), "utf8")).toBe(
      "previous install",
    );
  });

  it("lets concurrent installers share the first published runtime", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstWaits = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondWaits = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let calls = 0;
    mocks.fetchWithSsrFGuard.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await firstWaits;
      } else {
        releaseFirst();
        await secondWaits;
      }
      return { response: new Response(new Uint8Array(nupkg)), release: vi.fn() };
    });
    const first = install();
    const second = install();
    // Either installer may reach the download first; wait for whichever publishes.
    await Promise.race([first, second]);
    // Stands in for a live worker's files inside the runtime the first installer published.
    await fs.writeFile(path.join(runtimeDir, "in-use.txt"), "live worker");
    releaseSecond();
    await Promise.all([first, second]);
    expect(calls).toBe(2);
    expect(await fs.readFile(path.join(runtimeDir, "in-use.txt"), "utf8")).toBe("live worker");
    expect(await isRuntimeInstalled(runtimeDir, "arm64")).toBe(true);
    expect(await leftovers()).toEqual([]);
  });
});
