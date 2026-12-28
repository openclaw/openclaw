export async function* responseRecords(response, stream) {
  const headers = [];
  for (let i = 0; i < response.rawHeaders.length; i += 2) {
    headers.push({ name: response.rawHeaders[i], value: response.rawHeaders[i + 1] });
  }
  const status = response.statusCode;
  if (!stream) {
    const body = [];
    for await (const chunk of response) {
      body.push(chunk);
    }
    yield { status, headers, bodyBase64: Buffer.concat(body).toString("base64") };
    return;
  }
  yield { type: "headers", status, headers };
  let seq = 1;
  for await (const chunk of response) {
    for (let start = 0; start < chunk.length; start += 65536) {
      const data = chunk.subarray(start, start + 65536);
      yield { type: "bodyDelta", seq: seq++, deltaBase64: data.toString("base64"), done: false };
    }
  }
  yield { type: "bodyDelta", seq, deltaBase64: "", done: true };
}
