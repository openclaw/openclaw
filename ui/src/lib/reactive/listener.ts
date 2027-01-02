type NativeEventMap<T> = (T extends Window | typeof globalThis
  ? WindowEventMap
  : T extends Document
    ? DocumentEventMap
    : T extends HTMLElement
      ? HTMLElementEventMap
      : T extends MediaQueryList
        ? MediaQueryListEventMap
        : T extends VisualViewport
          ? VisualViewportEventMap
          : T extends ServiceWorkerContainer
            ? ServiceWorkerContainerEventMap
            : T extends MessagePort
              ? MessagePortEventMap
              : T extends WebSocket
                ? WebSocketEventMap
                : T extends Worker
                  ? WorkerEventMap
                  : T extends RTCDataChannel
                    ? RTCDataChannelEventMap
                    : T extends RTCPeerConnection
                      ? RTCPeerConnectionEventMap
                      : T extends MediaStreamTrack
                        ? MediaStreamTrackEventMap
                        : T extends FileReader
                          ? FileReaderEventMap
                          : T extends Navigation
                            ? NavigationEventMap
                            : Record<string, Event>) &
  Record<string, Event>;

export function listen<
  T extends Pick<EventTarget, "addEventListener" | "removeEventListener">,
  K extends string,
>(
  target: T,
  type: K,
  handler: ((event: NativeEventMap<T>[K]) => void) | EventListenerObject,
  options?: boolean | AddEventListenerOptions,
) {
  // SAFETY: The target's native event map supplies the callback's event type.
  const listener = handler as EventListenerOrEventListenerObject;
  target.addEventListener(type, listener, options);
  return () => target.removeEventListener(type, listener, options);
}

export function createSharedEventObserver(type: string, capture?: boolean) {
  return createSharedObserver<EventTarget, []>((target, deliver) =>
    listen(target, type, () => deliver(), capture),
  );
}

export function createSharedObserver<T extends EventTarget, Args extends unknown[]>(
  start: (target: T, deliver: (...args: Args) => void) => () => void,
) {
  type Subscription = { callback: (...args: Args) => void };
  type EventPool = { subscribers: Set<Subscription>; stop: () => void };
  const pools = new WeakMap<T, EventPool>();
  return (target: T, callback: (...args: Args) => void) => {
    let pool = pools.get(target);
    if (!pool) {
      const subscribers = new Set<Subscription>();
      pool = {
        subscribers,
        stop: start(target, (...args) => {
          const delivery = [...subscribers];
          for (const subscriber of delivery) {
            if (!subscribers.has(subscriber)) {
              continue;
            }
            try {
              subscriber.callback(...args);
            } catch (error) {
              reportError(error);
            }
          }
        }),
      };
      pools.set(target, pool);
    }
    const subscription = { callback };
    pool.subscribers.add(subscription);
    return () => {
      if (pool.subscribers.delete(subscription) && pool.subscribers.size === 0) {
        pool.stop();
        pools.delete(target);
      }
    };
  };
}
