import { isDeepStrictEqual } from "node:util";
import type { ChannelAccountReadiness } from "../channels/account-readiness.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type PublishedChannelAccountReadiness = {
  /** The config the decision was made from. */
  cfg: OpenClawConfig;
  readiness: ChannelAccountReadiness;
  /** The link state observed since, when the running account reports one. */
  linked?: boolean;
};

type ReadinessOwner = {
  read: (channel: string, accountId: string) => PublishedChannelAccountReadiness | undefined;
  isClosed?: () => boolean;
};

const owners = new Set<ReadinessOwner>();

/** The channel manager owns credentials and link state; admission reads its last decision. */
export function registerChannelAccountReadiness(owner: ReadinessOwner): () => void {
  owners.add(owner);
  return () => owners.delete(owner);
}

/** Undefined when no manager has decided, or when Gateways in this process disagree. */
export function readPublishedChannelAccountReadiness(
  channel: string,
  accountId: string,
): PublishedChannelAccountReadiness | undefined {
  const decisions: Array<PublishedChannelAccountReadiness | undefined> = [];
  for (const owner of owners) {
    if (owner.isClosed?.()) {
      owners.delete(owner);
    } else {
      decisions.push(owner.read(channel, accountId));
    }
  }
  const [first, ...others] = decisions;
  return first &&
    others.every(
      (other) =>
        other?.linked === first.linked && isDeepStrictEqual(other?.readiness, first.readiness),
    )
    ? first
    : undefined;
}
