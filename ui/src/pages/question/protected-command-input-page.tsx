import { createSignal, onSettled } from "solid-js";
import { PROTECTED_COMMAND_SUBMIT_METHOD } from "../../../../packages/gateway-protocol/src/protected-command-input.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import "../../styles/approval.css";

export function ProtectedCommandInputPage(props: { promptId: string }) {
  const { gateway } = useApplication();
  const [snapshot, setSnapshot] = createSignal(gateway.snapshot);
  const [feedback, setFeedback] = createSignal("");
  const [terminal, setTerminal] = createSignal(false);
  let pending = false;
  let active = true;
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    const unsubscribe = gateway.subscribe(setSnapshot);
    return () => {
      active = false;
      unsubscribe();
    };
  });
  const connected = () => {
    const current = snapshot();
    const target = current.client && URL.parse(current.client.gatewayUrl);
    return (
      window.isSecureContext &&
      target?.protocol === "wss:" &&
      target.host === window.location.host &&
      canCallGatewayMethod(current, PROTECTED_COMMAND_SUBMIT_METHOD, "operator.questions")
    );
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const source = gateway.snapshot;
    const client = source.client;
    if (
      !input?.value ||
      pending ||
      terminal() ||
      !client ||
      snapshot().client !== client ||
      !connected()
    ) {
      return;
    }
    const value = input.value;
    input.value = "";
    pending = true;
    setFeedback("Submitting…");
    try {
      const result = await client.request<{ status: string }>(PROTECTED_COMMAND_SUBMIT_METHOD, {
        id: props.promptId,
        value,
      });
      if (!active) {
        return;
      }
      if (gateway.snapshot.client !== client) {
        setTerminal(true);
        setFeedback("Delivery unconfirmed. Do not reuse the code.");
      } else if (result.status === "invalid") {
        setFeedback("This input is not valid. Try again.");
      } else {
        setTerminal(true);
        setFeedback(
          result.status === "written"
            ? "Input delivered. This does not confirm command success."
            : result.status === "denied"
              ? "This request is unavailable or already used."
              : "Delivery unconfirmed. Do not reuse the code.",
        );
      }
    } catch {
      if (active) {
        setTerminal(true);
        setFeedback("Delivery unconfirmed. Do not reuse the code.");
      }
    } finally {
      pending = false;
    }
  };

  return (
    <main class="approval-page">
      <section class="approval-page__card">
        <h1>One-time command input</h1>
        <p>This value is sent to the approved command, not saved to the secret store.</p>
        <form onSubmit={submit}>
          <label for="protected-command-input">One-time value</label>
          <input
            ref={(element) => {
              input = element;
            }}
            id="protected-command-input"
            type="password"
            autocomplete="off"
            spellcheck="false"
            maxlength={4096}
            required
            disabled={!connected() || terminal()}
          />
          <button type="submit" disabled={!connected() || terminal()}>
            Send once
          </button>
        </form>
        <p role="status">
          {feedback() || (!connected() ? "Waiting for an eligible Gateway connection." : "")}
        </p>
      </section>
    </main>
  );
}
