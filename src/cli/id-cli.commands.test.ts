import { Command } from "commander";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveRootSigner,
  encodeKit,
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateKitSecret,
  ROOT_EPOCH,
  type RebindPreparation,
  type SignedStatement,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { authorizeOperatorScopesForMethod } from "../gateway/method-scopes.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCli } from "./gateway-rpc.js";
import { registerIdCli } from "./id-cli.js";

vi.mock(import("./gateway-rpc.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  callGatewayFromCli: vi.fn(),
}));
vi.mock(import("@openclaw/media-core/read-byte-stream-with-limit"), async (importOriginal) => ({
  ...(await importOriginal()),
  readByteStreamWithLimit: () => Promise.resolve(Buffer.from(kitText)),
}));

let kitText: string;
let preparation: RebindPreparation;
let bindingSeq: number;
let readFailure: Error | undefined;
let commitFailure: Error | undefined;
let followUpError: string | undefined;
let commits: SignedStatement<"ServerBinding">[];
let output: string;
let originalExitCode: typeof process.exitCode;

beforeAll(async () => {
  const secret = generateKitSecret();
  kitText = await encodeKit(secret);
  const root = await deriveRootSigner(secret);
  secret.fill(0);
  preparation = {
    claw_id: "c".repeat(32),
    hostname: "studio-k7x2q.claws.example.test",
    root_pub: formatEd25519PublicKey(root.publicKey),
    k_srv: formatIrohEndpointKey(new Uint8Array(32).fill(2)),
    k_gw: formatEd25519PublicKey(new Uint8Array(32).fill(3)),
    binding_seq: 2,
    root_epoch: ROOT_EPOCH,
    current: {
      k_srv: formatIrohEndpointKey(new Uint8Array(32).fill(4)),
      k_gw: formatEd25519PublicKey(new Uint8Array(32).fill(5)),
      binding_seq: 1,
    },
    published: { error: "not_found", detail: "not registered" },
  };
});

beforeEach(() => {
  bindingSeq = 1;
  readFailure = undefined;
  commitFailure = undefined;
  followUpError = undefined;
  commits = [];
  output = "";
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.mocked(callGatewayFromCli)
    .mockClear()
    .mockImplementation(async (method, _opts, params, extra) => {
      const authorization = authorizeOperatorScopesForMethod(method, extra?.scopes ?? [], params);
      if (!authorization.allowed) {
        throw new Error(`missing scope: ${authorization.missingScope}`);
      }
      if (method === "openclawId.status") {
        return { status: { state: "on" }, link: { linked: true } };
      }
      if (method === "openclawId.people") {
        if (readFailure) {
          throw readFailure;
        }
        return {
          link: {
            binding: {
              bindingSeq,
              publishedBindingSeq: bindingSeq,
              kSrv: preparation.k_srv,
              kGw: preparation.k_gw,
            },
          },
        };
      }
      const input = params as { action: string; binding: SignedStatement<"ServerBinding"> };
      if (input.action === "rebind_prepare") {
        return {
          ...preparation,
          binding_seq: bindingSeq + 1,
          k_srv: formatIrohEndpointKey(new Uint8Array(32).fill(bindingSeq + 10)),
          k_gw: formatEd25519PublicKey(new Uint8Array(32).fill(bindingSeq + 20)),
          current: {
            k_srv: commits.at(-1)?.body.k_srv ?? preparation.current.k_srv,
            k_gw: commits.at(-1)?.body.k_gw ?? preparation.current.k_gw,
            binding_seq: bindingSeq,
          },
        };
      }
      if (input.action === "rebind_commit") {
        if (commitFailure) {
          throw commitFailure;
        }
        commits.push(input.binding);
        bindingSeq = input.binding.body.binding_seq;
        return {
          ok: true,
          bindingSeq,
          ...(followUpError
            ? { moved: true, published: null, followUpError, nextStep: "openclaw id status" }
            : {}),
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

const validRebind = ["--kit-stdin", "--yes", "--code", "test-link-code"];
async function run(command: "status" | "rebind", json = true, rebindArgs = validRebind) {
  const program = new Command().exitOverride();
  registerIdCli(program);
  const args = [command, ...(json ? ["--json"] : []), ...(command === "rebind" ? rebindArgs : [])];
  await program.parseAsync(["id", ...args], { from: "user" });
}

describe("registered id commands", () => {
  it.each(["available", "switching", "failed"])(
    "shows remote access upgrade state: %s",
    async (state) => {
      vi.mocked(callGatewayFromCli).mockResolvedValueOnce({
        protocol: { active: "v1", offered: "v2" },
        upgrade: {
          state,
          hostname: "studio.example.test",
          ...(state === "failed" ? { reason: "Different successor" } : {}),
        },
        status: { state: "off" },
        link: { linked: false },
      });
      await run("status", false);
      expect(output).toContain("Protocol: v1 active, v2 offered");
      expect(output).toContain(`Remote access upgrade: ${state} (studio.example.test)`);
      expect(output.includes("local Control UI")).toBe(state === "available");
      expect(output.includes("Different successor")).toBe(state === "failed");
    },
  );

  it.each([
    [null, "Remote access isn't set up."],
    ["v2", "Remote access setup isn't finished."],
  ])("says what is left to set up when the active protocol is %s", async (active, message) => {
    vi.mocked(callGatewayFromCli).mockResolvedValueOnce({
      status: { state: "standby", reason: "checking" },
      protocol: { active, offered: "v2" },
      link: { linked: false },
    });
    await run("status", false);
    expect(output).toContain(message);
    expect(output).not.toContain("starting");
  });

  it.each([
    [{ state: "failed", reason: "Check the Gateway log." }, "off: Check the Gateway log."],
    [
      { state: "unconfigured", missing: ["relayUrl", "issuerUrl"] },
      "Set gateway.openclawId.relayUrl, gateway.openclawId.issuerUrl",
    ],
  ])("says how to fix %o", async (status, message) => {
    vi.mocked(callGatewayFromCli).mockResolvedValueOnce({ status, link: { linked: false } });
    await run("status", false);
    expect(output).toContain(message);
  });

  it("prints why remote access can't be set up", async () => {
    vi.mocked(callGatewayFromCli).mockResolvedValueOnce({
      protocol: { active: null, offered: "v2" },
      setupProblem: "Discovery is out of date",
      status: { state: "standby", reason: "checking" },
      link: { linked: false },
    });
    await run("status", false);
    expect(output).toContain("Remote access can't be set up yet: Discovery is out of date");
    expect(output).not.toContain("choose Set up remote access");
  });

  it("prints relay recovery advice from the Gateway status", async () => {
    vi.mocked(callGatewayFromCli).mockResolvedValueOnce({
      status: {
        state: "on",
        tunnel: { relayOnline: false, relayError: "Upgrade the relay and configure relay_urls." },
      },
      link: { linked: false },
    });
    await run("status", false);
    expect(output).toContain(
      "Remote access: relay offline. Upgrade the relay and configure relay_urls.",
    );
  });

  it.each(["status", "rebind"] as const)(
    "authorizes %s through the real method scope gate",
    async (command) => {
      await run(command);
      expect(JSON.parse(output)).toMatchObject(
        command === "status"
          ? { people: { binding: { bindingSeq: 1 } } }
          : { moved: true, bindingSeq: 2, published: true },
      );
      expect(process.exitCode).toBeUndefined();
    },
  );

  it.each([true, false])(
    "reports an accepted commit when its publication read fails (json=%s)",
    async (json) => {
      readFailure = new Error("connection closed");
      await expect(run("rebind", json)).resolves.toBeUndefined();
      expect(commits).toHaveLength(1);
      expect(process.exitCode).toBe(2);
      if (json) {
        expect(JSON.parse(output)).toEqual({
          moved: true,
          bindingSeq: 2,
          published: null,
          publicationError: "connection closed",
          nextStep: "openclaw id status",
        });
      } else {
        expect(output).toContain("committed");
        expect(output).toContain("Publication check failed: connection closed");
        expect(output).toContain("openclaw id status");
        expect(output).toContain("Do not repeat");
      }
    },
  );

  it.each([true, false])(
    "reports committed follow-up failure without polling or retrying (json=%s)",
    async (json) => {
      followUpError = "restart failed";
      await expect(run("rebind", json)).resolves.toBeUndefined();
      expect(commits).toHaveLength(1);
      expect(process.exitCode).toBe(2);
      expect(
        vi.mocked(callGatewayFromCli).mock.calls.some(([method]) => method === "openclawId.people"),
      ).toBe(false);
      if (json) {
        expect(JSON.parse(output)).toEqual({
          moved: true,
          bindingSeq: 2,
          published: null,
          followUpError: "restart failed",
          nextStep: "openclaw id status",
        });
      } else {
        expect(output).toContain("committed");
        expect(output).toContain("Follow-up failed: restart failed");
        expect(output).toContain("openclaw id status");
        expect(output).toContain("Do not repeat rebind");
      }
    },
  );

  it("does not claim a move when the commit RPC is rejected", async () => {
    commitFailure = new Error("commit refused");
    await expect(run("rebind")).rejects.toThrow("commit refused");
    expect(commits).toHaveLength(0);
    expect(output).toBe("");
  });

  it("shows a rebind option refusal as an expected CLI error", async () => {
    await expect(run("rebind", false, ["--yes"])).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run("rebind", false, ["--kit-stdin"])).rejects.toThrow("--kit-stdin needs --code");
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    try {
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
      await expect(run("rebind", false, [])).rejects.toThrow(
        "id rebind reads the recovery kit from a terminal prompt.",
      );
    } finally {
      if (stdinTty) {
        Object.defineProperty(process.stdin, "isTTY", stdinTty);
      } else {
        Reflect.deleteProperty(process.stdin, "isTTY");
      }
    }
  });

  it.each<[string, unknown]>([
    ["null reply", null],
    ["undefined reply", undefined],
    ["empty object", {}],
    ["array reply", []],
    ["missing status", { link: { linked: false } }],
    ["missing link", { status: { state: "on" } }],
    ["missing status state", { status: {}, link: { linked: false } }],
    ["non-boolean linked", { status: { state: "on" }, link: { linked: "yes" } }],
    [
      "non-array missing",
      { status: { state: "on", missing: "relayUrl" }, link: { linked: false } },
    ],
    [
      "non-boolean relayOnline",
      { status: { state: "on", tunnel: { relayOnline: "no" } }, link: { linked: false } },
    ],
    [
      "pending unlink without hostname",
      { status: { state: "on" }, link: { linked: false, pendingUnlinks: [{ refused: "x" }] } },
    ],
    [
      "protocol without offered",
      { status: { state: "on" }, link: { linked: false }, protocol: { active: "v1" } },
    ],
    [
      "upgrade without hostname",
      { status: { state: "on" }, link: { linked: false }, upgrade: { state: "available" } },
    ],
    [
      "non-string setupProblem",
      { status: { state: "on" }, link: { linked: false }, setupProblem: 42 },
    ],
  ])("rejects a malformed openclawId.status reply: %s", async (_name, reply) => {
    vi.mocked(callGatewayFromCli).mockResolvedValueOnce(reply as Record<string, unknown>);
    await expect(run("status", false)).rejects.toMatchObject({
      name: "ExpectedCliError",
      message:
        "Gateway openclawId.status reply did not include a valid status and link. Try again, or contact the Gateway administrator if the problem persists.",
    });
    expect(output).toBe("");
  });

  it.each<[string, unknown]>([
    ["null reply", null],
    ["empty object", {}],
    ["array reply", []],
    ["non-object link", { link: "stale" }],
    ["null link", { link: null }],
    [
      "binding with malformed key",
      {
        link: {
          binding: { bindingSeq: 1, publishedBindingSeq: 1, kSrv: "iroh:bad", kGw: "ed25519:bad" },
        },
      },
    ],
    [
      "binding with non-numeric sequence",
      {
        link: {
          binding: {
            bindingSeq: "1",
            publishedBindingSeq: 1,
            kSrv: `iroh:${"a".repeat(64)}`,
            kGw: `ed25519:${"b".repeat(64)}`,
          },
        },
      },
    ],
    [
      "superseded without keys",
      { link: { publication: { code: "binding_superseded", superseded: { bindingSeq: 1 } } } },
    ],
  ])("rejects a malformed openclawId.people reply: %s", async (_name, reply) => {
    vi.mocked(callGatewayFromCli)
      .mockResolvedValueOnce({ status: { state: "on" }, link: { linked: true } })
      .mockResolvedValueOnce(reply as Record<string, unknown>);
    await expect(run("status", false)).rejects.toMatchObject({
      name: "ExpectedCliError",
      message:
        "Gateway openclawId.people reply did not include a valid link. Try again, or contact the Gateway administrator if the problem persists.",
    });
    expect(output).toBe("");
  });

  it("keeps valid openclawId.status and openclawId.people replies working", async () => {
    vi.mocked(callGatewayFromCli)
      .mockResolvedValueOnce({
        status: { state: "on" },
        link: { linked: true, hostname: "studio.example.test" },
      })
      .mockResolvedValueOnce({
        link: {
          binding: {
            bindingSeq: 1,
            publishedBindingSeq: 1,
            kSrv: preparation.k_srv,
            kGw: preparation.k_gw,
          },
          publication: { state: "published" },
        },
      });
    await run("status");
    expect(JSON.parse(output)).toMatchObject({
      status: { state: "on" },
      people: { binding: { bindingSeq: 1 }, publication: { state: "published" } },
    });
  });

  it("treats a full command rerun as a new signed rotation, not a commit replay", async () => {
    await run("rebind");
    output = "";
    await run("rebind");
    expect(commits.map((binding) => binding.body.binding_seq)).toEqual([2, 3]);
    expect(new Set(commits.map((binding) => binding.body.k_srv)).size).toBe(2);
    expect(new Set(commits.map((binding) => binding.body.k_gw)).size).toBe(2);
    expect(JSON.parse(output)).toMatchObject({ moved: true, bindingSeq: 3 });
  });
});
