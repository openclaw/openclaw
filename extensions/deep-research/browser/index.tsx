/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createResearchClient } from "./client.js";
import { ResearchPane } from "./pane.js";
import "./styles.css";

export default defineControlUiPlugin({
  id: "deep-research",
  activate(host) {
    // Selection contains opaque locators only; every view owns its authorized data cache.
    const selected = new Map<string, { incarnation: string; id: string }>();
    const dispose = host.ui.registerPanel({
      id: "research",
      label: "Deep research",
      icon: "textSearch",
      mount: (container, initial) => {
        const key = JSON.stringify([initial.props.agentId, initial.props.sessionKey]);
        const selectedFor = (incarnation?: string) => {
          const choice = selected.get(key);
          return choice && choice.incarnation === incarnation ? choice.id : undefined;
        };
        const client = createResearchClient(
          initial.host,
          initial.props,
          initial.signal,
          selectedFor,
          (incarnation, id) => {
            selected.set(key, { incarnation, id });
            host.ui.invalidate();
          },
        );
        const unmount = render(() => <ResearchPane client={client} />, container);
        return {
          dispose: () => {
            client.dispose();
            unmount();
          },
          update: () => {
            const snapshot = client.read();
            const choice = selectedFor(snapshot.incarnation);
            if (choice && choice !== snapshot.selected) {
              void client.refresh();
            }
          },
        };
      },
    });
    return () => {
      dispose();
      selected.clear();
    };
  },
});
