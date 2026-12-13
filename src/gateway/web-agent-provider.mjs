import crypto from "node:crypto";
import {
  CANONICAL_BUILT, CANONICAL_IMAGE_COUNT, NATIVE_MODELS, buildCanonicalPrompt,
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
import { WebAgentCredentialManager } from "./web-agent-auth.mjs";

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
export function isAcceptableResolvedMode(requestedMode, observedMode) {
  if (observedMode === null || observedMode === undefined) return true;
  if (requestedMode === 6 && observedMode === 1) return true;
  return observedMode === requestedMode;
}
const THINK = {
  0:["THINKING_LEVEL_UNSPECIFIED",0],
  1:["THINKING_LEVEL_STANDARD",1],
  2:["THINKING_LEVEL_EXTENDED",2],
  4:["THINKING_LEVEL_MEDIUM",4],
};
const TERMINAL = new Set(["COMPLETED","FAILED","STOPPED","HANDED_OFF","REQUIRES_CLIENT_ACTION"]);

function fail(code,status=502){ throw protocolError(code,status); }
export function webAgentErrorCode(error){
  if(!error||typeof error!=="object")return"UNKNOWN";
  let code=error.code;
  if(code==null&&Array.isArray(error.details)){
    for(const detail of error.details){
      if(!detail||typeof detail!=="object")continue;
      if(detail.metadata&&typeof detail.metadata==="object"&&detail.metadata.bard_error_code!=null){code=detail.metadata.bard_error_code;break;}
      if(detail.code!=null){code=detail.code;break;}
    }
  }
  const ext=error.extensions;
  if(code==null&&ext&&typeof ext==="object"){
    const status=ext.status;
    if(status&&typeof status==="object"){
      if(Array.isArray(status.details)){
        for(const detail of status.details){
          if(!detail||typeof detail!=="object")continue;
          if(detail.metadata&&typeof detail.metadata==="object"&&detail.metadata.bard_error_code!=null){code=detail.metadata.bard_error_code;break;}
          if(detail.code!=null){code=detail.code;break;}
        }
      }
      if(code==null)code=status.code??status.status;
    }
    if(code==null)code=ext.code;
  }
  if(code==null&&error.status!=null)code=error.status;
  return typeof code==="number"&&Number.isInteger(code)?String(code):code==null?"UNKNOWN":String(code);
}
function hasWebAgentAuthExpiry(errors){
  const authCodes=new Set(["1061","7","16","401","403","UNAUTHENTICATED","PERMISSION_DENIED"]);
  return Array.isArray(errors)&&errors.some(error=>authCodes.has(webAgentErrorCode(error)));
}
function webAgentErrorMessage(errors){
  if(!Array.isArray(errors)||!errors.length)return "";
  const parts=[];
  for(const error of errors.slice(0,4)){
    if(!error||typeof error!=="object")continue;
    const code=webAgentErrorCode(error);
    const message=typeof error.message==="string"?error.message:"";
    const detail=typeof error.details==="string"?error.details:"";
    const text=[code!=="UNKNOWN"?code:"",message,detail].filter(Boolean).join(": ");
    if(text)parts.push(text);
    else{
      try{parts.push(JSON.stringify(error).slice(0,1024));}catch{}
    }
  }
  return parts.join(" | ").slice(0,4096);
}
export function webAgentSummaryFailureCode(summary){
  const hasText=typeof summary?.text==="string"&&summary.text.trim().length>0;
  if(hasText)return null;
  if(Array.isArray(summary?.errors)&&summary.errors.length)return "NATIVE_TURN_FAILED";
  if(!TERMINAL.has(summary?.phase))return "INCOMPLETE_NATIVE_RESPONSE";
  if(summary.phase!=="COMPLETED"&&summary.phase!=="STOPPED")return "NATIVE_ASYNC_RESPONSE_UNSUPPORTED";
  return "EMPTY_NATIVE_RESPONSE";
}
function varint(n){ const a=[]; do{ let b=n&127; n=Math.floor(n/128); if(n)b|=128; a.push(b); }while(n); return Buffer.from(a); }
function vi(f,n){ return Buffer.concat([varint(f<<3),varint(n)]); }
function by(f,b){ return Buffer.concat([varint((f<<3)|2),varint(b.length),b]); }
function st(f,s){ return by(f,Buffer.from(String(s),"utf8")); }
function packed(f,a){ return by(f,Buffer.concat(a.map(varint))); }
export function buildWebAgentExtensionHeader(o={}){
  const a=[vi(1,1)];
  if(o.modeId)a.push(st(5,o.modeId));
  a.push(st(7,o.locale||"en-US"));
  if(o.temporaryChat)a.push(vi(8,1));
  a.push(packed(9,CAPS));
  if(o.modeCategory)a.push(vi(15,o.modeCategory));
  if(o.thinkingLevel)a.push(vi(16,o.thinkingLevel));
  a.push(st(17,crypto.randomUUID()),by(18,st(1,o.bl||BL)));
  if(o.routingVariantId)a.push(st(26,o.routingVariantId));
  a.push(st(28,o.timezone||"UTC"));
  return Buffer.concat(a).toString("base64");
}
function xssi(s){
  s=String(s||"").trimStart();
  if(!s.startsWith(")]}'"))return s;
  const i=s.indexOf("\n");
  return i<0?"":s.slice(i+1);
}
function isObject(v){return v!==null&&typeof v==="object"&&!Array.isArray(v);}
function appendWebAgentError(out,value){
  if(isObject(value))out.push(value);
  else if(typeof value==="string"&&value.trim())out.push({message:value.trim()});
}
export class GraphQLArrayStreamParser{
  constructor(){this.started=false;this.done=false;this.prefix="";this.item="";this.depth=0;this.inString=false;this.escaped=false;}
  push(chunk){
    if(!chunk||this.done)return[];
    let data=String(chunk);
    if(!this.started){
      this.prefix+=data;
      const stripped=xssi(this.prefix);
      const ia=stripped.indexOf("["),io=stripped.indexOf("{");
      if(ia<0&&io<0)return[];
      data=ia>=0&&(io<0||ia<io)?stripped.slice(ia+1):stripped.slice(io);
      this.prefix="";this.started=true;
    }
    const emitted=[];
    for(const ch of data){
      if(this.done)break;
      if(this.depth>0){
        this.item+=ch;
        if(this.inString){
          if(this.escaped)this.escaped=false;
          else if(ch==="\\")this.escaped=true;
          else if(ch==='"')this.inString=false;
          continue;
        }
        if(ch==='"'){this.inString=true;continue;}
        if(ch==="{"||ch==="["){this.depth++;continue;}
        if(ch==="}"||ch==="]"){
          this.depth--;
          if(this.depth===0){
            const raw=this.item;this.item="";
            try{const parsed=JSON.parse(raw);if(isObject(parsed))emitted.push(parsed);}catch{}
          }
        }
        continue;
      }
      if(" \t\r\n,".includes(ch))continue;
      if(ch==="]"){this.done=true;break;}
      if(ch==="{"){this.item=ch;this.depth=1;this.inString=false;this.escaped=false;}
    }
    return emitted;
  }
}
export function decodeGraphQLStreamItems(raw){
  const parser=new GraphQLArrayStreamParser(),items=parser.push(String(raw||""));
  if(items.length)return items;
  const text=xssi(raw).trim();
  if(!text)return[];
  try{
    const value=JSON.parse(text);
    if(Array.isArray(value))return value.filter(isObject);
    if(isObject(value))return[value];
  }catch{}
  return[];
}
function modelResponse(r){
  const a=r?.modelResponses;if(!Array.isArray(a)||!a.length)return null;
  if(typeof r?.selectedResponseId==="string"&&r.selectedResponseId){
    const selected=a.find(x=>isObject(x)&&x.responseId===r.selectedResponseId);
    if(selected)return selected;
  }
  return a.find(isObject)||null;
}
function extractAstText(node,parts,topLevel=false){
  const skip=new Set(["__typename","id","sourceItemId","conversationId","requestId","responseId","clientTurnId","draftId","resumeToken","language","mimeType","url","uri","href"]);
  if(Array.isArray(node)){
    for(const item of node){
      const before=parts.length;
      extractAstText(item,parts,false);
      if(topLevel&&parts.length>before&&parts.at(-1)&&!parts.at(-1).endsWith("\n"))parts.push("\n");
    }
    return;
  }
  if(!isObject(node))return;
  for(const key of ["markdownResponse","markdown","displayText","code"]){
    const value=node[key];
    if(typeof value==="string"&&value){parts.push(value);return;}
  }
  const text=node.text;
  if(typeof text==="string"&&text){parts.push(text);return;}
  if(Array.isArray(text)||isObject(text)){extractAstText(text,parts,false);return;}
  for(const [key,value] of Object.entries(node)){
    if(skip.has(key))continue;
    if(Array.isArray(value)||isObject(value))extractAstText(value,parts,false);
  }
}
export function extractWebAgentSnapshot(item){
  const s={phase:"",errors:[],conversationId:"",requestId:"",responseId:"",text:"",resolvedModeCategory:"",modelAttributionName:""};
  if(Array.isArray(item?.errors))for(const error of item.errors)appendWebAgentError(s.errors,error);
  appendWebAgentError(s.errors,item?.error);
  const g=isObject(item?.data?.generate)?item.data.generate:null;if(!g)return s;
  if(typeof g.phase==="string"&&g.phase)s.phase=g.phase;
  appendWebAgentError(s.errors,g.error);
  if(typeof g.conversationId==="string"&&g.conversationId)s.conversationId=g.conversationId;
  if(typeof g.requestId==="string"&&g.requestId)s.requestId=g.requestId;
  const gc=isObject(g.conversation)?g.conversation:null;
  if(gc&&!s.conversationId){
    const cid=gc.conversationId||gc.id;
    if(typeof cid==="string"&&cid)s.conversationId=cid;
  }
  const t=isObject(g.turn)?g.turn:null;if(!t)return s;
  const ids=isObject(t.currentTurnIdentifiers)?t.currentTurnIdentifiers:{};
  for(const [source,target] of [["conversationId","conversationId"],["requestId","requestId"],["responseId","responseId"]]){
    if(typeof ids[source]==="string"&&ids[source])s[target]=ids[source];
  }
  if(!s.conversationId&&typeof t.conversationId==="string"&&t.conversationId)s.conversationId=t.conversationId;
  if(!s.requestId&&typeof t.requestId==="string"&&t.requestId)s.requestId=t.requestId;
  if(!s.responseId&&typeof t.responseId==="string"&&t.responseId)s.responseId=t.responseId;
  const r=isObject(t.response)?t.response:t;
  if(typeof r.selectedResponseId==="string"&&r.selectedResponseId)s.responseId=r.selectedResponseId;
  else if(!s.responseId&&typeof r.responseId==="string"&&r.responseId)s.responseId=r.responseId;
  if(typeof r.modelAttributionName==="string"&&r.modelAttributionName.trim())s.modelAttributionName=r.modelAttributionName.trim();
  if(typeof r.resolvedModeCategory==="string"&&r.resolvedModeCategory.trim())s.resolvedModeCategory=r.resolvedModeCategory.trim();
  const m=modelResponse(r);
  if(m){
    if(!s.responseId&&typeof m.responseId==="string"&&m.responseId)s.responseId=m.responseId;
    if(typeof m.modelAttributionName==="string"&&m.modelAttributionName.trim())s.modelAttributionName=m.modelAttributionName.trim();
    if(typeof m.resolvedModeCategory==="string"&&m.resolvedModeCategory.trim())s.resolvedModeCategory=m.resolvedModeCategory.trim();
    if(typeof m.markdownResponse==="string"&&m.markdownResponse.trim())s.text=m.markdownResponse;
    else{
      const tr=m.textResponse;
      if(isObject(tr)&&typeof tr.text==="string"&&tr.text.trim())s.text=tr.text;
      else if(typeof tr==="string"&&tr.trim())s.text=tr;
    }
  }
  if(!s.text&&isObject(r.selectedParsedResponse)&&Array.isArray(r.selectedParsedResponse.constrainedChildren)){
    const parts=[];extractAstText(r.selectedParsedResponse.constrainedChildren,parts,true);
    const joined=parts.join("").trim();if(joined)s.text=joined;
  }
  return s;
}
export function summarizeWebAgentItems(items){
  const out={phase:"",errors:[],conversationId:"",requestId:"",responseId:"",text:"",resolvedModeCategory:"",modelAttributionName:""};
  for(const item of Array.isArray(items)?items:[]){
    const q=extractWebAgentSnapshot(item);
    out.errors.push(...q.errors);
    for(const key of ["phase","conversationId","requestId","responseId","resolvedModeCategory","modelAttributionName"])if(q[key])out[key]=q[key];
    if(q.text&&(q.text.length>=out.text.length||TERMINAL.has(q.phase)))out.text=q.text;
  }
  return out;
}
function parseWiz(html){
  const m=/window\.WIZ_global_data\s*=\s*/g.exec(html); if(!m)return null;
  let i=m.index+m[0].length; while(/\s/.test(html[i]||""))i++; const start=i; let d=0,q=false,e=false;
  for(;i<html.length;i++){const c=html[i];if(q){if(e)e=false;else if(c==="\\")e=true;else if(c==="\"")q=false;continue;}if(c==="\""){q=true;continue;}if(c==="{")d++;else if(c==="}"&&--d===0){try{return JSON.parse(html.slice(start,i+1));}catch{return null;}}}
  return null;
}
export function detectWebAgentGraphqlSignature(html){
  return String(html||"").match(/graphqlSubscriptionChatTransportSubscription["']\s*[,:]\s*["']([A-Za-z0-9+/=_-]{24,80})["']/)?.[1]||"";
}
export function detectWebAgentLocale(html,wiz={}){
  const htmlLocale=String(html||"").match(/<html[^>]*\blang=["']([A-Za-z0-9_-]{2,16})["']/i)?.[1]||"";
  const locale=String(wiz?.TuX5cc||htmlLocale).trim();
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)?locale:"en-US";
}
function isXsrf400Body(raw){
  const text=String(raw||"");
  if(/XsrfException|XSRF token/i.test(text))return true;
  for(const item of decodeGraphQLStreamItems(text)){
    const detailList=item?.error?.details;
    if(Array.isArray(detailList)&&detailList.some(detail=>detail&&typeof detail==="object"&&detail["@type"]==="type.googleapis.com/fava.request.XsrfData"))return true;
  }
  return false;
}
async function readText(r,limit=8*1024*1024){ const v=await r.text(); if(Buffer.byteLength(v)>limit)fail("RESPONSE_TOO_LARGE"); return v; }
function normalizeRpc(raw){
  const s=String(raw||"").trim().replace(/\/+$/,"");
  const i=s.indexOf("/_/BardChatUi");
  return i>=0?s.slice(0,i)+"/_/BardChatUi":RPC;
}
export class WebAgentTransport{
  constructor({credentialManager=new WebAgentCredentialManager(),temporaryChat=process.env.GATEWAY_WEB_AGENT_TEMPORARY!=="0"}={}){this.credentials=credentialManager;this.slots=new Map();this.temporaryChat=temporaryChat;}
  async #bootstrap(account,signal,{forceCredential=false}={}){
    const credential=await this.credentials.get(account,signal,{force:forceCredential});
    const cached=this.slots.get(account.id);
    if(cached&&!forceCredential&&cached.credential===credential)return cached;
    const navigation=await this.credentials.navigateWithCredential(credential,ORIGIN+"/agent",{headers:{Accept:"text/html"},signal});
    const page=navigation.response;
    const finalHost=navigation.url.hostname.toLowerCase();
    if(finalHost!=="gemini.google.com"){await page.body?.cancel();fail("NATIVE_PERMISSION_OR_AUTH",401);}
    if(!page.ok){await page.body?.cancel();fail(page.status===401||page.status===403?"NATIVE_PERMISSION_OR_AUTH":"NATIVE_UPSTREAM_UNAVAILABLE",page.status===401||page.status===403?401:503);}
    const html=await readText(page),w=parseWiz(html);if(!w)fail("WEB_AGENT_BOOTSTRAP_INVALID");
    const subject=String(w.S06Grb||"").trim(),email=String(w.oPEP7c||"").trim().toLowerCase();
    if(account.googleSubject&&subject&&subject!==String(account.googleSubject))fail("WEB_AGENT_ACCOUNT_MISMATCH",409);
    const rpc=normalizeRpc(w.eptZe||w.Im6cmf||RPC),bl=String(w.cfb2h||BL),authuser=String(w.QrtxK||"0");
    const locale=detectWebAgentLocale(html,w);
    const gqlSignature=detectWebAgentGraphqlSignature(html)||SIG;
    const xr=await this.credentials.fetchWithCredential(credential,ORIGIN+rpc+"/graphql/xsrfToken",{headers:{Accept:"text/plain"},signal});
    const xsrf=(await readText(xr,2048)).trim();if(!xr.ok||!xsrf||xsrf.startsWith("<"))fail(xr.status===401||xr.status===403?"NATIVE_PERMISSION_OR_AUTH":"WEB_AGENT_XSRF_FAILED",xr.status===401||xr.status===403?401:502);
    const cfg={credential,rpc,bl,authuser,email,subject,xsrf,gqlSignature,locale,routingVariantId:""};
    this.slots.set(account.id,cfg);return cfg;
  }
  invalidateAccount(accountId){this.slots.delete(accountId);this.credentials.invalidate(accountId);}
  close(){this.slots.clear();this.credentials.close?.();}
  async runTurn({account,prompt,model,thinkingLevel,identifiers={},signal}){
    let cfg;
    try{cfg=await this.#bootstrap(account,signal);}
    catch(error){
      if(!["NATIVE_PERMISSION_OR_AUTH","WEB_AGENT_XSRF_FAILED"].includes(error?.code))throw error;
      this.invalidateAccount(account.id);
      cfg=await this.#bootstrap(account,signal,{forceCredential:true});
    }
    const canon=canonicalModel(model);if(!NATIVE_MODELS.includes(canon))fail("UNSUPPORTED_MODEL",400);
    const mm=MODE[canon],th=THINK[thinkingLevel]||THINK[2],mid="";
    const execute=async()=>{
      const turn=crypto.randomUUID();
      const request={query:{text:prompt,isZeroStatePrompt:false},enableTokenStreaming:true,disableQuiz:false,clientCapabilities:["AST","MULTI_MODE_PICKER"],isAgentChat:true,...(this.temporaryChat?{isTemporaryChat:true}:{}),userSelectedFeatureMode:"FEATURE_MODE_REMY",clientTurnId:turn,identifiers,requestedModeCategory:mm[0]};
      if(th[0]!=="THINKING_LEVEL_UNSPECIFIED")request.requestedThinkingLevel=th[0];
      const body=()=>JSON.stringify({querySignature:cfg.gqlSignature||SIG,variables:{input:{request,clientTurnId:turn},turnConnections:[],sidebarConnections:[],isAgentDirectMessage:false}});
      const send=()=>this.credentials.fetchWithCredential(cfg.credential,ORIGIN+cfg.rpc+"/graphql/schemas/GEMINI_WEB_GRAPHQL/executeSubscription",{method:"POST",headers:{Origin:ORIGIN,Referer:ORIGIN+"/","Content-Type":"application/json",Accept:"application/json","X-Framework-XSRF-Token":cfg.xsrf,"x-goog-ext-525001261-bin":buildWebAgentExtensionHeader({bl:cfg.bl,locale:cfg.locale,modeCategory:mm[1],thinkingLevel:th[1],modeId:mid,routingVariantId:cfg.routingVariantId,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC",temporaryChat:this.temporaryChat})},body:body(),signal});
      let r=await send();
      if(r.status===400){
        const rejected=await readText(r,1024*1024);
        if(isXsrf400Body(rejected)){
          this.slots.delete(account.id);
          cfg=await this.#bootstrap(account,signal);
          r=await send();
        }else{
          const summary=summarizeWebAgentItems(decodeGraphQLStreamItems(rejected));
          const error=protocolError("WEB_AGENT_REQUEST_REJECTED",502);
          error.nativeEvidence={phase:"validate",upstreamHttpStatus:400,wireEnded:true,modelCompleted:false,frameCount:0,receivedBytes:Buffer.byteLength(rejected),upstreamMessage:webAgentErrorMessage(summary.errors)};
          throw error;
        }
      }
      if(r.status===401||r.status===403){await r.body?.cancel();this.invalidateAccount(account.id);cfg=await this.#bootstrap(account,signal,{forceCredential:true});r=await send();}
      if(r.status===401||r.status===403){await r.body?.cancel();this.invalidateAccount(account.id);fail("NATIVE_PERMISSION_OR_AUTH",401);}
      if(r.status===429){await r.body?.cancel();fail("NATIVE_QUOTA_EXHAUSTED",429);}
      if(!r.ok){await r.body?.cancel();fail("NATIVE_UPSTREAM_UNAVAILABLE",503);}
      const raw=await readText(r,32*1024*1024),items=decodeGraphQLStreamItems(raw),frames=items.length;
      return {r,raw,frames,out:summarizeWebAgentItems(items)};
    };
    let result=await execute();
    if(!result.out.text.trim()&&hasWebAgentAuthExpiry(result.out.errors)){
      this.invalidateAccount(account.id);
      cfg=await this.#bootstrap(account,signal,{forceCredential:true});
      result=await execute();
    }
    const {r,raw,frames,out}=result;
    const failureCode=webAgentSummaryFailureCode(out);
    if(failureCode){
      const error=protocolError(failureCode,failureCode==="NATIVE_ASYNC_RESPONSE_UNSUPPORTED"?422:502);
      error.nativeEvidence={
        phase:"validate",
        upstreamHttpStatus:r.status,
        wireEnded:true,
        modelCompleted:TERMINAL.has(out.phase),
        frameCount:frames,
        receivedBytes:Buffer.byteLength(raw),
        upstreamMessage:webAgentErrorMessage(out.errors),
      };
      throw error;
    }
    const observed=MODE_NUM[out.resolvedModeCategory]??null;if(!isAcceptableResolvedMode(mm[1],observed))fail("MODEL_DOWNGRADE_REJECTED");
    return {...out,frames,observedMode:observed,thinkingLevel:th[1],receivedBytes:Buffer.byteLength(raw),upstreamHttpStatus:r.status,authuser:cfg.authuser};
  }
}
function continuationBody(body){return body.store===false?{...body,store:null}:body;}
export class WebAgentProvider{
  constructor(accounts,{transport=new WebAgentTransport(),sessionTtlMs=3600000,maxSessions=256}={}){this.accounts=accounts;this.t=transport;this.ttl=sessionTtlMs;this.max=maxSessions;this.sessions=new Map();this.inFlightKeys=new Set();}
  close(){this.sessions.clear();this.inFlightKeys.clear();this.t.close?.();}
  invalidateAccount(id){this.t.invalidateAccount?.(id);for(const k of this.sessions.keys())if(k.startsWith(id+"\0"))this.sessions.delete(k);}
  prune(){const n=Date.now();for(const [k,v] of this.sessions)if(n-v.at>this.ttl)this.sessions.delete(k);while(this.sessions.size>this.max)this.sessions.delete(this.sessions.keys().next().value);}
  async runTurn(accountId,raw,onDelta=()=>{},ctx={}){
    const account=this.accounts?.record?.(accountId);if(!account)fail("ACCOUNT_NOT_FOUND",404);
    const body=ctx.preNormalized===true?raw:normalizeChatRequest(raw);if(body.native_search||body.native_youtube)fail("NATIVE_TOOL_UNSUPPORTED",501);
    const built=body[CANONICAL_BUILT]||buildCanonicalPrompt(body);if(built.images?.length)fail("WEB_AGENT_IMAGES_UNSUPPORTED",400);
    const policy=isCompiledToolPolicy(built.policy)?built.policy:compileToolPolicy(body.tools,body.tool_choice);
    this.prune();
    const plan=buildContinuationPlan(continuationBody(body),{compiledPolicy:policy});
    const sessionKey=ctx.owner&&ctx.sessionId?accountId+"\0"+ctx.owner+"\0"+ctx.sessionId:"";
    const prefixKey=!sessionKey&&ctx.owner&&plan.canHit&&plan.prefixHash
      ? accountId+"\0@prefix\0"+ctx.owner+"\0"+plan.prefixHash
      : "";
    const key=sessionKey||prefixKey;
    const prior=key?this.sessions.get(key):null;
    const cont=Boolean(prior&&!ctx.recoveryCode&&plan.canHit&&prior.hash===plan.prefixHash&&prior.model===body.model);
    const lockKey=cont?key:sessionKey;
    if(lockKey&&this.inFlightKeys.has(lockKey))fail("SESSION_BUSY",409);
    if(lockKey)this.inFlightKeys.add(lockKey);
    try{
      const prompt=cont?plan.deltaPrompt:built.messages?.[0]?.content,ids=cont?{conversationId:prior.cid,parentRequestId:prior.rid,parentResponseId:prior.pid}:{};
      const up=await this.t.runTurn({account,prompt,model:body.model,thinkingLevel:body.thinking_level,identifiers:ids,signal:ctx.signal});
      const split=createToolCallSplitter({policy}),parts=[...split.push(up.text),...split.flush()],calls=parts.filter(x=>x.type==="call").map(x=>x.call);let content=parts.filter(x=>x.type==="content").map(x=>x.text).join("");
      if(body.parallel_tool_calls===false&&calls.length>1)fail("PARALLEL_TOOL_CALLS_DISABLED");validateToolCompletion(calls,policy);if(body.response_format&&!calls.length)content=validateStructuredOutputText(content,body.response_format);if(!body.response_format&&softErrorReason(content,body,calls.length))fail("NATIVE_SOFT_ERROR_RESPONSE");
      const identity={id:"chatcmpl-"+crypto.randomBytes(16).toString("hex"),created:Math.floor(Date.now()/1000),model:body.model,requestedThinkingLevel:body.thinking_level,ignoredTokenParameters:[]};
      for(const p of parts){if(p.type==="call")await onDelta({call:p.call,response:identity});else if(p.text)await onDelta({content:p.text,response:identity});}
      const hash=up.conversationId&&up.requestId&&up.responseId&&plan.eligible
        ? plan.computeNextPrefixHash({role:"assistant",content,tool_calls:calls})
        : null;
      if(prefixKey&&cont)this.sessions.delete(prefixKey);
      if(hash){
        const nextKey=sessionKey||(ctx.owner?accountId+"\0@prefix\0"+ctx.owner+"\0"+hash:"");
        if(nextKey)this.sessions.set(nextKey,{model:body.model,cid:up.conversationId,rid:up.requestId,pid:up.responseId,hash,at:Date.now()});
      }else if(sessionKey&&!cont){
        this.sessions.delete(sessionKey);
      }
      const result={...identity,providerMode:"web-agent",webAgentAuthuser:up.authuser,content,calls,frames:up.frames,thinkingLevel:up.thinkingLevel,resolvedModeCategory:up.observedMode,continued:cont,revisionCount:0};
      result.nativeEvidence=safeNativeEvidence({phase:"validate",upstreamHttpStatus:up.upstreamHttpStatus,wireEnded:true,modelCompleted:true,frameCount:up.frames,receivedBytes:up.receivedBytes,observedMode:up.observedMode,observedThinking:up.thinkingLevel,nativeTextBytes:Buffer.byteLength(up.text),nativeShareableTextBytes:Buffer.byteLength(up.text),nativeThoughtsPresent:false,nativeThoughtBytes:0,nativeStructuredOutputPresent:Boolean(body.response_format),nativeRefusalPresent:false,upstreamMessage:webAgentErrorMessage(up.errors)});
      return result;
    }finally{if(lockKey)this.inFlightKeys.delete(lockKey);}
  }
}
export class AccountProviderRouter{
  constructor(accounts,{robinProvider,webAgentProvider=new WebAgentProvider(accounts)}={}){
    if(!accounts||!robinProvider)throw new TypeError("accounts and robinProvider required");
    this.accounts=accounts;this.robin=robinProvider;this.web=webAgentProvider;
    this.sessions={clear:()=>{this.robin.sessions?.clear?.();this.web.sessions?.clear?.();}};
  }
  modeFor(accountId,body={}){
    const configured=this.accounts.record(accountId).providerMode;
    if(configured==="robin"||configured==="web-agent")return configured;
    if(Array.isArray(body?.tools)&&body.tools.length>0&&body.tool_choice!=="none")return "robin";
    if(body?.native_search||body?.native_youtube||Number(body?.[CANONICAL_IMAGE_COUNT]||0)>0||body?.[CANONICAL_BUILT]?.images?.length)return "robin";
    return "web-agent";
  }
  selectionHintFor(owner,body){
    return this.robin.selectionHintFor?.(owner,body)??null;
  }
  async runTurn(accountId,body,onDelta,context){
    if(this.modeFor(accountId,body)==="robin")return this.robin.runTurn(accountId,body,onDelta,context);
    try{return await this.web.runTurn(accountId,body,onDelta,context);}catch(error){error.providerMode="web-agent";throw error;}
  }
  invalidateAccount(accountId){this.web.invalidateAccount(accountId);}
  close(){this.web.close?.();this.robin.close?.();}
}
