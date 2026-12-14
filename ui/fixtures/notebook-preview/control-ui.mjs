// The E2E server prepends the packaged Markdown parser source to this browser entry.
function renderNotebook(createMarkdown) {
  const root = document.getElementById("file-preview");
  const { filename, bytes } = globalThis.openclawFilePreview;
  const markdown = createMarkdown({ html: false, linkify: false });
  // Previews must not navigate or fetch remote notebook images.
  markdown.renderer.rules.link_open = () => "";
  markdown.renderer.rules.link_close = () => "";
  markdown.renderer.rules.image = (tokens, index) =>
    markdown.utils.escapeHtml(tokens[index].content);
  function append(parent, tag, text) {
    const element = document.createElement(tag);
    element.textContent = text;
    parent.append(element);
    return element;
  }
  function readText(value) {
    if (typeof value === "string") {
      return value.slice(0, 16000);
    }
    return Array.isArray(value)
      ? value
          .filter((part) => typeof part === "string")
          .join("")
          .slice(0, 16000)
      : "";
  }
  append(root, "h1", filename);
  try {
    const notebook = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (notebook?.nbformat !== 4 || !Array.isArray(notebook.cells)) {
      throw new Error("Unsupported notebook");
    }
    for (const [index, cell] of notebook.cells.slice(0, 100).entries()) {
      const kind = ["markdown", "code", "raw"].includes(cell?.cell_type)
        ? cell.cell_type
        : "unknown";
      const section = append(root, "section", "");
      append(section, "h2", `Cell ${index + 1}: ${kind}`);
      const source = readText(cell?.source);
      if (kind === "markdown") {
        const content = append(section, "div", "");
        content.innerHTML = markdown.render(source);
      } else {
        append(section, "pre", source);
      }
      if (kind === "code" && Array.isArray(cell.outputs)) {
        for (const output of cell.outputs.slice(0, 10)) {
          const text = readText(output?.text ?? output?.data?.["text/plain"]);
          if (text) {
            const saved = append(section, "pre", text);
            saved.setAttribute("aria-label", "Saved output");
          }
        }
      }
    }
    if (notebook.cells.length > 100) {
      append(
        root,
        "p",
        "Showing the first 100 cells. Download the original for the full notebook.",
      );
    }
  } catch {
    append(root, "p", "This notebook could not be previewed. Download the original to open it.");
  }
}

export default {
  id: "notebook-preview-fixture",
  activate(host) {
    return host.ui.registerFilePreviewRenderer?.({
      id: "notebook",
      version: 1,
      extensions: [".ipynb"],
      script: `(() => {
        const module = { exports: {} };
        const exports = module.exports;
        ${markdownBrowserSource}
        (${renderNotebook.toString()})(module.exports);
      })();`,
    });
  },
};
