import http.server, threading, json, os, pathlib, subprocess, re, sys, time
ROOT = pathlib.Path(__file__).resolve().parent
phase = sys.argv[1]
server_limit = int(sys.argv[2]) if len(sys.argv) > 2 else 65536
out = ROOT / phase
out.mkdir(exist_ok=True)
requests = []
class Server(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        body = {"object":"list","data":[{"id":"served-model","object":"model","owned_by":"fixture"}]}
        data = json.dumps(body).encode()
        self.send_response(200); self.send_header("Content-Type","application/json"); self.end_headers(); self.wfile.write(data)
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length","0"))))
        limit = body.get("max_completion_tokens", body.get("max_tokens"))
        status = 400 if limit and limit > server_limit else 200
        item = {"path":self.path,"model":body.get("model"),"max_completion_tokens":body.get("max_completion_tokens"),"max_tokens":body.get("max_tokens"),"stream":body.get("stream"),"status":status}
        requests.append(item)
        with (out/"requests.jsonl").open("a") as f: f.write(json.dumps(item)+"\n")
        if status == 400:
            data = {"error":{"message":f"This model's maximum context length is {server_limit} tokens; requested completion budget {limit}.","type":"invalid_request_error","code":"context_length_exceeded"}}
            self.send_response(status); self.send_header("Content-Type","application/json"); self.end_headers(); self.wfile.write(json.dumps(data).encode()); return
        common = {"id":"chatcmpl-fixture","created":int(time.time()),"model":body.get("model","served-model")}
        self.send_response(200)
        if body.get("stream"):
            self.send_header("Content-Type","text/event-stream"); self.end_headers()
            for chunk in [
                {**common,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"pong"},"finish_reason":None}]},
                {**common,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":1,"total_tokens":10}},
            ]: self.wfile.write(("data: "+json.dumps(chunk)+"\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.send_header("Content-Type","application/json"); self.end_headers()
            self.wfile.write(json.dumps({**common,"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":1,"total_tokens":10}}).encode())
server = http.server.ThreadingHTTPServer(("127.0.0.1",0),Server)
threading.Thread(target=server.serve_forever, daemon=True).start()
baseurl = f"http://127.0.0.1:{server.server_port}/v1"
results = []
try:
    for provider in ("vllm","sglang"):
        home = out / provider
        state = home / ".openclaw"
        state.mkdir(parents=True,exist_ok=True)
        configpath = state / "openclaw.json"
        config = {
            "agents":{"defaults":{"model":{"primary":f"{provider}/served-model"},"workspace":str(home/"workspace")}},
            "gateway":{"mode":"local","port":0},
            "models":{"providers":{provider:{"baseUrl":baseurl,"api":"openai-completions","apiKey":"fixture-key","maxTokens":4096,"timeoutSeconds":1234,"headers":{"X-Setup-Fixture":"retained"},
              "models":[{"id":"served-model","name":"Served model","contextWindow":128000,"maxTokens":8192},
                        {"id":"other-model","name":"Other model","contextWindow":65536,"maxTokens":2048}]}}}}
        # Gateway requires a valid configured port even for local-only inference.
        config["gateway"]["port"] = 18789
        configpath.write_text(json.dumps(config,indent=2))
        env = {k:v for k,v in os.environ.items() if k in ("PATH","TMPDIR","LANG")}
        env.update(HOME=str(home),OPENCLAW_HOME=str(home),OPENCLAW_STATE_DIR=str(state),OPENCLAW_CONFIG_PATH=str(configpath),XDG_CACHE_HOME="/tmp/198178-proof-cache",OPENCLAW_VITEST_RUNTIME="node",RAYON_NUM_THREADS="4",NO_COLOR="1")
        def run(label,args):
            start = len(requests)
            cli = ["node", "/tmp/198178-stable/node_modules/openclaw/openclaw.mjs"] if phase.startswith("upgrade") and label == "baseline" else ["pnpm","openclaw"]
            p = subprocess.run([*cli,*args],cwd="/workspace",env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=360)
            (home/(label+".log")).write_text(p.stdout)
            record={"provider":provider,"step":label,"exit":p.returncode,"requests":requests[start:]}
            results.append(record); print(json.dumps(record),flush=True)
            return p
        run("baseline",["infer","model","run","--local","--agent","main","--prompt","Say hi"])
        onboard = run("onboard",["onboard","--non-interactive","--accept-risk","--mode","local","--auth-choice",provider,"--custom-base-url",baseurl,"--custom-api-key","fixture-key","--custom-model-id","served-model","--skip-channels","--skip-daemon","--skip-health","--skip-hooks","--skip-search","--skip-skills","--skip-ui","--skip-bootstrap"])
        match = re.search(r"models auth activate\s+['\"]?([^\s'\"\x1b]+)",onboard.stdout)
        if match: run("activate",["models","auth","activate",match.group(1),"--agent","main"])
        else: print(provider+" no activation instruction: "+onboard.stdout[-1800:],flush=True)
        run("after",["infer","model","run","--local","--agent","main","--prompt","Say hi"])
        actual = json.loads(configpath.read_text())["models"]["providers"][provider]
        results.append({"provider":provider,"configAfter":actual})
        print(json.dumps(results[-1]),flush=True)
finally:
    server.shutdown(); server.server_close()
    (out/"summary.json").write_text(json.dumps(results,indent=2))
