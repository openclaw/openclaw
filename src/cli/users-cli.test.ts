import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { registerUsersCli } from "./users-cli.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("./gateway-rpc.js", () => ({ callGatewayFromCli }));

afterEach(() => {
  vi.restoreAllMocks();
  callGatewayFromCli.mockReset();
});

function createProgram(response: unknown) {
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  callGatewayFromCli.mockResolvedValue(response);
  const program = new Command().exitOverride();
  registerUsersCli(program);
  return {
    output,
    run: (...args: string[]) => program.parseAsync(["users", ...args], { from: "user" }),
  };
}

it.each([
  [
    ["link-email", "Ada@example.com", "--to", "p-1"],
    {
      profile: {
        id: "p-1\nshadow",
        displayName: "Ada\tadmin\u001b[2J",
        emails: ["ada@example.com\nnext@example.com"],
      },
    },
    "users.linkEmail",
    expect.objectContaining({ to: "p-1" }),
    { email: "Ada@example.com", targetProfileId: "p-1" },
    "operator.admin",
    "p-1\\nshadow\tAda\\tadmin\tada@example.com\\nnext@example.com\n",
  ],
  [
    ["list"],
    { profiles: [] },
    "users.list",
    expect.any(Object),
    {},
    "operator.read",
    "No user profiles found.\n",
  ],
  [
    ["merge", "p-retired\nforged", "--into", "p-survivor"],
    { profile: { id: "p-survivor" } },
    "users.merge",
    expect.objectContaining({ into: "p-survivor" }),
    { sourceProfileId: "p-retired\nforged", targetProfileId: "p-survivor" },
    "operator.admin",
    "Survivor: p-survivor\nRetired profile: p-retired\\nforged\n" +
      "History keeps its original attribution; logins, links, and accounts follow the survivor.\n",
  ],
] as const)(
  "routes %j with scoped authority and sanitized output",
  async (args, response, method, options, params, scope, text) => {
    const { output, run } = createProgram(response);
    await run(...args);
    expect(callGatewayFromCli).toHaveBeenCalledWith(method, options, params, { scopes: [scope] });
    expect(output).toHaveBeenCalledWith(text);
  },
);

it.each([undefined, null, {}, { profiles: null }, { profiles: "invalid" }])(
  "rejects malformed users.list replies %j before writing output",
  async (response) => {
    const { output, run } = createProgram(response);
    const message =
      "Gateway users.list reply did not include a profiles array. Try again, or contact the Gateway administrator if the problem persists.";
    for (const flags of [[], ["--json"]]) {
      await expect(run("list", ...flags)).rejects.toMatchObject({
        message,
        humanOutput: message,
        machineOutput: message,
      });
      expect(output).not.toHaveBeenCalled();
    }
  },
);

it("prints a valid empty users list as JSON", async () => {
  const { output, run } = createProgram({ profiles: [] });
  await run("list", "--json");
  expect(output.mock.calls).toEqual([['{\n  "profiles": []\n}\n']]);
});

it("prints the complete merge result as JSON", async () => {
  const result = { profile: { id: "p-survivor", emails: [] }, movedAliasKinds: ["channel"] };
  const { output, run } = createProgram(result);
  await run("merge", "p-retired", "--into", "p-survivor", "--json");
  expect(output.mock.calls).toEqual([[`${JSON.stringify(result, null, 2)}\n`]]);
});

const badMergeReplies = [
  undefined,
  null,
  {},
  { profile: null },
  { profile: {} },
  { profile: { id: 123 } },
  { profile: { id: "  " } },
];
it.each(badMergeReplies)(
  "rejects malformed users.merge reply %j before writing text or JSON",
  async (response) => {
    const { output, run } = createProgram(response);
    const message = "Invalid users.merge response: missing survivor profile ID";
    const err = { message };
    await expect(run("merge", "p-retired", "--into", "p-survivor")).rejects.toMatchObject(err);
    await expect(run("merge", "p-retired", "--into", "p-survivor", "--json")).rejects.toMatchObject(
      err,
    );
    expect(output).not.toHaveBeenCalled();
  },
);

it("prints nothing when users list settles after Ctrl+C", async () => {
  const work = new AsyncWorkScope();
  const { output, run } = createProgram({ profiles: [] });
  callGatewayFromCli.mockImplementation(() => work.beginClose());
  await work.run(() => run("list", "--json"));
  expect(output).not.toHaveBeenCalled();
});

const badReplies = [undefined, null, {}, { profile: null }, { profiles: [{ id: "p-1" }] }];
const badEmails = ["bad", [123], [null], [{ toString: "x" }], [""]];
const badEmailReplies = badEmails.map((emails) => ({ profile: { id: "p-1", emails } }));
const badProfileReplies = [{ profile: { id: "  " } }, { profile: { id: "p-1", displayName: 123 } }];
const badLinkReplies = [...badReplies, ...badProfileReplies, ...badEmailReplies];
it.each(badLinkReplies)("rejects malformed users.linkEmail reply %j", async (response) => {
  const { output, run } = createProgram(response);
  const message =
    "Gateway users.linkEmail reply did not include a linked profile. Check whether the email was linked before retrying.";
  const err = { message, humanOutput: message, machineOutput: message };
  await expect(run("link-email", "a@b.co", "--to", "p-1")).rejects.toMatchObject(err);
  await expect(run("link-email", "a@b.co", "--to", "p-1", "--json")).rejects.toMatchObject(err);
  expect(output).not.toHaveBeenCalled();
});

it("renders linked profile over profiles and preserves full JSON", async () => {
  const profile = { id: "p-1", displayName: null, emails: ["a@b.co"], extra: 42 };
  const res = { profile, profiles: [{ id: "p-other" }], linked: true };
  const { output, run } = createProgram(res);
  await run("link-email", "a@b.co", "--to", "p-1");
  await run("link-email", "a@b.co", "--to", "p-1", "--json");
  expect(output.mock.calls).toEqual([["p-1\t\ta@b.co\n"], [`${JSON.stringify(res, null, 2)}\n`]]);
});
