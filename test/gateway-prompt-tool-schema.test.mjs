import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  PROMPT_TOOL_LIMITS,
  compilePromptTools,
  compileOutputSchema,
  validatePromptToolArguments,
  validateOutputValue,
  parseMaxToolsEnv,
  parseMaxToolDeclarationBytesEnv,
  resolvePromptToolLimits,
  resolvePromptToolLimitsEnv,
} from '../src/prompt-tool-schema.mjs';
import { normalizeChatRequest, normalizeResponsesRequest } from '../src/openai-contract.mjs';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.mjs';
import { fixture } from './gateway-fixture.mjs';

const tool = (name, parameters) => ({type:'function',function:{name,parameters}});
const rejectsCode = (fn, code, param) => assert.throws(fn, e => e.code === code && (param === undefined || e.param === param));

test('compiles prompt tools with clones, defaults, names and function hints', () => {
  const schema={type:'object',properties:{title:{type:'string'},format:{type:'string'}},required:['title']};
  const tools=compilePromptTools([tool('hello',schema),{type:'function',function:{name:'bare',strict:true}}]);
  assert.deepEqual([...tools.keys()],['hello','bare']);
  assert.notEqual(tools.get('hello').parameters,schema);
  schema.properties.title.type='integer';
  assert.equal(tools.get('hello').parameters.properties.title.type,'string');
  assert.deepEqual(tools.get('bare').parameters,{type:'object'});
  rejectsCode(()=>compilePromptTools([tool('x',{}),tool('x',{})]),'INVALID_TOOL_DECLARATION');
  rejectsCode(()=>compilePromptTools([{type:'native'}]),'UNSUPPORTED_TOOL_TYPE');
  rejectsCode(()=>compilePromptTools([{type:'function',function:{name:'x',strict:'yes'}}]),'INVALID_TOOL_DECLARATION');
});

test('validates TodoWrite-shaped arrays and constrained strings and rejects bad arguments', () => {
  const schema={type:'object',properties:{todos:{type:'array',maxItems:3,items:{type:'object',properties:{content:{type:'string',minLength:1},status:{type:'string',enum:['pending','done']}},required:['content','status'],additionalProperties:false}}},required:['todos']};
  assert.equal(validatePromptToolArguments({todos:[{content:'do',status:'pending'}]},schema),true);
  rejectsCode(()=>validatePromptToolArguments({todos:[{content:'',status:'pending'}]},schema),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  rejectsCode(()=>validatePromptToolArguments({todos:[{content:'x',status:'done'},{content:'x',status:'done'},{content:'x',status:'done'},{content:'x',status:'done'}]},schema),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
});

test('supports object/string unions, nullable and nested array unions', () => {
  const schema={anyOf:[{type:'string',minLength:2},{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false}]};
  assert.equal(validatePromptToolArguments({query:'ok'},schema),true);
  assert.equal(validatePromptToolArguments('ok',schema),true);
  rejectsCode(()=>validatePromptToolArguments(4,schema),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  const nested={type:['null','object'],properties:{value:{oneOf:[{type:'array',items:{type:'integer'}},{type:'string',enum:['x']}]}}};
  assert.equal(validatePromptToolArguments(null,nested),true);
  assert.equal(validatePromptToolArguments({value:[1,2]},nested),true);
  assert.equal(validatePromptToolArguments({value:'x'},nested),true);
  rejectsCode(()=>validatePromptToolArguments({value:[1,'bad']},nested),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  assert.equal(validatePromptToolArguments(null,{type:'string',nullable:true}),true);
});

test('supports constraints, additional property schemas, wildcard patterns, and local refs', () => {
  const s={type:'object',properties:{count:{type:'integer',minimum:2,maximum:8,multipleOf:2},name:{type:'string',minLength:1,maxLength:4}},required:['count','name'],additionalProperties:{type:'boolean'}};
  assert.equal(validatePromptToolArguments({count:4,name:'é',extra:true},s),true);
  rejectsCode(()=>validatePromptToolArguments({count:3,name:'a'},s),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  const ref={$defs:{word:{type:'string',enum:['yes']}},type:'object',properties:{answer:{$ref:'#/$defs/word'}},required:['answer']};
  assert.equal(validatePromptToolArguments({answer:'yes'},ref),true);
  rejectsCode(()=>validatePromptToolArguments({answer:'no'},ref),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  rejectsCode(()=>compilePromptTools([tool('bad',{$ref:'https://example.invalid/schema'})]),'UNSUPPORTED_TOOL_SCHEMA');
});

test('does not execute regex hints and treats title/format as ordinary property keys', () => {
  const s={type:'object',properties:{title:{type:'number'},format:{type:'string'}},required:['title'],pattern:'^(a+)+$'};
  assert.equal(validatePromptToolArguments({title:2,format:'anything'},s),true);
  rejectsCode(()=>validatePromptToolArguments({title:'wrong',format:'x'},s),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  const unsafe={type:'object',patternProperties:{'(a+)+$':{type:'number'}}};
  assert.equal(validatePromptToolArguments({aaaa:'ignored'},unsafe),true);
});

test('enforces byte, depth, node, tool and union-work bounds', () => {
  // Large real-world tool suites (e.g. 154 MCP/agent tools up to 256) compile cleanly
  assert.equal(compilePromptTools(Array.from({length:154},(_,i)=>tool(`t${i}`,{type:'object',properties:{arg:{type:'string'}}}))).size,154);
  assert.equal(compilePromptTools(Array.from({length:256},(_,i)=>tool(`t${i}`,{}))).size,256);
  rejectsCode(()=>compilePromptTools(Array.from({length:257},(_,i)=>tool(`t${i}`,{}))),'TOOL_SIZE_LIMIT','tools.count');
  // Per-tool schema stays bounded to 256 KiB / 4096 nodes; aggregate declarations bounded to 512 KiB / 16384 nodes
  rejectsCode(()=>compilePromptTools([tool('big',{type:'string',description:'x'.repeat(270000)})]),'TOOL_SIZE_LIMIT','tools.bytes');
  rejectsCode(()=>compilePromptTools(Array.from({length:3},(_,i)=>tool(`b${i}`,{type:'string',description:'x'.repeat(200000)}))),'TOOL_SIZE_LIMIT','tools.bytes');
  let deep={type:'string'}; for(let i=0;i<18;i++) deep={type:'array',items:deep};
  rejectsCode(()=>compilePromptTools([tool('deep',deep)]),'TOOL_SIZE_LIMIT','tools.depth');
  const wide={type:'object',properties:Object.fromEntries(Array.from({length:2100},(_,i)=>[`p${i}`,{type:'string'}]))};
  rejectsCode(()=>compilePromptTools([tool('wide',wide)]),'TOOL_SIZE_LIMIT','tools.nodes');
  const medium=()=>({type:'object',properties:Object.fromEntries(Array.from({length:100},(_,i)=>[`p${i}`,{type:'string'}]))});
  rejectsCode(()=>compilePromptTools(Array.from({length:90},(_,i)=>tool(`m${i}`,medium()))),'TOOL_SIZE_LIMIT','tools.nodes');
  const defs={leaf:{type:'integer'}};
  for(let i=0;i<9;i++)defs['n'+i]={anyOf:Array.from({length:4},()=>({$ref:'#/$defs/'+(i?'n'+(i-1):'leaf')}))};
  rejectsCode(()=>validatePromptToolArguments('wrong',{$defs:defs,$ref:'#/$defs/n8'}), 'TOOL_ARGUMENT_SCHEMA_MISMATCH');
});

test('nullable enums, JSON literals, unique objects, reference siblings and wildcard intersections stay enforced', () => {
  assert.equal(validatePromptToolArguments(null,{type:'string',enum:['yes'],nullable:true}),true);
  rejectsCode(()=>validatePromptToolArguments({'0':1},{const:[1]}),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  rejectsCode(()=>validatePromptToolArguments([{a:1,b:2},{b:2,a:1}],{type:'array',uniqueItems:true}),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  const ref={$defs:{word:{type:'string'}},$ref:'#/$defs/word',maxLength:2};
  rejectsCode(()=>validatePromptToolArguments('long',ref),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  rejectsCode(()=>validatePromptToolArguments({x:1},{type:'object',properties:{x:{type:'number'}},patternProperties:{'^(.*)$':{type:'boolean'}}}),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  assert.equal(validatePromptToolArguments([1],{type:'array',prefixItems:[{type:'integer'}],items:false}),true);
  rejectsCode(()=>validatePromptToolArguments([1,2],{type:'array',prefixItems:[{type:'integer'}],items:false}),'TOOL_ARGUMENT_SCHEMA_MISMATCH');
});

test('compiled schemas are deeply frozen and private fast-path never weakens uncompiled schema validation', () => {
  const compiled = compilePromptTools([tool('fn', { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] })]);
  const entry = compiled.get('fn');
  assert.equal(Object.isFrozen(entry), true);
  assert.equal(Object.isFrozen(entry.parameters), true);
  assert.equal(Object.isFrozen(entry.parameters.properties), true);
  assert.equal(Object.isFrozen(entry.parameters.properties.n), true);
  assert.throws(() => { entry.parameters.properties.n.type = 'string'; }, TypeError);
  assert.equal(validatePromptToolArguments({ n: 42 }, entry.parameters), true);
  rejectsCode(() => validatePromptToolArguments({ n: 'bad' }, entry.parameters), 'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  // Arbitrary uncompiled invalid schema passed directly is still rejected.
  rejectsCode(() => validatePromptToolArguments({ n: 1 }, { type: 'bogus' }), 'UNSUPPORTED_TOOL_SCHEMA');
  // Valid boolean root schemas (true / false) compile cleanly and preserve runtime validation semantics.
  const boolCompiled = compilePromptTools([tool('allow_all', true), tool('deny_all', false)]);
  assert.equal(boolCompiled.get('allow_all').parameters, true);
  assert.equal(boolCompiled.get('deny_all').parameters, false);
  assert.equal(validatePromptToolArguments({}, boolCompiled.get('allow_all').parameters), true);
  rejectsCode(() => validatePromptToolArguments({}, boolCompiled.get('deny_all').parameters), 'TOOL_ARGUMENT_SCHEMA_MISMATCH');

  // compileOutputSchema returns a deeply frozen schema and stays isolated from compiledToolSchemas.
  const compiledOut = compileOutputSchema({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false });
  assert.equal(Object.isFrozen(compiledOut), true);
  assert.equal(Object.isFrozen(compiledOut.properties.ok), true);
  assert.equal(validateOutputValue({ ok: true }, compiledOut), true);
  rejectsCode(() => validateOutputValue({ ok: 'nope' }, compiledOut), 'STRUCTURED_OUTPUT_SCHEMA_MISMATCH');
  rejectsCode(() => validateOutputValue({ ok: true }, { type: 'bogus' }), 'UNSUPPORTED_OUTPUT_SCHEMA');
  // Cross-WeakSet isolation: a tool-compiled schema with an unsupported output keyword is still rejected by validateOutputValue.
  const toolOnly = compilePromptTools([tool('loose', { type: 'object', properties: { s: { type: 'string', pattern: '^[a-z]+$' } } })]);
  rejectsCode(() => validateOutputValue({ s: 'abc' }, toolOnly.get('loose').parameters), 'UNSUPPORTED_OUTPUT_SCHEMA');
});

test('bounded startup tool declaration limits validate fail-fast, scale nodes proportionally, and never bleed ambient env (#51)', async (t) => {
  // 1) Defaults stay strictly 256 tools / 512 KiB / 16384 nodes.
  assert.equal(resolvePromptToolLimits(), PROMPT_TOOL_LIMITS);
  assert.equal(resolvePromptToolLimitsEnv({}), PROMPT_TOOL_LIMITS);
  assert.equal(PROMPT_TOOL_LIMITS.tools, 256);
  assert.equal(PROMPT_TOOL_LIMITS.declarationBytes, 512 * 1024);
  assert.equal(PROMPT_TOOL_LIMITS.declarationNodes, 16384);

  // 2) Valid bounds and proportional node scaling (floor(bytes / 32), max 32768).
  const raised = resolvePromptToolLimitsEnv({
    GATEWAY_MAX_TOOLS: '512',
    GATEWAY_MAX_TOOL_DECLARATION_BYTES: '1048576',
  });
  assert.equal(raised.tools, 512);
  assert.equal(raised.declarationBytes, 1024 * 1024);
  assert.equal(raised.declarationNodes, 32768);
  assert.equal(raised.bytes, 256 * 1024);
  assert.equal(raised.nodes, 4096);
  assert.deepEqual(resolvePromptToolLimits(raised), raised);

  const lowered = resolvePromptToolLimitsEnv({
    GATEWAY_MAX_TOOLS: '1',
    GATEWAY_MAX_TOOL_DECLARATION_BYTES: '16384',
  });
  assert.equal(lowered.tools, 1);
  assert.equal(lowered.declarationBytes, 16384);
  assert.equal(lowered.declarationNodes, 512);

  // 3) Invalid env values fail fast.
  for (const bad of ['0', '-1', '513', '1.5', 'abc', '256px']) {
    rejectsCode(() => parseMaxToolsEnv(bad), 'INVALID_MAX_TOOLS');
  }
  for (const bad of ['0', '16383', '1048577', '-100', '1mb', '524288.5']) {
    rejectsCode(() => parseMaxToolDeclarationBytesEnv(bad), 'INVALID_MAX_TOOL_DECLARATION_BYTES');
  }

  // 4) Zero ambient process.env bleed into pure compilePromptTools / normalizeChatRequest.
  const prevTools = process.env.GATEWAY_MAX_TOOLS;
  const prevBytes = process.env.GATEWAY_MAX_TOOL_DECLARATION_BYTES;
  process.env.GATEWAY_MAX_TOOLS = '512';
  process.env.GATEWAY_MAX_TOOL_DECLARATION_BYTES = '1048576';
  try {
    const tools300 = Array.from({ length: 300 }, (_, i) => tool(`mcp_t${i}`, { type: 'object', properties: { q: { type: 'string' } } }));
    rejectsCode(() => compilePromptTools(tools300), 'TOOL_SIZE_LIMIT', 'tools.count');
    rejectsCode(
      () => normalizeChatRequest({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }], tools: tools300 }),
      'TOOL_SIZE_LIMIT',
      'tools.count',
    );
  } finally {
    if (prevTools === undefined) delete process.env.GATEWAY_MAX_TOOLS; else process.env.GATEWAY_MAX_TOOLS = prevTools;
    if (prevBytes === undefined) delete process.env.GATEWAY_MAX_TOOL_DECLARATION_BYTES; else process.env.GATEWAY_MAX_TOOL_DECLARATION_BYTES = prevBytes;
  }

  // 5) Explicit toolLimits unlock 512 tools / >512 KiB across Chat, Responses (incl. namespaces), and prefix-cache continuation plan.
  const tools512 = Array.from({ length: 512 }, (_, i) => ({
    type: 'function',
    function: { name: `mcp_tool_${i}`, description: 'd'.repeat(1200), parameters: { type: 'object', properties: { arg: { type: 'string' } } } },
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(tools512), 'utf8') > 512 * 1024);
  const chatNorm = normalizeChatRequest(
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'run tool' }], tools: tools512 },
    { toolLimits: raised },
  );
  assert.equal(chatNorm.tools.length, 512);
  const plan = buildContinuationPlan(chatNorm);
  assert.equal(plan.eligible, true);
  assert.equal(plan.canSeed, true);

  // 513th tool or per-tool 256 KiB ceiling still fails closed even with raised aggregate limits.
  rejectsCode(
    () => compilePromptTools([...tools512, tool('extra_513', {})], raised),
    'TOOL_SIZE_LIMIT',
    'tools.count',
  );
  rejectsCode(
    () => compilePromptTools([tool('huge_single', { type: 'string', description: 'x'.repeat(270000) })], raised),
    'TOOL_SIZE_LIMIT',
    'tools.bytes',
  );

  // Responses flat & namespaced tools honor explicit toolLimits.
  const respTools320 = Array.from({ length: 320 }, (_, i) => ({
    type: 'function',
    name: `resp_tool_${i}`,
    parameters: { type: 'object', properties: { v: { type: 'string' } } },
  }));
  const respNorm = normalizeResponsesRequest(
    { model: 'gemini-neon', input: 'hi', tools: respTools320 },
    { toolLimits: raised, includePrompts: false },
  );
  assert.equal(respNorm.body.tools.length, 320);

  // 6) End-to-end Gateway HTTP /v1/chat/completions & /v1/responses with raised toolLimits vs default Gateway.
  const fDefault = await fixture({ accountCount: 1 });
  t.after(fDefault.close);
  const tools300 = Array.from({ length: 300 }, (_, i) => tool(`gw_t${i}`, { type: 'object', properties: { x: { type: 'string' } } }));
  const defRes = await fDefault.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }], tools: tools300 },
  });
  assert.equal(defRes.status, 400);
  const defJson = await defRes.json();
  assert.equal(defJson.error.code, 'TOOL_SIZE_LIMIT');
  assert.equal(defJson.error.param, 'tools.count');

  const fRaised = await fixture({ accountCount: 1, toolLimits: raised });
  t.after(fRaised.close);
  const raisedChat = await fRaised.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }], tools: tools300 },
  });
  assert.equal(raisedChat.status, 200);
  const raisedResp = await fRaised.api('/v1/responses', {
    method: 'POST',
    body: { model: 'gemini-neon', input: 'hi', tools: respTools320 },
  });
  assert.equal(raisedResp.status, 200);

  // 7) gateway-server.mjs fails fast on invalid GATEWAY_MAX_TOOLS / GATEWAY_MAX_TOOL_DECLARATION_BYTES before touching state.
  const badToolsStart = spawnSync(process.execPath, ['src/gateway-server.mjs'], {
    env: { ...process.env, GATEWAY_MAX_TOOLS: '513' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(badToolsStart.status, 0);
  assert.match(badToolsStart.stderr + badToolsStart.stdout, /INVALID_MAX_TOOLS/);

  const badBytesStart = spawnSync(process.execPath, ['src/gateway-server.mjs'], {
    env: { ...process.env, GATEWAY_MAX_TOOL_DECLARATION_BYTES: '999' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(badBytesStart.status, 0);
  assert.match(badBytesStart.stderr + badBytesStart.stdout, /INVALID_MAX_TOOL_DECLARATION_BYTES/);
});
