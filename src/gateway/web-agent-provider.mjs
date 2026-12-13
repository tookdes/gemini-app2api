import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CANONICAL_BUILT, NATIVE_MODELS, buildCanonicalPrompt,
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
function normalizeCookie(raw){
  const m=new Map();
  for(const p of String(raw||"").split(";")){
    const i=p.indexOf("="); if(i<=0)continue;
    const k=p.slice(0,i).trim(),v=p.slice(i+1).trim();
    if(/^[A-Za-z0-9_.-]+$/.test(k))m.set(k,v);
  }
  return [...m].map(([k,v])=>k+"="+v).join("; ");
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
      cookie:normalizeCookie(process.env.GATEWAY_WEB_AGENT_COOKIE||process.env.GEMINI_WEB_COOKIE||readSafe(cf)),
      rpc:String(state.rpc_prefix||RPC), bl:String(state.bl||BL),
      authuser:String(state.authuser||"0"),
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
function parseWiz(html){
  const m=/window\.WIZ_global_data\s*=\s*/g.exec(html); if(!m)return null;
  let i=m.index+m[0].length; while(/\s/.test(html[i]||""))i++; const start=i; let d=0,q=false,e=false;
  for(;i<html.length;i++){const c=html[i];if(q){if(e)e=false;else if(c==="\\")e=true;else if(c==="\"")q=false;continue;}if(c==="\""){q=true;continue;}if(c==="{")d++;else if(c==="}"&&--d===0){try{return JSON.parse(html.slice(start,i+1));}catch{return null;}}}
  return null;
}
async function readText(r,limit=8*1024*1024){ const v=await r.text(); if(Buffer.byteLength(v)>limit)fail("RESPONSE_TOO_LARGE"); return v; }
function modeId(models,name){
  const en=MODE[name]?.[0],a=(models||[]).filter(x=>x?.mode_category===en&&typeof x.id==="string");
  return a.length===1?a[0].id:"";
}
function accountEmailHint(account){
  const label=typeof account?.label==="string"?account.label.trim().toLowerCase():"";
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(label)?label:"";
}
function normalizeRpc(raw){
  const s=String(raw||"").trim().replace(/\/+$/,"");
  const i=s.indexOf("/_/BardChatUi");
  return i>=0?s.slice(0,i)+"/_/BardChatUi":RPC;
}
export class WebAgentTransport{
  constructor({credentialSource=new WebAgentCredentialSource(),fetchImpl=globalThis.fetch,maxAuthuser=15}={}){this.c=credentialSource;this.fetch=fetchImpl;this.maxAuthuser=maxAuthuser;this.ck="";this.slots=new Map();}
  isConfigured(){return this.c.configured();}
  #resetIfCookieChanged(cookie){ if(this.ck===cookie)return;this.ck=cookie;this.slots.clear(); }
  async #page(base,authuser,signal){
    const au=String(authuser||"0");
    const prefix=au!=="0"?"/u/"+au:"";
    let r;
    try{r=await this.fetch(ORIGIN+prefix+"/agent",{headers:{Cookie:base.cookie,Accept:"text/html"},redirect:"follow",signal});}catch(e){if(signal?.aborted)throw e;return null;}
    if(!r.ok)return null;
    const w=parseWiz(await readText(r)); if(!w)return null;
    return {
      ...base,
      rpc:normalizeRpc(w.eptZe||w.Im6cmf||base.rpc),
      bl:String(w.cfb2h||base.bl||BL),
      authuser:String(w.QrtxK||au),
      email:String(w.oPEP7c||"").trim().toLowerCase(),
      subject:String(w.S06Grb||"").trim(),
    };
  }
  async #activate(cfg,signal){
    const r=await this.fetch(ORIGIN+cfg.rpc+"/graphql/xsrfToken",{headers:{Cookie:cfg.cookie,Accept:"text/plain"},signal});
    const xsrf=(await readText(r,2048)).trim(); if(!r.ok||!xsrf||xsrf.startsWith("<"))fail("WEB_AGENT_XSRF_FAILED");
    return {...cfg,xsrf};
  }
  async #resolveAccount(account,base,signal){
    this.#resetIfCookieChanged(base.cookie);
    const cached=this.slots.get(account.id);
    if(cached)return cached;
    const explicit=account.webAgentAuthuser===undefined||account.webAgentAuthuser===null?"":String(account.webAgentAuthuser);
    const candidates=[];
    if(explicit)candidates.push(explicit);
    if(base.authuser)candidates.push(String(base.authuser));
    for(let i=0;i<=this.maxAuthuser;i++)candidates.push(String(i));
    const seen=new Set(),subject=String(account.googleSubject||""),email=accountEmailHint(account);
    for(const au of candidates){
      if(!/^\d{1,3}$/.test(au)||seen.has(au))continue;seen.add(au);
      const cfg=await this.#page(base,au,signal); if(!cfg)continue;
      const match=explicit?cfg.authuser===explicit:(Boolean(subject)&&cfg.subject===subject)||(Boolean(email)&&cfg.email===email);
      if(!match)continue;
      const active=await this.#activate(cfg,signal);this.slots.set(account.id,active);return active;
    }
    fail("WEB_AGENT_ACCOUNT_SLOT_NOT_FOUND",409);
  }
  invalidateAccount(accountId){this.slots.delete(accountId);}
  async runTurn({account,prompt,model,thinkingLevel,identifiers={},signal}){
    const base=this.c.snapshot(); if(!base.cookie)fail("WEB_AGENT_CREDENTIAL_REQUIRED",503);
    let cfg=await this.#resolveAccount(account,base,signal);
    const canon=canonicalModel(model); if(!NATIVE_MODELS.includes(canon))fail("UNSUPPORTED_MODEL",400);
    // requestedModeId is account-specific; until model discovery is done per /u/N slot,
    // route by the verified ModeCategory instead of reusing another slot's cached id.
    const mm=MODE[canon],th=THINK[thinkingLevel]||THINK[2],mid="",turn=crypto.randomUUID();
    const request={query:{text:prompt,isZeroStatePrompt:false},enableTokenStreaming:true,disableQuiz:false,clientCapabilities:["AST","MULTI_MODE_PICKER"],isAgentChat:true,userSelectedFeatureMode:"FEATURE_MODE_REMY",clientTurnId:turn,identifiers,requestedModeCategory:mm[0]};
    if(mid)request.requestedModeId=mid;if(th[0]!=="THINKING_LEVEL_UNSPECIFIED")request.requestedThinkingLevel=th[0];
    const body=JSON.stringify({querySignature:SIG,variables:{input:{request,clientTurnId:turn},turnConnections:[],sidebarConnections:[],isAgentDirectMessage:false}});
    const send=()=>this.fetch(ORIGIN+cfg.rpc+"/graphql/schemas/GEMINI_WEB_GRAPHQL/executeSubscription",{method:"POST",headers:{Origin:ORIGIN,Referer:ORIGIN+"/",Cookie:cfg.cookie,"Content-Type":"application/json",Accept:"application/json","X-Framework-XSRF-Token":cfg.xsrf,"x-goog-ext-525001261-bin":buildWebAgentExtensionHeader({bl:cfg.bl,modeCategory:mm[1],thinkingLevel:th[1],modeId:mid,routingVariantId:cfg.routingVariantId,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC"})},body,signal});
    let r=await send();
    if(r.status===400){this.invalidateAccount(account.id);cfg=await this.#resolveAccount(account,base,signal);r=await send();}
    if(r.status===401||r.status===403){this.invalidateAccount(account.id);fail("NATIVE_PERMISSION_OR_AUTH",403);}
    if(r.status===429)fail("NATIVE_QUOTA_EXHAUSTED",429); if(!r.ok)fail("NATIVE_UPSTREAM_UNAVAILABLE",503);
    const raw=await readText(r,32*1024*1024); const parser=new GraphQLArrayStreamParser(),items=parser.push(raw);
    let out={phase:"",errors:[],conversationId:"",requestId:"",responseId:"",text:"",resolvedModeCategory:"",modelAttributionName:""},frames=0;
    for(const it of items){frames++;const q=extractWebAgentSnapshot(it);out.errors.push(...q.errors);for(const k of ["phase","conversationId","requestId","responseId","resolvedModeCategory","modelAttributionName"])if(q[k])out[k]=q[k];if(q.text)out.text=q.text;}
    if(out.errors.length)fail("NATIVE_TURN_FAILED"); if(!TERMINAL.has(out.phase))fail("INCOMPLETE_NATIVE_RESPONSE"); if(out.phase!=="COMPLETED"&&out.phase!=="STOPPED")fail("NATIVE_ASYNC_RESPONSE_UNSUPPORTED",422); if(!out.text.trim())fail("EMPTY_NATIVE_RESPONSE");
    const observed=MODE_NUM[out.resolvedModeCategory]??null;if(observed!==null&&observed!==mm[1])fail("MODEL_DOWNGRADE_REJECTED");
    return {...out,frames,observedMode:observed,thinkingLevel:th[1],receivedBytes:Buffer.byteLength(raw),upstreamHttpStatus:r.status,authuser:cfg.authuser};
  }
}
function continuationBody(body){return body.store===false?{...body,store:null}:body;}
export class WebAgentProvider{
  constructor(accounts,{transport=new WebAgentTransport(),sessionTtlMs=3600000,maxSessions=256}={}){this.accounts=accounts;this.t=transport;this.ttl=sessionTtlMs;this.max=maxSessions;this.sessions=new Map();this.inFlightKeys=new Set();}
  isConfigured(){return this.t.isConfigured();} close(){this.sessions.clear();this.inFlightKeys.clear();}
  invalidateAccount(id){this.t.invalidateAccount?.(id);for(const k of this.sessions.keys())if(k.startsWith(id+"\0"))this.sessions.delete(k);}
  prune(){const n=Date.now();for(const [k,v] of this.sessions)if(n-v.at>this.ttl)this.sessions.delete(k);while(this.sessions.size>this.max)this.sessions.delete(this.sessions.keys().next().value);}
  async runTurn(accountId,raw,onDelta=()=>{},ctx={}){
    const account=this.accounts?.record?.(accountId);if(!account)fail("ACCOUNT_NOT_FOUND",404);
    const body=ctx.preNormalized===true?raw:normalizeChatRequest(raw);if(body.native_search||body.native_youtube)fail("NATIVE_TOOL_UNSUPPORTED",501);
    const built=body[CANONICAL_BUILT]||buildCanonicalPrompt(body);if(built.images?.length)fail("WEB_AGENT_IMAGES_UNSUPPORTED",400);
    const policy=isCompiledToolPolicy(built.policy)?built.policy:compileToolPolicy(body.tools,body.tool_choice);
    const key=ctx.owner&&ctx.sessionId?accountId+"\0"+ctx.owner+"\0"+ctx.sessionId:"";
    if(key&&this.inFlightKeys.has(key))fail("SESSION_BUSY",409);
    if(key)this.inFlightKeys.add(key);
    try{
      this.prune();const plan=buildContinuationPlan(continuationBody(body),{compiledPolicy:policy}),prior=key?this.sessions.get(key):null;
      const cont=Boolean(prior&&!ctx.recoveryCode&&plan.canHit&&prior.hash===plan.prefixHash&&prior.model===body.model);
      const prompt=cont?plan.deltaPrompt:built.messages?.[0]?.content,ids=cont?{conversationId:prior.cid,parentRequestId:prior.rid,parentResponseId:prior.pid}:{};
      const up=await this.t.runTurn({account,prompt,model:body.model,thinkingLevel:body.thinking_level,identifiers:ids,signal:ctx.signal});
      const split=createToolCallSplitter({policy}),parts=[...split.push(up.text),...split.flush()],calls=parts.filter(x=>x.type==="call").map(x=>x.call);let content=parts.filter(x=>x.type==="content").map(x=>x.text).join("");
      if(body.parallel_tool_calls===false&&calls.length>1)fail("PARALLEL_TOOL_CALLS_DISABLED");validateToolCompletion(calls,policy);if(body.response_format&&!calls.length)content=validateStructuredOutputText(content,body.response_format);if(!body.response_format&&softErrorReason(content,body,calls.length))fail("NATIVE_SOFT_ERROR_RESPONSE");
      const identity={id:"chatcmpl-"+crypto.randomBytes(16).toString("hex"),created:Math.floor(Date.now()/1000),model:body.model,requestedThinkingLevel:body.thinking_level,ignoredTokenParameters:[]};
      for(const p of parts){if(p.type==="call")await onDelta({call:p.call,response:identity});else if(p.text)await onDelta({content:p.text,response:identity});}
      if(key&&up.conversationId&&up.requestId&&up.responseId&&plan.eligible){const hash=plan.computeNextPrefixHash({role:"assistant",content,tool_calls:calls});if(hash)this.sessions.set(key,{model:body.model,cid:up.conversationId,rid:up.requestId,pid:up.responseId,hash,at:Date.now()});}
      else if(key&&!cont)this.sessions.delete(key);
      const result={...identity,providerMode:"web-agent",webAgentAuthuser:up.authuser,content,calls,frames:up.frames,thinkingLevel:up.thinkingLevel,resolvedModeCategory:up.observedMode,continued:cont,revisionCount:0};
      result.nativeEvidence=safeNativeEvidence({phase:"validate",upstreamHttpStatus:up.upstreamHttpStatus,wireEnded:true,modelCompleted:true,frameCount:up.frames,receivedBytes:up.receivedBytes,observedMode:up.observedMode,observedThinking:up.thinkingLevel,nativeTextBytes:Buffer.byteLength(up.text),nativeShareableTextBytes:Buffer.byteLength(up.text),nativeThoughtsPresent:false,nativeThoughtBytes:0,nativeStructuredOutputPresent:Boolean(body.response_format),nativeRefusalPresent:false});
      return result;
    }finally{if(key)this.inFlightKeys.delete(key);}
  }
}
export class AccountProviderRouter{
  constructor(accounts,{robinProvider,webAgentProvider=new WebAgentProvider(accounts)}={}){
    if(!accounts||!robinProvider)throw new TypeError("accounts and robinProvider required");
    this.accounts=accounts;this.robin=robinProvider;this.web=webAgentProvider;
    this.sessions={clear:()=>{this.robin.sessions?.clear?.();this.web.sessions?.clear?.();}};
  }
  modeFor(accountId){return this.accounts.record(accountId).providerMode==="web-agent"?"web-agent":"robin";}
  async runTurn(accountId,body,onDelta,context){
    if(this.modeFor(accountId)!=="web-agent")return this.robin.runTurn(accountId,body,onDelta,context);
    try{return await this.web.runTurn(accountId,body,onDelta,context);}catch(error){error.providerMode="web-agent";throw error;}
  }
  invalidateAccount(accountId){this.web.invalidateAccount(accountId);}
  close(){this.web.close?.();this.robin.close?.();}
}
