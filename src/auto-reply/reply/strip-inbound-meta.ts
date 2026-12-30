export {
  extractInboundSenderLabel,
  stripInboundMetadata,
  stripLeadingInboundMetadata,
} from "./strip-inbound-meta-block.js";
export { hasInboundMetadataSentinel } from "./strip-inbound-meta-shared.js";
export {
  createInboundMetadataProbe,
  createInboundMetadataStreamProjector,
  inboundMetadataTextFilter,
} from "./strip-inbound-meta-stream.js";
