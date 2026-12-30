function defineMarkdownDiagramViewport(): void {
  if (typeof customElements === "undefined" || customElements.get("openclaw-diagram-viewport")) {
    return;
  }

  class MarkdownDiagramViewport extends HTMLElement {
    private readonly observer = new ResizeObserver(() => {
      if (this.scrollWidth > this.clientWidth) {
        this.setAttribute("tabindex", "0");
        this.setAttribute("role", "group");
        this.setAttribute("aria-label", this.getAttribute("label") ?? "");
      } else {
        this.removeAttribute("tabindex");
        this.removeAttribute("role");
        this.removeAttribute("aria-label");
      }
    });

    connectedCallback(): void {
      this.observer.observe(this);
      if (this.firstElementChild) {
        this.observer.observe(this.firstElementChild);
      }
    }

    disconnectedCallback(): void {
      this.observer.disconnect();
    }
  }

  customElements.define("openclaw-diagram-viewport", MarkdownDiagramViewport);
}

defineMarkdownDiagramViewport();
