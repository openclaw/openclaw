import type { RealtimeTalkWorkContext } from "./shared.ts";
import type { RealtimeServerEvent } from "./webrtc-support.ts";

/** OpenAI automatic responses lack input IDs; ambiguous inputs never borrow another reference. */
export class RealtimeTalkWorkContexts {
  private inputs = new Map<
    string,
    { context: RealtimeTalkWorkContext | undefined; committed: boolean }
  >();
  private responses = new Map<string, RealtimeTalkWorkContext | undefined>();
  private requests = new Map<string, RealtimeTalkWorkContext | undefined>();
  private continuations: (RealtimeTalkWorkContext | undefined)[] = [];
  private latestInputContext: RealtimeTalkWorkContext | undefined;
  private sequence = 0;

  constructor(private capture: () => RealtimeTalkWorkContext | undefined) {}

  private keep<T>(map: Map<string, T>, key: string, value: T) {
    map.set(key, value);
    if (map.size > 64) {
      map.delete(map.keys().next().value!);
    }
  }

  event(event: RealtimeServerEvent) {
    if (event.type === "input_audio_buffer.speech_started" && event.item_id) {
      if (!this.inputs.has(event.item_id)) {
        this.latestInputContext = this.capture();
        this.keep(this.inputs, event.item_id, {
          context: this.latestInputContext,
          committed: false,
        });
      }
    } else if (event.type === "input_audio_buffer.committed" && event.item_id) {
      const input = this.inputs.get(event.item_id);
      if (input) {
        input.committed = true;
      }
    } else if (event.type === "input_audio_buffer.cleared") {
      this.inputs.clear();
    } else if (event.type === "response.created" && event.response?.id) {
      if (this.responses.has(event.response.id)) {
        return;
      }
      const token = event.response.metadata?.openclaw_work_context;
      let context: RealtimeTalkWorkContext | undefined;
      if (typeof token === "string") {
        context = this.requests.get(token);
        this.requests.delete(token);
        if (context !== this.latestInputContext) {
          context = undefined;
        }
      } else {
        const pending = [...this.inputs.values()];
        const input = pending.length === 1 ? pending[0] : undefined;
        if (input?.committed) {
          context = input.context;
        }
        this.inputs.clear();
      }
      this.keep(this.responses, event.response.id, context);
    }
  }

  forResponse(id: string | undefined) {
    return id ? this.responses.get(id) : undefined;
  }

  continue(context: RealtimeTalkWorkContext | undefined) {
    this.continuations.push(context);
  }

  request() {
    const token = String(++this.sequence);
    const first = this.continuations[0];
    const context =
      first === this.latestInputContext && this.continuations.every((item) => item === first)
        ? first
        : undefined;
    this.continuations = [];
    this.keep(this.requests, token, context);
    return { metadata: { openclaw_work_context: token } };
  }

  reset() {
    this.inputs.clear();
    this.responses.clear();
    this.requests.clear();
    this.continuations = [];
    this.latestInputContext = undefined;
  }
}
