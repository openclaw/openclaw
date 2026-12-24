import { createServer, type RequestListener, type Server } from "node:http";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";

export function listenBrowserHttpServer(
  app: RequestListener,
  port: number,
  host: string,
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    runInDetachedAsyncContext(() => server.listen(port, host));
  });
}
