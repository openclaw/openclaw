import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { VERSION } from "../../version.js";
import { acquireMacGatewayDesktop } from "./mac-gateway-desktop.js";

const mac = vi.hoisted(() => ({
  run: vi.fn(),
  spawn: vi.fn(),
  delay: vi.fn(),
  uid: 501,
  installed: true,
  rename: vi.fn(),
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
vi.mock("../../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => "/package",
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    default: {
      ...original,
      stat: async () => ({ uid: mac.uid }),
      realpath: async (file: string) => file,
      mkdir: vi.fn(),
      mkdtemp: async (prefix: string) => prefix + "fixture",
      rename: mac.rename,
      rm: vi.fn(),
      lstat: async (file: string) => {
        if (!mac.installed && file.endsWith(".app")) {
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
  mac.installed = true;
  mac.run.mockResolvedValue({ stdout: VERSION });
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
  controller.abort();
  expect(lease.isCurrent()).toBe(false);
  lease.release();
  expect(options.onStop).not.toHaveBeenCalled();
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
it("verifies the packaged bundle and staged copy before activation", async () => {
  mac.installed = false;
  const { options } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  lease.release();
  const verification = [
    "/usr/bin/codesign",
    "/usr/bin/codesign",
    "/usr/sbin/spctl",
    "/usr/bin/plutil",
  ];
  expect(mac.run.mock.calls.map(([file]) => file)).toEqual([
    ...verification,
    "/usr/bin/ditto",
    ...verification,
  ]);
  expect(mac.rename).toHaveBeenCalledAfter(mac.run);
  expect(mac.spawn).toHaveBeenCalledAfter(mac.rename);
});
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
