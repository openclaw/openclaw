import type { Dispatcher } from "undici";
import { normalizeRequestInitHeadersForFetch } from "../fetch-headers.js";
import { isFormDataLike } from "./form-data.js";
import { loadUndiciRuntimeDeps, type UndiciRuntimeDeps } from "./undici-runtime.js";

export type DispatcherAwareRequestInit = RequestInit & { dispatcher?: Dispatcher };

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type FormDataEntryValueWithOptionalName = FormDataEntryValue & { name?: string };

export function isMockedFetch(fetchImpl: FetchLike | undefined): boolean {
  if (typeof fetchImpl !== "function") {
    return false;
  }
  return typeof (fetchImpl as FetchLike & { mock?: unknown }).mock === "object";
}

export async function fetchWithRuntimeDispatcher(
  input: RequestInfo | URL,
  init?: DispatcherAwareRequestInit,
): Promise<Response> {
  return await fetchWithPreparedRuntimeDispatcher(loadUndiciRuntimeDeps(), input, init);
}

export function fetchWithPreparedRuntimeDispatcher(
  runtimeDeps: UndiciRuntimeDeps,
  input: RequestInfo | URL,
  init?: DispatcherAwareRequestInit,
): Promise<Response> {
  const runtimeFetch = runtimeDeps.fetch as unknown as (
    input: RequestInfo | URL,
    init?: DispatcherAwareRequestInit,
  ) => Promise<Response>;
  const normalizedInit = normalizeRequestInitHeadersForFetch(init);
  const RuntimeFormData = runtimeDeps.FormData;
  if (
    !init ||
    !isFormDataLike(init.body) ||
    typeof RuntimeFormData !== "function" ||
    init.body instanceof RuntimeFormData
  ) {
    return runtimeFetch(input, normalizedInit);
  }
  const body = new RuntimeFormData();
  for (const [key, value] of init.body.entries()) {
    const namedValue = value as FormDataEntryValueWithOptionalName;
    const fileName =
      typeof namedValue.name === "string" && namedValue.name.trim() ? namedValue.name : undefined;
    if (fileName) {
      body.append(key, value, fileName);
    } else {
      body.append(key, value);
    }
  }
  const headers = new Headers(normalizedInit?.headers);
  headers.delete("content-length");
  headers.delete("content-type");
  return runtimeFetch(input, {
    ...normalizedInit,
    headers,
    body: body as unknown as BodyInit,
  });
}

export async function fetchWithRuntimeDispatcherOrMockedGlobal(
  input: RequestInfo | URL,
  init?: DispatcherAwareRequestInit,
): Promise<Response> {
  if (isMockedFetch(globalThis.fetch)) {
    return await globalThis.fetch(input, init);
  }
  return await fetchWithRuntimeDispatcher(input, init);
}
