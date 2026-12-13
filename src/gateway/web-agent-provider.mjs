import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CANONICAL_BUILT, MODEL_MODES, NATIVE_MODELS, buildCanonicalPrompt,
  canonicalModel, normalizeChatRequest,
} from "../openai-contract.mjs";
import {
  compileToolPolicy, createToolCallSplitter, isCompiledToolPolicy,
  protocolError, validateToolCompletion,
} from "../tool-protocol.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { validateStructuredOutputText } from "./structured-output.mjs";
import { softErrorReason } from "./soft-error.mjs";
import { safeNativeEvidence } from "./native-evidence.mjs";

/*
 * Gemini Web Agent transport. The request shape and x-goog extension header are
 * adapted from xsser/agx (MIT License, Copyright (c) 2026 Contributors).
 */
const ORIGIN = "https://gemini.google.com";
const RPC = "/_/BardChatUi";
const BL = "boq_gemini-web-uiserver_20261120.16_p0";
const SIG = "2//jkyLeqbh5nmFyM/1TSaWdaQv9jYNtCq858xN60Xi+M=";
const CAPS = [4,33,22,6,16,19,20,38];
const MODE = {
  "gemini-hydrogen":["MODE_CATEGORY_FAST",1],
  "gemini-neon":["MODE_CATEGORY_PRO",3],
  "gemini-carbon":["MODE_CATEGORY_ULTRA",8],
  "gemini-flash-lite":["MODE_CATEGORY_FLASH_LITE",6],
};
const MODE_NUM = {
  MODE_CATEGORY_FAST:1, MODE_CATEGORY_PRO:3, MODE_CATEGORY_FLASH_LITE:6,
  MODE_CATEGORY_ULTRA:8,
};
const THINK = {
  0:["THINKING_LEVEL_UNSPECIFIED",0],
  1:["THINKING_LEVEL_STANDARD",1],
  2:["THINKING_LEVEL_EXTENDED",2],
  4:["THINKING_LEVEL_MEDIUM",4],
};
const TERMINAL = new Set(["COMPLETED","FAILED","STOPPED","HANDED_OFF","REQUIRES_CLIENT_ACTION"]);

function fail(code,status=502){ throw protocolError(code,status); }
function varint(n){ const a=[]; do{ let b=n&127; n=Math.floor(n/128); if(n)b|=128; a.push(b); }while(n); return Buffer.from(a); }
function vi(f,n){ return Buffer.concat([varint(f<<3),varint(n)]); }
function by(f,b){ return Buffer.concat([varint((f<<3)|2),varint(b.length),b]); }
function st(f,s){ return by(f,Buffer.from(String(s),"utf8")); }
function packed(f,a){ return by(f,Buffer.concat(a.map(varint))); }
export function buildWebAgentExtensionHeader(o={}){
  const a=[vi(1,1)];
  if(o.modeId)a.push(st(5,o.modeId));
  a.push(st(7,"en-US"),packed(9,CAPS));
  if(o.modeCategory)a.push(vi(15,o.modeCategory));
  if(o.thinkingLevel)a.push(vi(16,o.thinkingLevel));
  a.push(st(17,crypto.randomUUID()),by(18,st(1,o.bl||BL)));
  if(o.routingVariantId)a.push(st(26,o.routingVariantId));
  a.push(st(28,o.timezone||"UTC"));
  return Buffer.concat(a).toString("base64");
}
function cookie(raw){
  const m=new Map();
  for(const p of String(raw||"").split(";")){
    const i=p.indexOf("="); if(i<=0)continue;
    const k=p.slice(0,i).trim(),v=p.slice(i+1).trim();
    if(/^[A-Za-z0-9_.-]+$/.test(k))m.set(k,v);
  }
  return [...m].map(x=>x[0]+"="+x[1]).join("; ");
}
function readSafe(file){
  try{
    const s=fs.lstatSync(file);
    if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>4*1024*1024)fail("WEB_AGENT_CREDENTIAL_UNSAFE",503);
    return fs.readFileSync(file,"utf8");
  }catch(e){
    if(e?.code==="ENOENT")return "";
    if(e?.code)fail("WEB_AGENT_CREDENTIAL_UNREADABLE",503);
    throw e;
  }
}
function agxHome(){
  if(process.env.AGX_HOME)return path.resolve(process.env.AGX_HOME);
  return path.join(process.env.XDG_CONFIG_HOME||path.join(os.homedir(),".config"),"agx");
}
export class WebAgentCredentialSource{
  snapshot(){
    const home=agxHome();
    const cf=process.env.GATEWAY_WEB_AGENT_COOKIE_FILE||path.join(home,"cookie.txt");
    const sf=process.env.GATEWAY_WEB_AGENT_STATE_FILE||path.join(home,"session_state.json");
    let state={};
    const txt=readSafe(sf);
    if(txt){ try{ state=JSON.parse(txt); }catch{ fail("WEB_AGENT_STATE_INVALID",503); } }
    return {
      cookie:cookie(process.env.GATEWAY_WEB_AGENT_COOKIE||process.env.GEMINI_WEB_COOKIE||readSafe(cf)),
      rpc:String(state.rpc_prefix||RPC), bl:String(state.bl||BL),
      xsrf:String(state.graphql_xsrf||""), authuser:String(state.authuser||"0"),
      availableModels:Array.isArray(state.available_models)?state.available_models:[],
      routingVariantId:String(state.routing_variant_id||""),
    };
  }
  configured(){ try{return Boolean(this.snapshot().cookie);}catch{return false;} }
}
function xssi(s){ s=String(s||"").trimStart(); if(!s.startsWith(")]}'"))return s; const i=s.indexOf("\n"); return i<0?"":s.slice(i+1); }
export class GraphQLArrayStreamParser{
  constructor(){this.buf="";}
  push(s){ this.buf+=s; const t=xssi(this.buf); if(!t.trim().startsWith("["))return[]; try{const v=JSON.parse(t);this.buf="";return Array.isArray(v)?v.filter(x=>x&&typeof x==="object"):[];}catch{return[];} }
}
function modelResponse(r){
  const a=r?.modelResponses; if(!Array.isArray(a))return null;
  return a.find(x=>x?.responseId===r.selectedResponseId)||a.find(x=>x&&typeof x==="object")||null;
}
export function extractWebAgentSnapshot(item){
  const s={phase:"",errors:[],conversationId:"",requestId:"",responseId:"",text:"",resolvedModeCategory:"",modelAttributionName:""};
  if(Array.isArray(item?.errors))s.errors.push(...item.errors.filter(x=>x&&typeof x==="object"));
  if(item?.error&&typeof item.error==="object")s.errors.push(item.error);
  const g=item?.data?.generate; if(!g)return s;
  s.phase=typeof g.phase==="string"?g.phase:""; if(g.error)s.errors.push(g.error);
  const t=g.turn; const ids=t?.currentTurnIdentifiers||{};
  s.conversationId=ids.conversationId||g.conversationId||""; s.requestId=ids.requestId||g.requestId||""; s.responseId=ids.responseId||"";
  const r=t?.response||t||{}; s.responseId=r.selectedResponseId||s.responseId;
  const m=modelResponse(r);
  if(m){ s.responseId=m.responseId||s.responseId; s.text=m.markdownResponse||m.textResponse?.text||m.textResponse||""; s.resolvedModeCategory=m.resolvedModeCategory||r.resolvedModeCategory||""; s.modelAttributionName=m.modelAttributionName||r.modelAttributionName||""; }
  return s;
}
function wiz(html){
  const m=/window\.WIZ_global_data\s*=\s*/g.exec(html); if(!m)fail("WEB_AGENT_BOOTSTRAP_INVALID");
  let i=m.index+m[0].length; while(/\s/.test(html[i]||""))i++; const start=i; let d=0,q=false,e=false;
  for(;i<html.length;i++){const c=html[i];if(q){if(e)e=false;else if(c==="\\")e=true;else if(c==="\"")q=false;continue;}if(c==="\""){q=true;continue;}if(c==="{")d++;else if(c==="}"&&--d===0){try{return JSON.parse(html.slice(start,i+1));}catch{break;}}}
  fail("WEB_AGENT_BOOTSTRAP_INVALID");
}
async function text(r,limit=8*1024*1024){ const v=await r.text(); if(Buffer.byteLength(v)>limit)fail("RESPONSE_TOO_LARGE"); return v; }
function modeId(models,name){
  const en=MODE[name]?.[0],a=(models||[]).filter(x=>x?.mode_category===en&&typeof x.id==="string");
  return a.length===1?a[0].id:"";
}
export class WebAgentTransport{
  constructor({credentialSource=new WebAgentCredentialSource(),fetchImpl=globalThis.fetch}={}){this.c=credentialSource;this.fetch=fetchImpl;this.live=null;this.ck="";}
  isConfigured(){return this.c.configured();}
  async bootstrap(base,signal){
    const au=/^\d+$/.test(base.authuser)&&base.authuser!=="0"?"/u/"+base.authuser:"";
    const page=await this.fetch(ORIGIN+au+"/agent",{headers:{Cookie:base.cookie,Accept:"text/html"},redirect:"follow",signal});
    if(!page.ok)fail(page.status===401||page.status===403?"NATIVE_PERMISSION_OR_AUTH":"NATIVE_UPSTREAM_UNAVAILABLE",page.status===401||page.status===403?403:503);
    const w=wiz(await text(page)); const rpc=String(w.eptZe||w.Im6cmf||base.rpc||RPC).replace(/\/+$/,""); const bl=String(w.cfb2h||base.bl||BL); const authuser=String(w.QrtxK||base.authuser||"0");
    const xr=await this.fetch(ORIGIN+rpc+"/graphql/xsrfToken",{headers:{Cookie:base.cookie,Accept:"text/plain"},signal});
    const xsrf=(await text(xr,2048)).trim(); if(!xr.ok||!xsrf||xsrf.startsWith("<"))fail("WEB_AGENT_XSRF_FAILED");
    this.live={rpc,bl,authuser,xsrf};this.ck=base.cookie; return {...base,...this.live};
  }
  async runTurn({prompt,model,thinkingLevel,identifiers={},signal}){
    let base=this.c.snapshot(); if(!base.cookie)fail("WEB_AGENT_CREDENTIAL_REQUIRED",503);
    if(this.ck!==base.cookie){this.live=null;this.ck=base.cookie;} let cfg=this.live?{...base,...this.live}:await this.bootstrap(base,signal);
    const canon=canonicalModel(model); if(!NATIVE_MODELS.includes(canon))fail("UNSUPPORTED_MODEL",400);
    const mm=MODE[canon],th=THINK[thinkingLevel]||THINK[2],mid=modeId(cfg.availableModels,canon),turn=crypto.randomUUID();
    const req={query:{text:prompt,isZeroStatePrompt:false},enableTokenStreaming:true,disableQuiz:false,clientCapabilities:["AST","MULTI_MODE_PICKER"],isAgentChat:true,userSelectedFeatureMode:"FEATURE_MODE_REMY",clientTurnId:turn,identifiers,requestedModeCategory:mm[0]};
    if(mid)req.requestedModeId=mid;if(th[0]!=="THINKING_LEVEL_UNSPECIFIED")req.requestedThinkingLevel=th[0];
    const body=JSON.stringify({querySignature:SIG,variables:{input:{request:req,clientTurnId:turn},turnConnections:[],sidebarConnections:[],isAgentDirectMessage:false}});
    const send=()=>this.fetch(ORIGIN+cfg.rpc+"/graphql/schemas/GEMINI_WEB_GRAPHQL/executeSubscription",{method:"POST",headers:{Origin:ORIGIN,Referer:ORIGIN+"/",Cookie:cfg.cookie,"Content-Type":"application/json",Accept:"application/json","X-Framework-XSRF-Token":cfg.xsrf,"x-goog-ext-525001261-bin":buildWebAgentExtensionHeader({bl:cfg.bl,modeCategory:mm[1],thinkingLevel:th[1],modeId:mid,routingVariantId:cfg.routingVariantId,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC"})},body,signal});
    let r=await send(); if(r.status===400){cfg=await this.bootstrap(base,signal);r=await send();}
    if(r.status===401||r.status===403)fail("NATIVE_PERMISSION_OR_AUTH",403); if(r.status===429)fail("NATIVE_QUOTA_EXHAUSTED",429); if(!r.ok)fail("NATIVE_UPSTREAM_UNAVAILABLE",503);
    const raw=await text(r,32*1024*1024); const parser=new GraphQLArrayStreamParser(),items=parser.push(raw);
    let out={phase:"",errors:[],conversationId:"",requestId:"",responseId:"",text:"",resolvedModeCategory:"",modelAttributionName:""},frames=0;
    for(const it of items){frames++;const q=extractWebAgentSnapshot(it);out.errors.push(...q.errors);for(const k of ["phase","conversationId","requestId","responseId","resolvedModeCategory","modelAttributionName"])if(q[k])out[k]=q[k];if(q.text)out.text=q.text;}
    if(out.errors.length)fail("NATIVE_TURN_FAILED"); if(!TERMINAL.has(out.phase))fail("INCOMPLETE_NATIVE_RESPONSE"); if(out.phase!=="COMPLETED"&&out.phase!=="STOPPED")fail("NATIVE_ASYNC_RESPONSE_UNSUPPORTED",422); if(!out.text.trim())fail("EMPTY_NATIVE_RESPONSE");
    const observed=MODE_NUM[out.resolvedModeCategory]??null;if(observed!==null&&observed!==mm[1])fail("MODEL_DOWNGRADE_REJECTED");
    return {...out,frames,observedMode:observed,thinkingLevel:th[1],receivedBytes:Buffer.byteLength(raw),upstreamHttpStatus:r.status};
  }
}
function continuationBody(body){return body.store===false?{...body,store:null}:body;}
export class WebAgentProvider{
  constructor(_accounts=null,{transport=new WebAgentTransport(),sessionTtlMs=3600000,maxSessions=256}={}){this.t=transport;this.ttl=sessionTtlMs;this.max=maxSessions;this.sessions=new Map();}
  isConfigured(){return this.t.isConfigured();} close(){this.sessions.clear();}
  prune(){const n=Date.now();for(const [k,v] of this.sessions)if(n-v.at>this.ttl)this.sessions.delete(k);while(this.sessions.size>this.max)this.sessions.delete(this.sessions.keys().next().value);}
  async runTurn(_id,raw,onDelta=()=>{},ctx={}){
    const body=ctx.preNormalized===true?raw:normalizeChatRequest(raw);if(body.native_search||body.native_youtube)fail("NATIVE_TOOL_UNSUPPORTED",501);
    const built=body[CANONICAL_BUILT]||buildCanonicalPrompt(body);if(built.images?.length)fail("WEB_AGENT_IMAGES_UNSUPPORTED",400);
    const policy=isCompiledToolPolicy(built.policy)?built.policy:compileToolPolicy(body.tools,body.tool_choice),key=ctx.owner&&ctx.sessionId?ctx.owner+"\0"+ctx.sessionId:"";
    this.prune();const plan=buildContinuationPlan(continuationBody(body),{compiledPolicy:policy}),prior=key?this.sessions.get(key):null;
    const cont=Boolean(prior&&!ctx.recoveryCode&&plan.canHit&&prior.hash===plan.prefixHash&&prior.model===body.model);
    const prompt=cont?plan.deltaPrompt:built.messages?.[0]?.content,ids=cont?{conversationId:prior.cid,parentRequestId:prior.rid,parentResponseId:prior.pid}:{};
    const up=await this.t.runTurn({prompt,model:body.model,thinkingLevel:body.thinking_level,identifiers:ids,signal:ctx.signal});
    const split=createToolCallSplitter({policy}),parts=[...split.push(up.text),...split.flush()],calls=parts.filter(x=>x.type==="call").map(x=>x.call);let content=parts.filter(x=>x.type==="content").map(x=>x.text).join("");
    if(body.parallel_tool_calls===false&&calls.length>1)fail("PARALLEL_TOOL_CALLS_DISABLED");validateToolCompletion(calls,policy);if(body.response_format&&!calls.length)content=validateStructuredOutputText(content,body.response_format);if(!body.response_format&&softErrorReason(content,body,calls.length))fail("NATIVE_SOFT_ERROR_RESPONSE");
    const identity={id:"chatcmpl-"+crypto.randomBytes(16).toString("hex"),created:Math.floor(Date.now()/1000),model:body.model,requestedThinkingLevel:body.thinking_level,ignoredTokenParameters:[]};
    for(const p of parts){if(p.type==="call")await onDelta({call:p.call,response:identity});else if(p.text)await onDelta({content:p.text,response:identity});}
    if(key&&up.conversationId&&up.requestId&&up.responseId&&plan.eligible){const hash=plan.computeNextPrefixHash({role:"assistant",content,tool_calls:calls});if(hash)this.sessions.set(key,{model:body.model,cid:up.conversationId,rid:up.requestId,pid:up.responseId,hash,at:Date.now()});}
    else if(key&&!cont)this.sessions.delete(key);
    const result={...identity,content,calls,frames:up.frames,thinkingLevel:up.thinkingLevel,resolvedModeCategory:up.observedMode,continued:cont,revisionCount:0};
    result.nativeEvidence=safeNativeEvidence({phase:"validate",upstreamHttpStatus:up.upstreamHttpStatus,wireEnded:true,modelCompleted:true,frameCount:up.frames,receivedBytes:up.receivedBytes,observedMode:up.observedMode,observedThinking:up.thinkingLevel,nativeTextBytes:Buffer.byteLength(up.text),nativeShareableTextBytes:Buffer.byteLength(up.text),nativeThoughtsPresent:false,nativeThoughtBytes:0,nativeStructuredOutputPresent:Boolean(body.response_format),nativeRefusalPresent:false});
    return result;
  }
}
