export const completedSse = (params?: {
  status?: string;
  usage?: Record<string, number> | null;
}): string =>
  `data: ${JSON.stringify({
    event_type: "interaction.completed",
    interaction: {
      status: params?.status ?? "completed",
      ...(params?.usage === null
        ? {}
        : {
            usage: params?.usage ?? {
              total_input_tokens: 1,
              total_output_tokens: 1,
              total_tokens: 2,
            },
          }),
    },
  })}\n\n`;
