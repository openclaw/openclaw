export const imageMarkdownDeliveryCases = [1, 2, 3].flatMap((count) =>
  [
    { destination: "https", url: "https://example.com/diagram.png" },
    {
      destination: "nested",
      url: "https://example.com/dir/diagram_(1).png?size=2#view",
    },
    { destination: "http", url: "http://example.com/diagram.png" },
  ].flatMap(({ destination, url }) =>
    [false, true].map((labeled) => {
      const labels = Array.from({ length: count }, (_, index) => `Diagram ${index + 1}`);
      const text = labels.map((label) => `![${labeled ? label : ""}](${url})`).join("");
      return {
        name: `${count} ${destination} ${labeled ? "labeled" : "unlabeled"} images`,
        text,
        expected: labeled ? labels.join("") : text,
      };
    }),
  ),
);
