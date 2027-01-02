import type { JSX } from "@solidjs/web";
import { createMemo } from "solid-js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { createMemberWelcomeSlot } from "../../components/openclaw-id/member-welcome-slot.tsx";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { projectSessionList } from "../../lib/reactive/domain-capabilities.ts";
import { i18nRevision } from "../../lib/reactive/i18n.ts";
import { createParkedProjection } from "../../lib/reactive/parked-projection.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";
import {
  parseAgentSessionKey,
  resolveUiSelectedGlobalAgentId,
} from "../../lib/sessions/session-key.ts";
import { prepareWelcomeRecentSessions } from "../chat/components/chat-welcome.ts";
import { ChatWelcome, type ChatWelcomeProps } from "../chat/components/chat-welcome.tsx";

type WelcomeSessions = Pick<SessionCapability, "listSnapshot" | "subscribeList" | "refreshList">;

export type DraftWelcomeOptions = Omit<ChatWelcomeProps, "composer"> & { sessionKey?: string };

export function DraftWelcome(props: {
  sessions: WelcomeSessions | undefined;
  options: DraftWelcomeOptions;
  composer?: JSX.Element;
  assistantNameControl?: JSX.Element;
  assistantAvatarControl?: JSX.Element;
}) {
  const source = createMemo(() => props.sessions);
  const application = useOptionalApplication();
  const gateway = application && projectGateway(application.gateway);
  const attention =
    application && projectOwner(application.sidebarAttention, (owner) => owner.entries);
  const memberWelcome = createMemberWelcomeSlot(() => application);
  const options = () => memberWelcome.options(props.options);
  const scope = createMemo(
    () => ({
      sessionKey: options().sessionKey,
      defaultAgentId: resolveUiSelectedGlobalAgentId(options().sessionHost ?? {}),
    }),
    {
      equals: (previous, next) =>
        previous.sessionKey === next.sessionKey && previous.defaultAgentId === next.defaultAgentId,
    },
  );
  const roster = createMemo(() => {
    const owner = source();
    return owner && projectSessionList({ sessions: owner, scope: {} });
  });
  const audience = createMemo(() => {
    const snapshot = gateway?.read().snapshot;
    if (!application || !snapshot) {
      return "everyone";
    }
    if (!snapshot.hello) {
      return (roster()?.read().result?.owners?.length ?? 0) > 1 ? "resolving" : "everyone";
    }
    if (snapshot.hello.policy?.hasMultipleSessionSharingIdentities !== true) {
      return "everyone";
    }
    if (gatewayPresentationScope(application.gateway).displayUser) {
      return "viewer";
    }
    return snapshot.selfUser === null ? "everyone" : "resolving";
  });
  const agentId = createMemo(
    () => parseAgentSessionKey(scope().sessionKey)?.agentId ?? scope().defaultAgentId,
  );
  const personal = createMemo(() => {
    const owner = source();
    if (!owner || audience() !== "viewer") {
      return undefined;
    }
    return projectSessionList({
      sessions: {
        listSnapshot: owner.listSnapshot,
        subscribeList: (query, notify) => {
          const stop = owner.subscribeList(query, notify);
          void owner.refreshList(query);
          return stop;
        },
      },
      scope: {
        agentId: agentId(),
        involvingMe: true,
        excludeCron: true,
        excludeSubagents: true,
        excludeSystem: true,
        includeDerivedTitles: true,
      },
    });
  });
  const personalList = createMemo(() => personal()?.read());
  const excluded = createMemo(() => options().hideSecondaryContent || options().modelSetupRequired);
  const presented = createMemo(() => !excluded() && !options().fadeSecondaryContent);
  const recents = createParkedProjection(() => {
    if (excluded()) {
      return [];
    }
    i18nRevision();
    if (audience() === "resolving") {
      return undefined;
    }
    const list = personalList() ?? roster()?.read();
    if (list && !list.result && !list.error) {
      return undefined;
    }
    const selected = scope();
    return prepareWelcomeRecentSessions(
      list?.result,
      selected.sessionKey,
      selected.defaultAgentId,
      attention?.read(),
    );
  }, presented);
  return (
    <ChatWelcome
      {...options()}
      assistantNameControl={props.assistantNameControl}
      assistantAvatarControl={props.assistantAvatarControl}
      composer={memberWelcome.active() ? memberWelcome.step() : props.composer}
      preparedRecents={recents()}
      recentsPending={recents() === undefined}
    />
  );
}
