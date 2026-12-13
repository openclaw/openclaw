import { onSettled } from "solid-js";
import { useApplication } from "../../lib/reactive/context.ts";
import { createAccessHost } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import { PeoplePage } from "./people-page.tsx";
import "./access-page.css";

/** The Access page (titled Remote access) for the current application. */
export function AccessPage(props: { params: AccessParams }) {
  const lifetime = new AbortController();
  onSettled(() => () => lifetime.abort());
  const host = createAccessHost(useApplication(), lifetime.signal);
  return <PeoplePage host={host} params={props.params} />;
}
