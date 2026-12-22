/** Listeners run inside session reads; one that throws must not turn an accepted read into a failed one. */
export function deliverToSessionListener(deliver: () => void): void {
  try {
    deliver();
  } catch (error) {
    console.error("[sessions] listener error:", error);
  }
}
