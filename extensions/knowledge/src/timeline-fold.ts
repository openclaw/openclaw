const RECENT_TIMELINE_ENTRIES = 5;

const entryDate = (item: Element) =>
  /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(
    item
      .querySelector(":scope > strong:first-child, :scope > p:first-child > strong:first-child")
      ?.textContent?.trim() ?? "",
  );

const monthLabel = (year: string, month: string) =>
  new Date(Number(year), Number(month) - 1, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });

export function foldTimeline(root: HTMLElement) {
  for (const heading of root.querySelectorAll("h2")) {
    if (heading.textContent?.trim().toLowerCase() !== "timeline") {
      continue;
    }
    const lists: HTMLUListElement[] = [];
    for (
      let node = heading.nextElementSibling;
      node && node.tagName !== "H2";
      node = node.nextElementSibling
    ) {
      if (node.tagName === "UL") {
        // SAFETY: an element whose tagName is "UL" is an HTML ul element.
        lists.push(node as HTMLUListElement);
      }
    }
    const items = lists.flatMap((list) => [...list.children]);
    if (items.length <= RECENT_TIMELINE_ENTRIES + 2) {
      continue;
    }
    const dates = items.map(entryDate);
    const dated = dates.every(Boolean);
    const order = items.map((item, index) => ({ item, date: dates[index] }));
    if (dated) {
      order.sort((a, b) =>
        [b.date![1], b.date![2], b.date![3] ?? "00"]
          .join("")
          .localeCompare([a.date![1], a.date![2], a.date![3] ?? "00"].join("")),
      );
    }
    const [first, ...rest] = lists;
    for (const list of rest) {
      list.remove();
    }
    first!.replaceChildren(...order.slice(0, RECENT_TIMELINE_ENTRIES).map((entry) => entry.item));
    let anchor: Element = first!,
      group: HTMLUListElement | undefined,
      groupKey = "";
    for (const { item, date } of order.slice(RECENT_TIMELINE_ENTRIES)) {
      const key = dated ? `${date![1]}-${date![2]}` : "earlier";
      if (key !== groupKey || !group) {
        groupKey = key;
        const details = document.createElement("details"),
          summary = document.createElement("summary");
        details.className = "knowledge-timeline-group";
        group = document.createElement("ul");
        details.append(summary, group);
        anchor.after(details);
        anchor = details;
      }
      group.append(item);
    }
    for (const details of root.querySelectorAll<HTMLDetailsElement>(".knowledge-timeline-group")) {
      const list = details.querySelector("ul")!,
        sample = list.firstElementChild!,
        date = entryDate(sample),
        count = list.children.length;
      details.querySelector("summary")!.textContent =
        `${dated && date ? monthLabel(date[1]!, date[2]!) : "Earlier"} · ${count} ${count === 1 ? "entry" : "entries"}`;
    }
  }
  return root;
}
