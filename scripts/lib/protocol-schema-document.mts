export type ProtocolMethodMetadata = {
  name: string;
  scope: string;
  since?: string;
};

export type ProtocolSchemaDocument = ReturnType<typeof buildProtocolSchemaDocument>;

export const REQUIRED_PROTOCOL_DEFINITIONS = [
  "ConnectParams",
  "RequestFrame",
  "ResponseFrame",
  "EventFrame",
] as const;

const FRAME_DEFINITIONS_BY_TYPE = [
  ["req", "RequestFrame"],
  ["res", "ResponseFrame"],
  ["event", "EventFrame"],
] as const;

const definitionRef = (definition: string) => `#/definitions/${definition}`;
const FRAME_REFS = FRAME_DEFINITIONS_BY_TYPE.map(([, definition]) => definitionRef(definition));
const FRAME_DISCRIMINATOR_MAPPING = Object.fromEntries(
  FRAME_DEFINITIONS_BY_TYPE.map(([frameType, definition]) => [
    frameType,
    definitionRef(definition),
  ]),
);

export function buildProtocolSchemaDocument(params: {
  methods: readonly ProtocolMethodMetadata[];
  schemas: Record<string, unknown>;
}) {
  const document = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "https://openclaw.ai/protocol.schema.json",
    title: "OpenClaw Gateway Protocol",
    description: "Handshake, request/response, and event frames for the Gateway WebSocket.",
    oneOf: FRAME_REFS.map((ref) => ({ $ref: ref })),
    discriminator: {
      propertyName: "type",
      mapping: FRAME_DISCRIMINATOR_MAPPING,
    },
    methods: Object.fromEntries<Omit<ProtocolMethodMetadata, "name">>(
      params.methods.map(({ name, scope, since }) => [
        name,
        since === undefined ? { scope } : { since, scope },
      ]),
    ),
    definitions: params.schemas,
  };
  return structuredClone(document);
}

export function assertProtocolSchemaDocument(document: ProtocolSchemaDocument): void {
  const problems = REQUIRED_PROTOCOL_DEFINITIONS.filter(
    (definition) => !Object.hasOwn(document.definitions, definition),
  ).map((definition) => `definition ${definition} is missing`);
  if (JSON.stringify(document.oneOf.map((entry) => entry.$ref)) !== JSON.stringify(FRAME_REFS)) {
    problems.push(`frame oneOf must list ${FRAME_REFS.join(", ")}`);
  }
  if (
    JSON.stringify(document.discriminator.mapping) !== JSON.stringify(FRAME_DISCRIMINATOR_MAPPING)
  ) {
    problems.push(`type discriminator must map ${JSON.stringify(FRAME_DISCRIMINATOR_MAPPING)}`);
  }
  if (Object.keys(document.methods).length === 0) {
    problems.push("method metadata is empty");
  }
  if (problems.length > 0) {
    throw new Error(`published protocol schema contract violated: ${problems.join("; ")}`);
  }
}
