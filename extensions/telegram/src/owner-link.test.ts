import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramSetupPlugin } from "./channel.setup.js";
import { probeTelegram } from "./probe.js";

vi.mock(import("./probe.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  probeTelegram: vi.fn(),
}));

type Sent = { text: string; id: number; chat?: string };

let close: (() => Promise<void>) | undefined;

async function runSetup(params: {
  messages: (code: string) => Sent[];
  accept?: boolean;
  previousToken?: string;
  conflict?: boolean;
}) {
  let code = "";
  let polls = 0;
  const offsets: unknown[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      offsets.push(JSON.parse(body).offset);
      const result =
        polls++ === 0
          ? params.messages(code).map(({ text, id, chat = "private" }, index) => ({
              update_id: 10 + index,
              message: { text, chat: { type: chat }, from: { id, first_name: "Sam\u001b" } },
            }))
          : [];
      response.statusCode = params.conflict ? 409 : 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(params.conflict ? { ok: false } : { ok: true, result }));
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
  vi.mocked(probeTelegram).mockResolvedValue({
    ok: true,
    elapsedMs: 1,
    bot: { username: "my_bot" },
  });
  const { prompter } = createQueuedWizardPrompter({ textValues: ["new-token"] });
  const questions: string[] = [];
  const { cfg } = await runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
    cfg: {
      channels: {
        telegram: { apiRoot, ...(params.previousToken ? { botToken: params.previousToken } : {}) },
      },
    } as OpenClawConfig,
    prompter: {
      ...prompter,
      openUrl: async (url: string) => {
        code = new URL(url).searchParams.get("start") ?? code;
      },
      confirm: async ({ message }: { message: string }) => {
        questions.push(message);
        return message.startsWith("That was") ? (params.accept ?? true) : true;
      },
    },
    options: { secretInputMode: "plaintext" as const },
  });
  return { telegram: cfg.channels?.telegram, questions, offsets, prompter };
}

describe("connecting your own Telegram account during setup", () => {
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.mocked(probeTelegram).mockReset();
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
    expect(questions).toContain("That was Sam (42). Allow only this account to message @my_bot?");
    expect(offsets).toEqual([undefined, 15]);
    expect(prompter.note).not.toHaveBeenCalledWith(expect.anything(), "Telegram DM access warning");
  });

  it("changes no access when the person says it was not them", async () => {
    const { telegram } = await runSetup({
      messages: (code) => [{ text: `/start ${code}`, id: 42 }],
      accept: false,
    });
    expect(telegram?.allowFrom).toBeUndefined();
    expect(telegram?.dmPolicy).not.toBe("allowlist");
  });

  it("falls back to pairing when Telegram refuses the connection", async () => {
    const { telegram, prompter } = await runSetup({ messages: () => [], conflict: true });
    expect(telegram?.allowFrom).toBeUndefined();
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("approve the pairing code"),
      "Connect your Telegram account",
    );
  });

  it("never listens on a bot that was already set up", async () => {
    const { offsets, questions } = await runSetup({
      messages: () => [],
      previousToken: "new-token",
    });
    expect(offsets).toEqual([]);
    expect(questions.some((message) => message.startsWith("Connect your own"))).toBe(false);
  });
});
