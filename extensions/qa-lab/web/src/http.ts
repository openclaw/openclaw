function dashboardRequestSignal() {
  const configured = Number(
    globalThis.document
      ?.querySelector('meta[name="qa-lab-http-timeout-ms"]')
      ?.getAttribute("content"),
  );
  return AbortSignal.timeout(
    Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647
      ? configured
      : 30_000,
  );
}

async function readJsonResponse<T>(response: Response, label: string): Promise<T> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType && contentType !== "application/json" && !contentType.endsWith("+json")) {
    throw new Error(`${label}: expected JSON response`);
  }
  const text = await response.text();
  if (!text.trim()) {
    throw new Error(`${label}: empty JSON response`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new Error(`${label}: malformed JSON response`, { cause });
  }
}

export async function getJson<T>(path: string, cache?: RequestCache): Promise<T> {
  const response = await fetch(path, {
    cache,
    signal: dashboardRequestSignal(),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return await readJsonResponse<T>(response, path);
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: dashboardRequestSignal(),
  });
  if (!response.ok) {
    const payload: { error?: string } = await readJsonResponse<{ error?: string }>(
      response,
      path,
    ).catch(() => ({}));
    throw new QaLabHttpError(payload.error || `${response.status} ${response.statusText}`, payload);
  }
  return await readJsonResponse<T>(response, path);
}

export class QaLabHttpError extends Error {
  constructor(
    message: string,
    readonly payload: unknown,
  ) {
    super(message);
    this.name = "QaLabHttpError";
  }
}
