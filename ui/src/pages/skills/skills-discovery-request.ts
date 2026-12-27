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

export function createSkillsDiscoveryRequest(data: SkillsState) {
  const [nextPage, setNextPage] = createSignal<{ cursor: string; initial: boolean } | null>(null);
  const [searchCompletion, setSearchCompletion] = createSignal<Promise<PageReadResult> | null>(
    null,
  );
  let overview:
    | {
        client: GatewayBrowserClient;
        agentRevision: number;
        receivedAt: number;
        results: NonNullable<SkillsState["clawhubSearchResults"]>;
      }
    | undefined;
  let returning = false;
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
      const agentRevision = data.skillsAgentRevision;
      return { page: await searchClawHub(client, params, signal), params, client, agentRevision };
    },
    onComplete: ({ page, params, client, agentRevision }) => {
      returning = false;
      const { cursor } = params;
      if (!cursor && !params.category && !params.query?.trim()) {
        overview = { client, agentRevision, receivedAt: performance.now(), results: page.results };
      }
      data.clawhubSearchResults = cursor
        ? [...(data.clawhubSearchResults ?? []), ...page.results]
        : page.results;
      setNextPage(
        page.nextCursor && page.nextCursor !== cursor
          ? { cursor: page.nextCursor, initial: !cursor }
          : null,
      );
    },
    onError: () => {
      if (returning) {
        data.clawhubSearchResults = null;
        returning = false;
        void setSearchCompletion(searchRequest.read);
      }
    },
  });
  const readClawHubSearch = createMemo(() => {
    const completion = searchCompletion();
    return (completion ?? Promise.resolve(null)).then((result) => {
      if (result) {
        throw result.error;
      }
      return true;
    });
  });
  function reset() {
    overview = undefined;
    if (returning) {
      data.clawhubSearchResults = null;
      returning = false;
    }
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
        const showOverview = !params.category && !params.query?.trim();
        const previous = showOverview ? overview : undefined;
        returning = Boolean(
          previous &&
          previous.client === client &&
          previous.agentRevision === data.skillsAgentRevision &&
          performance.now() - previous.receivedAt < 30_000 &&
          previous.results.length,
        );
        data.clawhubSearchResults = returning && previous ? previous.results : null;
        if (showOverview) {
          overview = undefined;
        }
        setNextPage(null);
      }
      submit = undefined;
      void searchRequest.run({ client, params, debounce });
      void setSearchCompletion(returning ? null : searchRequest.read);
    },
  };
}
