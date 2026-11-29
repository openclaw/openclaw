/** Only new, source-confirmed arrivals get a toast. Removing one source item retires its queued or visible card. */
export class InboxArrivals {
  private readonly cards = new Map<string, AbortController>();
  show(id: string, present: (signal: AbortSignal) => void) {
    if (this.cards.has(id)) {
      return;
    }
    const card = new AbortController();
    this.cards.set(id, card);
    present(card.signal);
  }
  retain(keep: (id: string) => boolean) {
    for (const [id, card] of this.cards) {
      if (!keep(id)) {
        card.abort();
        this.cards.delete(id);
      }
    }
  }
  clear() {
    this.retain(() => false);
  }
}
