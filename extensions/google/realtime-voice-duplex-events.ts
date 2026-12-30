import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";

// GenAI 3.9's WebSocket forwards all events. Its public TypeScript union predates
// the Duplex wire events, so validate the fields consumed by the bridge.
const transcriptId = z.string().min(1);
const eventSchema = z.discriminatedUnion("event_type", [
  z.object({ event_type: z.literal("interaction.connected") }),
  z.object({ event_type: z.literal("interaction.requires_reconnection") }),
  z.object({ event_type: z.literal("interaction.cancelled") }),
  z.object({
    event_type: z.literal("interaction.completed"),
    status: z.object({ code: z.number().optional() }).optional(),
  }),
  z.object({ event_type: z.literal("error") }),
  z.object({ event_type: z.literal("output.audio.append"), data: z.string().min(1) }),
  z.object({
    event_type: z.literal("output.transcript.start"),
    transcript_id: transcriptId,
    source: z.enum(["model", "user"]).optional(),
  }),
  z.object({
    event_type: z.literal("output.transcript.delta"),
    transcript_id: transcriptId,
    text: z.string().optional(),
    transcription_type: z.enum(["interim", "final"]).optional(),
  }),
  z.object({ event_type: z.literal("output.transcript.stop"), transcript_id: transcriptId }),
  z.object({
    event_type: z.literal("function_call"),
    call_id: z.string().min(1),
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
]);
const handledEvents = new Set<string>(
  eventSchema.options.map((option) => option.shape.event_type.value),
);

export class GoogleDuplexError extends Error {}

export type GoogleDuplexEvent = z.infer<typeof eventSchema>;

export function parseGoogleDuplexEvent(input: unknown): GoogleDuplexEvent | undefined {
  if (!isRecord(input) || typeof input.event_type !== "string") {
    throw new GoogleDuplexError("Invalid Gemini Live Duplex event");
  }
  if (!handledEvents.has(input.event_type)) {
    return undefined;
  }
  const result = eventSchema.safeParse(input);
  if (!result.success) {
    throw new GoogleDuplexError(`Invalid Gemini Live Duplex ${input.event_type} event`);
  }
  return result.data;
}
