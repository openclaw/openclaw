import { defineControlUiPlugin, type ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { mountReviewEditor } from "../src/ui/editor.js";
import { renderReviewBody, REVIEW_STYLES } from "../src/ui/view.js";
import { createReviewClient } from "./client.js";
import { createLiveSpeech } from "./live-speech.js";

const id = "docreview";
const label = "OpenReview";
const target = (documentId: string) => ({ id, params: { documentId } });

const mount: ControlUiView = (container, context) => {
  const { host } = context;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, lifetime.signal]);
  if (signal.aborted) {
    return undefined;
  }
  const wrapper = container.ownerDocument.createElement("div");
  const root = wrapper.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${REVIEW_STYLES}</style><div class="openreview">${renderReviewBody()}</div>`;
  container.append(wrapper);
  const editor = mountReviewEditor(root, {
    client: createReviewClient(host, signal),
    signal,
    href: (documentId) => host.navigation.pageHref(target(documentId)),
    navigate: (documentId) => host.navigation.openPage(target(documentId)),
    canWrite: host.connection.canWrite,
    speech: (callbacks) => createLiveSpeech(host, container.ownerDocument, callbacks),
  });
  const syncAccess = () => {
    if (!signal.aborted) {
      editor.setWritable(host.connection.canWrite);
    }
  };
  const unsubscribe = host.subscribe(syncAccess);
  editor.select(context.props.documentId);
  return {
    update(next) {
      if (signal.aborted || next.signal.aborted) {
        return;
      }
      syncAccess();
      editor.select(next.props.documentId);
    },
    dispose() {
      lifetime.abort();
      unsubscribe();
      editor.dispose();
      wrapper.remove();
    },
  };
};

export default defineControlUiPlugin({
  id,
  activate(host) {
    const page = host.ui.registerPage({ id, label, mount });
    const navigation = host.ui.registerNavigation({ id, label, page: { id }, icon: "fileText" });
    return () => {
      navigation();
      page();
    };
  },
});
