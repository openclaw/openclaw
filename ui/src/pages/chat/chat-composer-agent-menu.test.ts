/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewayAgentRow } from "../../api/types.ts";
import {
  createHumanMentionMenu,
  type HumanMentionMenuHost,
  type MentionAgentSource,
} from "./components/chat-composer-mention-menu-state.ts";

const agent = (id: string, extra: Partial<GatewayAgentRow> = {}) =>
  ({ id, ...extra }) as GatewayAgentRow;
const source = (extra: Partial<MentionAgentSource> = {}): MentionAgentSource => ({
  ownerKey: "gateway-1",
  selfAgentId: "main",
  agents: [
    agent("main"),
    agent("designer", { name: "Designer" }),
    agent("scyphazoan", { name: "Jelly" }),
    agent("ops", { status: "degraded" }),
    agent("system-helper", { kind: "system" }),
  ],
  ...extra,
});

let textarea: HTMLTextAreaElement | undefined;
afterEach(() => textarea?.remove());

function fixture(value: string, caret = value.length, mentions: HumanMentionMenuHostMentions = []) {
  textarea = document.createElement("textarea");
  textarea.value = value;
  document.body.append(textarea);
  textarea.setSelectionRange(caret, caret);
  const menu = createHumanMentionMenu();
  const commitDraft = vi.fn<HumanMentionMenuHost["commitDraft"]>();
  const host: HumanMentionMenuHost = {
    paneId: "pane",
    getDraft: () => textarea!.value,
    getMentions: () => mentions,
    getTextarea: () => textarea!,
    commitDraft,
  };
  // Typing an @ opens the menu ("trigger"); later edits refine it ("input").
  const type = (next: string, at = next.length) => {
    textarea!.value = next;
    textarea!.setSelectionRange(at, at);
    menu.update(textarea!, menu.open ? "input" : "trigger");
    flush();
  };
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    const handled = menu.handleKeydown(event, host);
    flush();
    return { handled, prevented: event.defaultPrevented };
  };
  return { menu, host, commitDraft, type, press };
}
type HumanMentionMenuHostMentions = ReturnType<HumanMentionMenuHost["getMentions"]>;

describe("agent suggestions in the @ menu", () => {
  it("opens without a people directory and lists ranked agents", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("ask @");
    expect(f.menu.open).toBe(true);
    expect(f.menu.hasPeople()).toBe(false);
    expect(f.menu.state.agents.map((row) => row.id)).toEqual(["designer", "scyphazoan"]);
    f.type("ask @jel");
    expect(f.menu.state.agents.map((row) => [row.id, row.name])).toEqual([["scyphazoan", "Jelly"]]);
  });

  it("closes when nothing matches and there is no people directory", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("ask @des");
    expect(f.menu.open).toBe(true);
    f.type("ask @zzz");
    expect(f.menu.open).toBe(false);
    expect(f.menu.state.agents).toEqual([]);
  });

  it("stays closed for slash commands, code and quote lines", () => {
    for (const draft of ["/say @des", "`@des", "```\n@des", "> @des"]) {
      const f = fixture("");
      f.menu.syncAgentSource(source());
      f.type(draft);
      expect(f.menu.open, draft).toBe(false);
    }
  });

  it("hides an agent a plugin owns at the start of the draft only", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source({ pluginIds: new Set(["designer"]) }));
    f.type("@");
    expect(f.menu.state.agents.map((row) => row.id)).toEqual(["scyphazoan"]);
    f.type("ask @");
    expect(f.menu.state.agents.map((row) => row.id)).toEqual(["designer", "scyphazoan"]);
  });

  it("keeps People closed over a leading @plugin reference", () => {
    const menu = createHumanMentionMenu();
    const client = new GatewayBrowserClient({ url: "ws://gateway.test" });
    vi.spyOn(client, "request").mockResolvedValue({ users: [], truncated: false });
    menu.syncDirectory({ client, ownerKey: "A", params: { sessionKey: "agent:main:chat" } });
    menu.syncAgentSource(source({ pluginIds: new Set(["workboard"]) }));
    const at = (value: string) => ({
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
    });
    menu.update(at("@work"), "trigger");
    flush();
    expect(menu.open).toBe(true);
    menu.update(at("@workboard"), "input");
    flush();
    expect(menu.open).toBe(false);
    menu.update(at("@Workboard"), "trigger");
    flush();
    expect(menu.open).toBe(false);
    menu.update(at("ask @workboard"), "trigger");
    flush();
    expect(menu.open).toBe(true);
    menu.dispose();
  });

  it("keeps People closed while typing a message after an installed @plugin", () => {
    const menu = createHumanMentionMenu();
    const client = new GatewayBrowserClient({ url: "ws://gateway.test" });
    vi.spyOn(client, "request").mockResolvedValue({ users: [], truncated: false });
    menu.syncDirectory({ client, ownerKey: "A", params: { sessionKey: "agent:main:chat" } });
    menu.syncAgentSource(source({ installedPluginIds: new Set(["workboard"]) }));
    const at = (value: string) => ({
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
    });
    menu.update(at("@"), "trigger");
    flush();
    expect(menu.open).toBe(true);
    const typed = "@workboard list my cards";
    for (let index = 2; index <= typed.length; index += 1) {
      menu.update(at(typed.slice(0, index)), "input");
      flush();
    }
    expect(menu.open).toBe(false);
    menu.update(at(typed), "trigger");
    flush();
    expect(menu.open).toBe(false);
    menu.update(at("@vivek myers"), "trigger");
    flush();
    expect(menu.open).toBe(true);
    menu.dispose();
  });

  it("offers no agent once the message already mentions four", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("@designer @designer @designer @designer and @");
    expect(f.menu.open).toBe(false);
  });

  it("retires its suggestions when the roster owner changes or disappears", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("ask @");
    expect(f.menu.open).toBe(true);
    f.menu.syncAgentSource(source({ ownerKey: "gateway-2" }));
    flush();
    expect(f.menu.open).toBe(false);
    f.type("ask @");
    f.menu.syncAgentSource(undefined);
    flush();
    expect(f.menu.open).toBe(false);
  });

  it("walks the agents with the arrows and inserts @id from Enter or Tab", () => {
    for (const key of ["Enter", "Tab"]) {
      const f = fixture("");
      f.menu.syncAgentSource(source());
      f.type("ask @");
      expect(f.menu.activeId("pane", f.host)).toBe("chat-pane-mention-agent-0");
      expect(f.menu.activeLabel(f.host)).toBe("Designer");
      expect(f.press("ArrowDown").handled).toBe(true);
      expect(f.menu.activeId("pane", f.host)).toBe("chat-pane-mention-agent-1");
      expect(f.menu.activeLabel(f.host)).toBe("Jelly");
      expect(f.press("ArrowDown").handled).toBe(true);
      expect(f.menu.activeId("pane", f.host)).toBe("chat-pane-mention-agent-0");
      expect(f.press(key).handled).toBe(true);
      expect(f.commitDraft).toHaveBeenCalledWith("ask @designer ", []);
      expect(f.menu.open).toBe(false);
    }
  });

  it("selects the hovered row and replaces only the typed query", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("ask @je and more", 7);
    f.menu.hoverAgent(0, f.host);
    flush();
    f.menu.selectAgent(f.menu.state.agents[0]!, f.host);
    flush();
    expect(f.commitDraft).toHaveBeenCalledWith("ask @scyphazoan  and more", []);
  });

  it("shifts later person selections past the inserted id", () => {
    const person = { profileId: "profile-ada", start: 14, end: 18 };
    const f = fixture("", 0, [person]);
    f.menu.syncAgentSource(source());
    f.type("@des and also @Ada", 4);
    f.menu.selectAgent(f.menu.state.agents[0]!, f.host);
    flush();
    const [text, mentions] = f.commitDraft.mock.calls[0]!;
    expect(text).toBe("@designer  and also @Ada");
    const [moved] = mentions ?? [];
    expect(text.slice(moved!.start, moved!.end)).toBe("@Ada");
  });

  it("Escape closes the menu", () => {
    const f = fixture("");
    f.menu.syncAgentSource(source());
    f.type("ask @");
    expect(f.press("Escape").handled).toBe(true);
    expect(f.menu.open).toBe(false);
  });
});
