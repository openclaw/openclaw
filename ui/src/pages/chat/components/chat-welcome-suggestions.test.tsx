/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerChatWelcomeEnglish } from "../../../i18n/locales/en-chat-welcome.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import type { WelcomeRecentSession } from "./chat-welcome.ts";
import { ChatWelcome } from "./chat-welcome.tsx";

type OperatorAuth = { role?: string; scopes?: readonly string[] } | null;
const starters = registerChatWelcomeEnglish.catalog.chat.welcome.suggestions;

function renderSuggestions(operatorAuth: OperatorAuth, onDraftChange = vi.fn(), onSend = vi.fn()) {
  const container = document.createElement("div");
  mountSolid(
    () => (
      <ChatWelcome
        assistantName="Val"
        assistantAvatar={null}
        operatorAuth={operatorAuth}
        onDraftChange={onDraftChange}
        onSend={onSend}
      />
    ),
    { container },
  );
  return [...container.querySelectorAll<HTMLButtonElement>(".agent-chat__suggestion")];
}

describe("chat welcome starter prompts", () => {
  afterEach(cleanupSolid);

  it.each([
    ["missing auth", null],
    ["write grant", { role: "operator", scopes: ["operator.write"] }],
    ["admin grant", { role: "operator", scopes: ["operator.admin"] }],
  ] as const)("keeps operator prompts for %s", (_name, operatorAuth) => {
    expect(renderSuggestions(operatorAuth).map((button) => button.textContent?.trim())).toEqual([
      starters.whatCanYouDo,
      starters.summarizeRecentSessions,
      starters.configureChannel,
      starters.checkSystemHealth,
    ]);
  });

  it("offers session-scoped guests prompts within their own sessions", () => {
    const onDraftChange = vi.fn();
    const onSend = vi.fn();
    const buttons = renderSuggestions(
      { role: "operator", scopes: ["operator.sessions.write"] },
      onDraftChange,
      onSend,
    );

    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      starters.whatCanYouDo,
      starters.exploreOpenClaw,
      starters.investigateInSandbox,
      starters.openDraftPullRequest,
    ]);
    buttons[3]?.click();
    expect(onDraftChange).toHaveBeenCalledWith(starters.openDraftPullRequest);
    expect(onSend).toHaveBeenCalledOnce();
  });
});

it("uses selected-agent starters only without recents and sends only a clicked starter", () => {
  const onDraftChange = vi.fn();
  const onSend = vi.fn();
  const [agentId, selectAgent] = createSignal("briefing");
  const [recents, setRecents] = createSignal<WelcomeRecentSession[]>([]);
  const agents = [
    {
      id: "briefing",
      description: "Follows your repositories.",
      recommendedPrompts: ["Set up a repository", "Show my tracked projects"],
    },
    {
      id: "research",
      description: "Researches questions.",
      recommendedPrompts: ["Explore a topic"],
    },
    { id: "plain" },
  ];
  const view = mountSolid(() => (
    <ChatWelcome
      currentAgentId={agentId()}
      {...agents.find((agent) => agent.id === agentId())}
      assistantName="Assistant"
      assistantAvatar={null}
      hint="Choose where to work."
      preparedRecents={recents()}
      onDraftChange={onDraftChange}
      onSend={onSend}
    />
  ));
  expect(view.container.textContent).toContain("Follows your repositories.");
  expect(view.container.textContent).toContain("Choose where to work.");
  expect(view.container.textContent).not.toContain("Recent work");
  const suggestions = () => [
    ...view.container.querySelectorAll<HTMLButtonElement>(".agent-chat__suggestion"),
  ];
  expect(suggestions().map((button) => button.textContent)).toEqual([
    "Set up a repository",
    "Show my tracked projects",
  ]);
  expect(onSend).not.toHaveBeenCalled();
  suggestions()[1]!.click();
  expect(onDraftChange).toHaveBeenCalledWith("Show my tracked projects");
  expect(onSend).toHaveBeenCalledOnce();
  setRecents([
    {
      key: "agent:briefing:dashboard:recent",
      sessionId: "recent-session",
      name: "Recent work",
      subtitle: undefined,
      unread: false,
      updatedAt: 0,
    },
  ]);
  flush();
  expect(view.container.textContent).toContain("Recent work");
  expect(suggestions()).toHaveLength(0);
  setRecents([]);
  flush();
  selectAgent("research");
  flush();
  expect(view.container.textContent).not.toContain("Follows your repositories.");
  expect(suggestions().map((button) => button.textContent)).toEqual(["Explore a topic"]);
  selectAgent("plain");
  flush();
  expect(view.container.textContent).not.toContain("Researches questions.");
  expect(suggestions()).toHaveLength(4);
});

it.each(["incognito", "model setup"])("preserves %s behavior with agent metadata", (variant) => {
  const view = mountSolid(() => (
    <ChatWelcome
      currentAgentId="briefing"
      description="Tracks repositories."
      recommendedPrompts={["Brief me"]}
      assistantName="Briefing"
      assistantAvatar={null}
      hideSecondaryContent={variant === "incognito"}
      modelSetupRequired={variant === "model setup"}
      preparedRecents={[
        {
          key: "recent",
          sessionId: "recent-session",
          name: "Private recent chat",
          subtitle: undefined,
          unread: false,
          updatedAt: 0,
        },
      ]}
      onDraftChange={() => {}}
      onSend={() => {}}
    />
  ));
  expect(view.container.textContent).not.toContain("Private recent chat");
  expect(view.container.querySelectorAll(".agent-chat__suggestion")).toHaveLength(0);
  expect(view.container.textContent?.includes("Tracks repositories.")).toBe(
    variant === "incognito",
  );
});
