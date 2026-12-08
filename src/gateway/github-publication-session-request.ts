import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  createPersonalGitHubPublicationCoordinator,
  PersonalGitHubSessionActionV2,
} from "./github-personal-publication.js";
import { personalGitHubStatusAsync } from "./github-personal-status.js";
import type {
  createGitHubPublicationCoordinatorMethods,
  GitHubPublicationSessionRequestV2,
} from "./github-publication-coordinator-methods.js";
import {
  captureGitHubPublicationActionAuthority,
  isGitHubPublicationRequesterV2,
} from "./github-publication-requester.js";
import type { createRepositoryGitHubPublicationCoordinator } from "./github-repository-publication.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

/** Select the existing publication owner without letting model arguments choose a person. */
export async function requestGitHubSessionPublication(
  input: GitHubPublicationSessionRequestV2,
  owners: {
    config: OpenClawConfig;
    assertCurrent: () => void;
    shared: Pick<
      ReturnType<typeof createGitHubPublicationCoordinatorMethods>,
      "requestForSessionV2"
    >;
    personal: Pick<
      ReturnType<typeof createPersonalGitHubPublicationCoordinator>,
      "requestPersonalForSessionV2"
    >;
    repository: Pick<
      ReturnType<typeof createRepositoryGitHubPublicationCoordinator>,
      "requestForSessionV2" | "requestPersonalForSessionV2"
    >;
  },
) {
  if (!isGitHubPublicationRequesterV2(input.requester)) {
    throw new Error("GitHub publication requires a host-prepared V2 requester.");
  }
  owners.assertCurrent();
  if (!input.sessionKey) {
    throw new Error("GitHub publication requires an authoritative session.");
  }
  const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: owners.config,
    key: input.sessionKey,
    agentId: input.agentId,
    assertActive: owners.assertCurrent,
  });
  if (input.selection?.source !== "requester") {
    return (
      loaded.entry?.repositoryWorkspaceId ? owners.repository : owners.shared
    ).requestForSessionV2(input);
  }

  const { requester } = input;
  const { actor } = requester.snapshot;
  if (actor.kind !== "operator") {
    throw new OperatorRefusalError("channel-unverified", { action: "publish a PR as you" });
  }
  captureGitHubPublicationActionAuthority(requester).assertOperatorWrite();
  if (!loaded.entry?.sessionId) {
    throw new Error("GitHub publication requires an authoritative session.");
  }
  // Keep the admitted human through the handoff, independently of the session creator.
  const action: PersonalGitHubSessionActionV2 = {
    version: 2,
    owner: actor.profileId,
    sessionId: loaded.entry.sessionId,
    sessionKey: loaded.canonicalKey,
    agentId: loaded.agentId,
    lifecycleRevision: loaded.entry.lifecycleRevision ?? null,
    signal: requester.signal,
    assertCurrent: requester.assertCurrent,
    prepareDispatchCredential: requester.prepareDispatchCredential,
    prepareSource: (selector) =>
      requester.prepareSource({ ...selector, personalOwnerProfileId: actor.profileId }),
  };
  const connection = await personalGitHubStatusAsync(action);
  if (connection.state === "unavailable") {
    throw new Error("Your GitHub connection could not be read. Retry when it is available.");
  }
  if (!connection.account || !connection.generation) {
    throw new Error(
      "Connect My GitHub in Settings → Profile → GitHub accounts, then ask me to publish again.",
    );
  }
  // The person's My GitHub preference controls dispatch; preparation still retains their text.
  action.requireConfirmation = connection.allowConversationalPublishing !== true;
  // Reuse personal receipt, credential and source custody; never fall back to shared.
  return (
    loaded.entry.repositoryWorkspaceId ? owners.repository : owners.personal
  ).requestPersonalForSessionV2(
    {
      ...input,
      selection: {
        source: "personal",
        generation: connection.generation,
        account: connection.account,
      },
    },
    action,
  );
}
