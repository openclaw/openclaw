import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareInternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { getRequesterProfile } from "../../auto-reply/requester-profile.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ingressInput, ingressMessage } from "./host-ingress.test-support.js";
import { withAdminIngress } from "./operator-authority.test-support.js";

// A Telegram forward burst or a debounced Signal batch can exceed the 16-source evidence cap.
it.each([16, 17])("keeps the linked sender's role on a %i-message batch", (size) =>
  withAdminIngress(async ({ admins, ingress, buildContext }) => {
    const member = expectDefined(admins[0], "linked member");
    setUserProfileRole(member.profile.id, "member");
    const message = (index: number) =>
      ingressMessage(
        "discord",
        "agent:main:discord:channel:maintainers",
        member.identity.senderId,
        {
          accountId: "team",
          messageId: `message-${index}`,
        },
      );
    const channelIngress = [];
    for (let index = 0; index < size; index += 1) {
      channelIngress.push(
        await ingress.resolveStable(
          ingressInput(message(index), {
            identity: { authentication: "verified" },
            subject: { stableId: member.identity.senderId },
          }),
        ),
      );
    }
    const turn = buildContext({ ...message(size - 1), channelIngress });

    expect(getRequesterProfile(turn)?.id).toBe(member.profile.id);
    expect(prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority).toMatchObject({
      profileId: member.profile.id,
      scopes: ["operator.read", "operator.write"],
    });
  }),
);
