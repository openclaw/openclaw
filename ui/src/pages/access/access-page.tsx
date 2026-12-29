import { createMemo, onSettled } from "solid-js";
import { useApplication } from "../../lib/reactive/context.ts";
import { createAccessHost } from "./access-host.ts";
import { accessParamsFromSearch } from "./access-params.ts";
import { PeoplePage } from "./people-page.tsx";
import "../../styles/settings.css";
import "./access-page.css";
import "./access-split.css";

export function AccessPage(props: { search: string }) {
  const lifetime = new AbortController();
  onSettled(() => () => lifetime.abort());
  const host = createAccessHost(useApplication(), lifetime.signal);
  const params = createMemo(() => accessParamsFromSearch(props.search));
  return <PeoplePage host={host} params={params()} />;
}
