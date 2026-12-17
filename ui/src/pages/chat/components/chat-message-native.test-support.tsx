import type { JSX } from "@solidjs/web";
import { createSignal, getOwner } from "solid-js";
import { mountSolid, type MountSolidOptions } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { settleChatMount } from "../test-helpers/chat-mount-frames.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import {
  ActivityGroup,
  MessageGroup,
  type NativeMessageGroupOptions,
} from "./chat-message-group-view.tsx";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { ChatThread } from "./chat-thread-view.tsx";
import type { ChatTranscript } from "./chat-transcript-controller.ts";

function createReactiveSolidHarness<Props>(config: {
  container: HTMLElement;
  mountOptions?: Omit<MountSolidOptions, "container">;
  ownedWrite?: boolean;
  wrapMount?: <T>(mount: () => T) => T;
  renderView: (props: { value: Props }) => JSX.Element;
}) {
  const View = config.renderView;
  let root: ReturnType<typeof mountSolid> | undefined;
  let update: (props: Props) => void;
  const mount = (initial: Props) =>
    mountSolid(
      () => {
        const [box, setBox] = createSignal(
          { value: initial },
          config.ownedWrite ? { ownedWrite: true } : undefined,
        );
        update = (next) => setBox({ value: next });
        return <View value={box().value} />;
      },
      { ...config.mountOptions, container: config.container },
    );
  return {
    render(next: Props) {
      if (root) {
        update(next);
      } else {
        root = config.wrapMount ? config.wrapMount(() => mount(next)) : mount(next);
      }
      if (!getOwner()) {
        flush();
      }
    },
    unmount: () => {
      root?.unmount();
      root = undefined;
    },
  };
}

export function createGroupedMessageHarness(container: HTMLElement) {
  type Props = Parameters<typeof GroupedMessage>[0];
  const harness = createReactiveSolidHarness<Props>({
    container,
    ownedWrite: true,
    renderView: (props) => <GroupedMessage {...props.value} />,
  });
  return {
    render(
      preparation: Props["preparation"],
      messageKey: string,
      options: Props["options"],
      onOpenSidebar?: Props["onOpenSidebar"],
    ) {
      harness.render({ preparation, messageKey, options, onOpenSidebar });
    },
    unmount: harness.unmount,
  };
}

export function createActivityGroupHarness(container: HTMLElement) {
  type Props = Parameters<typeof ActivityGroup>[0];
  const harness = createReactiveSolidHarness<Props>({
    container,
    ownedWrite: true,
    renderView: (props) => <ActivityGroup {...props.value} />,
  });
  return {
    render(
      groups: Props["groups"],
      options: Props["options"],
      presentation: Props["presentation"] = "standalone",
    ) {
      harness.render({ groups, options, presentation });
    },
    unmount: harness.unmount,
  };
}

export function createMessageGroupHarness(
  container: HTMLElement,
  options: Omit<MountSolidOptions, "container"> = {},
) {
  type Props = Parameters<typeof MessageGroup>[0];
  const harness = createReactiveSolidHarness<Props>({
    container,
    mountOptions: options,
    renderView: (props) => <MessageGroup group={props.value.group} options={props.value.options} />,
  });
  return {
    render(group: Props["group"], renderOptions: NativeMessageGroupOptions) {
      harness.render({ group, options: renderOptions });
    },
    unmount: harness.unmount,
  };
}

export function createChatThreadHarness(container: HTMLElement, transcript: ChatTranscript) {
  const harness = createReactiveSolidHarness<ChatThreadProps>({
    container,
    wrapMount: settleChatMount,
    renderView: (current) => <ChatThread props={current.value} transcript={transcript} />,
  });
  return {
    render(props: ChatThreadProps) {
      transcript.start();
      harness.render({ ...props });
      transcript.update();
    },
    unmount: harness.unmount,
  };
}
