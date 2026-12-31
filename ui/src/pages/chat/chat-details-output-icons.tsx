import type { ArtifactSummary } from "../../../../packages/gateway-protocol/src/schema/artifacts.js";
import { Icon } from "../../components/solid/icon.tsx";
import { AttachmentFavicon } from "./components/chat-attachment-favicon.tsx";

export const detailsOutputsIcons = {
  renderArtifactIcon: (artifact: ArtifactSummary) => (
    <AttachmentFavicon filename="" mimeType={artifact.mimeType} />
  ),
  renderViewAllIcon: () => <Icon name="folders" />,
};
