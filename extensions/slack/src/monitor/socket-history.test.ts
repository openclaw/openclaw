import type { WebClient } from "@slack/web-api";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it, vi } from "vitest";
import {
  SLACK_HISTORY_MAX_GAP_MS,
  recoverSlackHistoryWindow,
  slackHistoryTargets,
} from "./socket-history-window.js";
import { startSlackHistoryRecovery } from "./socket-history.js";

const room = "C22222222";
const team = "T11111111";
const bot = "U33333333";
const from = 1_700_000_000_000;
const until = from + 90_000;
const ctx = {
  accountId: "default",
  installationIdentity: { kind: "workspace", teamId: team },
  botUserId: bot,
  groupPolicy: "allowlist",
  defaultRequireMention: true,
  channelsConfig: { [room]: { requireMention: false } },
} as const;
const [target] = slackHistoryTargets(ctx);
const human = { type: "message", user: "U44444444", team, text: "hello", ts: "1700000001.000123" };

function fixture() {
  const info = vi.fn(async () => ({ channel: { id: room, is_member: true } }));
  const history = vi.fn<
    () => Promise<{
      messages: unknown[];
      has_more?: boolean;
      response_metadata?: { next_cursor: string };
    }>
  >(async () => ({ messages: [human] }));
  const profile = vi.fn<() => Promise<{ user: Record<string, unknown> }>>();
  const client = {
    conversations: { info, history },
    users: { info: profile },
  } as unknown as WebClient;
  const accept = vi.fn(async () => {});
  const connection = new AbortController();
  const scan = (overrides: Partial<Parameters<typeof recoverSlackHistoryWindow>[0]> = {}) =>
    recoverSlackHistoryWindow({
      target: target!,
      bot,
      client,
      from,
      until,
      signal: connection.signal,
      accept,
      ...overrides,
    });
  return { info, history, profile, client, accept, connection, scan };
}

describe("Socket Mode history recovery", () => {
  it("does not enumerate rooms or cross installations, and starts over on identity or policy changes", () => {
    expect(target).toMatchObject({ channel: room, team, requireMention: false });
    const channelsConfig = {
      "*": {},
      general: {},
      D12345678: {},
      C55555555: { enabled: false },
      [room]: {},
      ["team:" + team + ":channel:" + room]: { requireMention: true },
    };
    const grid = slackHistoryTargets({
      ...ctx,
      installationIdentity: { kind: "enterprise", enterpriseId: "E55555555" },
      channelsConfig,
    });
    expect(grid).toHaveLength(1);
    expect(grid[0]).toMatchObject({ channel: room, team, requireMention: true });
    expect(grid[0]?.scope).not.toBe(target?.scope);
    expect(slackHistoryTargets({ ...ctx, groupPolicy: "disabled" })).toEqual([]);
    expect(slackHistoryTargets({ ...ctx, channelsConfig: { "*": {}, D12345678: {} } })).toEqual([]);
    expect(slackHistoryTargets({ ...ctx, botUserId: "U55555555" })[0]?.scope).not.toBe(
      target?.scope,
    );
    expect(
      slackHistoryTargets({ ...ctx, channelsConfig: { [room]: { requireMention: true } } })[0]
        ?.scope,
    ).not.toBe(target?.scope);
  });

  it("recovers only eligible roots, oldest first, through ordinary ingress", async () => {
    const { scan, history, accept } = fixture();
    history.mockResolvedValueOnce({
      messages: [
        { ...human, ts: "1700000015.000890", subtype: "file_share", files: [{ id: "F999" }] },
        { ...human, edited: {} },
        { ...human, thread_ts: "1700000000.000123" },
        { ...human, team: "T55555555" },
        { ...human, bot_id: "B111" },
        { ...human, app_id: "A111" },
        { ...human, reply_users: [bot] },
        { ...human, user: bot },
        { ...human, subtype: "channel_join" },
        { ...human, text: "/command" },
        { ...human, ts: "1699999999.999999" },
        { ...human, ts: "1700000090.000001" },
      ],
      has_more: true,
      response_metadata: { next_cursor: "second" },
    });
    expect(await scan()).toBe(2);
    expect(history).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: room,
        oldest: "1700000000.000000",
        latest: "1700000090.000000",
        cursor: "second",
      }),
    );
    expect(accept).toHaveBeenNthCalledWith(
      1,
      target?.scope,
      expect.objectContaining({ ...human, channel: room }),
    );
    expect(accept).toHaveBeenNthCalledWith(
      2,
      target?.scope,
      expect.objectContaining({ files: [{ id: "F999" }] }),
    );
  });

  it("distinguishes a user explicitly addressing the bot via an app from a bot post", async () => {
    const { scan, history, profile, accept } = fixture();
    const viaApp = { ...human, app_id: "A11111111", text: "<@" + bot + "> help" };
    history.mockResolvedValue({ messages: [viaApp, { ...viaApp, bot_id: "B11111111" }] });
    const person = { id: human.user, is_bot: false, team_id: team };
    for (const rejected of [{ is_bot: true }, { is_app_user: true }, { team_id: "T00000000" }]) {
      profile.mockResolvedValueOnce({ user: { ...person, ...rejected } });
      expect(await scan()).toBe(0);
    }
    profile.mockResolvedValueOnce({ user: person });
    expect(await scan()).toBe(1);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith(
      target?.scope,
      expect.objectContaining({ user: human.user }),
    );
  });

  it("requires the exact workspace and organization for Grid-shared channels", async () => {
    const { scan, info, history, accept } = fixture();
    const enterprise = "E55555555";
    const [shared] = slackHistoryTargets({
      ...ctx,
      installationIdentity: { ...ctx.installationIdentity, enterpriseId: enterprise },
    });
    const channel = {
      id: room,
      is_member: true,
      context_team_id: enterprise,
      is_org_shared: true,
      shared_team_ids: [team, "T22222222"],
    };
    for (const invalid of [
      { shared_team_ids: ["T22222222"] },
      { context_team_id: "E22222222" },
      { is_org_shared: false },
      { is_ext_shared: true },
      { is_pending_ext_shared: true },
    ]) {
      info.mockResolvedValueOnce({ channel: { ...channel, ...invalid } });
      expect(await scan({ target: shared! })).toBe(0);
    }
    expect(history).not.toHaveBeenCalled();
    info.mockResolvedValueOnce({ channel });
    expect(await scan({ target: shared! })).toBe(1);
    expect(accept).toHaveBeenCalledWith(shared?.scope, expect.objectContaining({ team }));
  });

  it("keeps mention gating and never scans old, unjoined or incomplete history", async () => {
    const { scan, info, history, accept } = fixture();
    expect(await scan({ until: from + SLACK_HISTORY_MAX_GAP_MS + 1 })).toBe(0);
    expect(info).not.toHaveBeenCalled();
    info.mockResolvedValueOnce({ channel: { id: room, is_member: false } });
    expect(await scan()).toBe(0);
    expect(history).not.toHaveBeenCalled();
    history.mockResolvedValueOnce({ messages: [human], has_more: true });
    await expect(scan()).rejects.toThrow(/bound/);
    const required = { ...target!, requireMention: true };
    expect(await scan({ target: required })).toBe(0);
    expect(accept).not.toHaveBeenCalled();
    history.mockResolvedValueOnce({ messages: [{ ...human, text: "<@" + bot + "> help" }] });
    expect(await scan({ target: required })).toBe(1);
  });

  it("baselines first connect, retries failed admission without moving the checkpoint, then stops scanning", async () => {
    const { client, history, accept, connection } = fixture();
    let tick: () => unknown = () => {
      throw new Error("no scheduled work");
    };
    let now = from;
    let saved: number | undefined;
    const scheduler: PluginServiceSchedulerV1 = {
      version: 1,
      signal: connection.signal,
      now: () => now,
      schedule: ({ run }) => {
        tick = run;
        return { cancel() {}, stop: async () => {} };
      },
      scope: () => scheduler,
      stop: async () => {},
      beginClose() {},
    };
    const connect = () =>
      startSlackHistoryRecovery({
        scheduler,
        ctx,
        resolveClient: () => client,
        accept,
        log: vi.fn(),
        checkpoint: {
          lookup: async () => saved,
          register: async (_key, value) => {
            saved = value;
          },
        },
      });
    connect();
    await tick();
    expect(saved).toBe(from);
    expect(history).not.toHaveBeenCalled();
    now = until;
    connect();
    accept.mockRejectedValueOnce(new Error("queue offline"));
    await tick();
    expect(saved).toBe(from);
    now += 60_000;
    await tick();
    expect(saved).toBe(now);
    expect(history).toHaveBeenLastCalledWith(
      expect.objectContaining({ latest: "1700000090.000000" }),
    );
    now += 60_000;
    await tick();
    expect(history).toHaveBeenCalledTimes(2);
    const beforeDisconnect = saved;
    connection.abort();
    now += 60_000;
    await tick();
    expect(saved).toBe(beforeDisconnect);
  });
});
