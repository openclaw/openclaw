import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  prepareSkillBundle,
  SKILL_LIBRARY_MAX_PATH_COMPONENTS,
} from "../../skills/library/bundle.js";
import { createSyntheticSourceInfo, type Skill } from "../../skills/loading/skill-contract.js";
import { projectSkillsPromptCatalog } from "../../skills/loading/skill-prompt-catalog.js";
import { resolveSkillTelemetrySource } from "../../skills/loading/source.js";
import { resolveAdmittedSkillInstructionPath } from "../../skills/runtime/resource-root.js";
import { prepareSkillResourceDelivery } from "../../skills/runtime/resources.js";
import { prepareSkillReadIndex } from "../../skills/runtime/skill-read-index.js";
import { clearSkillFileHost } from "../../skills/skill-file-host.js";
import type { SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { resolveSkillReadPath } from "../../skills/workspace-skill-read-path.js";
import { NODE_WORKER_WORKSPACE_STDIN_MAX_BYTES } from "../../worker/node-workspace-protocol.js";
import type { WorkerWorkspaceTunnelHandle } from "./tunnel-contract.js";
import {
  WORKER_ATTACHMENT_DIRECTORY_PATTERN,
  WORKER_ATTACHMENT_DIRECTORY_PREFIX,
} from "./workspace-path-exclusions.js";

type ResourceLocation = { directory: string; identity: string };
type ResourceChunk = {
  name: string;
  offset: number;
  size: number;
  hash: string;
  executable: boolean;
  data: string;
};
type ResourceOperation =
  | { op: "discover" }
  | { op: "init"; directory: string }
  | ({ op: "cleanup" } & ResourceLocation)
  | ({ op: "write"; files: ResourceChunk[] } & ResourceLocation);

const RESOURCE_SCRIPT = String.raw`
const fs=require('node:fs'), crypto=require('node:crypto');
const workspace=process.argv[1];
const identity=s=>String(s.dev)+':'+String(s.ino);
function enter(p,id){const s=fs.lstatSync(p,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink()||(id&&identity(s)!==id))throw Error('resource directory changed');process.chdir(p);if(identity(fs.statSync('.',{bigint:true}))!==identity(s))throw Error('resource directory changed');}
function cleanup(directory,id){
 enter(directory,id);
 // Keep the ignore marker until payload deletion succeeds, so partial cleanup cannot expose inputs to Git.
 for(const entry of fs.readdirSync('.'))if(entry!=='.gitignore')fs.rmSync(entry,{recursive:true});
 fs.rmSync('.gitignore');
 // Windows locks cwd against removal. Delete contents while pinned, then verify from its parent.
 enter(workspace);if(identity(fs.lstatSync(directory,{bigint:true}))!==id)throw Error('resource directory changed');fs.rmdirSync(directory);
}
function discover(){
 // Return one candidate to bound the reply. Discovery never deletes: an old SSH command can arrive late.
 for(const directory of fs.readdirSync('.').sort()){
  if(/^${WORKER_ATTACHMENT_DIRECTORY_PATTERN}$/.exec(directory)?.[0]!==directory)continue;
  const s=fs.lstatSync(directory,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink())continue;
  const id=identity(s);enter(directory,id);
  const marker=fs.lstatSync('.gitignore',{bigint:true,throwIfNoEntry:false});let owned=false;
  if(marker?.isFile()&&marker.nlink===1n&&marker.size===2n){
   const fd=fs.openSync('.gitignore',fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   try{
    const opened=fs.fstatSync(fd,{bigint:true});
    if(!opened.isFile()||opened.nlink!==1n||opened.size!==2n||identity(opened)!==identity(marker))throw Error('resource marker changed');
    const bytes=Buffer.alloc(3),length=fs.readSync(fd,bytes,0,bytes.length,0);
    const after=fs.lstatSync('.gitignore',{bigint:true});
    owned=after.isFile()&&after.nlink===1n&&identity(after)===identity(opened)&&after.mtimeNs===opened.mtimeNs&&after.ctimeNs===opened.ctimeNs&&length===2&&bytes.toString('utf8',0,length)==='*\n';
   }finally{fs.closeSync(fd);}
  }
  enter(workspace);if(owned)return directory+' '+id;
 }
 return '';
}
try {
 const input=fs.readFileSync(0);if(input.length>${NODE_WORKER_WORKSPACE_STDIN_MAX_BYTES})throw Error('resource request exceeds input limit');
 const request=JSON.parse(input.toString('utf8')),op=request?.op;
 const keys=op==='discover'?['op']:op==='init'?['op','directory']:op==='cleanup'?['op','directory','identity']:op==='write'?['op','directory','identity','files']:[];
 if(!request||typeof request!=='object'||Array.isArray(request)||!keys.length||Object.keys(request).length!==keys.length||keys.some(key=>!Object.hasOwn(request,key)))throw Error('invalid resource operation');
 const directory=request.directory;
 if(op!=='discover'&&(typeof directory!=='string'||/^${WORKER_ATTACHMENT_DIRECTORY_PATTERN}$/.exec(directory)?.[0]!==directory))throw Error('invalid resource directory');
 enter(workspace);
 if(op==='discover')process.stdout.write(discover());
 else if(op==='init'){fs.mkdirSync(directory,{mode:0o700});enter(directory);fs.chmodSync('.',0o700);fs.writeFileSync('.gitignore','*\n',{mode:0o400,flag:'wx'});process.stdout.write(identity(fs.statSync('.',{bigint:true})));}
 else {
  if(typeof request.identity!=='string'||request.identity.match(/^\d+:\d+$/)?.[0]!==request.identity)throw Error('invalid resource identity');
  if(op==='cleanup')cleanup(directory,request.identity);
  else {
   if(!Array.isArray(request.files)||!request.files.length)throw Error('invalid resource batch');
   const fields=['name','offset','size','hash','executable','data'];
   for(const file of request.files){
   // Every chunk re-enters the captured directory; a previous file may have entered a child path.
   enter(workspace);enter(directory,request.identity);
   if(!file||typeof file!=='object'||Array.isArray(file)||Object.keys(file).length!==fields.length||fields.some(key=>!Object.hasOwn(file,key)))throw Error('invalid resource chunk');
   const {name,offset,size,hash,executable,data}=file;
   if(typeof name!=='string'||typeof data!=='string'||typeof executable!=='boolean'||typeof hash!=='string'||hash.length!==64||!/^[a-f0-9]{64}$/.test(hash))throw Error('invalid resource chunk');
   // Bundle components cannot select Windows streams, drive-relative paths, aliases or devices.
   const parts=name.split('/');if(parts.some(p=>!p||p==='.'||p==='..'||/[\\:\x00]/.test(p)||/[ .]$/.test(p)||/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)||/^(conin|conout)\$$/i.test(p))||parts.length>${SKILL_LIBRARY_MAX_PATH_COMPONENTS + 1})throw Error('invalid resource path');
   for(const part of parts.slice(0,-1)){try{fs.mkdirSync(part,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}enter(part);}
   const bytes=Buffer.from(data,'base64');
   if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||size<0||size>1048576||offset+bytes.length>size||bytes.toString('base64')!==data)throw Error('invalid resource chunk');
   const fd=fs.openSync(parts.at(-1),fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW||0)|(offset===0?fs.constants.O_CREAT|fs.constants.O_EXCL:0),0o600);
   try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.size!==offset)throw Error('resource file changed');let n=0;while(n<bytes.length){const written=fs.writeSync(fd,bytes,n,bytes.length-n,offset+n);if(!written)throw Error('resource write stalled');n+=written;}
    if(offset+bytes.length===size){if(crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex')!==hash)throw Error('resource digest mismatch');fs.fchmodSync(fd,executable?0o500:0o400);fs.fsyncSync(fd);}
   }finally{fs.closeSync(fd);}
   }
  }
 }
}catch(e){process.stderr.write(String(e.message));process.exitCode=1;}
`;

export async function transferSkillResources(params: {
  snapshot?: SkillSnapshot;
  workspaceDir?: string;
  tunnel: Pick<WorkerWorkspaceTunnelHandle, "runWorkspaceCommand">;
  remoteWorkspaceDir: string;
  assertCurrent: () => void;
  assertRunCurrent?: () => void;
  signal?: AbortSignal;
  explicitSelections?: readonly import("../../skills/types.js").ExplicitSkillSelection[];
}) {
  const check = () => {
    params.signal?.throwIfAborted();
    params.assertRunCurrent?.();
    params.assertCurrent();
  };
  const preparedSources = new Map<string, Skill>();
  const delivery = await prepareSkillResourceDelivery(
    params.snapshot,
    check,
    params.explicitSelections,
    params.workspaceDir,
    (skill) => preparedSources.set(skill.name, skill),
  );
  const execute = async (operation: ResourceOperation) => {
    const cleanup = operation.op === "cleanup";
    const assertDispatchCurrent = cleanup ? params.assertCurrent : check;
    assertDispatchCurrent();
    const result = await params.tunnel.runWorkspaceCommand({
      argv: ["node", "-e", RESOURCE_SCRIPT, params.remoteWorkspaceDir],
      input: JSON.stringify(operation),
      transportRetry: "never",
      assertCurrent: assertDispatchCurrent,
      signal: cleanup ? undefined : params.signal,
      timeoutMs: cleanup ? 5000 : 60000,
    });
    if (operation.op !== "init") {
      assertDispatchCurrent();
    }
    if (result.termination !== "exit" || result.code !== 0) {
      throw new Error(
        `Skill resource ${cleanup ? "cleanup" : "transfer"} failed. Retry this turn after reconnecting the execution environment.`,
      );
    }
    return result.stdout;
  };
  const locationPattern = new RegExp(`^(${WORKER_ATTACHMENT_DIRECTORY_PATTERN}) (\\d+:\\d+)$`);
  for (;;) {
    const candidate = await execute({ op: "discover" });
    if (!candidate) {
      break;
    }
    const match = locationPattern.exec(candidate);
    if (!match || match[0] !== candidate) {
      throw new Error("Invalid skill resource location from execution environment.");
    }
    check();
    await execute({ op: "cleanup", directory: match[1]!, identity: match[2]! });
  }
  if (!delivery || !params.snapshot) {
    return undefined;
  }
  const directory = `${WORKER_ATTACHMENT_DIRECTORY_PREFIX}${randomUUID()}`;
  const identity = await execute({ op: "init", directory });
  if (identity.match(/^\d+:\d+$/)?.[0] !== identity) {
    throw new Error("Invalid skill resource location from execution environment.");
  }
  const location = { directory, identity };
  const cleanup = async () => {
    await execute({ op: "cleanup", ...location });
  };
  const pending: Extract<ResourceOperation, { op: "write" }> = {
    op: "write",
    ...location,
    files: [],
  };
  const emptyPendingBytes = Buffer.byteLength(JSON.stringify(pending));
  let pendingBytes = emptyPendingBytes;
  const flush = async () => {
    if (pending.files.length) {
      await execute(pending);
      pending.files = [];
      pendingBytes = emptyPendingBytes;
    }
  };
  const availableChunkBytes = (bytes: number) =>
    Math.floor((NODE_WORKER_WORKSPACE_STDIN_MAX_BYTES - bytes) / 4) * 3;
  try {
    check();
    const deliveredSourcePaths = new Map(
      delivery.skills.map((skill) => [skill.name, skill.sourcePath]),
    );
    const wasDelivered = (skill: Skill) => {
      const sourcePath = deliveredSourcePaths.get(skill.name);
      return skill.filePath === sourcePath || resolveSkillReadPath(skill) === sourcePath;
    };
    const resolvedSkills = (params.snapshot.resolvedSkills ?? []).filter(
      (skill) => skill.filePath.startsWith("node://") || wasDelivered(skill),
    );
    const skippedSkillNames = new Set(
      (params.snapshot.resolvedSkills ?? [])
        .filter((skill) => !skill.filePath.startsWith("node://") && !wasDelivered(skill))
        .map((skill) => skill.name),
    );
    const retainedSkillNames = new Set([
      ...resolvedSkills.map((skill) => skill.name),
      ...delivery.skills.map((skill) => skill.name),
    ]);
    const skills = params.snapshot.skills.filter(
      (skill) => !skippedSkillNames.has(skill.name) || retainedSkillNames.has(skill.name),
    );
    const deliveredSkills: NonNullable<SkillSnapshot["resolvedSkills"]> = [];
    const mounts: Array<{ hostPath: string; containerPath: string }> = [];
    const skillUsagePaths: SkillUsagePath[] = [];
    for (const [index, skill] of delivery.skills.entries()) {
      const bundle = prepareSkillBundle(skill.files);
      for (const file of bundle.files) {
        let offset = 0;
        do {
          const chunk: ResourceChunk = {
            name: `${index}/${file.path}`,
            offset,
            size: file.sizeBytes,
            hash: file.sha256,
            executable: file.executable,
            data: "",
          };
          const chunkBaseBytes = Buffer.byteLength(JSON.stringify(chunk));
          let separatorBytes = pending.files.length > 0 ? 1 : 0;
          let chunkBytes = availableChunkBytes(pendingBytes + separatorBytes + chunkBaseBytes);
          if (chunkBytes <= 0) {
            await flush();
            separatorBytes = 0;
            chunkBytes = availableChunkBytes(pendingBytes + chunkBaseBytes);
          }
          if (chunkBytes <= 0) {
            throw new Error("Skill resource metadata exceeds the transfer limit.");
          }
          const bytes = file.bytes.subarray(offset, offset + chunkBytes);
          chunk.data = bytes.toString("base64");
          pending.files.push(chunk);
          pendingBytes += separatorBytes + chunkBaseBytes + chunk.data.length;
          offset += bytes.length;
          if (offset < file.bytes.length) {
            await flush();
          }
        } while (offset < file.bytes.length);
      }
      const selectedIndex = resolvedSkills.findIndex(
        (candidate) => candidate.name === skill.name && wasDelivered(candidate),
      );
      const selected = resolvedSkills[selectedIndex];
      const sourceSkill =
        selected ??
        params.snapshot.discoverySkills?.find((candidate) => candidate.name === skill.name);
      const source =
        sourceSkill ??
        params.snapshot.skills.find((candidate) => candidate.name === skill.name)?.source ??
        preparedSources.get(skill.name);
      const sourceFile = source?.filePath ?? skill.sourcePath;
      const sourceBase =
        sourceSkill?.baseDir ?? (sourceFile ? path.dirname(sourceFile) : undefined);
      if (!sourceBase || !sourceFile) {
        throw new Error("Resource source path missing.");
      }
      const remoteBase = `${params.remoteWorkspaceDir.replaceAll("\\", "/")}/${directory}/${index}`;
      mounts.push({ hostPath: sourceBase, containerPath: remoteBase });
      const filePath = `${remoteBase}/SKILL.md`;
      const sourceReadPath = resolveSkillReadPath({
        ...source,
        name: skill.name,
        filePath: sourceFile,
      });
      const usage: SkillUsagePath = {
        skillName: skill.name,
        skillSource: resolveSkillTelemetrySource(sourceSkill ?? {}),
        skillFile: sourceFile,
        readPath: filePath,
        fileHost: source?.fileHost,
        resourceScope: source?.resourceScope,
        ...(sourceReadPath !== sourceFile ? { sourceReadPath } : {}),
      };
      skillUsagePaths.push(usage);
      const canonicalSourceFile = sourceSkill && resolveAdmittedSkillInstructionPath(sourceSkill);
      for (const sourcePath of new Set([skill.sourcePath, canonicalSourceFile])) {
        if (sourcePath && sourcePath !== sourceFile && sourcePath !== sourceReadPath) {
          skillUsagePaths.push({ ...usage, skillFile: sourcePath });
        }
      }
      const delivered = clearSkillFileHost({
        ...sourceSkill,
        resourceScope: source?.resourceScope,
        name: skill.name,
        description: skill.description,
        disableModelInvocation: sourceSkill?.disableModelInvocation ?? skill.modelVisible === false,
        filePath,
        baseDir: remoteBase,
        source: sourceSkill?.source ?? "openclaw-resources",
        sourceInfo:
          sourceSkill?.sourceInfo ??
          createSyntheticSourceInfo(filePath, {
            source: "openclaw-resources",
            baseDir: remoteBase,
          }),
        contentHash: bundle.revision,
        readContent: bundle.files.find((file) => file.path === "SKILL.md")!.bytes.toString("utf8"),
      });
      delete delivered.locationNote;
      deliveredSkills.push(delivered);
      if (selected) {
        resolvedSkills[selectedIndex] = delivered;
      }
    }
    await flush();
    check();
    const prompt = projectSkillsPromptCatalog(params.snapshot.prompt, resolvedSkills);
    const snapshot = {
      ...params.snapshot,
      skills,
      resolvedSkills,
      discoverySkills: [
        ...deliveredSkills.filter((skill) => !skill.disableModelInvocation),
        ...(params.snapshot.discoverySkills ?? resolvedSkills).filter(
          (skill) => skill.filePath.startsWith("node://") && !skill.disableModelInvocation,
        ),
      ],
      prompt,
    };
    prepareSkillReadIndex(snapshot);
    return {
      source: params.snapshot,
      snapshot,
      mounts,
      skillUsagePaths,
      assertCurrent: check,
      cleanup,
    };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
