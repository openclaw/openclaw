import { beforeEach, expect, it, vi } from "vitest";
import { gatewayListenerPid } from "../../scripts/e2e/lib/upgrade-survivor/gateway-listener-pid.mjs";

const proc = vi.hoisted(() => ({
  readFileSync: vi.fn<(file: string) => string>(),
  readdirSync: vi.fn<(dir: string) => string[]>(),
  readlinkSync: vi.fn<(file: string) => string>(),
}));
vi.mock("node:fs", () => ({ default: proc }));

const supervisor = 100;
const worker = 101;
const gateway = 102;
const inode = "socket:[12345]";

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

beforeEach(() => {
  proc.readFileSync.mockImplementation((file) => {
    switch (file) {
      case "/proc/net/tcp":
        return "header\n0: 0100007F:4965 00000000:0000 0A 0 0 0 0 0 12345";
      case "/proc/net/tcp6":
        return "header";
      case `/proc/${supervisor}/task/${supervisor}/children`:
        return String(worker);
      case `/proc/${worker}/task/${worker}/children`:
        return String(gateway);
      case `/proc/${gateway}/task/${gateway}/children`:
        return "";
      default:
        throw new Error(`Unexpected proc file: ${file}`);
    }
  });
  proc.readdirSync.mockReturnValue(["3"]);
  proc.readlinkSync.mockImplementation((file) =>
    file === `/proc/${gateway}/fd/3` ? inode : "pipe:[1]",
  );
});

it.each(["EACCES", "EPERM"])(
  "finds the Gateway below a worker with a private fd directory (%s)",
  (code) => {
    proc.readdirSync.mockImplementation((dir) =>
      dir === `/proc/${worker}/fd` ? fail(code) : ["3"],
    );
    expect(gatewayListenerPid(supervisor)).toBe(gateway);
  },
);

it.each(["EACCES", "EPERM"])(
  "continues past a private descriptor on the socket owner (%s)",
  (code) => {
    proc.readdirSync.mockReturnValue(["2", "3"]);
    proc.readlinkSync.mockImplementation((file) => {
      if (file === `/proc/${gateway}/fd/2`) {
        fail(code);
      }
      return file === `/proc/${gateway}/fd/3` ? inode : "pipe:[1]";
    });
    expect(gatewayListenerPid(supervisor)).toBe(gateway);
  },
);

it("requires a readable socket owner", () => {
  proc.readdirSync.mockImplementation(() => fail("EACCES"));
  expect(() => gatewayListenerPid(supervisor)).toThrow(
    "one supervised Gateway must own the listening port",
  );
});

it("rejects multiple supervised owners", () => {
  proc.readlinkSync.mockImplementation((file) =>
    file === `/proc/${supervisor}/fd/3` ? "pipe:[1]" : inode,
  );
  expect(() => gatewayListenerPid(supervisor)).toThrow(
    "one supervised Gateway must own the listening port",
  );
});

it("propagates unexpected descriptor errors", () => {
  proc.readdirSync.mockImplementation(() => fail("EIO"));
  expect(() => gatewayListenerPid(supervisor)).toThrow("EIO");
});
