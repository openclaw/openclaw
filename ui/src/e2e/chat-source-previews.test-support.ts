export const sourcePreviewFixture = {
  sessionKey: "agent:main:dashboard:source-previews",
  runId: "source-preview-research",
  checklistUrl: "https://cycling.example.com/weekend-checklist",
  forecastUrl: "https://weather.example.org/weekend",
  checklistTitle: "Weekend packing checklist",
  forecastTitle: "Weekend cycling forecast",
  answer:
    "Pack a repair kit, lights, and a waterproof layer from the [weekend checklist](https://cycling.example.com/weekend-checklist). " +
    "Check the [wind and rain forecast](https://weather.example.org/weekend) before leaving.",
};

export function sourcePreviewHistory(sessionUrl: string) {
  const fixture = sourcePreviewFixture;
  const start = Date.UTC(2026, 8, 14, 12, 0);
  const message = (seq: number, role: string, text: string, extra = {}) => ({
    __openclaw: { id: `source-preview-${seq}`, seq, runId: fixture.runId },
    timestamp: start + seq * 5_000,
    role,
    content: [{ type: "text", text }],
    ...extra,
  });
  const toolExchange = (seq: number, id: string, name: string, args: object, details: object) => [
    message(seq, "assistant", "", {
      content: [{ type: "toolCall", id, name, arguments: args }],
    }),
    message(seq + 1, "toolResult", JSON.stringify(details), {
      toolCallId: id,
      toolName: name,
      details,
    }),
  ];
  const search = {
    kind: "results",
    query: "weekend cycling checklist and weather",
    results: [
      { title: fixture.checklistTitle, url: fixture.checklistUrl },
      {
        title: fixture.forecastTitle,
        url: fixture.forecastUrl,
        snippet: "A light headwind on Saturday, with rain arriving on Sunday afternoon.",
      },
      {
        title: "City bike rentals",
        url: "https://rentals.example.com/",
      },
      { title: "Trip planning session", url: sessionUrl },
      {
        title: "Route planner issue",
        url: "https://github.com/example/route-planner/issues/42",
      },
    ],
  };
  const page = {
    url: fixture.checklistUrl,
    finalUrl: fixture.checklistUrl,
    title: fixture.checklistTitle,
    text: "Bring a spare tube, tire levers, a pump, front and rear lights, and a waterproof layer. Carry enough water for the route.",
    status: 200,
  };
  return [
    message(1, "user", "Help me pack for a weekend bike trip."),
    ...toolExchange(2, "source-search", "web_search", { query: search.query }, search),
    ...toolExchange(4, "source-fetch", "web_fetch", { url: fixture.checklistUrl }, page),
    message(
      6,
      "assistant",
      fixture.answer +
        `\n\nRelated: [trip planning session](${sessionUrl}) · [route planner issue](https://github.com/example/route-planner/issues/42).`,
      { phase: "final_answer", stopReason: "stop" },
    ),
  ];
}
