/* @vitest-environment jsdom */

import type { BoardGetParams } from "@openclaw/gateway-protocol";
import { createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  ControlUiSurface,
  ControlUiViewContext,
} from "../../../../src/plugin-sdk/control-ui.js";
import { readRunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import { createChatSubmissions } from "../../app/chat-submissions.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { createInertViewHost } from "../../plugins/control-ui-view.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createSolidApplicationContextProvider,
  createApplicationGateway,
} from "../../test-helpers/solid-application-context.tsx";
import { resetComposerFixture } from "./chat-composer.test-support.ts";
import { createChatProps } from "./chat-view.test-helpers.ts";
import { ChatView } from "./chat-view.tsx";
import { createComposerQuestions } from "./components/chat-composer-questions.ts";
import { GroupedMessage } from "./components/chat-message-bubble-view.tsx";
import "../../plugins/control-ui-view.solid.tsx";
import "../../plugins/control-ui-contributions.solid.tsx";

afterEach(() => resetComposerFixture());

it("passes the pane's raw global owner to transcript and tool replacements", async () => {
  const lifetime = new AbortController();
  const host = createInertViewHost(lifetime.signal);
  const summary = "Refresh to recover this reply.";
  const [messages, setMessages] = createSignal<unknown[]>([]);
  const replacements = (["transcript", "tool-result"] as const).map((surface) => ({
    key: `identity/${surface}`,
    pluginId: "identity",
    signal: lifetime.signal,
    host,
    value: {
      id: surface,
      label: surface,
      surface,
      mount(
        container: HTMLElement,
        view: ControlUiViewContext<BoardGetParams & { messages?: unknown[] }>,
      ) {
        container.dataset.nativeOwner = surface;
        container.textContent = `${view.props.agentId}/${view.props.sessionKey}`;
        return {
          update(next: typeof view) {
            const receipt = next.props.messages
              ?.map((message) => readRunFailureNotice(message))
              .find(Boolean);
            if (receipt) {
              container.textContent = receipt.summary;
            }
          },
        };
      },
    },
  }));
  const reportError = vi.fn();
  const onRefresh = vi.fn();
  const context = {
    gateway: createApplicationGateway().gateway,
    chatSubmissions: createChatSubmissions(),
    agentSelection: { state: { selectedId: "main" }, subscribe: () => () => undefined },
    plugins: {
      registrations: () => [],
      selectedReplacement: (surface: ControlUiSurface) =>
        replacements.find((replacement) => replacement.value.surface === surface),
      subscribe: () => () => undefined,
      reportError,
    },
  } as unknown as ApplicationContext;
  const props = createChatProps({
    paneId: "native-owner",
    sessionKey: "global",
    currentAgentId: "writer",
    showToolCalls: false,
    assistantName: "OpenClaw",
    runError: { kind: "stop", runId: "fixture-run", summary },
    onRefresh,
  });
  const container = document.body.appendChild(createApplicationContextProvider(context));
  const view = mountSolid(
    () => {
      const questions = createComposerQuestions(props.paneId, () => props);
      return (
        <>
          <ChatView
            props={{
              ...props,
              get messages() {
                return messages();
              },
            }}
            questions={questions}
          />
          <GroupedMessage
            preparation={prepareChatMessageRender({
              role: "toolResult",
              toolCallId: "identity-result",
              toolName: "inspect",
              content: [{ type: "text", text: "Inspection complete" }],
            })}
            messageKey="identity-message"
            options={{
              isStreaming: false,
              showReasoning: false,
              sessionKey: props.sessionKey,
              agentId: props.currentAgentId,
            }}
          />
        </>
      );
    },
    { container, wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  onTestFinished(() => {
    view.unmount();
    lifetime.abort();
    container.remove();
  });

  const owners = () => [...view.container.querySelectorAll<HTMLElement>("[data-native-owner]")];
  await vi.waitFor(() => {
    expect(owners()).toHaveLength(2);
  });
  expect(
    Object.fromEntries(owners().map((el) => [el.dataset.nativeOwner, el.textContent])),
  ).toEqual({ transcript: "writer/global", "tool-result": "writer/global" });
  await vi.waitFor(() => {
    expect(view.getAllByText(summary, { exact: true })).toHaveLength(1);
  });
  (await view.findByRole("button", { name: "Refresh" })).click();
  expect(onRefresh).toHaveBeenCalledOnce();
  setMessages([{ role: "custom", openclawRunError: { runId: "fixture-run", summary } }]);
  await vi.waitFor(() => {
    expect(view.getAllByText(summary, { exact: true })).toHaveLength(1);
    expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();
  });
  expect(reportError).not.toHaveBeenCalled();
});
