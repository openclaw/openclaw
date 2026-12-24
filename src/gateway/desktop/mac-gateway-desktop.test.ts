import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { VERSION } from "../../version.js";
import { acquireMacGatewayDesktop, provisionMacGatewayDesktop } from "./mac-gateway-desktop.js";

const mac = vi.hoisted(() => ({
  run: vi.fn(),
  spawn: vi.fn(),
  delay: vi.fn(),
  uid: 501,
  version: "2026.12.20",
  installed: new Set<string>(),
  rename: vi.fn(),
  fetch: vi.fn(),
  verify: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock("../../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../version.js")>()),
  get VERSION() {
    return mac.version;
  },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return {
    ...original,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mac.run }),
    spawn: mac.spawn,
  };
});
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: mac.delay,
}));
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    default: { ...original, userInfo: () => ({ uid: 501, homedir: "/Users/test" }) },
  };
});
vi.mock("../../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard: mac.fetch,
}));
vi.mock("../../infra/ed25519-signature.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../infra/ed25519-signature.js")>();
  return {
    ...original,
    verifyEd25519SignatureBytes: mac.verify.mockImplementation(
      original.verifyEd25519SignatureBytes,
    ),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  mac.cleanup.mockImplementation((stage: string) =>
    original.rm(stage, { recursive: true, force: true }),
  );
  return {
    ...original,
    default: {
      ...original,
      stat: async () => ({ uid: mac.uid }),
      realpath: async (file: string) => {
        if (
          file.startsWith("/Applications/") &&
          file.endsWith(".app") &&
          !mac.installed.has(file)
        ) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return file;
      },
      mkdir: vi.fn(),
      mkdtemp: () => original.mkdtemp(join(tmpdir(), "mac-release-")),
      rename: mac.rename,
      rm: mac.cleanup,
      lstat: async (file: string) => {
        if (file.endsWith(".app") && !mac.installed.has(file)) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return {
          uid: 501,
          mode: 0o700,
          isSocket: () => file.endsWith(".sock"),
          isDirectory: () => !file.endsWith(".sock"),
        };
      },
    },
  };
});
const endpoint = {
  v: 1,
  binaryPath: `/Users/test/Library/Application Support/OpenClaw/GatewayDesktop/${VERSION}/OpenClawGatewayDesktop.app/Contents/Resources/cua-driver`,
  socketPath: "/Users/test/.oc-01234567-89AB-CD/OpenClaw/cua/0123456789abcdef/cua.sock",
};
function fixture(...responses: string[]) {
  const controller = new AbortController();
  const options = {
    interactive: true,
    signal: controller.signal,
    assertCurrent: vi.fn(),
    onStep: vi.fn(),
    onStop: vi.fn(async () => {}),
  };
  const children: EventEmitter[] = [];
  mac.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null,
      signalCode: null,
    });
    children.push(child);
    child.stdin.once("finish", () => child.emit("close"));
    const line = responses.shift();
    if (!line) {
      throw new Error("unexpected launch");
    }
    queueMicrotask(() => child.stdout.write(line + "\n"));
    return child;
  });
  return { options, children, controller };
}
beforeEach(() => {
  mockProcessPlatform("darwin");
  mac.uid = 501;
  mac.version = "2026.12.20";
  mac.installed = new Set([endpoint.binaryPath.split("/Contents/")[0]!]);
  mac.fetch.mockReset();
  mac.run.mockImplementation(async () => ({ stdout: mac.version }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("requests only the missing permission once, rechecks and retires the private endpoint on exit", async () => {
  const { options, children } = fixture(
    "screenRecording",
    "screenRecording",
    JSON.stringify(endpoint),
  );
  const lease = await acquireMacGatewayDesktop(options);
  expect(mac.spawn.mock.calls.map(([, args]) => args[1])).toEqual([
    "check",
    "screenRecording",
    "check",
  ]);
  expect(options.onStep).toHaveBeenCalledWith(
    "screenRecording",
    expect.stringContaining("Screen & System Audio Recording"),
  );
  expect(lease.env.OPENCLAW_CUA_DRIVER_ENDPOINT).toBe(JSON.stringify(endpoint));
  expect(lease.isCurrent()).toBe(true);
  children.at(-1)?.emit("close");
  expect(lease.isCurrent()).toBe(false);
  expect(options.onStop).toHaveBeenCalledOnce();
});
it("resumes without prompting and stops on disable", async () => {
  const { options, controller } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.fetch).not.toHaveBeenCalled();
  controller.abort();
  expect(lease.isCurrent()).toBe(false);
  lease.release();
  expect(options.onStop).not.toHaveBeenCalled();
});
it("never downloads a missing helper on a passive probe", async () => {
  mac.installed.clear();
  const { options } = fixture();
  await expect(provisionMacGatewayDesktop({ ...options, setupConfirmed: false })).rejects.toThrow(
    "not confirmed",
  );
  await expect(acquireMacGatewayDesktop({ ...options, interactive: false })).rejects.toThrow(
    "verified",
  );
  expect(mac.fetch).not.toHaveBeenCalled();
  expect(mac.spawn).not.toHaveBeenCalled();
});

it("does not prompt during passive startup", async () => {
  const { options } = fixture("accessibility");
  await expect(acquireMacGatewayDesktop({ ...options, interactive: false })).rejects.toThrow(
    "Accessibility",
  );
  expect(mac.spawn).toHaveBeenCalledOnce();
});
it("refuses a different console user before installation", async () => {
  mac.uid = 502;
  await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("Sign in");
  expect(mac.run).not.toHaveBeenCalled();
});
const releaseUrl = `https://github.com/openclaw/openclaw/releases/download/v${VERSION}/OpenClaw-${VERSION}.zip`;
const signature = Buffer.alloc(64).toString("base64");
function releaseFixture(url = releaseUrl, body = "ZIP") {
  mac.installed.clear();
  const feed = `<item><enclosure url="${url}" length="3" type="application/octet-stream" sparkle:edSignature="${signature}"/></item>`;
  const release = vi.fn(async () => {});
  mac.fetch
    .mockResolvedValueOnce({ response: new Response(feed), release })
    .mockResolvedValueOnce({ response: new Response(body), release });
  return release;
}
const bundled = "/Applications/OpenClaw.app/Contents/Helpers/OpenClawGatewayDesktop.app";

it("copies and rechecks a matching signed local helper without fetching the archive", async () => {
  mac.installed = new Set([bundled]);
  await provisionMacGatewayDesktop({ ...fixture().options, setupConfirmed: true });
  expect(mac.fetch).not.toHaveBeenCalled();
  expect(
    mac.run.mock.calls.filter(([cmd]) => cmd === "/usr/sbin/spctl").map(([, args]) => args.at(-1)),
  ).toEqual([bundled, mac.rename.mock.calls[0]?.[0]]);
  expect(mac.run).toHaveBeenCalledWith(
    "/usr/bin/ditto",
    [bundled, mac.rename.mock.calls[0]?.[0]],
    expect.anything(),
  );
  expect(mac.spawn).not.toHaveBeenCalled();
});

it("provisions the serving release once after confirmed setup without launching or prompting", async () => {
  const previous = "2026.12.19";
  releaseFixture();
  const oldDriver = endpoint.binaryPath.replace(VERSION, previous);
  mac.installed.add(oldDriver.split("/Contents/")[0]!);
  mac.installed.add(bundled);
  mac.run.mockImplementation(async (_file: string, args: string[]) => ({
    stdout: args.at(-1)?.startsWith(bundled) ? previous : mac.version,
  }));
  mac.verify.mockReturnValueOnce(true);
  const { options } = fixture(
    JSON.stringify(endpoint),
    JSON.stringify({ ...endpoint, binaryPath: oldDriver }),
  );
  const upgrade = {
    signal: options.signal,
    assertCurrent: options.assertCurrent,
    setupConfirmed: true,
  };
  mac.rename.mockImplementationOnce(async (_source: string, app: string) => {
    mac.installed.add(app);
  });
  await provisionMacGatewayDesktop(upgrade);
  await provisionMacGatewayDesktop(upgrade);
  expect(mac.spawn).not.toHaveBeenCalled();
  expect(mac.rename).toHaveBeenCalledOnce();
  expect(mac.run.mock.calls.some(([cmd]) => cmd === "/usr/bin/ditto")).toBe(false);
  expect(mac.rename.mock.calls[0]?.[1]).toContain("GatewayDesktop/" + VERSION + "/");
  const lease = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.fetch).toHaveBeenCalledTimes(2);
  expect(mac.spawn).toHaveBeenCalledOnce();
  expect(options.onStep).not.toHaveBeenCalled();
  lease.release();
  mac.version = previous;
  const rollback = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.spawn.mock.calls[1]?.[0]).toContain("GatewayDesktop/" + previous + "/");
  expect(mac.fetch).toHaveBeenCalledTimes(2);
  rollback.release();
});

it("authenticates the exact Sparkle archive before extraction and installs only the helper", async () => {
  const cleanup = releaseFixture();
  mac.verify.mockReturnValueOnce(true);
  const { options } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  lease.release();
  expect(mac.fetch.mock.calls.map(([request]) => request.url)).toEqual([
    "https://raw.githubusercontent.com/openclaw/openclaw/main/appcast.xml",
    releaseUrl,
  ]);
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(mac.verify).toHaveBeenCalledWith({
    publicKey: "AGCY8w5vHirVfGGDGc8Szc5iuOqupZSh9pMj/Qs67XI=",
    signatureBase64Url: signature,
    payload: Buffer.from("ZIP"),
  });
  expect(mac.run).toHaveBeenCalledAfter(mac.verify);
  expect(mac.run.mock.calls[0]?.[1].at(-1)).toBe(
    "OpenClaw.app/Contents/Helpers/OpenClawGatewayDesktop.app",
  );
  expect(mac.run.mock.calls.map(([file]) => file)).toEqual([
    "/usr/bin/tar",
    "/usr/bin/codesign",
    "/usr/bin/codesign",
    "/usr/sbin/spctl",
    "/usr/bin/plutil",
  ]);
  const requirement = mac.run.mock.calls[1]?.[1][3];
  expect(requirement).toContain('identifier "ai.openclaw.gateway-desktop"');
  expect(requirement).toContain('certificate leaf[subject.OU] = "FWJYW4S8P8"');
  expect(mac.rename).toHaveBeenCalledWith(
    expect.stringMatching(/OpenClaw[.]app\/Contents\/Helpers\/OpenClawGatewayDesktop[.]app$/),
    expect.stringContaining("GatewayDesktop/" + VERSION + "/OpenClawGatewayDesktop.app"),
  );
  expect(mac.rename).toHaveBeenCalledAfter(mac.run);
  expect(mac.spawn).toHaveBeenCalledAfter(mac.rename);
  expect(mac.cleanup).toHaveBeenCalledOnce();
});
it.each(["absent", "wrong-version", "wrong-host", "truncated", "oversized", "invalid-signature"])(
  "rejects release before extraction: %s",
  async (reason) => {
    const urls: Record<string, string> = {
      absent: "",
      "wrong-version": releaseUrl.replaceAll(VERSION, "2000.1.1"),
      "wrong-host": releaseUrl.replace("github.com", "example.test"),
    };
    releaseFixture(
      urls[reason] ?? releaseUrl,
      reason === "truncated" ? "ZI" : reason === "oversized" ? "ZIP!" : "ZIP",
    );
    await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("verified");
    expect(mac.fetch).toHaveBeenCalledTimes(reason in urls ? 1 : 2);
    expect(mac.verify).toHaveBeenCalledTimes(reason === "invalid-signature" ? 1 : 0);
    expect(mac.run).not.toHaveBeenCalled();
    expect(mac.rename).not.toHaveBeenCalled();
    expect(mac.spawn).not.toHaveBeenCalled();
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);
it.each(["identity", "version", "notarization"])(
  "rejects incorrect helper %s inside an authenticated archive",
  async (reason) => {
    releaseFixture();
    mac.verify.mockReturnValueOnce(true);
    mac.run.mockImplementation(async (file: string) => {
      if (
        file ===
        (reason === "identity"
          ? "/usr/bin/codesign"
          : reason === "notarization"
            ? "/usr/sbin/spctl"
            : "")
      ) {
        throw new Error("rejected");
      }
      return { stdout: "2000.1.1" };
    });
    await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("verified");
    expect(mac.rename).not.toHaveBeenCalled();
    expect(mac.spawn).not.toHaveBeenCalled();
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);
it("never starts an unverifiable app", async () => {
  mac.run.mockRejectedValueOnce(new Error("invalid signature"));
  await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("verified");
  expect(mac.spawn).not.toHaveBeenCalled();
});
it("rejects a different MCP executable", async () => {
  const { options } = fixture(JSON.stringify({ ...endpoint, binaryPath: "/other/cua-driver" }));
  await expect(acquireMacGatewayDesktop(options)).rejects.toThrow(
    "Unexpected Gateway desktop endpoint",
  );
});
