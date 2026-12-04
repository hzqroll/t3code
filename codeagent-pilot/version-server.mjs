import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
const sha=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
const build=createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
const deploymentId=randomUUID(),generation=deploymentId;
createServer(async(req,res)=>{
  if(req.url==="/version")return res.end(JSON.stringify({sha,build,deploymentId,generation}));
  if(req.url==="/confirm" && req.method==="POST")return res.end("Confirmed");
  if(req.url==="/combined" && process.env.PILOT_BACKEND){const backend=await fetch(process.env.PILOT_BACKEND+"/confirm",{method:"POST"});return res.end(await backend.text());}
  res.statusCode=404;res.end();
}).listen(Number(process.env.PORT),"127.0.0.1");
