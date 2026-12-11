import { serveWorkerTasks } from "../infra/worker-task-server.js";
import {
  prepareRemoteModelCatalog,
  type RemoteCatalogPreparationInput,
  type RemoteCatalogPreparationResult,
} from "./remote-refresh-prepare.js";

serveWorkerTasks<RemoteCatalogPreparationResult, RemoteCatalogPreparationInput>(
  prepareRemoteModelCatalog,
  {
    transferList: (result) => (result.kind === "download" ? [result.bundleJsonBytes.buffer] : []),
  },
);
