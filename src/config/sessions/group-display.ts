import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeHyphenSlug } from "@openclaw/normalization-core/string-normalization";

export function buildGroupDisplayTitle(params: {
  provider?: string;
  subject?: string;
  topicName?: string;
  groupChannel?: string;
  space?: string;
}): string | undefined {
  const subject = normalizeOptionalString(params.subject);
  const topicName = normalizeOptionalString(params.topicName);
  const groupChannel = normalizeOptionalString(params.groupChannel);
  const space = normalizeOptionalString(params.space);
  if (topicName && normalizeOptionalLowercaseString(params.provider) === "discord") {
    return [subject && !subject.startsWith("#") ? subject : undefined, topicName]
      .filter(Boolean)
      .join(" / ");
  }
  if (groupChannel) {
    const channelLabel = groupChannel.startsWith("#") ? groupChannel : `#${groupChannel}`;
    return space ? `${space} ${channelLabel}` : channelLabel;
  }
  return [subject ?? space, topicName].filter(Boolean).join(" / ") || undefined;
}

export function buildGroupDisplayName(params: {
  provider?: string;
  subject?: string;
  topicName?: string;
  groupChannel?: string;
  space?: string;
  id?: string;
  key: string;
}) {
  const providerKey = normalizeOptionalLowercaseString(params.provider) ?? "group";
  const groupChannel = normalizeOptionalString(params.groupChannel);
  const space = normalizeOptionalString(params.space);
  const subject = buildGroupDisplayTitle({
    provider: params.provider,
    subject: params.subject,
    topicName: params.topicName,
  });
  const detail =
    (providerKey === "discord" && normalizeOptionalString(params.topicName)
      ? subject
      : groupChannel && space
        ? `${space}${groupChannel.startsWith("#") ? "" : "#"}${groupChannel}`
        : groupChannel || subject || space || "") || "";
  const fallbackId = normalizeOptionalString(params.id) ?? params.key;
  const rawLabel = detail || fallbackId;
  let token = normalizeHyphenSlug(rawLabel);
  if (!params.groupChannel && token.startsWith("#")) {
    token = token.replace(/^#+/, "");
  }
  if (token && !/^[@#]/.test(token) && !token.startsWith("g-") && !token.includes("#")) {
    token = `g-${token}`;
  }
  return token ? `${providerKey}:${token}` : providerKey;
}
