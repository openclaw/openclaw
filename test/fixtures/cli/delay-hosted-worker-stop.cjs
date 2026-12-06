const { MessagePort, workerData } = require("node:worker_threads");

if (workerData?.sharedWorkerHost) {
  const postMessage = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...args) {
    if (message?.type === "stopped") {
      require("node:fs").writeSync(2, "delayed hosted worker stop\n");
      setTimeout(() => postMessage.call(this, message, ...args), 300);
      return;
    }
    return postMessage.call(this, message, ...args);
  };
}
