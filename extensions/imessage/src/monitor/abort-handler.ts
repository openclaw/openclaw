export function attachIMessageMonitorAbortHandler(params: {
  abortSignal?: AbortSignal;
  client: {
    request: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    stop: () => Promise<void>;
  };
  getSubscriptionId: () => number | null;
}): () => void {
  const abort = params.abortSignal;
  if (!abort) {
    return () => {};
  }

  const onAbort = () => {
    const subscriptionId = params.getSubscriptionId();
    if (subscriptionId) {
      void params.client
        .request("watch.unsubscribe", {
          subscription: subscriptionId,
        })
        .catch(() => {});
    }
    void params.client.stop().catch(() => {});
  };

  abort.addEventListener("abort", onAbort, { once: true });
  return () => abort.removeEventListener("abort", onAbort);
}
