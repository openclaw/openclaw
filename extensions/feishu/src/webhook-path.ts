export const DEFAULT_FEISHU_WEBHOOK_PATH = "/feishu/events";

export function normalizeFeishuWebhookPath(value?: string): string | null {
  const configured = value?.trim();
  if (!configured) {
    return DEFAULT_FEISHU_WEBHOOK_PATH;
  }

  const parsed = URL.parse(configured, "http://localhost");
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  const emptyQuery =
    !parsed.search && parsed.href.endsWith("?") && !configured.includes("#") ? "?" : "";
  return `${parsed.pathname}${parsed.search}${emptyQuery}`;
}
