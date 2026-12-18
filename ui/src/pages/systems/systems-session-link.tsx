import { createMemo } from "solid-js";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  isUiGlobalSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import type { Systems } from "./systems-state.ts";

export function SessionLink(props: {
  controller: Systems;
  relation: SystemsInventoryRow["sessions"][number];
}) {
  const navigation = createMemo(() => {
    const context = props.controller.context;
    return {
      basePath: context.basePath,
      fallbackAgentId: resolveSessionNavigationAgentId(context),
      mainKey: resolveUiConfiguredMainKey({
        agentsList: context.agents.state.agentsList,
        hello: context.gateway.snapshot.hello,
      }),
    };
  });
  const session = () => props.relation.session;
  const face = () => resolveSessionPreferredFace(session());
  const target = () => {
    const options = { face: face(), sessionKey: session().key, preferenceDerivedFace: true };
    return isUiGlobalSessionKey(session().key)
      ? sessionNavigationTarget({ ...options, context: props.controller.context })
      : sessionNavigationTarget({ ...options, ...navigation(), row: session() });
  };
  return (
    <a
      class="systems-session-link systems-focus"
      href={target().href}
      onClick={(event: MouseEvent) =>
        handleNavigationClick(event, () => {
          props.controller.context.navigate(face(), target().options);
        })
      }
    >
      <span class="systems-session-link__title text-ellipsis">
        {resolveSessionDisplayName(session().key, session())}
      </span>
      <span class="muted">{t("systems.relations." + props.relation.kind)}</span>
    </a>
  );
}
