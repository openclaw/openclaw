import type { SlackAccountConfig } from "openclaw/plugin-sdk/config-contracts";

export function resolveSlackStreamingConfig(params: Pick<SlackAccountConfig, "streaming">) {
  return {
    mode: params.streaming?.mode ?? "progress",
    nativeStreaming: params.streaming?.nativeTransport ?? true,
  };
}

export function applyAppendOnlyStreamUpdate(params: {
  incoming: string;
  rendered: string;
  source: string;
  separator?: string;
}): { rendered: string; source: string; changed: boolean } {
  const incoming = params.incoming.trimEnd();
  if (!incoming) {
    return { rendered: params.rendered, source: params.source, changed: false };
  }
  if (!params.rendered) {
    return { rendered: incoming, source: incoming, changed: true };
  }
  if (incoming === params.source) {
    return { rendered: params.rendered, source: params.source, changed: false };
  }

  if (incoming.startsWith(params.rendered)) {
    return { rendered: incoming, source: incoming, changed: incoming !== params.rendered };
  }
  if (incoming.startsWith(params.source)) {
    const delta = incoming.slice(params.source.length);
    return { rendered: `${params.rendered}${delta}`, source: incoming, changed: delta.length > 0 };
  }

  if (params.source.startsWith(incoming)) {
    return { rendered: params.rendered, source: params.source, changed: false };
  }

  const separator = params.separator ?? (params.rendered.endsWith("\n") ? "" : "\n");
  return {
    rendered: `${params.rendered}${separator}${incoming}`,
    source: incoming,
    changed: true,
  };
}
