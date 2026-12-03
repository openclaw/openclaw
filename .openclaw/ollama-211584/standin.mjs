import {createServer} from "node:http";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";
const root=resolve(".openclaw/ollama-211584");
mkdirSync(root+"/workspace/memory",{recursive:true});
writeFileSync(root+"/workspace/memory/plan.md","# Zebra migration plan\n\nThe zebra migration plan ships on Friday.\n");
writeFileSync(root+"/mode","ok");
const server=createServer(async(req,res)=>{
 const mode=readFileSync(root+"/mode","utf8").trim();
 console.log(req.method,req.url,mode);
 if(req.url==="/api/tags"){
  if(mode==="timeout") return;
  res.writeHead(mode==="503"?503:mode==="404"?404:200,{"content-type":"application/json"});
  res.end(JSON.stringify({models:[{name:"nomic-embed-text:latest",...(mode==="no-digest"?{}:{digest:mode==="changed"?"digest-b":"digest-a"})}]})); return;
 }
 let body="";for await(const chunk of req)body+=chunk;
 if(req.url==="/api/embed"){
  const data=JSON.parse(body);const input=Array.isArray(data.input)?data.input:[data.input];
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify({embeddings:input.map(()=>Array.from({length:768},(_,i)=>i===0?1:0))}));return;
 }
 res.writeHead(404);res.end();
});
const fixedPort=process.argv[2]?Number(process.argv[2]):0;
server.listen(fixedPort,"127.0.0.1",()=>{
 const port=server.address().port;
 writeFileSync(root+"/port",String(port));
 const cfg={agents:{defaults:{workspace:root+"/workspace"},entries:{main:{}}},gateway:{mode:"local",port:18793,auth:{mode:"token",token:"isolated-ollama-proof-token"}},memory:{search:{provider:"ollama",model:"nomic-embed-text",fallback:"none",query:{minScore:0}}},models:{providers:{ollama:{baseUrl:"http://127.0.0.1:"+port,api:"ollama",apiKey:"ollama-local",models:[]}}}};
 writeFileSync(root+"/config.json",JSON.stringify(cfg,null,2));console.log("READY",port);
});
