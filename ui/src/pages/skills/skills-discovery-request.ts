import type { SkillsSearchParams } from "@openclaw/gateway-protocol";
import { createMemo, createSignal } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createPageRequest,
  createPageRequestDelay,
  type PageReadResult,
} from "../../lib/page-request.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { searchClawHub } from "../../lib/skills/clawhub-search.ts";
import type { SkillsState } from "../../lib/skills/index.ts";

/** Retire debounce, transport, and cursor together when the discovery selection changes. */
export function createSkillsDiscoveryRequest(data: SkillsState) {
  const [nextPage, setNextPage] = createSignal<{ cursor: string; initial: boolean } | null>(null);
  const [searchCompletion, setSearchCompletion] = createSignal<Promise<PageReadResult> | null>(
    null,
  );
  let submit: (() => void) | undefined;
  const searchRequest = createPageRequest(() => {}, {
    task: async (
      {
        client,
        params,
        debounce,
      }: { client: GatewayBrowserClient; params: SkillsSearchParams; debounce: boolean },
      { signal },
    ) => {
      if (debounce) {
        const delay = createPageRequestDelay(300);
        submit = delay.cancel;
        const stopAbort = listen(signal, "abort", delay.cancel, { once: true });
        await delay.ready;
        stopAbort();
        signal.throwIfAborted();
        submit = undefined;
      }
      return { page: await searchClawHub(client, params, signal), cursor: params.cursor };
    },
    onComplete: ({ page, cursor }) => {
      data.clawhubSearchResults = cursor
        ? [...(data.clawhubSearchResults ?? []), ...page.results]
        : page.results;
      setNextPage(
        page.nextCursor && page.nextCursor !== cursor
          ? { cursor: page.nextCursor, initial: !cursor }
          : null,
      );
    },
    onError: () => {},
  });
  const readClawHubSearch = createMemo(() => {
    const completion = searchCompletion();
    // First readiness belongs to Loading too, before request admission publishes its receipt.
    return (completion ?? Promise.resolve(null)).then((result) => {
      if (result) {
        throw result.error;
      }
      return true;
    });
  });
  function reset() {
    submit = undefined;
    searchRequest.reset();
    setSearchCompletion(null);
    setNextPage(null);
  }
  return {
    reset,
    submit: () => submit?.(),
    read: readClawHubSearch,
    nextPage,
    run(client: GatewayBrowserClient, params: SkillsSearchParams, debounce: boolean) {
      if (params.cursor && searchRequest.pending) {
        return;
      }
      if (!params.cursor) {
        data.clawhubSearchResults = null;
        setNextPage(null);
      }
      submit = undefined;
      void searchRequest.run({ client, params, debounce });
      void setSearchCompletion(searchRequest.read);
    },
  };
}
