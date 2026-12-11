import { createMemo } from "solid-js";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type {
  ChatSessionAccessMobileProps,
  ChatSessionSharingMobileLabels,
  ChatSessionSharingMobileProps,
} from "./chat-session-sharing-mobile.tsx";
import { createChatSessionSharingModes } from "./chat-session-sharing-modes.tsx";
import type { ChatSessionSharingOptionsProps } from "./chat-session-sharing-options.tsx";
import {
  projectChatSessionSharingRoster,
  createChatSessionSharingPresentation,
} from "./chat-session-sharing-presentation.ts";
import type { PreparedChatSessionSharing } from "./chat-session-sharing-shared.tsx";
import { canManageChatSessionSharing } from "./chat-session-sharing-shared.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

export type ChatSessionSharingMobileAdapter = {
  readonly available: boolean;
  options: ChatSessionSharingOptionsProps;
  sharing: ChatSessionSharingMobileProps;
  access: ChatSessionAccessMobileProps;
  /** Call on native destination entry/re-entry, not on every render. */
  prepare: () => void;
};

/** Create once under the retained session owner; read must expose live native Sharing props. */
export function createChatSessionSharingMobileAdapter(
  read: () => PreparedChatSessionSharing | null | undefined,
  navigation: {
    onOpenSharing: () => void;
    onOpenAccess: () => void;
    onApplied: () => void;
    /** Host-owned destination instance; undefined while Session access is not presented. */
    accessTarget: () => object | undefined;
  },
): ChatSessionSharingMobileAdapter {
  const source = createMemo(read);
  const presentation = createChatSessionSharingPresentation(source);
  const visibility = () => source()?.session?.visibility ?? "shared";
  const pending = () => presentation.busy() || source()?.state?.loading === true;
  const unavailable = () => {
    const current = source();
    if (!current?.session) {
      return t("sessionsView.actionUnavailable");
    }
    if (!canManageChatSessionSharing(current.session)) {
      return t("sessionsView.actionRequiresOwnership");
    }
    return current.openDisabledReason;
  };
  const accessReason = () => unavailable() ?? source()?.visibilityDisabledReason;
  const rows = createMemo(() => {
    const current = source();
    const reason = unavailable();
    const projected = current ? projectChatSessionSharingRoster(current) : [];
    for (const row of projected) {
      row.disabledReason ??= reason;
    }
    return projected;
  });
  const allowed = createMemo(
    () =>
      source()?.state?.result?.allowedVisibilities ??
      source()?.allowedVisibilities ?? [visibility()],
  );
  const modes = createChatSessionSharingModes();
  const labels: ChatSessionSharingMobileLabels = {
    get sessionAccess() {
      return t("chat.sessionSharing.sessionAccess");
    },
    get linkSharing() {
      return t("chat.sessionSharing.linkSharing");
    },
    get anyoneWithLink() {
      return t("chat.sessionSharing.anyoneWithLink");
    },
    get permissions() {
      return t("chat.sessionSharing.permissions");
    },
    get showSearch() {
      return t("chat.sessionSharing.searchPeople");
    },
    get hideSearch() {
      return t("chat.sessionSharing.closeSearch");
    },
  };
  const prepare = () => {
    if (!unavailable()) {
      source()?.onOpen();
    }
  };
  const publicLink: NonNullable<ChatSessionSharingMobileProps["publicLink"]> = {
    get enabled() {
      return Boolean(source()?.state?.result?.publicShare);
    },
    get description() {
      return t("chat.sessionSharing.publicLinkDescription");
    },
    get url() {
      return source()?.state?.publicUrl;
    },
    get disabledReason() {
      return (
        unavailable() ??
        source()?.publicShareDisabledReason ??
        (pending()
          ? t("common.loading")
          : !source()?.state?.result
            ? t("sessionsView.actionUnavailable")
            : undefined)
      );
    },
    get copyDisabledReason() {
      return (
        unavailable() ??
        (pending()
          ? t("common.loading")
          : !publicLink.enabled || !publicLink.url || !source()?.onCopyPublicLink
            ? t("chat.sessionSharing.linkUnavailable")
            : undefined)
      );
    },
    onChange: (enabled) => {
      const current = source();
      if (current && !publicLink.disabledReason && enabled !== publicLink.enabled) {
        void presentation.select(enabled ? "public:enable" : "public:disable");
      }
    },
    onCopy: () => {
      const current = source();
      if (current && !publicLink.copyDisabledReason) {
        void presentation.select("public:copy");
      }
    },
  };
  const permissions: NonNullable<ChatSessionSharingMobileProps["permissions"]> = {
    read: presentation.read,
    scope: presentation.scope,
    get rows() {
      return rows();
    },
    get loading() {
      return pending();
    },
    get personActivity() {
      return source()?.personActivity;
    },
    get onToolGrantMakePermanent() {
      return source()?.onToolGrantMakePermanent;
    },
    get toolGrantRevokeDisabledReason() {
      return unavailable() ?? source()?.toolGrantRevokeDisabledReason;
    },
    get onToolGrantRevoke() {
      return source()?.onToolGrantRevoke
        ? (identityId: string, tool: string) => {
            if (!permissions.toolGrantRevokeDisabledReason && !pending()) {
              void presentation.select(`tool-grant:${identityId}\0${tool}`);
            }
          }
        : undefined;
    },
    onPermissionChange: (identityId, level) => {
      const current = source();
      const row = rows().find((candidate) => candidate.identity.id === identityId);
      if (
        current &&
        !unavailable() &&
        row &&
        !row.fixed &&
        !row.disabledReason &&
        row.level !== level &&
        row.options.includes(level)
      ) {
        void presentation.select(`permission:${level}:${identityId}`);
      }
    },
  };
  return {
    get available() {
      const session = source()?.session;
      return Boolean(session && canManageChatSessionSharing(session));
    },
    prepare,
    options: {
      get visibility() {
        return visibility();
      },
      get publicShare() {
        return publicLink.enabled;
      },
      get openDisabledReason() {
        return unavailable();
      },
      onOpen: () => {
        if (!unavailable()) {
          prepare();
          navigation.onOpenSharing();
        }
      },
    },
    sharing: {
      get pending() {
        return presentation.busy();
      },
      get visibility() {
        return visibility();
      },
      modes,
      labels,
      get accessDisabledReason() {
        return accessReason();
      },
      get error() {
        return source()?.state?.error;
      },
      get completion() {
        return presentation.completion();
      },
      get publicLink() {
        return source()?.onPublicShareChange ? publicLink : undefined;
      },
      get permissions() {
        const current = source();
        return ((visibility() !== "shared" && visibility() !== "draft") ||
          rows().some((row) => row.invitedAccess)) &&
          current &&
          current.membersAvailable !== false &&
          (!current.state?.error || Boolean(current.state.result)) &&
          (!current.state?.result ||
            current.state?.read ||
            current.state?.error ||
            rows().length > 0)
          ? permissions
          : undefined;
      },
      onOpenAccess: () => {
        if (!accessReason()) {
          navigation.onOpenAccess();
        }
      },
    },
    access: {
      get visibility() {
        return visibility();
      },
      modes,
      get allowedVisibilities() {
        return allowed();
      },
      get label() {
        return labels.sessionAccess;
      },
      get pending() {
        return pending();
      },
      get disabledReason() {
        return accessReason();
      },
      get error() {
        return source()?.state?.error;
      },
      get completion() {
        return presentation.completion();
      },
      onVisibilityChange: async (value) => {
        const current = source();
        const target = navigation.accessTarget();
        const session = current?.session;
        if (!current || !session || !target || accessReason() || pending()) {
          return false;
        }
        const sessionKey = session.key;
        const sessionId = session.sessionId;
        const outcome = await presentation.select(`visibility:${value}`);
        const latestSession = source()?.session;
        return (
          outcome?.status === "success" &&
          navigation.accessTarget() === target &&
          latestSession?.key === sessionKey &&
          latestSession?.sessionId === sessionId
        );
      },
      onApplied: () => navigation.onApplied(),
    },
  };
}
