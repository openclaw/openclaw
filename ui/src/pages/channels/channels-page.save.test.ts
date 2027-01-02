import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import type { JsonSchema } from "../../components/config-form.shared.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { normalizeApplicationContext } from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { editChannelField } from "./channel-config-draft.ts";
import {
  channelSnapshot,
  createContext,
  createGateway,
  profileButton,
  sources,
} from "./channels-page.test-support.ts";
import { ChannelsPage } from "./channels-page.tsx";
import { pairingAccount, pairingSnapshot } from "./pairing.test-support.ts";

const unmounts: Array<() => void> = [];

function mountPage(context: ApplicationContext): HTMLElement {
  const mounted = mountSolid(() => createComponent(ChannelsPage, {}), {
    wrapper: (props) =>
      createComponent(ApplicationProvider, {
        value: context,
        get children() {
          return props.children;
        },
      }),
  });
  unmounts.push(mounted.unmount);
  flush();
  return mounted.container;
}

async function settle() {
  flush();
  await Promise.resolve();
  flush();
}

const findButton = (root: ParentNode, selector: string) =>
  root.querySelector<HTMLButtonElement>(selector)!;
const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent;
const objectSchema = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties,
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }
  for (const source of sources.splice(0)) {
    source.runtimeConfig.dispose();
    source.channels.dispose();
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("ChannelsPage save against a file changed elsewhere", () => {
  const telegram = (values: Record<string, unknown>) => ({ channels: { telegram: values } });
  const before = telegram({
    allowFrom: ["111", "222"],
    dmPolicy: "allowlist",
    groups: { "-1001": { requireMention: true } },
  });
  const configSnapshot = (config: Record<string, unknown>, hash: string) => ({
    config,
    sourceConfig: config,
    hash,
    raw: JSON.stringify(config),
    valid: true,
    issues: [],
  });
  const schema = objectSchema({
    channels: objectSchema({
      telegram: objectSchema({
        dmPolicy: {
          type: "string",
          title: "DM policy",
          enum: ["pairing", "allowlist", "open", "disabled"],
        },
        allowFrom: { type: "array", title: "Allow from", items: { type: "string" } },
        groups: {
          type: "object",
          title: "Groups",
          additionalProperties: objectSchema({ requireMention: { type: "boolean" } }),
        },
        textChunkLimit: { type: "number", title: "Text chunk limit" },
      }),
    }),
  });

  async function openTelegram(options: { patch?: () => unknown } = {}) {
    let file = configSnapshot(before, "h0");
    const gateway = createGateway(undefined, {
      "config.get": () => structuredClone(file),
      "config.patch": options.patch ?? (() => ({ ok: true, config: file.config, hash: "h2" })),
    });
    gateway.emit({
      hello: {
        auth: { role: "operator", scopes: ["operator.admin", "operator.read"] },
        features: { methods: ["config.get", "config.patch", "config.schema"] },
      } as unknown as ApplicationGatewaySnapshot["hello"],
    });
    const source = createContext(gateway);
    source.channels.state.channelsSnapshot = channelSnapshot({
      channelOrder: ["telegram"],
      channelLabels: { telegram: "Telegram" },
      channels: { telegram: { configured: true, running: true, connected: true } },
    });
    source.channels.state.pairingSnapshot = pairingSnapshot({
      accounts: [],
      requests: [],
      commandOwnerConfigured: true,
    });
    Object.assign(source.runtimeConfig.state, {
      configSchema: schema,
      configUiHints: Object.fromEntries(
        ["dmPolicy", "allowFrom", "groups", "textChunkLimit"].map((key) => [
          `channels.telegram.${key}`,
          { advanced: false },
        ]),
      ),
    });
    await source.runtimeConfig.refresh();
    const request = vi.spyOn(gateway.snapshot.client!, "request");
    const page = mountPage(source.context);
    await settle();
    findButton(page, ".channels-item").click();
    await settle();
    return {
      gateway,
      source,
      page,
      request,
      patches: () => request.mock.calls.filter(([method]) => method === "config.patch"),
      changeElsewhere: async (config: Record<string, unknown>, hash: string) => {
        file = configSnapshot(config, hash);
        await source.runtimeConfig.refresh();
        await settle();
      },
      setFile: async (config: Record<string, unknown>, hash: string) => {
        file = configSnapshot(config, hash);
      },
    };
  }

  async function choose(page: HTMLElement, group: string, label: string) {
    const select = page.querySelector<HTMLSelectElement>(`select[aria-label="${group}"]`);
    expect(select, `Missing ${group} select`).not.toBeNull();
    const option = Array.from(select!.options).find((entry) => entry.label === label);
    expect(option, `Missing ${group} option ${label}`).toBeDefined();
    select!.value = option!.value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
  }

  function edit(
    source: Awaited<ReturnType<typeof openTelegram>>["source"],
    key: string,
    value: unknown,
  ) {
    const path = ["channels", "telegram", key];
    editChannelField(source.channels, source.runtimeConfig.state, "telegram", { path, value });
  }

  const alertText = (page: HTMLElement) => {
    const notice = page.querySelector(".channels-detail__feedback .settings-save-indicator");
    return notice?.querySelector("span")?.textContent ?? null;
  };

  it("writes nothing over fields changed elsewhere, then lets the newer values win", async () => {
    const { page, source, patches, changeElsewhere } = await openTelegram();
    source.runtimeConfig.state.lastError = "Another page failed";
    await choose(page, "DM policy", "Pairing");
    edit(source, "allowFrom", ["111"]);
    edit(source, "groups", {
      "-1001": { requireMention: true },
      "-1002": { requireMention: true },
    });
    await settle();
    expect(alertText(page)).toBeNull();

    await changeElsewhere(
      telegram({
        allowFrom: ["111", "222", "333"],
        dmPolicy: "disabled",
        groups: { "-1001": { requireMention: true }, "-1003": { requireMention: true } },
      }),
      "h1",
    );
    findButton(page, ".channels-detail .btn.primary").click();
    await waitForSolid(() =>
      expect(alertText(page)).toBe("Settings changed elsewhere: DM policy, Allow from, Groups"),
    );
    expect(patches()).toHaveLength(0);
    expect(source.channels.state.configEdits.telegram).toHaveLength(3);
    expect(text(page, ".channels-detail__footer .channels-detail__status")).toBe("Unsaved changes");

    profileButton(page, "Reload").click();
    await waitForSolid(() => expect(source.channels.state.configEdits.telegram).toBeUndefined());
    expect(patches()).toHaveLength(0);
    expect(alertText(page)).toBeNull();
  });

  it("writes the edits over the newer values only on Overwrite", async () => {
    const { page, source, patches, changeElsewhere } = await openTelegram();
    await choose(page, "DM policy", "Pairing");
    edit(source, "allowFrom", ["111"]);
    await changeElsewhere(
      telegram({ ...before.channels.telegram, allowFrom: ["111", "222", "333"] }),
      "h1",
    );
    findButton(page, ".channels-detail .btn.primary").click();
    await waitForSolid(() =>
      expect(alertText(page)).toBe("Settings changed elsewhere: Allow from"),
    );
    expect(patches()).toHaveLength(0);

    profileButton(page, "Overwrite").click();
    await waitForSolid(() => expect(patches()).toHaveLength(1));
    const params = patches()[0]![1] as { raw: string; baseHash: string; replacePaths?: string[] };
    expect(params.baseHash).toBe("h1");
    expect(params.replacePaths).toEqual(["channels.telegram.allowFrom"]);
    expect(JSON.parse(params.raw)).toEqual({
      channels: { telegram: { dmPolicy: "pairing", allowFrom: ["111"] } },
    });
    await waitForSolid(() =>
      expect(text(page, ".channels-detail__footer .channels-detail__status")).toBe("Saved"),
    );
  });

  it("still saves next to a change elsewhere that the edits don't touch", async () => {
    const { page, source, patches, changeElsewhere } = await openTelegram();
    await choose(page, "DM policy", "Pairing");
    const elsewhere = telegram({
      allowFrom: ["111", "222", "333"],
      dmPolicy: "allowlist",
      textChunkLimit: 2000,
      groups: { "-1001": { requireMention: true }, "-1003": { requireMention: true } },
    });
    const path = ["channels", "telegram", "groups", "-1001", "requireMention"];
    editChannelField(source.channels, source.runtimeConfig.state, "telegram", {
      path,
      value: false,
    });
    await changeElsewhere(elsewhere, "h1");
    findButton(page, ".channels-detail .btn.primary").click();
    await waitForSolid(() => expect(patches()).toHaveLength(1));
    const params = patches()[0]![1] as { raw: string; baseHash: string };
    expect(params.baseHash).toBe("h1");
    expect(JSON.parse(params.raw)).toEqual({
      channels: {
        telegram: { dmPolicy: "pairing", groups: { "-1001": { requireMention: false } } },
      },
    });
    await waitForSolid(() =>
      expect(text(page, ".channels-detail__footer .channels-detail__status")).toBe("Saved"),
    );
    expect(alertText(page)).toBeNull();
  });

  it.each([
    ["landed", "Saved", null],
    ["not landed", "Unsaved changes", "Couldn’t save your changes. Save again."],
  ] as const)(
    "reports a Save cut short by a dropped connection once a re-read shows it %s",
    async (outcome, status, alert) => {
      const held = createDeferred<never>();
      const { page, gateway, patches, setFile } = await openTelegram({
        patch: () => held.promise,
      });
      await choose(page, "DM policy", "Pairing");
      findButton(page, ".channels-detail .btn.primary").click();
      await waitForSolid(() => expect(patches()).toHaveLength(1));

      gateway.emit({ phase: "reconnecting" });
      held.reject(new Error("gateway closed"));
      await waitForSolid(() =>
        expect(alertText(page)).toBe("Disconnected while saving. Reconnect to check your changes."),
      );

      if (outcome === "landed") {
        await setFile(telegram({ ...before.channels.telegram, dmPolicy: "pairing" }), "h1");
      }
      gateway.emit({ phase: "connected" });
      await waitForSolid(() => {
        expect(text(page, ".channels-detail__footer .channels-detail__status")).toBe(status);
        expect(alertText(page)).toBe(alert);
      });
      expect(patches()).toHaveLength(1);
    },
  );

  async function loseSave() {
    const held = createDeferred<never>();
    const opened = await openTelegram({ patch: () => held.promise });
    const patch = vi.spyOn(opened.source.runtimeConfig, "patchFromSnapshot");
    await choose(opened.page, "DM policy", "Pairing");
    findButton(opened.page, ".channels-detail .btn.primary").click();
    await waitForSolid(() => expect(opened.patches()).toHaveLength(1));
    opened.gateway.emit({ phase: "reconnecting" });
    held.reject(new Error("gateway closed"));
    await settle();
    return { ...opened, saved: () => patch.mock.results[0]!.value };
  }

  it("claims nothing about a lost Save while offline and confirms it after reconnecting", async () => {
    const { page, gateway, setFile, saved } = await loseSave();
    await setFile(telegram({ ...before.channels.telegram, dmPolicy: "pairing" }), "h1");
    gateway.emit({ phase: "offline" });
    await expect(saved()).resolves.toBe(false);
    await settle();
    expect(alertText(page)).toBe("Disconnected while saving. Reconnect to check your changes.");
    gateway.emit({ phase: "connected" });
    await waitForSolid(() =>
      expect(text(page, ".channels-detail__footer .channels-detail__status")).toBe("Saved"),
    );
    expect(alertText(page)).toBeNull();
  });

  it("says a lost Save wasn't saved after one valid read", async () => {
    const { page, gateway, request } = await loseSave();
    request.mockClear();
    const refresh = vi.spyOn(sources.at(-1)!.runtimeConfig, "refresh");
    gateway.emit({ phase: "connected" });
    await waitForSolid(() =>
      expect(alertText(page)).toBe("Couldn’t save your changes. Save again."),
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it("shows nothing about a lost Save whose edits were discarded meanwhile", async () => {
    const { page, gateway, source } = await loseSave();
    source.channels.discardConfigEdits("telegram");
    await settle();
    gateway.emit({ phase: "connected" });
    await waitForSolid(() => expect(source.runtimeConfig.state.configSnapshot?.hash).toBe("h0"));
    await waitForSolid(() => expect(alertText(page)).toBeNull());
  });
});

describe("ChannelsPage channel links", () => {
  it("refreshes late requests when Channels opens before Inbox", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const pairing = vi
        .fn()
        .mockReturnValueOnce(pairingSnapshot({ requests: [] }))
        .mockReturnValue(pairingSnapshot());
      const gateway = createGateway(["operator.admin"], { "channels.pairing.list": pairing });
      gateway.emit({ hello: gatewayHelloForMethods(["reef.friends.list"]) });
      const { context } = createContext(gateway);
      const page = mountPage(normalizeApplicationContext(context));
      await settle();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitForSolid(() =>
        expect(page.querySelector(".channels-pairing-request")).toBeTruthy(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  async function openReview(message?: string, status = "pending") {
    const gateway = createGateway(["operator.admin"], {
      "channels.pairing.list": () => Promise.reject(new Error("Pairing unavailable")),
      "reef.reviews.list": () => [{ id: "hold", direction: "outbound", peer: "mira" }],
      "reef.reviews.get": () => ({ status, text: message }),
      "reef.reviews.decide": vi
        .fn()
        .mockRejectedValueOnce(new Error("request timed out"))
        .mockResolvedValueOnce({ decided: false, error: "Not sent. Try again." })
        .mockResolvedValueOnce({ decided: true, error: "Send unconfirmed. Check with Mira." }),
      "reef.friends.list": () => [],
    });
    gateway.emit({ hello: gatewayHelloForMethods(["reef.friends.list", "reef.reviews.list"]) });
    const { context, router } = createContext(gateway);
    await router.navigateLocation(
      { pathname: "/channels", search: "", hash: "#channelsPage.reefReviews.hold" },
      context,
    );
    const page = mountPage(context);
    await waitForSolid(() =>
      expect(page.textContent).toContain(
        status === "pending" ? (message ?? "no longer available to send") : "already reviewed",
      ),
    );
    return page.querySelector<HTMLElement>('[id="channelsPage.reefReviews.hold"]')!;
  }

  it("keeps a failed approval beside the held message until retry", async () => {
    const card = await openReview("Meet at noon");
    const error = () => text(card, '.settings-row__desc [role="alert"]');
    profileButton(card, "Approve").click();
    await waitForSolid(() => expect(error()).toContain("Couldn’t confirm"));
    profileButton(card, "Approve").click();
    await waitForSolid(() => expect(error()).toContain("Not sent"));
    profileButton(card, "Approve").click();
    await waitForSolid(() => expect(card.parentElement).toBeNull());
    expect(document.body.textContent).toContain("Send unconfirmed. Check with Mira.");
  });

  it("offers denial instead of endless retries when the held message is gone", async () => {
    const card = await openReview();
    expect(profileButton(card, "Approve").disabled).toBe(true);
    expect(profileButton(card, "Deny").disabled).toBe(false);
  });

  it("does not offer Deny for a message approved elsewhere before opening", async () => {
    const card = await openReview(undefined, "approved");
    expect(card.querySelector("button")).toBeNull();
  });

  it("keeps the next invite when the previous approval finishes", async () => {
    const pending = createDeferred<{ peer: string }>();
    const gateway = createGateway(["operator.admin"], {
      "channels.pairing.list": () =>
        pairingSnapshot({ accounts: [{ ...pairingAccount, channel: "reef" }], requests: [] }),
      "reef.friends.list": () => [],
      "reef.invite.accept": () => pending.promise,
    });
    gateway.emit({ hello: gatewayHelloForMethods(["reef.friends.list"]) });
    const { context, router } = createContext(gateway);
    const open = (peer: string) =>
      router.navigateLocation(
        {
          pathname: "/channels",
          search: "",
          hash: `#${new URLSearchParams({ reefInvite: `https://reef.test/invite#from=${peer}` }).toString()}`,
        },
        context,
      );
    await open("mira");
    const page = mountPage(context);
    await waitForSolid(() => expect(page.textContent).toContain("Connect with @mira?"));
    profileButton(page, "Approve invite").click();
    await open("leo");
    await waitForSolid(() => expect(page.textContent).toContain("Connect with @leo?"));
    pending.resolve({ peer: "mira" });
    await waitForSolid(() => expect(profileButton(page, "Approve invite").disabled).toBe(false));
    expect(page.textContent).toContain("Connect with @leo?");
  });

  it("keeps a newer selection when a Reef chat finishes opening", async () => {
    const key = "agent:main:reef:direct:mira";
    const pending = createDeferred<string>();
    const create = vi.fn(() => pending.promise);
    const gateway = createGateway(["operator.admin", "operator.read"], {
      "channels.pairing.list": () =>
        pairingSnapshot({
          accounts: [{ ...pairingAccount, channel: "reef", channelLabel: "Reef" }],
          requests: [],
        }),
      "reef.friends.list": () => [{ peer: "mira", chat: { key, agentId: "main", shared: false } }],
    });
    const { context, router, channels } = createContext(gateway);
    Object.assign(context, {
      sessions: { state: {}, create },
      agents: { state: {} },
      agentSelection: { set: vi.fn() },
    });
    Object.assign(gateway, { setSessionKey: vi.fn() });
    await router.navigateLocation({ pathname: "/channels", search: "", hash: "" }, context);
    const page = mountPage(context);
    await waitForSolid(() => expect(channels.state.pairingSnapshot).toBeTruthy());
    expect(page.textContent).not.toContain("Create invite link");
    gateway.emit({
      hello: gatewayHelloForMethods(["reef.friends.list"], ["operator.admin", "operator.read"]),
    });
    await waitForSolid(() => expect(page.textContent).toContain("Open chat"));
    profileButton(page, "Open chat").click();
    expect(create).toHaveBeenCalledOnce();
    await router.navigateLocation({ pathname: "/dashboard", search: "", hash: "" }, context);
    pending.resolve(key);
    await settle();
    expect(gateway.setSessionKey).not.toHaveBeenCalledWith(key);
  });

  it("opens the detail a ?channel= link names, on arrival and while the page is open", async () => {
    const source = createContext(createGateway(["operator.admin", "operator.read"]));
    source.channels.state.channelsSnapshot = channelSnapshot({
      channelOrder: ["telegram", "discord"],
      channelLabels: { telegram: "Telegram", discord: "Discord" },
    });
    const { router } = source;
    await router.navigateLocation(
      { pathname: "/channels", search: "?channel=telegram", hash: "" },
      source.context,
    );
    const page = mountPage(source.context);
    await settle();
    expect(text(page, ".channels-detail .oc-dialog__title, .channels-detail h2")).toContain(
      "Telegram",
    );
    findButton(page, ".channels-detail .oc-dialog__close").click();
    await settle();
    expect(page.querySelector(".channels-detail")).toBeNull();
    await router.navigateLocation(
      { pathname: "/channels", search: "?channel=telegram", hash: "#channels.telegram.token" },
      source.context,
    );
    await settle();
    expect(text(page, ".channels-detail .oc-dialog__title, .channels-detail h2")).toContain(
      "Telegram",
    );
    await router.navigateLocation({ pathname: "/channels", search: "", hash: "" }, source.context);
    await settle();
    expect(page.querySelector(".channels-detail")).toBeNull();
  });
});
