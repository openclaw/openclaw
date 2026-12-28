import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Guild, RequestClient } from "../internal/discord.js";
import {
  bindDiscordCaptureReceipts,
  discordVoiceTranscriptsSourceProvider,
  setDiscordTranscriptsVoiceManager,
} from "./transcripts-source.js";

type TranscriptsManager = NonNullable<
  Parameters<typeof setDiscordTranscriptsVoiceManager>[0]["manager"]
>;

describe("discordVoiceTranscriptsSourceProvider", () => {
  const managers = new Map<string, TranscriptsManager>();
  function registerManager(params: { accountId: string; manager: Partial<TranscriptsManager> }) {
    const manager: TranscriptsManager = {
      resolveAccessTarget: vi.fn(async () => undefined),
      startTranscriptsCapture: vi.fn(async () => ({ ok: true, message: "joined" })),
      stopTranscriptsCapture: vi.fn(async () => {}),
      drainTranscriptsCapture: vi.fn(() => undefined),
      hasRealtimeCapture: vi.fn(() => false),
      watchChannelOccupancy: vi.fn(() => vi.fn()),
      ...params.manager,
    };
    managers.set(params.accountId, manager);
    setDiscordTranscriptsVoiceManager({ accountId: params.accountId, manager });
  }
  afterEach(async () => {
    for (const [accountId, manager] of managers) {
      const active = await discordVoiceTranscriptsSourceProvider.status!({
        providerId: "discord-voice",
        accountId,
      });
      for (const capture of active) {
        await discordVoiceTranscriptsSourceProvider.stop!({
          sessionId: capture.sessionId!,
          source: capture.source!,
        });
      }
      setDiscordTranscriptsVoiceManager({ accountId, manager: null, expectedManager: manager });
    }
    managers.clear();
    vi.useRealTimers();
  });

  it("publishes recording epochs before asynchronous start and stop transport work", async () => {
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const stopEntered = createDeferred<void>();
    const stopRelease = createDeferred<void>();
    registerManager({
      accountId: "receipt-test",
      manager: {
        startTranscriptsCapture: vi.fn(async () => {
          entered.resolve();
          await release.promise;
          return { ok: true, message: "joined" };
        }),
        stopTranscriptsCapture: vi.fn(async () => {
          stopEntered.resolve();
          await stopRelease.promise;
        }),
      },
    });
    const manager = managers.get("receipt-test")!;
    const source = { accountId: "receipt-test", guildId: "guild", channelId: "voice" };
    const reader = bindDiscordCaptureReceipts(source, manager);
    const clock = new BigInt64Array(reader.state);
    expect(Atomics.load(clock, 0)).toBe(0n);
    const starting = discordVoiceTranscriptsSourceProvider.start!({
      session: {
        sessionId: "epoch-a",
        source: { providerId: "discord-voice", ...source },
        startedAt: new Date().toISOString(),
      },
      onUtterance: vi.fn(),
    });
    try {
      await entered.promise;
      const epoch = Atomics.load(clock, 0);
      expect(epoch).not.toBe(0n);
      expect(reader.resolve(epoch)?.sessionId).toBe("epoch-a");
      expect(reader.resolve(0n)).toBeUndefined();
      const stopping = discordVoiceTranscriptsSourceProvider.stop!({
        sessionId: "epoch-a",
        source: { providerId: "discord-voice", ...source },
      });
      await stopEntered.promise;
      expect(Atomics.load(clock, 0)).toBe(0n);
      expect(reader.resolve(epoch)).toBeUndefined();
      stopRelease.resolve();
      await stopping;
    } finally {
      release.resolve();
      stopRelease.resolve();
      await starting;
      reader.close();
    }
  });

  it("drains before retiring a stopped capture and stops attributing new audio", async () => {
    const drained = createDeferred<void>();
    const stopTranscriptsCapture = vi.fn(async () => {});
    registerManager({
      accountId: "drain-test",
      manager: { drainTranscriptsCapture: vi.fn(() => drained.promise), stopTranscriptsCapture },
    });
    const source = { accountId: "drain-test", guildId: "guild", channelId: "voice" };
    const reader = bindDiscordCaptureReceipts(source, managers.get("drain-test")!);
    const onUtterance = vi.fn();
    const onStatus = vi.fn();
    try {
      await discordVoiceTranscriptsSourceProvider.start!({
        session: {
          sessionId: "drain",
          source: { providerId: "discord-voice", ...source },
          startedAt: new Date().toISOString(),
        },
        onUtterance,
        onStatus,
      });
      const clock = new BigInt64Array(reader.state);
      const capture = reader.resolve(Atomics.load(clock, 0))!;
      const stopping = discordVoiceTranscriptsSourceProvider.stop!({
        sessionId: "drain",
        source: { providerId: "discord-voice", ...source },
      });
      expect(Atomics.load(clock, 0)).toBe(0n);
      expect(capture.isCurrent()).toBe(true);
      await capture.onUtterance({ sessionId: "drain", final: true, text: "Received." });
      expect(onUtterance).toHaveBeenCalledOnce();
      expect(onStatus).not.toHaveBeenCalled();
      expect(stopTranscriptsCapture).not.toHaveBeenCalled();
      drained.resolve();
      await expect(stopping).resolves.toMatchObject({ ok: true });
      expect(capture.isCurrent()).toBe(false);
      expect(onStatus).toHaveBeenCalledOnce();
      expect(stopTranscriptsCapture).toHaveBeenCalledOnce();
    } finally {
      drained.resolve();
      reader.close();
    }
  });

  it("authorizes the resolved target with the native voice policy", async () => {
    const guild = new Guild<true>({ rest: new RequestClient("token-primary") }, "g1");
    vi.spyOn(guild, "name", "get").mockReturnValue("Guild One");
    registerManager({
      accountId: "primary",
      manager: {
        resolveAccessTarget: vi.fn(async () => ({
          guild,
          channelName: "General Voice",
          channelSlug: "general-voice",
          scope: "channel" as const,
        })),
      },
    });
    const cfg = {
      channels: {
        discord: {
          accounts: {
            primary: {
              token: "token-primary",
              voice: { enabled: true },
              groupPolicy: "allowlist",
              guilds: {
                g1: { channels: { "*": { users: ["discord:u-owner"] } } },
              },
            },
          },
        },
      },
    } satisfies OpenClawConfig;

    await expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.authorize({
        action: "start",
        cfg,
        caller: {
          kind: "channel",
          channel: "discord",
          accountId: "primary",
          senderId: "u-owner",
          groupSpace: "g1",
          roleIds: [],
        },
        source: {
          providerId: "discord-voice",
          accountId: "primary",
          guildId: "g1",
          channelId: "c1",
        },
      }),
    ).resolves.toEqual({ ok: true, value: undefined });
  });

  it("rejects channel callers whose account or guild does not own the target", async () => {
    const authorize = discordVoiceTranscriptsSourceProvider.accessControl?.authorize;
    if (!authorize) {
      throw new Error("expected Discord transcript access control");
    }
    const base = {
      action: "start" as const,
      cfg: {
        channels: {
          discord: {
            accounts: { primary: { token: "token-primary", voice: { enabled: true } } },
          },
        },
      },
      caller: {
        kind: "channel" as const,
        channel: "discord",
        accountId: "other",
        senderId: "u-owner",
        groupSpace: "g1",
        roleIds: [],
      },
      source: {
        providerId: "discord-voice",
        accountId: "primary",
        guildId: "g1",
        channelId: "c1",
      },
    };

    await expect(authorize(base)).resolves.toMatchObject({ ok: false });
    await expect(
      authorize({
        ...base,
        caller: { ...base.caller, accountId: "primary", groupSpace: "other-guild" },
      }),
    ).resolves.toMatchObject({ ok: false });
  });

  it.each([undefined])(
    "starts capture, retains title %s, and reports retirement",
    async (title) => {
      const join = vi.fn<TranscriptsManager["startTranscriptsCapture"]>(async () => ({
        ok: true,
        message: "joined",
        channelName: "Planning room",
      }));
      registerManager({ accountId: "primary", manager: { startTranscriptsCapture: join } });
      const source = {
        providerId: "discord-voice",
        accountId: "primary",
        guildId: "g1",
        channelId: "c1",
      };
      const onUtterance = vi.fn();
      const onStatus = vi.fn();
      const result = await discordVoiceTranscriptsSourceProvider.start?.({
        session: { sessionId: "notes-1", title, startedAt: new Date().toISOString(), source },
        onUtterance,
        onStatus,
      });
      expect(result).toMatchObject({ ok: true, session: { title: title ?? "Planning room" } });
      expect(join).toHaveBeenCalledExactlyOnceWith({
        accountId: "primary",
        guildId: "g1",
        channelId: "c1",
      });
      const replacementTitle = title ? undefined : "Replacement meeting";
      expect(
        await discordVoiceTranscriptsSourceProvider.start!({
          session: {
            sessionId: "notes-2",
            title: replacementTitle,
            startedAt: new Date().toISOString(),
            source,
          },
          onUtterance,
        }),
      ).toMatchObject({ ok: true, session: { title: replacementTitle ?? "Planning room" } });
      expect(join).toHaveBeenCalledOnce();
      expect(onStatus).toHaveBeenCalledExactlyOnceWith({
        active: false,
        sessionId: "notes-1",
        source,
      });
      await discordVoiceTranscriptsSourceProvider.stop!({ sessionId: "notes-2", source });
    },
  );

  it("keeps the active capture when its manager changes before replacement admission", async () => {
    registerManager({ accountId: "primary", manager: {} });
    const source = {
      providerId: "discord-voice",
      accountId: "primary",
      guildId: "g1",
      channelId: "c1",
    };
    const onStatus = vi.fn();
    expect(
      await discordVoiceTranscriptsSourceProvider.start!({
        session: { sessionId: "first", source, startedAt: new Date().toISOString() },
        onUtterance: vi.fn(),
        onStatus,
      }),
    ).toMatchObject({ ok: true });
    const replacement = discordVoiceTranscriptsSourceProvider.start!({
      session: { sessionId: "second", source, startedAt: new Date().toISOString() },
      onUtterance: vi.fn(),
    });
    registerManager({ accountId: "primary", manager: {} });
    expect(await replacement).toMatchObject({ ok: false });
    expect(onStatus).not.toHaveBeenCalled();
    expect(await discordVoiceTranscriptsSourceProvider.status!(source)).toMatchObject([
      { active: true, sessionId: "first" },
    ]);
    expect(
      await discordVoiceTranscriptsSourceProvider.stop!({ sessionId: "first", source }),
    ).toMatchObject({ ok: true });
    expect(onStatus).toHaveBeenCalledOnce();
  });

  it("uses the configured or canonical default when multiple accounts can provide voice", () => {
    const source = {
      providerId: "discord-voice",
      guildId: "g1",
      channelId: "c1",
    };
    const cfg = {
      channels: {
        discord: {
          defaultAccount: "primary",
          accounts: {
            primary: { token: "a", voice: { enabled: true } },
            work: { token: "b", voice: { enabled: true } },
          },
        },
      },
    };

    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({ cfg, source }),
    ).toEqual({
      ok: true,
      value: "primary",
    });
    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
        cfg,
        source: { ...source, accountId: "work" },
      }),
    ).toEqual({ ok: true, value: "work" });

    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
        cfg: {
          channels: {
            discord: {
              accounts: {
                default: { token: "a", voice: { enabled: true } },
                work: { token: "b", voice: { enabled: true } },
              },
            },
          },
        },
        source,
      }),
    ).toEqual({ ok: true, value: "default" });
  });

  it("excludes voice accounts whose configured credentials are unavailable", async () => {
    const primaryJoin = vi.fn(async () => ({ ok: true, message: "joined primary" }));
    registerManager({
      accountId: "primary",
      manager: { startTranscriptsCapture: primaryJoin },
    });
    const unavailableAccount = {
      token: { source: "env", provider: "default", id: "DISCORD_WORK_TOKEN" },
      voice: { enabled: true },
    };
    const cfg = {
      channels: {
        discord: {
          accounts: {
            primary: { token: "available-token", voice: { enabled: true } },
            work: unavailableAccount,
          },
        },
      },
    } as unknown as OpenClawConfig;
    const source = { providerId: "discord-voice", guildId: "g1", channelId: "c1" };

    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({ cfg, source }),
    ).toEqual({
      ok: true,
      value: "primary",
    });
    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
        cfg,
        source: { ...source, accountId: "work" },
      }),
    ).toEqual({
      ok: false,
      error:
        'Discord account "work" has configured credentials that are unavailable in this runtime; resolve its SecretRef before using this account.',
    });
    await expect(
      discordVoiceTranscriptsSourceProvider.start?.({
        cfg,
        session: {
          sessionId: "unavailable-account",
          startedAt: new Date().toISOString(),
          source: { ...source, accountId: "work" },
        },
        onUtterance: vi.fn(),
      }),
    ).resolves.toEqual({
      ok: false,
      error:
        'Discord account "work" has configured credentials that are unavailable in this runtime; resolve its SecretRef before using this account.',
    });
    expect(primaryJoin).not.toHaveBeenCalled();

    const unavailableOnly = {
      channels: { discord: { accounts: { work: unavailableAccount } } },
    } as unknown as OpenClawConfig;
    expect(
      discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
        cfg: unavailableOnly,
        source,
      }),
    ).toEqual({
      ok: false,
      error:
        "No Discord account has available credentials and voice enabled; configure credentials and enable voice for an account.",
    });
  });

  it("bounds account identifiers in resolution errors", () => {
    const accounts = Object.fromEntries(
      ["alpha", "bravo", "charlie", "delta", "echo"].map((accountId) => [
        accountId,
        { token: `token-${accountId}`, voice: { enabled: true } },
      ]),
    );
    const cfg = { channels: { discord: { accounts } } };
    const source = { providerId: "discord-voice", guildId: "g1", channelId: "c1" };

    const ambiguous = discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
      cfg,
      source,
    });
    expect(ambiguous).toMatchObject({ ok: false });
    if (!ambiguous || ambiguous.ok) {
      throw new Error("expected ambiguous account resolution");
    }
    expect(ambiguous.error).toContain("(+1)");

    const rejected = discordVoiceTranscriptsSourceProvider.accessControl?.resolveAccountId({
      cfg,
      source: { ...source, accountId: `${"z".repeat(200)}\nspoofed` },
    });
    expect(rejected).toMatchObject({ ok: false });
    if (!rejected || rejected.ok) {
      throw new Error("expected rejected account resolution");
    }
    expect(rejected.error).not.toContain("z".repeat(65));
    expect(rejected.error).not.toContain("\nspoofed");
  });

  it("waits for the sole configured voice account's manager during startup", async () => {
    vi.useFakeTimers();
    const join = vi.fn(async () => ({ ok: true, message: "joined" }));
    const onUtterance = vi.fn();
    const resultPromise = discordVoiceTranscriptsSourceProvider.start?.({
      cfg: {
        channels: {
          discord: {
            accounts: { delayed: { token: "token-delayed", voice: { enabled: true } } },
          },
        },
      },
      session: {
        sessionId: "notes-2",
        startedAt: new Date().toISOString(),
        source: {
          providerId: "discord-voice",
          guildId: "g1",
          channelId: "c1",
        },
      },
      startupWaitMs: 30_000,
      onUtterance,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(join).not.toHaveBeenCalled();

    registerManager({
      accountId: "delayed",
      manager: { startTranscriptsCapture: join },
    });

    await expect(resultPromise).resolves.toMatchObject({ ok: true });
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("fails promptly without an explicit startup wait", async () => {
    const result = await discordVoiceTranscriptsSourceProvider.start?.({
      session: {
        sessionId: "notes-3",
        startedAt: new Date().toISOString(),
        source: {
          providerId: "discord-voice",
          accountId: "primary",
          guildId: "g1",
          channelId: "c1",
        },
      },
      onUtterance: vi.fn(),
    });

    expect(result).toMatchObject({
      ok: false,
      error: "Discord voice manager is not available.",
    });
  });

  it("keeps occupancy transitions across replacement manager snapshots", async () => {
    const listeners: Array<(state: { occupied: boolean }) => void> = [];
    const replace = (occupied: boolean) => {
      registerManager({
        accountId: "work",
        manager: {
          watchChannelOccupancy: (_target, listener) => {
            listeners.push(listener);
            listener({ occupied });
            return vi.fn();
          },
        },
      });
    };
    replace(false);
    const transitions: boolean[] = [];
    const result = await discordVoiceTranscriptsSourceProvider.watchOccupancy!({
      source: { providerId: "discord-voice", accountId: "work", guildId: "g1", channelId: "c1" },
      onOccupied: () => transitions.push(true),
      onEmpty: () => transitions.push(false),
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    try {
      expect.soft(transitions).toEqual([]);
      listeners[0]!({ occupied: true });
      expect.soft(transitions).toEqual([true]);
      replace(true);
      expect.soft(transitions).toEqual([true]);
      replace(false);
      expect.soft(transitions).toEqual([true, false]);
      replace(false);
      expect(transitions).toEqual([true, false]);
    } finally {
      await result.value.stop();
    }
  });

  it.each(["stop", "abort"])(
    "reattaches occupancy to replacement managers and fences retired callbacks after %s",
    async (ending) => {
      const listeners: Array<(state: { occupied: boolean }) => void> = [];
      const releases = [vi.fn(), vi.fn(), vi.fn()];
      const replace = (occupied: boolean) => {
        const release = releases[listeners.length]!;
        registerManager({
          accountId: "work",
          manager: {
            watchChannelOccupancy: (_target, listener) => {
              listeners.push(listener);
              listener({ occupied });
              return release;
            },
          },
        });
      };
      replace(true);
      const transitions: boolean[] = [];
      const abortController = new AbortController();
      const result = await discordVoiceTranscriptsSourceProvider.watchOccupancy!({
        source: { providerId: "discord-voice", accountId: "work", guildId: "g1", channelId: "c1" },
        abortSignal: abortController.signal,
        onOccupied: () => transitions.push(true),
        onEmpty: () => transitions.push(false),
      });
      if (!result.ok) {
        throw new Error(result.error);
      }
      try {
        const retired = managers.get("work")!;
        setDiscordTranscriptsVoiceManager({
          accountId: "work",
          manager: null,
          expectedManager: retired,
        });
        listeners[0]!({ occupied: false });
        expect(transitions).toEqual([true]);
        expect(releases[0]).toHaveBeenCalledOnce();
        replace(false);
        listeners[0]!({ occupied: true });
        expect(transitions).toEqual([true, false]);
        if (ending === "abort") {
          abortController.abort();
        } else {
          await result.value.stop();
        }
        listeners[1]!({ occupied: true });
        replace(true);
        expect(listeners).toHaveLength(2);
        expect(transitions).toEqual([true, false]);
        expect(releases[1]).toHaveBeenCalledOnce();
      } finally {
        await result.value.stop();
      }
    },
  );

  it.each(["abort", "timeout"])(
    "releases a manager wait on %s without subscribing later",
    async (ending) => {
      vi.useFakeTimers();
      const abortController = new AbortController();
      const watchChannelOccupancy = vi.fn();
      const result = discordVoiceTranscriptsSourceProvider.watchOccupancy?.({
        source: {
          providerId: "discord-voice",
          accountId: "delayed",
          guildId: "g1",
          channelId: "c1",
        },
        startupWaitMs: 1_000,
        abortSignal: abortController.signal,
        onOccupied: vi.fn(),
        onEmpty: vi.fn(),
      });
      if (ending === "abort") {
        abortController.abort();
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await expect(result).resolves.toMatchObject({ ok: false });
      registerManager({
        accountId: "delayed",
        manager: { watchChannelOccupancy },
      });
      expect(watchChannelOccupancy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not route accountless lifecycle calls to an arbitrary voice manager", async () => {
    const stop = vi.fn(async () => {});
    registerManager({
      accountId: "primary",
      manager: { stopTranscriptsCapture: stop },
    });
    const source = { providerId: "discord-voice", guildId: "g1", channelId: "c1" };

    await expect(
      discordVoiceTranscriptsSourceProvider.stop?.({ sessionId: "legacy-notes", source }),
    ).resolves.toEqual({
      ok: false,
      error: "Discord transcripts require accountId to stop a voice session.",
    });
    await expect(discordVoiceTranscriptsSourceProvider.status?.(source)).resolves.toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  });
});
