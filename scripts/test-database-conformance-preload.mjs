import "../test/helpers/postgres-pool-roots-preload.mjs";
import { setEnvironmentData } from "node:worker_threads";

const params = new URL(import.meta.url).searchParams;
const streaming = params.has("streaming-split");
const connection = streaming
  ? process.env.OPENCLAW_TEST_POSTGRES_WRITER_CREDENTIALS
  : params.get("connection");
if (!connection) {
  throw new Error("Database conformance preload requires a connection");
}
if (streaming) {
  const reader = process.env.OPENCLAW_TEST_POSTGRES_READER_CREDENTIALS;
  if (!reader) {
    throw new Error("Streaming split conformance preload requires a reader");
  }
  setEnvironmentData("openclaw.test.state.conformance.reader", reader);
  setEnvironmentData(
    "openclaw.test.state.conformance.multipleReaders",
    params.has("multiple-readers"),
  );
}
setEnvironmentData("openclaw.test.workboard.connection", connection);
setEnvironmentData("openclaw.test.state.conformance.connection", connection);
