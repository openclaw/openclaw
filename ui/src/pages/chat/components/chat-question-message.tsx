import { lazy, Loading, Show } from "solid-js";

const MarkdownHtml = lazy(() => import("../../../components/solid/markdown-html.tsx"), {
  export: "MarkdownHtml",
});

// Formatting must not delay the panel controls or their initial keyboard focus.
export function QuestionMessage(props: { message?: string; class?: string }) {
  return (
    <Show when={props.message}>
      {(message) => (
        <Loading
          fallback={
            <div class={props.class ?? "chat-question-message"} dir="auto">
              {message()}
            </div>
          }
        >
          <MarkdownHtml
            class={props.class ?? "chat-question-message"}
            dir="auto"
            markdown={message()}
            options={{ codeBlockChrome: "none", remoteImages: false, relativeLinks: false }}
          />
        </Loading>
      )}
    </Show>
  );
}
