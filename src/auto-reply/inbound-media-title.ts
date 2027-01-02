import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export function resolveInboundMediaTitleObserver(ctx: object) {
  const titles = resolveGlobalSingleton(
    Symbol.for("openclaw.inboundMediaTitles"),
    () => new WeakMap<object, (source: string) => void>(),
  );
  const publish = titles.get(ctx);
  if (!publish) {
    return undefined;
  }
  return (source: string) => {
    if (titles.get(ctx) === publish) {
      titles.delete(ctx);
      publish(source);
    }
  };
}
