import type { MsgContext } from "../auto-reply/templating.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Core and bundled SDK chunks share this binding. A spread keeps it; wire data does not.
const directInput = Symbol.for("openclaw.directChannelInput");
type InputContext = MsgContext & { [directInput]?: object };
const inputs = resolveGlobalSingleton(
  directInput,
  () => new WeakMap<object, ReturnType<typeof messageKey>>(),
);

function messageKey(ctx: MsgContext) {
  return [
    ctx.OriginatingChannel,
    ctx.AccountId,
    ctx.SenderId,
    ctx.MessageSid,
    ctx.RawBody,
  ] as const;
}

export function markDirectChannelUserMessage(ctx: InputContext): void {
  const token = {};
  inputs.set(token, messageKey(ctx));
  ctx[directInput] = token;
}

export function readDirectChannelInputProvenance(ctx: InputContext) {
  const token = ctx[directInput];
  const binding = token && inputs.get(token);
  if (!binding || ctx.InternalTurnSource) {
    return undefined;
  }
  const current = messageKey(ctx);
  return binding.every((part, index) => part === current[index])
    ? { kind: "external_user" as const }
    : undefined;
}
