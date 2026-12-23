import type { WebFetchTool20250910 } from "@anthropic-ai/sdk/resources/messages.js";
import type { Context } from "@openclaw/llm-core";
import { CHARS_PER_TOKEN_ESTIMATE } from "@openclaw/normalization-core/cjk-chars";

export const ANTHROPIC_HOSTED_FETCH_TYPE = "web_fetch_20250910";
export const ANTHROPIC_CLIENT_FETCH_NAME = "openclaw_web_fetch";
export const ANTHROPIC_HOSTED_FETCH_GUIDANCE =
  "Use hosted `web_fetch` first for public URLs already present in the conversation, including URLs from search or tool results. Never send internal URLs to hosted fetch. Use `openclaw_web_fetch` for localhost, private networks, tailnet hosts (*.ts.net, 100.64.0.0/10), and other internal URLs when fetch policy permits. Also use it when a public URL is new to the conversation or hosted fetch fails. Report a fetch policy denial without retrying.";

export function canProjectAnthropicHostedFetch(
  tools: readonly { name: string }[] | undefined,
): boolean {
  return (
    tools?.some((tool) => tool.name === "web_fetch") === true &&
    !tools.some((tool) => tool.name === ANTHROPIC_CLIENT_FETCH_NAME)
  );
}

const hostedFetch = Symbol.for("openclaw.anthropicHostedFetch");
type HostedFetchContext = Context & { [hostedFetch]?: WebFetchTool20250910 };

export function withAnthropicHostedFetch(
  context: Context,
  limits?: { maxChars?: number; maxCharsCap?: number },
): HostedFetchContext {
  const defaultChars = 20_000;
  const maxChars = Math.max(
    100,
    Math.min(limits?.maxChars ?? defaultChars, limits?.maxCharsCap ?? defaultChars),
  );
  return {
    ...context,
    [hostedFetch]: {
      type: ANTHROPIC_HOSTED_FETCH_TYPE,
      name: "web_fetch",
      max_uses: 5,
      max_content_tokens: Math.max(1, Math.floor(maxChars / CHARS_PER_TOKEN_ESTIMATE)),
      citations: { enabled: true },
    },
  };
}

export function readAnthropicHostedFetch(context: HostedFetchContext) {
  return context[hostedFetch] && canProjectAnthropicHostedFetch(context.tools)
    ? context[hostedFetch]
    : undefined;
}
