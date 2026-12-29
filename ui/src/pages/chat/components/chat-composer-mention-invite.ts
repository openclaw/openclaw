import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { showMentionInviteDialog } from "../../../components/openclaw-id/mention-invite-dialog.tsx";
import type { MentionEngineOwner } from "./chat-composer-mention-menu-engine.ts";
import type {
  HumanMentionDirectory,
  HumanMentionMenuHost,
  MentionMenuState,
  MentionPerson,
  MentionTarget,
} from "./chat-composer-mention-menu-state.ts";

export async function inviteFromComposer(params: {
  owner: Pick<MentionEngineOwner, "directory" | "matchesDirectory" | "notifyInvite" | "setState">;
  source: HumanMentionDirectory;
  target: MentionTarget;
  host: HumanMentionMenuHost;
  budget: { timeoutMs: number; defaultTimeout?: true };
  invalidate: (email: string) => void;
  insert: (
    draft: MentionMenuState,
    person: MentionPerson,
    host: HumanMentionMenuHost,
    target: MentionTarget | null,
    access?: NonNullable<MentionPerson["inviteAccessOptions"]>[number],
  ) => boolean;
}) {
  const { owner, source, target, host } = params;
  if (owner.directory !== source) {
    return;
  }
  let current = source;
  const person = await showMentionInviteDialog({
    client: source.client,
    email: target.query,
    async resolvePerson(email, profileId) {
      params.invalidate(email);
      const result = await source.client.request<UsersMentionableResult>(
        "users.mentionable",
        { ...source.params, profileId },
        params.budget,
      );
      return result.users[0];
    },
    subscribeEvents: source.client.addEventListener.bind(source.client),
    subscribeDirectory(listener) {
      owner.notifyInvite = () => {
        const next = owner.directory;
        if (next && owner.matchesDirectory({ ...source, connectionEpoch: next.connectionEpoch })) {
          current = next;
        }
        listener(!next ? "offline" : current === next ? "connected" : "changed");
      };
      return () => {
        owner.notifyInvite = undefined;
      };
    },
  });
  const textarea = host.getTextarea();
  if (!person || owner.directory !== current || !textarea) {
    return;
  }
  const options = person.inviteAccessOptions ?? [];
  const access = options.includes("send") ? "send" : options.at(-1);
  owner.setState((draft) => {
    params.insert(draft, person, host, textarea.value === target.value ? target : null, access);
  });
}
