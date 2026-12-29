import { createSignal, For, getOwner } from "solid-js";
import { mountSolid, type MountSolidOptions } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { settleChatMount } from "../test-helpers/chat-mount-frames.ts";
import { AgentRunFrame } from "./chat-agent-run-frame.tsx";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import {
  ActivityGroup,
  MessageGroup,
  type NativeMessageGroupOptions,
} from "./chat-message-group-view.tsx";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { ChatThread } from "./chat-thread-view.tsx";
import type { ChatTranscript } from "./chat-transcript-controller.ts";
import type { projectTranscriptChain } from "./chat-transcript-message-index.ts";

export function createGroupedMessageHarness(container: HTMLElement) {
  type Props = Parameters<typeof GroupedMessage>[0];
  let root: ReturnType<typeof mountSolid> | undefined;
  let update: (props: Props) => void;
  return {
    render(
      preparation: Props["preparation"],
      messageKey: string,
      options: Props["options"],
      onOpenSidebar?: Props["onOpenSidebar"],
    ) {
      const next = { preparation, messageKey, options, onOpenSidebar };
      if (root) {
        update(next);
      } else {
        root = mountSolid(
          () => {
            const [props, setProps] = createSignal<Props>(next, { ownedWrite: true });
            update = setProps;
            return <GroupedMessage {...props()} />;
          },
          { container },
        );
      }
      if (!getOwner()) {
        flush();
      }
    },
    unmount() {
      root?.unmount();
      root = undefined;
    },
  };
}

export function createActivityGroupHarness(container: HTMLElement) {
  type Props = Parameters<typeof ActivityGroup>[0];
  let root: ReturnType<typeof mountSolid> | undefined;
  let update: (props: Props) => void;
  return {
    render(
      groups: Props["groups"],
      options: Props["options"],
      presentation: Props["presentation"] = "standalone",
    ) {
      const next = { groups, options, presentation };
      if (root) {
        update(next);
      } else {
        root = mountSolid(
          () => {
            const [props, setProps] = createSignal<Props>(next, { ownedWrite: true });
            update = setProps;
            return <ActivityGroup {...props()} />;
          },
          { container },
        );
      }
      if (!getOwner()) {
        flush();
      }
    },
    unmount() {
      root?.unmount();
      root = undefined;
    },
  };
}

export function createMessageGroupHarness(
  container: HTMLElement,
  options: Omit<MountSolidOptions, "container"> = {},
) {
  type Props = Parameters<typeof MessageGroup>[0];
  let root: ReturnType<typeof mountSolid> | undefined;
  let update: (props: Props) => void;
  return {
    render(group: Props["group"], renderOptions: NativeMessageGroupOptions) {
      const next = { group, options: renderOptions };
      if (root) {
        update(next);
      } else {
        root = mountSolid(
          () => {
            const [props, setProps] = createSignal(next);
            update = setProps;
            return <MessageGroup group={props().group} options={props().options} />;
          },
          { ...options, container },
        );
      }
      if (!getOwner()) {
        flush();
      }
    },
    unmount() {
      root?.unmount();
      root = undefined;
    },
  };
}

export function mountTranscriptItems(
  container: HTMLElement,
  items: ReturnType<typeof projectTranscriptChain>["transcriptItems"],
  options: NativeMessageGroupOptions,
) {
  const frameOptions: Parameters<typeof AgentRunFrame>[0]["options"] = {
    streamOptions: {},
    renderGroupOptions: () => options,
    partDependencies: (part) => [part],
    isWorkExpanded: () => false,
    onToggleWork: () => {},
  };
  const root = mountSolid(
    () => (
      <For each={items}>
        {(item) =>
          item.kind === "agent-run-frame" ? (
            <AgentRunFrame frame={item} options={frameOptions} />
          ) : item.kind === "group" ? (
            <MessageGroup group={item} options={options} />
          ) : undefined
        }
      </For>
    ),
    { container },
  );
  flush();
  return root;
}

export function createChatThreadHarness(container: HTMLElement, transcript: ChatTranscript) {
  let root: ReturnType<typeof mountSolid> | undefined;
  let update: (props: ChatThreadProps) => void;
  return {
    render(props: ChatThreadProps) {
      transcript.start();
      const next = { ...props };
      if (root) {
        update(next);
      } else {
        root = settleChatMount(() =>
          mountSolid(
            () => {
              const [current, setCurrent] = createSignal(next);
              update = setCurrent;
              return <ChatThread props={current()} transcript={transcript} />;
            },
            { container },
          ),
        );
      }
      if (!getOwner()) {
        flush();
      }
      transcript.update();
    },
    unmount() {
      root?.unmount();
      root = undefined;
    },
  };
}
