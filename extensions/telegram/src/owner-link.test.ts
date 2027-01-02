import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/setup";
import { withFetchPreconnect } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramSetupPlugin } from "./channel.setup.js";
import { linkTelegramOwner } from "./owner-link.js";
import * as probeRuntime from "./probe.js";

vi.mock(import("./probe.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  probeTelegram: vi.fn(),
}));

vi.mock(import("openclaw/plugin-sdk/conversation-runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  readChannelAllowFromStore: vi.fn(async () => []),
}));

type Sent = { text: string; id: number; chat?: string };

let close: (() => Promise<void>) | undefined;

type SetupInputs = {
  messages: (code: string) => Sent[];
  accept?: boolean;
  skipAfter?: number;
  previousToken?: string;
  failures?: number;
  failure?: { status: number; body: string };
  direct?: Record<string, object>;
  groups?: Record<string, object>;
  groupPolicy?: "allowlist";
  groupAllowFrom?: string[];
  accounts?: Record<string, object>;
  timeouts?: OpenClawConfig["timeouts"];
};

async function runSetup(params: SetupInputs) {
  let code = "";
  let polls = 0;
  const requests: { offset?: number; timeout: number }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(body));
      const result =
        ++polls > (params.failures ?? 0)
          ? params.messages(code).map(({ text, id, chat = "private" }, index) => ({
              update_id: 10 + index,
              message: { text, chat: { type: chat }, from: { id, first_name: "Sam\u001b" } },
            }))
          : [];
      const failed = polls <= (params.failures ?? 0);
      response.statusCode = failed ? (params.failure?.status ?? 502) : 200;
      response.setHeader("content-type", "application/json");
      response.end(
        failed ? (params.failure?.body ?? "busy") : JSON.stringify({ ok: true, result }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
  const apiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const wizard = await configureOwnerWizard(
    params,
    apiRoot,
    (value) => {
      code = value;
    },
    () => params.skipAfter !== undefined && polls >= params.skipAfter,
  );
  return { ...wizard, offsets: requests.map((request) => request.offset), requests };
}

async function configureOwnerWizard(
  params: Omit<SetupInputs, "messages">,
  apiRoot: string,
  setCode: (code: string) => void,
  skipPoll: () => boolean,
) {
  vi.mocked(probeRuntime.probeTelegram).mockResolvedValue({
    ok: true,
    elapsedMs: 1,
    bot: { username: "my_bot" },
  });
  const { prompter } = createQueuedWizardPrompter({ textValues: ["new-token"] });
  const questions: string[] = [];
  const { cfg } = await runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
    cfg: {
      timeouts: params.timeouts,
      channels: {
        telegram: {
          apiRoot,
          direct: params.direct,
          groups: params.groups,
          groupPolicy: params.groupPolicy,
          groupAllowFrom: params.groupAllowFrom,
          accounts: params.accounts,
          ...(params.previousToken ? { botToken: params.previousToken } : {}),
        },
      },
    } as OpenClawConfig,
    prompter: {
      ...prompter,
      openUrl: async (url: string) => {
        setCode(new URL(url).searchParams.get("start") ?? "");
      },
      select: (async ({ message, initialValue }) => {
        if (!message.startsWith("Open @my_bot")) {
          return initialValue;
        }
        return skipPoll() ? "skip" : "tapped";
      }) as typeof prompter.select,
      confirm: async ({ message }: { message: string }) => {
        questions.push(message);
        return message.startsWith("That was") ? (params.accept ?? true) : true;
      },
    },
    options: { secretInputMode: "plaintext" as const },
    accountOverrides: { telegram: "default" },
  });
  return {
    telegram: cfg.channels?.telegram,
    questions,
    prompter,
  };
}

describe("connecting your own Telegram account during setup", () => {
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.mocked(probeRuntime.probeTelegram).mockReset();
  });

  it("allows only the account that sent the one-time code privately", async () => {
    const { telegram, questions, offsets, prompter } = await runSetup({
      messages: (code) => [
        { text: "/start", id: 1 },
        { text: "/start wrong", id: 2 },
        { text: `/start ${code}`, id: 3, chat: "group" },
        { text: `/start ${code}`, id: 42 },
        { text: `/start ${code}`, id: 5 },
      ],
    });
    expect(telegram).toMatchObject({ dmPolicy: "allowlist", allowFrom: ["42"] });
    expect(questions).toContain(
      "That was Sam (42). Is this your own account? Only it will be able to DM @my_bot. It can also use the bot in groups, and open and control OpenClaw from Telegram if your Gateway has a public HTTPS address.",
    );
    expect(offsets).toEqual([undefined]);
    expect(prompter.note).not.toHaveBeenCalledWith(expect.anything(), "Telegram DM access warning");
  });

  it.each(["before setup", "during the poll"] as const)(
    "stops linking without offering a retry when cancelled %s",
    async (phase) => {
      const caller = new AbortController();
      const reason = new Error("Setup cancelled");
      const wizard = createQueuedWizardPrompter({
        selectValues: ["tapped", "skip"],
        confirmValues: [true],
      });
      const request = vi.fn(async () => {
        caller.abort(reason);
        throw reason;
      });
      const fetcher = withFetchPreconnect(request);
      const transport = vi.spyOn(probeRuntime, "resolveProbeTransport").mockReturnValue({
        fetch: fetcher,
        sourceFetch: fetcher,
        close: async () => {},
      });
      try {
        const started = phase === "during the poll";
        if (!started) {
          caller.abort(reason);
        }
        await expect(
          linkTelegramOwner({
            token: "test-bot",
            botUsername: "my_bot",
            connection: { abortSignal: caller.signal },
            prompter: { ...wizard.prompter, openUrl: vi.fn() },
          }),
        ).rejects.toBe(reason);
        expect(request).toHaveBeenCalledTimes(started ? 1 : 0);
        expect(wizard.select).toHaveBeenCalledTimes(started ? 1 : 0);
        expect(wizard.confirm).toHaveBeenCalledTimes(started ? 1 : 0);
        expect(wizard.note).not.toHaveBeenCalled();
      } finally {
        transport.mockRestore();
      }
    },
  );

  it("changes no access when the person says it was not them", async () => {
    const { telegram } = await runSetup({
      messages: (code) => [{ text: `/start ${code}`, id: 42 }],
      accept: false,
    });
    expect(telegram?.allowFrom).toBeUndefined();
    expect(telegram?.dmPolicy).not.toBe("allowlist");
  });

  it("checks again after a temporary Telegram failure", async () => {
    const { telegram } = await runSetup({
      messages: (code) => [{ text: `/start ${code}`, id: 42 }],
      failures: 1,
    });
    expect(telegram).toMatchObject({ dmPolicy: "allowlist", allowFrom: ["42"] });
  });

  it("shows Telegram's reason when it refuses the check", async () => {
    const { telegram, prompter } = await runSetup({
      messages: () => [],
      failures: 1,
      failure: {
        status: 409,
        body: JSON.stringify({
          ok: false,
          error_code: 409,
          description: "Conflict: can't use getUpdates method while webhook is active",
        }),
      },
      skipAfter: 1,
    });
    expect(telegram?.allowFrom).toBeUndefined();
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("while webhook is active"),
      "Connect your Telegram account",
    );
    expect(prompter.note).not.toHaveBeenCalledWith(
      expect.stringContaining("hasn't received your Start message"),
      expect.anything(),
    );
  });

  it("leaves another bot's access alone", async () => {
    const alerts = { botToken: "alerts-token" };
    const { telegram } = await runSetup({
      messages: (code) => [{ text: `/start ${code}`, id: 42 }],
      accounts: { alerts },
    });
    expect(telegram?.accounts?.default).toMatchObject({ dmPolicy: "allowlist", allowFrom: ["42"] });
    expect(telegram?.accounts?.alerts).toEqual(alerts);
    expect(telegram?.allowFrom).toBeUndefined();
    expect(telegram?.dmPolicy).not.toBe("allowlist");
  });

  it("does not offer a bot that another account already uses", async () => {
    const { offsets, questions } = await runSetup({
      messages: () => [],
      accounts: { alerts: { botToken: "new-token" } },
    });
    expect(offsets).toEqual([]);
    expect(questions.some((message) => message.startsWith("Connect your own"))).toBe(false);
  });

  it("points to pairing when waiting messages hide the Start message", async () => {
    const { telegram, prompter } = await runSetup({
      messages: () => Array.from({ length: 100 }, () => ({ text: "hello", id: 7 })),
      skipAfter: 1,
    });
    expect(telegram?.allowFrom).toBeUndefined();
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("Too many messages are already waiting"),
      "Connect your Telegram account",
    );
  });

  it.each<{ name: string; timeouts?: OpenClawConfig["timeouts"]; pollSeconds: number }>([
    { name: "default", pollSeconds: 5 },
    {
      name: "short request",
      timeouts: { "plugin.telegram.owner-link-request": 4_000 },
      pollSeconds: 0,
    },
    {
      name: "request-limited long poll",
      timeouts: {
        "plugin.telegram.owner-link-request": 12_500,
        "plugin.telegram.owner-link-long-poll": 15_000,
      },
      pollSeconds: 7,
    },
    {
      name: "longer owner-link poll independent of ingress",
      timeouts: {
        "plugin.telegram.owner-link-request": 40_000,
        "plugin.telegram.owner-link-long-poll": 27_000,
        "plugin.telegram.get-updates-request": 1_000,
        "plugin.telegram.long-poll": 1_000,
      },
      pollSeconds: 27,
    },
  ])(
    "keeps pairing and leaves unrelated messages queued after a $name poll",
    async ({ timeouts, pollSeconds }) => {
      const { telegram, requests, prompter } = await runSetup({
        messages: () => [{ text: "hello", id: 7 }],
        skipAfter: 1,
        timeouts,
      });
      expect(telegram?.allowFrom).toBeUndefined();
      expect(requests).toEqual([{ timeout: pollSeconds, limit: 100 }]);
      expect(prompter.note).toHaveBeenCalledWith(
        expect.stringContaining("hasn't received your Start message"),
        "Connect your Telegram account",
      );
    },
  );

  it.each([
    ["default", undefined, 19_000, 19_999, true, false],
    ["fresh default body window", undefined, 19_000, 20_001, true, false],
    ["explicit twenty seconds", 20_000, 19_000, 20_001, false, false],
    ["default expired headers", undefined, 20_000, 20_000, false, true],
    ["default expired body", undefined, 19_000, 39_000, false, true],
    ["short", 4_000, 3_500, 4_500, false, false],
    ["longer", 40_000, 29_000, 30_000, true, false],
    ["longer expired", 40_000, 39_000, 40_001, false, false],
    ["at expiry", 4_000, 3_500, 4_000, false, true],
    ["past expiry", 4_000, 3_500, 4_001, false, true],
    ["expired headers", 4_000, 4_000, 4_000, false, true],
  ] as const)(
    "only confirms an on-time owner-link reply: %s",
    async (_name, budget, headersAt, bodyAt, allowed, lateTimer) => {
      vi.useFakeTimers();
      const started = Promise.withResolvers<void>();
      const headers = Promise.withResolvers<Response>();
      let signal: AbortSignal | null | undefined;
      const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        started.resolve();
        return headers.promise;
      });
      const fetcher = withFetchPreconnect(request);
      vi.spyOn(probeRuntime, "resolveProbeTransport").mockReturnValue({
        fetch: fetcher,
        sourceFetch: fetcher,
        close: async () => {},
      });
      try {
        let code = "";
        const wizard = configureOwnerWizard(
          {
            timeouts:
              budget === undefined ? undefined : { "plugin.telegram.owner-link-request": budget },
          },
          "https://telegram.example.test",
          (value) => {
            code = value;
          },
          () => request.mock.calls.length > 0,
        );
        await started.promise;
        const now = performance.now();
        const setTime = async (elapsed: number) => {
          if (lateTimer) {
            vi.spyOn(performance, "now").mockReturnValue(now + elapsed);
          } else {
            await vi.advanceTimersByTimeAsync(now + elapsed - performance.now());
          }
        };
        await setTime(headersAt);
        const cancel = vi.fn();
        let writer!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            writer = controller;
          },
          cancel,
        });
        const getReader = vi.spyOn(stream, "getReader");
        const response = new Response(stream);
        headers.resolve(response);
        await vi.advanceTimersByTimeAsync(0);
        if (!allowed && !lateTimer) {
          const cutoff = budget ?? 20_000;
          await setTime(cutoff - 1);
          expect(signal?.aborted).toBe(false);
          await setTime(cutoff);
          expect(signal?.aborted).toBe(true);
          expect(cancel).toHaveBeenCalledOnce();
        }
        await setTime(bodyAt);
        if (cancel.mock.calls.length === 0) {
          writer.enqueue(
            Buffer.from(
              JSON.stringify({
                ok: true,
                result: [
                  {
                    message: {
                      text: `/start ${code}`,
                      chat: { type: "private" },
                      from: { id: 42 },
                    },
                  },
                ],
              }),
            ),
          );
          writer.close();
        }
        const { telegram, questions, prompter } = await wizard;
        expect(telegram?.allowFrom).toEqual(allowed ? ["42"] : undefined);
        expect(questions.some((message) => message.startsWith("That was"))).toBe(allowed);
        if (!allowed) {
          expect(prompter.note).toHaveBeenCalledWith(
            expect.stringContaining("No valid reply"),
            "Connect your Telegram account",
          );
          expect(signal?.aborted).toBe(true);
        }
        if (headersAt === bodyAt) {
          expect(cancel).toHaveBeenCalledOnce();
          expect(getReader).not.toHaveBeenCalled();
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    },
  );

  it.each<{ name: string } & Omit<Parameters<typeof runSetup>[0], "messages">>([
    { name: "an account that was already set up", previousToken: "old-token" },
    { name: "an account with its own direct chat rules", direct: { "43": {} } },
    { name: "an account with its own group rules", groups: { "-1001": {} } },
    { name: "an account with a rule for every group", groups: { "*": { requireMention: false } } },
    { name: "an account with its own group policy", groupPolicy: "allowlist" },
    { name: "an account with its own group senders", groupAllowFrom: ["43"] },
  ])("does not offer exclusive access on $name", async ({ name: _name, ...account }) => {
    const { offsets, questions } = await runSetup({ messages: () => [], ...account });
    expect(offsets).toEqual([]);
    expect(questions.some((message) => message.startsWith("Connect your own"))).toBe(false);
  });

  it("does not offer exclusive access when people are already paired", async () => {
    vi.mocked(readChannelAllowFromStore).mockResolvedValueOnce(["43"]);
    const { offsets } = await runSetup({ messages: () => [] });
    expect(offsets).toEqual([]);
  });

  it("finishes setup without the offer when paired people cannot be read", async () => {
    vi.mocked(readChannelAllowFromStore).mockRejectedValueOnce(new Error("database unreadable"));
    const { telegram, offsets, prompter } = await runSetup({ messages: () => [] });
    expect(telegram?.botToken).toBe("new-token");
    expect(telegram?.allowFrom).toBeUndefined();
    expect(telegram?.dmPolicy).not.toBe("allowlist");
    expect(offsets).toEqual([]);
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("database unreadable"),
      "Connect your Telegram account",
    );
  });
});
