import {
  PR_ATTRIBUTION_FOOTER,
  PR_ATTRIBUTION_PREFERENCE_KEY,
} from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";

const PR_ATTRIBUTION_OPTOUT = "<!-- openclaw:attribution=off -->";
const log = createSubsystemLogger("agents/pr-attribution");

export async function preparePrAttribution(params: {
  requesterProfileId?: string;
  sessionKey?: string;
  incognito?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<() => boolean> {
  if (
    !params.requesterProfileId ||
    params.incognito ||
    (params.sessionKey && isIncognitoSessionKey(params.sessionKey))
  ) {
    return () => false;
  }
  try {
    const prepared = await getUserPreferenceValues(
      [params.requesterProfileId],
      PR_ATTRIBUTION_PREFERENCE_KEY,
      { env: params.env },
    );
    const enabled = prepared.values.get(params.requesterProfileId) === true;
    return () => enabled && prepared.isCurrent();
  } catch (error) {
    log.warn("failed to read PR attribution preference", { error });
    return () => false;
  }
}

export function appendPrAttribution(body: string, enabled: boolean): string {
  if (!enabled || body.includes(PR_ATTRIBUTION_OPTOUT) || body.includes(PR_ATTRIBUTION_FOOTER)) {
    return body;
  }
  return `${body.trimEnd()}

${PR_ATTRIBUTION_FOOTER}`;
}

export function buildPrAttributionPrompt(enabled: boolean): string {
  return enabled
    ? `PR attribution is enabled for this request from this verified requester only. Do not carry it to later requests or other requesters; a request without its own enabled attribution block does not opt in. When creating a new pull request for this request (including gh or shell workflows), append this exact footer once: ${PR_ATTRIBUTION_FOOTER}
Omit it if the user opts out for that PR or its creation body contains ${PR_ATTRIBUTION_OPTOUT}. Never add it when reviewing or updating an existing PR, or restore a footer someone removed. Preserve human credit and work-session links. This preference is independent of Git co-author credit and GitHub publishing identity.`
    : "";
}
