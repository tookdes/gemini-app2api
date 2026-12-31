import crypto from "node:crypto";
import {
  CANONICAL_BUILT, CANONICAL_IMAGE_COUNT, NATIVE_MODELS, buildCanonicalPrompt,
  canonicalModel, normalizeChatRequest, temporaryChatForAccountModel,
} from "../openai-contract.mjs";
import {
  compileToolPolicy, createToolCallSplitter, isCompiledToolPolicy,
  protocolError, validateToolCompletion,
} from "../tool-protocol.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { validateStructuredOutputText } from "./structured-output.mjs";
import { softErrorReason } from "./soft-error.mjs";
import { safeNativeEvidence } from "./native-evidence.mjs";
import { WebAgentCredentialManager, readWebAgentText as readText } from "./web-agent-auth.mjs";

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
  "gemini-helium":["MODE_CATEGORY_FAST",1],
  "gemini-helium-low":["MODE_CATEGORY_FAST",1],
  "gemini-neon":["MODE_CATEGORY_PRO",3],
  "gemini-carbon":["MODE_CATEGORY_ULTRA",8],
  "gemini-flash-lite":["MODE_CATEGORY_FLASH_LITE",6],
};
const MODE_NUM = {
  MODE_CATEGORY_FAST:1, MODE_CATEGORY_PRO:3, MODE_CATEGORY_FLASH_LITE:6,
  MODE_CATEGORY_ULTRA:8,
};
export function isAcceptableResolvedMode(requestedMode, observedMode) {
  if (!Number.isSafeInteger(observedMode)) return false;
  if (requestedMode === 6 && observedMode === 1) return true;
  return observedMode === requestedMode;
}
// The Web API sometimes omits its display label. Never manufacture an
// attribution from the requested model; do reject an explicit contrary family.
function webModeEvidence(summary, requested) {
  const observed = MODE_NUM[summary.resolvedModeCategory] ?? null;
  const families = [...new Set((summary.modelAttributionName || "").toLowerCase()
    .match(/\b(?:neon|hydrogen|helium|carbon|flash[- ]?lite)\b/g)?.map(v => v === "helium" ? "hydrogen" : v.replace(/[- ]/g, "")) ?? [])];
  const expected = { 1: "hydrogen", 3: "neon", 8: "carbon", 6: "flashlite" }[observed];
  const valid = isAcceptableResolvedMode(requested, observed)
    && families.every(family => family === expected);
  return { observed, valid, attributionVerified: valid && families.length === 1 };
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
  if (summary?.malformed) return "INCOMPLETE_NATIVE_RESPONSE";
  // A previous progress frame is not an answer, even if it contains a
  // syntactically valid tool call. Warnings on a completed answer are benign.
  if (summary?.phase === "COMPLETED" && hasText) return null;
  if (summary?.phase === "FAILED" || summary?.errors?.length) return "NATIVE_TURN_FAILED";
  if (!TERMINAL.has(summary?.phase) || summary.phase === "STOPPED") return "INCOMPLETE_NATIVE_RESPONSE";
  return summary.phase === "COMPLETED" ? "EMPTY_NATIVE_RESPONSE" : "NATIVE_ASYNC_RESPONSE_UNSUPPORTED";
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
  constructor(){this.array=false;this.malformed=false;this.started=false;this.done=false;this.prefix="";this.item="";this.depth=0;this.inString=false;this.escaped=false;}
  push(chunk){
    if(!chunk||this.done)return[];
    let data=String(chunk);
    if(!this.started){
      this.prefix+=data;
      const stripped=xssi(this.prefix);
      const ia=stripped.indexOf("["),io=stripped.indexOf("{");
      if(ia<0&&io<0)return[];
      this.array=ia>=0&&(io<0||ia<io);
      data=this.array?stripped.slice(ia+1):stripped.slice(io);
      this.prefix="";this.started=true;
    }
    const emitted=[];
    for(const ch of data){
      if(this.done){if(ch.trim())this.malformed=true;continue;}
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
            try{const parsed=JSON.parse(raw);if(isObject(parsed))emitted.push(parsed);}catch{this.malformed=true;}
          }
        }
        continue;
      }
      if(" \t\r\n,".includes(ch))continue;
      if(ch==="]"&&this.array){this.done=true;continue;}
      if(ch==="{"){this.item=ch;this.depth=1;this.inString=false;this.escaped=false;}
      else this.malformed=true;
    }
    return emitted;
  }
}
export function decodeGraphQLStreamItems(raw, status = {}){
  const parser=new GraphQLArrayStreamParser(),items=parser.push(String(raw||""));
  status.malformed = parser.malformed || parser.depth > 0 || (parser.array && !parser.done);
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
function modelResponse(r, snapshot, currentId) {
  const models = Array.isArray(r.modelResponses) ? r.modelResponses.filter(isObject) : [];
  const selected = typeof r.selectedResponseId === "string" ? r.selectedResponseId : "";
  // An explicit selection identifies the displayed answer. A disagreement
  // with the current turn cursor must not silently seed the next request.
  if (currentId && selected && currentId !== selected) snapshot.ambiguousResponseId = true;
  const target = selected || currentId || r.responseId;
  const match = target && models.find(item => item.responseId === target);
  if (match) return match;
  if (models.length > 1 || (selected && models[0]?.responseId && selected !== models[0].responseId)) {
    snapshot.ambiguousResponseId = true;
    return null;
  }
  return models[0] ?? null;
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
  const r=isObject(t.response)?t.response:t;
  if(typeof r.selectedResponseId==="string"&&r.selectedResponseId)s.responseId=r.selectedResponseId;
  else if(!s.responseId&&typeof r.responseId==="string"&&r.responseId)s.responseId=r.responseId;
  else if(!s.responseId&&typeof t.responseId==="string"&&t.responseId)s.responseId=t.responseId;
  if(typeof r.modelAttributionName==="string"&&r.modelAttributionName.trim())s.modelAttributionName=r.modelAttributionName.trim();
  if(typeof r.resolvedModeCategory==="string"&&r.resolvedModeCategory.trim())s.resolvedModeCategory=r.resolvedModeCategory.trim();
  const m=modelResponse(r,s,ids.responseId);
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
    if(q.ambiguousResponseId)out.ambiguousResponseId=true;
    if(q.responseId && out.responseId && q.responseId!==out.responseId){
      // A changed selection cannot inherit a prior draft or its identity.
      out.text="";out.resolvedModeCategory="";out.modelAttributionName="";
    }
    for(const key of ["phase","conversationId","requestId","responseId","resolvedModeCategory","modelAttributionName"])if(q[key])out[key]=q[key];
    if(q.text&&(q.text.length>=out.text.length||TERMINAL.has(q.phase)))out.text=q.text;
  }
  if(out.ambiguousResponseId)out.responseId="";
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
function normalizeRpc(raw){
  const s=String(raw||"").trim().replace(/\/+$/,"");
  const i=s.indexOf("/_/BardChatUi");
  return i>=0?s.slice(0,i)+"/_/BardChatUi":RPC;
}
export class WebAgentTransport{
  constructor({credentialManager=new WebAgentCredentialManager(),temporaryChat=process.env.GATEWAY_WEB_AGENT_TEMPORARY!=="0"}={}){this.credentials=credentialManager;this.slots=new Map();this.slotLoads=new Map();this.temporaryChat=temporaryChat;}
  async #bootstrap(account,signal,{forceCredential=false}={}){
    // Invalidation can race either the credential exchange or the XSRF fetch.
    // Let accepted work finish, but only the current load may populate the slot.
    const load = {};
    this.slotLoads.set(account.id, load);
    try {
      const cfg = await this.#loadBootstrap(account, signal, forceCredential);
      if (this.slotLoads.get(account.id) === load) this.slots.set(account.id, cfg);
      return cfg;
    } finally {
      if (this.slotLoads.get(account.id) === load) this.slotLoads.delete(account.id);
    }
  }
  async #loadBootstrap(account,signal,forceCredential){
    const credential=await this.credentials.get(account,signal,{force:forceCredential});
    const cached=this.slots.get(account.id);
    if(cached&&!forceCredential&&cached.credential===credential)return cached;
    const navigation=await this.credentials.navigateWithCredential(credential,ORIGIN+"/agent",{headers:{Accept:"text/html"},signal});
    const page=navigation.response;
    const finalHost=navigation.url.hostname.toLowerCase();
    if(finalHost!=="gemini.google.com"){await page.body?.cancel();fail("NATIVE_PERMISSION_OR_AUTH",401);}
    if (!page.ok) {
      await page.body?.cancel();
      if (page.status === 429) fail("NATIVE_QUOTA_EXHAUSTED", 429);
      if (page.status === 401 || page.status === 403) fail("NATIVE_PERMISSION_OR_AUTH", 401);
      fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
    }
    const html=await readText(page,undefined,signal),w=parseWiz(html);if(!w)fail("WEB_AGENT_BOOTSTRAP_INVALID");
    const subject=String(w.S06Grb||"").trim(),email=String(w.oPEP7c||"").trim().toLowerCase();
    if(account.googleSubject&&subject&&subject!==String(account.googleSubject))fail("WEB_AGENT_ACCOUNT_MISMATCH",409);
    const rpc=normalizeRpc(w.eptZe||w.Im6cmf||RPC),bl=String(w.cfb2h||BL),authuser=String(w.QrtxK||"0");
    const locale=detectWebAgentLocale(html,w);
    const gqlSignature=detectWebAgentGraphqlSignature(html)||SIG;
    const xr=await this.credentials.fetchWithCredential(credential,ORIGIN+rpc+"/graphql/xsrfToken",{headers:{Accept:"text/plain"},signal});
    if (!xr.ok) {
      await xr.body?.cancel();
      const auth = xr.status === 401 || xr.status === 403;
      if (xr.status === 429) fail("NATIVE_QUOTA_EXHAUSTED", 429);
      if (xr.status >= 500) fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
      fail(auth ? "NATIVE_PERMISSION_OR_AUTH" : "WEB_AGENT_XSRF_FAILED", auth ? 401 : 502);
    }
    const xsrf=(await readText(xr,2048,signal)).trim();
    if(!xsrf||xsrf.startsWith("<"))fail("WEB_AGENT_XSRF_FAILED");
    return {credential,rpc,bl,authuser,email,subject,xsrf,gqlSignature,locale,routingVariantId:""};
  }
  invalidateSlot(accountId){this.slots.delete(accountId);this.slotLoads.delete(accountId);}
  invalidateAccount(accountId){this.invalidateSlot(accountId);this.credentials.invalidate(accountId);}
  close(){this.slots.clear();this.slotLoads.clear();this.credentials.close?.();}
  async runTurn({account,prompt,model,thinkingLevel,identifiers={},signal}){
    // Snapshot once, before bootstrap can yield and the account settings can change.
    const temporaryChat=temporaryChatForAccountModel(account,model,this.temporaryChat);
    let cfg;
    try{cfg=await this.#bootstrap(account,signal);}
    catch(error){
      if(!["NATIVE_PERMISSION_OR_AUTH","WEB_AGENT_XSRF_FAILED"].includes(error?.code))throw error;
      this.invalidateAccount(account.id);
      cfg=await this.#bootstrap(account,signal,{forceCredential:true});
    }
    const canon=canonicalModel(model);if(!NATIVE_MODELS.includes(canon))fail("UNSUPPORTED_MODEL",400);
    const mm=MODE[canon],th=THINK[thinkingLevel]||THINK[2],mid="";
    // Keep the turn ID stable. Recheck *each* response from the start; a
    // rejected refresh must not lose its status or start another retry cycle.
    const turn=crypto.randomUUID();
    const request={query:{text:prompt,isZeroStatePrompt:false},enableTokenStreaming:true,disableQuiz:false,clientCapabilities:["AST","MULTI_MODE_PICKER"],isAgentChat:true,...(temporaryChat?{isTemporaryChat:true}:{}),userSelectedFeatureMode:"FEATURE_MODE_REMY",clientTurnId:turn,identifiers,requestedModeCategory:mm[0]};
    if(th[0]!=="THINKING_LEVEL_UNSPECIFIED")request.requestedThinkingLevel=th[0];
    const body=()=>JSON.stringify({querySignature:cfg.gqlSignature||SIG,variables:{input:{request,clientTurnId:turn},turnConnections:[],sidebarConnections:[],isAgentDirectMessage:false}});
    const send=()=>this.credentials.fetchWithCredential(cfg.credential,ORIGIN+cfg.rpc+"/graphql/schemas/GEMINI_WEB_GRAPHQL/executeSubscription",{method:"POST",headers:{Origin:ORIGIN,Referer:ORIGIN+"/","Content-Type":"application/json",Accept:"application/json","X-Framework-XSRF-Token":cfg.xsrf,"x-goog-ext-525001261-bin":buildWebAgentExtensionHeader({bl:cfg.bl,locale:cfg.locale,modeCategory:mm[1],thinkingLevel:th[1],modeId:mid,routingVariantId:cfg.routingVariantId,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC",temporaryChat})},body:body(),signal});
    let refreshedAuth = false, refreshedXsrf = false, result;
    const refreshAuth = async () => {
      this.invalidateAccount(account.id);
      if (refreshedAuth) fail("NATIVE_PERMISSION_OR_AUTH", 401);
      refreshedAuth = true;
      cfg = await this.#bootstrap(account, signal, { forceCredential: true });
    };
    for (;;) {
      const r = await send();
      if (r.status === 400) {
        const rejected = await readText(r, 1024 * 1024, signal);
        if (isXsrf400Body(rejected)) {
          this.invalidateSlot(account.id);
          if (refreshedXsrf) fail("WEB_AGENT_XSRF_FAILED");
          refreshedXsrf = true;
          cfg = await this.#bootstrap(account, signal);
          continue;
        }
        const summary = summarizeWebAgentItems(decodeGraphQLStreamItems(rejected));
        const error = protocolError("WEB_AGENT_REQUEST_REJECTED", 502);
        error.nativeEvidence = { phase:"validate", upstreamHttpStatus:400, wireEnded:true,
          modelCompleted:false, frameCount:0, receivedBytes:Buffer.byteLength(rejected),
          upstreamMessage:webAgentErrorMessage(summary.errors) };
        throw error;
      }
      if (!r.ok) {
        await r.body?.cancel();
        if (r.status === 401 || r.status === 403) {
          await refreshAuth();
          continue;
        }
        if (r.status === 429) {
          // Only executeSubscription is generation. Bootstrap and XSRF 429s
          // do not establish a generation refusal for account ordering.
          const error = protocolError("NATIVE_QUOTA_EXHAUSTED", 429);
          error.nativeEvidence = { phase: "read", upstreamHttpStatus: 429 };
          throw error;
        }
        if (r.status >= 300 && r.status < 400) fail("WEB_AGENT_UNEXPECTED_REDIRECT");
        if (r.status >= 400 && r.status < 500) fail("WEB_AGENT_REQUEST_REJECTED");
        fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
      }
      const raw = await readText(r, 32 * 1024 * 1024, signal);
      const status = {}, items = decodeGraphQLStreamItems(raw, status);
      const out = summarizeWebAgentItems(items);
      if (status.malformed) out.malformed = true;
      if (!out.text.trim() && hasWebAgentAuthExpiry(out.errors)) {
        await refreshAuth();
        continue;
      }
      result = { r, raw, frames:items.length, out };
      break;
    }
    const {r,raw,frames,out}=result;
    const {observed, valid, attributionVerified} = webModeEvidence(out, mm[1]);
    const failureCode = webAgentSummaryFailureCode(out) || (!valid ? "MODEL_DOWNGRADE_REJECTED" : null);
    if(failureCode){
      const error=protocolError(failureCode,failureCode==="NATIVE_ASYNC_RESPONSE_UNSUPPORTED"?422:502);
      error.nativeEvidence={
        phase:"validate",
        upstreamHttpStatus:r.status,
        wireEnded:true,
        modelCompleted:out.phase === "COMPLETED" && !out.malformed,
        observedMode:observed, attributionVerified, ambiguousResponseId:out.ambiguousResponseId,
        frameCount:frames,
        receivedBytes:Buffer.byteLength(raw),
        upstreamMessage:webAgentErrorMessage(out.errors),
      };
      throw error;
    }
    return {...out,frames,attributionVerified,observedMode:observed,thinkingLevel:th[1],receivedBytes:Buffer.byteLength(raw),upstreamHttpStatus:r.status,authuser:cfg.authuser};
  }
}
function continuationBody(body){return body.store===false?{...body,store:null}:body;}
export class WebAgentProvider{
  constructor(accounts,{transport=new WebAgentTransport(),sessionTtlMs=3600000,maxSessions=256}={}){
    this.accounts=accounts;this.t=transport;this.ttl=sessionTtlMs;this.max=maxSessions;
    this.sessions=new Map();this.inFlightKeys=new Map();this.active=new Set();
  }
  clearSessions(id){
    for(const k of this.sessions.keys())if(!id||k.startsWith(id+"\0"))this.sessions.delete(k);
    // Credentials or settings may change while awaiting the upstream response.
    // Do not let late results recreate invalidated cursors or unlock newer calls.
    for(const token of this.active)if(!id||token.id===id){
      token.stale=true;
      if(this.inFlightKeys.get(token.key)===token)this.inFlightKeys.delete(token.key);
    }
  }
  close(){this.clearSessions();this.t.close?.();}
  invalidateAccount(id){this.clearSessions(id);this.t.invalidateAccount?.(id);}
  prune(){const n=Date.now();for(const [k,v] of this.sessions)if(n-v.at>this.ttl)this.sessions.delete(k);while(this.sessions.size>this.max)this.sessions.delete(this.sessions.keys().next().value);}
  selectionHintFor(owner,body,sessionId){
    if(!owner || !this.sessions.size)return null;
    const plan=buildContinuationPlan(continuationBody(body),{compiledPolicy:body[CANONICAL_BUILT]?.policy});
    if(!plan.canHit)return null;
    this.prune();
    const suffix=sessionId?"\0"+owner+"\0"+sessionId:"\0@prefix\0"+owner+"\0"+plan.prefixHash;
    for(const [key,prior] of this.sessions){
      if(prior.model===body.model && prior.hash===plan.prefixHash && key===prior.accountId+suffix){
        return {preferredAccountId:prior.accountId};
      }
    }
    return null;
  }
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
    const token={id:accountId,key:lockKey,stale:false};
    this.active.add(token);
    if(lockKey)this.inFlightKeys.set(lockKey,token);
    try{
      const prompt=cont?plan.deltaPrompt:built.messages?.[0]?.content,ids=cont?{conversationId:prior.cid,parentRequestId:prior.rid,parentResponseId:prior.pid}:{};
      const up=await this.t.runTurn({account,prompt,model:body.model,thinkingLevel:body.thinking_level,identifiers:ids,signal:ctx.signal});
      const split=createToolCallSplitter({policy}),parts=[...split.push(up.text),...split.flush()],calls=parts.filter(x=>x.type==="call").map(x=>x.call);let content=parts.filter(x=>x.type==="content").map(x=>x.text).join("");
      if(body.parallel_tool_calls===false&&calls.length>1)fail("PARALLEL_TOOL_CALLS_DISABLED");validateToolCompletion(calls,policy);if(body.response_format&&!calls.length)content=validateStructuredOutputText(content,body.response_format);if(!body.response_format&&softErrorReason(content,body,calls.length))fail("NATIVE_SOFT_ERROR_RESPONSE");
      const identity={
        id:"chatcmpl-"+crypto.randomBytes(16).toString("hex"),created:Math.floor(Date.now()/1000),
        model:body.model,requestedThinkingLevel:body.thinking_level,
        [RESPONSE_TOOL_IDENTITIES]:body[RESPONSE_TOOL_IDENTITIES],
        requestedReasoningEffort:body.reasoning_effort ?? body.reasoning?.effort,
        ignoredTokenParameters:["max_tokens","max_completion_tokens"].filter(key=>body[key]!==undefined),
      };
      if(body.response_format&&!calls.length){
        // Streaming and buffered delivery must see the exact same validated JSON.
        await onDelta({content,response:identity});
      }else{
        for(const p of parts){if(p.type==="call")await onDelta({call:p.call,response:identity});else if(p.text)await onDelta({content:p.text,response:identity});}
      }
      const hash=up.conversationId&&up.requestId&&up.responseId&&plan.eligible
        ? plan.computeNextPrefixHash({role:"assistant",content,tool_calls:calls})
        : null;
      if(!token.stale && !ctx.signal?.aborted){
        if(key)this.sessions.delete(key);
        if(hash){
          const nextKey=sessionKey||(ctx.owner?accountId+"\0@prefix\0"+ctx.owner+"\0"+hash:"");
          if(nextKey)this.sessions.set(nextKey,{accountId,model:body.model,cid:up.conversationId,rid:up.requestId,pid:up.responseId,hash,at:Date.now()});
          this.prune();
        }
      }
      const result={...identity,providerMode:"web-agent",webAgentAuthuser:up.authuser,content,calls,frames:up.frames,thinkingLevel:up.thinkingLevel,resolvedModeCategory:up.observedMode,continued:cont,revisionCount:0};
      result.nativeEvidence=safeNativeEvidence({phase:"validate",upstreamHttpStatus:up.upstreamHttpStatus,wireEnded:true,modelCompleted:true,frameCount:up.frames,receivedBytes:up.receivedBytes,observedMode:up.observedMode,attributionVerified:up.attributionVerified,ambiguousResponseId:up.ambiguousResponseId,observedThinking:up.thinkingLevel,nativeTextBytes:Buffer.byteLength(up.text),nativeShareableTextBytes:Buffer.byteLength(up.text),nativeThoughtsPresent:false,nativeThoughtBytes:0,nativeStructuredOutputPresent:Boolean(body.response_format),nativeRefusalPresent:false,upstreamMessage:webAgentErrorMessage(up.errors)});
      return result;
    }finally{
      this.active.delete(token);
      if(this.inFlightKeys.get(lockKey)===token)this.inFlightKeys.delete(lockKey);
    }
  }
}
export class AccountProviderRouter{
  constructor(accounts,{robinProvider,webAgentProvider=new WebAgentProvider(accounts)}={}){
    if(!accounts||!robinProvider)throw new TypeError("accounts and robinProvider required");
    this.accounts=accounts;this.robin=robinProvider;this.web=webAgentProvider;
    this.sessions={clear:()=>{this.robin.sessions?.clear?.();if(this.web.clearSessions)this.web.clearSessions();else this.web.sessions?.clear?.();}};
  }
  autoRouteFor(body={}){
    if(body.native_search || body.native_youtube || body[CANONICAL_IMAGE_COUNT]>0 || body[CANONICAL_BUILT]?.images?.length)return "robin-only";
    if(body.tools?.length && body.tool_choice!=="none")return "robin";
    return "web-agent";
  }
  modeFor(accountId,body={}){
    const configured=this.accounts.record(accountId).providerMode;
    if(configured==="robin"||configured==="web-agent")return configured;
    return this.autoRouteFor(body)==="web-agent"?"web-agent":"robin";
  }
  selectionHintFor(owner,body,sessionId){
    return this.robin.selectionHintFor?.(owner,body)??this.web.selectionHintFor?.(owner,body,sessionId)??null;
  }
  async runTurn(accountId,body,onDelta,context){
    if(this.modeFor(accountId,body)==="robin")return this.robin.runTurn(accountId,body,onDelta,context);
    try{return await this.web.runTurn(accountId,body,onDelta,context);}catch(error){error.providerMode="web-agent";throw error;}
  }
  invalidateChatPolicy(accountId){this.web.clearSessions?.(accountId);this.robin.nativeTaskBridge?.clear?.(accountId);}
  invalidateAccount(accountId){this.web.invalidateAccount(accountId);this.robin.nativeTaskBridge?.clear?.(accountId);}
  close(){this.web.close?.();this.robin.close?.();}
}
