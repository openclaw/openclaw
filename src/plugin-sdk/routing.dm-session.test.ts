import * as fc from "fast-check";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { describe, expect, it } from "vitest";

type RouteInput = Parameters<typeof resolveAgentRoute>[0];

const scopes = [
  { dmScope: "main", sharesPeer: true, sharesChannel: true, sharesAccount: true },
  { dmScope: "per-peer", sharesPeer: false, sharesChannel: true, sharesAccount: true },
  { dmScope: "per-channel-peer", sharesPeer: false, sharesChannel: false, sharesAccount: true },
  {
    dmScope: "per-account-channel-peer",
    sharesPeer: false,
    sharesChannel: false,
    sharesAccount: false,
  },
] as const;

const setup = fc.record({
  id: fc.uuid(),
  peer: fc.stringMatching(/^[a-z0-9_+-]+$/),
  channels: fc.constantFrom(
    ["telegram", "discord"] as const,
    ["discord", "signal"] as const,
    ["signal", "telegram"] as const,
  ),
});

describe.each(scopes)("resolveAgentRoute DM sessions: $dmScope", (scope) => {
  it("should share sessions exactly along the configured scope boundaries", async () => {
    await fc.assert(
      fc.property(setup, ({ id, peer, channels: [channel, otherChannel] }) => {
        const agentId = `support-${id}`;
        const otherAgentId = `review-${id}`;
        const accountId = `work-${id}`;
        const input: RouteInput = {
          cfg: {
            agents: { entries: { [agentId]: {}, [otherAgentId]: {} } },
            session: { dmScope: scope.dmScope },
          },
          defaultAgentId: agentId,
          channel,
          accountId,
          peer: { kind: "direct", id: `sender-${peer}` },
        };
        const route = resolveAgentRoute(input);
        const sameSession = (changes: Partial<RouteInput>) =>
          resolveAgentRoute({ ...input, ...changes }).sessionKey === route.sessionKey;

        expect(sameSession({ peer: { kind: "direct", id: `other-${peer}` } })).toBe(
          scope.sharesPeer,
        );
        expect(sameSession({ channel: otherChannel })).toBe(scope.sharesChannel);
        expect(sameSession({ accountId: `personal-${id}` })).toBe(scope.sharesAccount);
        expect(sameSession({ defaultAgentId: otherAgentId })).toBe(false);
        expect(
          sameSession({
            defaultAgentId: ` ${agentId.toUpperCase()} `,
            channel: ` ${channel.toUpperCase()} `,
            accountId: ` ${accountId.toUpperCase()} `,
            peer: { kind: "direct", id: ` SENDER-${peer.toUpperCase()} ` },
          }),
        ).toBe(true);

        const defaultAccount = resolveAgentRoute({ ...input, accountId: "default" }).sessionKey;
        for (const defaultAccountId of [undefined, null, "", " DEFAULT "]) {
          expect(resolveAgentRoute({ ...input, accountId: defaultAccountId }).sessionKey).toBe(
            defaultAccount,
          );
        }

        if (scope.dmScope === "main") {
          expect(sameSession({ cfg: { agents: input.cfg.agents } })).toBe(true);
        }
      }),
    );
  });

  it("should merge linked peers while preserving channel and account boundaries", async () => {
    await fc.assert(
      fc.property(setup, ({ id, peer, channels: [channel, otherChannel] }) => {
        const agentId = `support-${id}`;
        const input: RouteInput = {
          cfg: {
            agents: { entries: { [agentId]: {} } },
            session: {
              dmScope: scope.dmScope,
              identityLinks: {
                [` PERSON-${id.toUpperCase()} `]: [
                  ` ${channel.toUpperCase()}:SENDER-${peer.toUpperCase()} `,
                  `${channel}:alias-${peer}`,
                  `${otherChannel}:alias-${peer}`,
                ],
                [`other-person-${id}`]: [`${channel}:other-${peer}`],
              },
            },
          },
          defaultAgentId: agentId,
          channel,
          accountId: `work-${id}`,
          peer: { kind: "direct", id: `sender-${peer}` },
        };
        const sessionKey = resolveAgentRoute(input).sessionKey;
        const linkedPeer = { kind: "direct", id: `alias-${peer}` } as const;
        const linkedOtherChannel = resolveAgentRoute({
          ...input,
          channel: otherChannel,
          peer: linkedPeer,
        });

        expect(resolveAgentRoute({ ...input, peer: linkedPeer }).sessionKey).toBe(sessionKey);
        expect(
          resolveAgentRoute({
            ...input,
            cfg: { agents: input.cfg.agents, session: { dmScope: scope.dmScope } },
            peer: { kind: "direct", id: `person-${id}` },
          }).sessionKey,
        ).toBe(sessionKey);
        expect(linkedOtherChannel.sessionKey === sessionKey).toBe(scope.sharesChannel);
        expect(
          resolveAgentRoute({ ...input, accountId: `personal-${id}`, peer: linkedPeer })
            .sessionKey === sessionKey,
        ).toBe(scope.sharesAccount);
        for (const prefix of ["other", "unlinked"]) {
          expect(
            resolveAgentRoute({ ...input, peer: { kind: "direct", id: `${prefix}-${peer}` } })
              .sessionKey === sessionKey,
          ).toBe(scope.sharesPeer);
        }
        expect(
          resolveAgentRoute({ ...input, channel: otherChannel }).sessionKey ===
            linkedOtherChannel.sessionKey,
        ).toBe(scope.sharesPeer);
      }),
    );
  });
});

describe("resolveAgentRoute DM scope precedence", () => {
  it("should apply binding scope before caller scope before global scope", async () => {
    await fc.assert(
      fc.property(setup, ({ id, peer, channels: [channel, otherChannel] }) => {
        const agentId = `support-${id}`;
        const input: RouteInput = {
          cfg: {
            agents: { entries: { [agentId]: {} } },
            session: { dmScope: "main" },
            bindings: [
              {
                agentId,
                match: { channel, accountId: "*", peer: { kind: "direct", id: `sender-${peer}` } },
                session: { dmScope: "per-account-channel-peer" },
              },
            ],
          },
          defaultAgentId: agentId,
          channel,
          accountId: `work-${id}`,
          dmScope: "per-peer",
          peer: { kind: "direct", id: `sender-${peer}` },
        };
        const bound = resolveAgentRoute(input);
        expect(bound.dmScope).toBe("per-account-channel-peer");
        expect(resolveAgentRoute({ ...input, accountId: `personal-${id}` }).sessionKey).not.toBe(
          bound.sessionKey,
        );

        const unbound = { ...input, peer: { kind: "direct", id: `unbound-${peer}` } } as const;
        const callerScoped = resolveAgentRoute(unbound);
        expect(callerScoped.dmScope).toBe("per-peer");
        expect(
          resolveAgentRoute({ ...unbound, channel: otherChannel, accountId: `personal-${id}` })
            .sessionKey,
        ).toBe(callerScoped.sessionKey);
        expect(
          resolveAgentRoute({ ...unbound, peer: { kind: "direct", id: `other-${peer}` } })
            .sessionKey,
        ).not.toBe(callerScoped.sessionKey);

        const global = resolveAgentRoute({ ...unbound, dmScope: undefined });
        expect(global.dmScope).toBe("main");
        expect(
          resolveAgentRoute({ ...input, channel: otherChannel, dmScope: undefined }).sessionKey,
        ).toBe(global.sessionKey);
        expect(global.sessionKey).not.toBe(callerScoped.sessionKey);
      }),
    );
  });
});
