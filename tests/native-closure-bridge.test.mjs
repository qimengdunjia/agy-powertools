import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { bridgeNativeClosure } from '../lib/native-closure-bridge.mjs';
import { connectCdp, nativeSource, startNativeIntegration } from '../lib/native-host.mjs';

const bindingsSource = readFileSync(new URL('../lib/native-bindings.js', import.meta.url), 'utf8');
const clientSource = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

function buildMockIifeBundle() {
  return `(function(){'use strict';
    const fwd = Symbol.for('react.forward_ref');
    const memo = Symbol.for('react.memo');
    function HC({defaultOpen:a,matchTriggerWidth:b,disableMobileSheet:c}){return{a,b,c};}
    function IC({startDragTracking:a,asChild:b}){return 'popover-trigger-element';}
    function JC({arrowNavigable:a,matchTriggerWidth:b,collisionAvoidance:c}){return{a,b,c};}
    function KC({asChild:a,isMobile:b,setIsOpen:c}){return{a,b,c};}
    var GC = { $$typeof: fwd, render: function({tooltipPlace:a,secondaryAction:b}){return 'main-row-trigger';} };
    var Uy = { $$typeof: fwd, render: function({paddingClassName:a,computedAriaLabel:b,asChild:c}){return{a,b,c};} };
    function XP({onCheckedChange:a}){return {'aria-describedby':1,role:"switch"};}
    var UP = ({label:a,rightElement:b,extraContent:c,descriptionId:d}) => ({a,b,c,d});
    var TP = ({children:a}) => ({className:"agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border",children:a});
    function VP({headerRight:a,defaultCollapsed:b,forceExpanded:c}){return{a,b,c};}
    var dq = ({name:a}) => 'google-symbols Icon ' + a;
    var k0 = ({trigger:a,triggerVisible:b,onCollapseComplete:c,defaultExpanded:d}) => ({a,b,c,d});
    var Sy = { $$typeof: memo, displayName: 'CompactTooltipBaseUi', type: function(){return null;} };
    function kT({ownsHighlight:a,onHighlightExit:b,onSearchQueryChange:c}){return{a,b,c};}
    function lT({asChild:a,openOnHover:b,closeDelay:c}){return "data-no-drag";}
    function mT({collisionBoundary:a,pad:b,alignOffset:c,keepMounted:d}){return{a,b,c,d};}
    function nT({highlighted:a,selected:b,action:c,description:d,managedHighlight:e}){return{a,b,c,d,e};}
    function HU(x){return x?.sourceTrajectoryStepInfo?.stepIndex;}
    var M = { CascadeConfigSchema: { typeName: 'CascadeConfig' }, CheckpointConfigSchema: { typeName: 'CheckpointConfig' } };
    var ag = { ConversationAnnotationsSchema: { typeName: 'ConversationAnnotations' } };
    function open(schema, value) { return structuredClone(value); }
    function hid(a){
      var lookupCustomModelInfo=a.lookupCustomModelInfo;
      var customModelInfoOverride=a.customModelInfoOverride;
      var checkpointConfig=void 0;
      var cloned=open(M.CascadeConfigSchema, a.config||{});
      return { tag: 'orig-resolve', cloned, checkpointConfig, hasLookup: Boolean(lookupCustomModelInfo||customModelInfoOverride) };
    }
    function xsd(a){
      var {getStepRendererConfig:g,hasBeenCollapsed:h,leadingSteps:l}=a||{};
      return { tag: 'orig-segment', leadingSteps: l||[], body: { type: 'collapsible', isActive: false, content: { groups: [] } } };
    }
    function VId(id,{onRenameClick:a,onRestoreClick:b,onCreateGroup:c}={}){
      return [{ id: 'native-item', convId: id }];
    }
    function m5c(a){
      var x = a?.onlyShowFirstFewConvos;
      return [{ type: 'show-more', id: 'show-more-1', label: 'See all (3)' }];
    }
    function Wb(schema, init){ var o=Object.create(null); o.$typeName=schema?.typeName||''; if(schema?.members){ for(var f of schema.members){ if(f.oneof) o[f.oneof]={}; } } return Object.assign(o, init||{}); }
    function IJ(ed, state){ return ed && state ? (ed._dirtyElements, ed._dirtyLeaves, ed._parsed=!0, JSON.parse(state)) : null; }
    function LN(items){ return JSON.stringify({ version:1, contextScope: items, singleParagraph: true, type:"root", chunk: { case: 'text' } }); }
    var O3 = { $$typeof: memo, type: function({plannerResponse:a,disableBrowserPreview:b,latexFeature:c}){return{a,b,c};} };

    // Keep all closure vars captured by inner functions just like real Closure Compiler output
    function keepRefs(){
      return [HC,IC,JC,KC,GC,Uy,XP,UP,TP,VP,dq,k0,Sy,kT,lT,mT,nT,HU,M,ag,open,hid,xsd,VId,m5c,Wb,IJ,LN,O3];
    }
    globalThis.__invokeInternal = {
      resolve: args => hid(args),
      segment: args => xsd(args),
      menu: (id, opts) => VId(id, opts),
      sidebarItems: args => m5c(args),
      keepRefs
    };
    globalThis.React = { createElement: () => null };
    globalThis.ReactDOM = { createRoot: () => ({ render() {}, unmount() {} }) };
    globalThis.open = function windowOpenStub() { return 'window-open'; };
    globalThis.createFileRoute = function Lwa(path){ return opts => ({ path, opts, M }); };
  }).call(this);`;
}

async function spawnInspectorTarget(code) {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', `${code}\nsetInterval(()=>{}, 1000);`], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Inspector did not start: ${stderr}`)), 8000);
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
      const match = stderr.match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Inspector child exited early (${code}): ${stderr}`));
    });
  });
  const client = await connectCdp(wsUrl);
  return {
    client,
    async evalVal(expression) {
      const res = await client.send('Runtime.evaluate', { expression, returnByValue: true });
      if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      return res?.result?.value;
    },
    close() {
      try { client.socket.close(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }
  };
}

test('bridgeNativeClosure resolves strict-mode IIFE bundle symbols and installs live trampolines for all 4 hooks', async () => {
  const target = await spawnInspectorTarget(buildMockIifeBundle());
  try {
    // 1. Before bridging, native-bindings fails with Antigravity compatibility error just like 2.39.0
    await target.evalVal(`${bindingsSource}; true`);
    const beforeErr = await target.evalVal(`(() => { try { globalThis.__agyResolveNativeBindings([]); return ''; } catch (e) { return e.message; } })()`);
    assert.match(beforeErr, /^Antigravity compatibility:/);
    assert.match(beforeErr, /HC \(missing\)/);
    assert.match(beforeErr, /protobuf schemas/);

    // 2. Run closure bridge over real V8 CDP
    const result = await bridgeNativeClosure(target.client, { bindingsSource, declaredNames: [] });
    assert.equal(result.bridged, true);
    assert.equal(result.reason, 'bridged');
    assert.equal(result.resolveOk, true);
    assert.deepEqual(new Set(result.hooksInstalled), new Set(['hid', 'xsd', 'VId', 'm5c']));

    // 3. Resolver now succeeds and picks closure `open` over `globalThis.open` for protobuf clone
    const resolvedInfo = await target.evalVal(`(() => {
      const r = globalThis.__agyResolveNativeBindings([]);
      return {
        names: r.names,
        cloneResult: r.bindings.tc(r.bindings.I.CascadeConfigSchema, { k: 1 }),
        windowOpenStillIntact: globalThis.open()
      };
    })()`);
    assert.equal(resolvedInfo.names.resolve, 'hid');
    assert.equal(resolvedInfo.names.segment, 'xsd');
    assert.equal(resolvedInfo.names.menu, 'VId');
    assert.equal(resolvedInfo.names.sidebarItems, 'm5c');
    assert.equal(resolvedInfo.names.tc, 'open');
    assert.deepEqual(resolvedInfo.cloneResult, { k: 1 });
    assert.equal(resolvedInfo.windowOpenStillIntact, 'window-open');

    // 4. Mutating globalThis.__agyNativeHooks intercepts calls made INSIDE the IIFE closure!
    const hookTest = await target.evalVal(`(() => {
      const before = {
        resolve: globalThis.__invokeInternal.resolve({ config: { a: 1 } }).tag,
        segment: globalThis.__invokeInternal.segment({}).tag,
        menu: globalThis.__invokeInternal.menu('c1', {}).length,
        sidebar: globalThis.__invokeInternal.sidebarItems({}).length
      };
      const origResolve = globalThis.__agyNativeHooks.hid;
      const origSegment = globalThis.__agyNativeHooks.xsd;
      const origMenu = globalThis.__agyNativeHooks.VId;
      const origSidebar = globalThis.__agyNativeHooks.m5c;
      globalThis.__agyNativeHooks.hid = args => ({ ...origResolve(args), tag: 'hooked-resolve' });
      globalThis.__agyNativeHooks.xsd = args => ({ ...origSegment(args), tag: 'hooked-segment' });
      globalThis.__agyNativeHooks.VId = (id, opts) => [...origMenu(id, opts), { id: 'agy-fork' }];
      globalThis.__agyNativeHooks.m5c = args => [...origSidebar(args), { type: 'row' }];
      const hooked = {
        resolve: globalThis.__invokeInternal.resolve({ config: { a: 1 } }).tag,
        segment: globalThis.__invokeInternal.segment({}).tag,
        menu: globalThis.__invokeInternal.menu('c1', {}).length,
        sidebar: globalThis.__invokeInternal.sidebarItems({}).length
      };
      // Restore originals
      globalThis.__agyNativeHooks.hid = origResolve;
      globalThis.__agyNativeHooks.xsd = origSegment;
      globalThis.__agyNativeHooks.VId = origMenu;
      globalThis.__agyNativeHooks.m5c = origSidebar;
      const restored = {
        resolve: globalThis.__invokeInternal.resolve({ config: { a: 1 } }).tag,
        segment: globalThis.__invokeInternal.segment({}).tag,
        menu: globalThis.__invokeInternal.menu('c1', {}).length,
        sidebar: globalThis.__invokeInternal.sidebarItems({}).length
      };
      return { before, hooked, restored };
    })()`);
    assert.deepEqual(hookTest.before, { resolve: 'orig-resolve', segment: 'orig-segment', menu: 1, sidebar: 1 });
    assert.deepEqual(hookTest.hooked, { resolve: 'hooked-resolve', segment: 'hooked-segment', menu: 2, sidebar: 2 });
    assert.deepEqual(hookTest.restored, { resolve: 'orig-resolve', segment: 'orig-segment', menu: 1, sidebar: 1 });

    // 5. Re-running bridgeNativeClosure is idempotent and does not reinstall trampolines
    const second = await bridgeNativeClosure(target.client, { bindingsSource, declaredNames: [] });
    assert.equal(second.bridged, true);
    assert.equal(second.reason, 'already-bridged');
    assert.deepEqual(second.hooksInstalled, []);

    // 6. Forced rescan (e.g. after sidecar restart) still preserves original functions for signature matching
    await target.evalVal(`delete globalThis.__agyClosureBridgeReady; true`);
    const rescan = await bridgeNativeClosure(target.client, { bindingsSource, declaredNames: [] });
    assert.equal(rescan.bridged, true);
    assert.equal(rescan.resolveOk, true);
    assert.deepEqual(rescan.hooksInstalled, []);
    const afterRescan = await target.evalVal(`globalThis.__agyResolveNativeBindings([]).names`);
    assert.equal(afterRescan.resolve, 'hid');
    assert.equal(afterRescan.menu, 'VId');
  } finally {
    target.close();
  }
});

test('bridgeNativeClosure is a clean no-op on legacy global-scope (non-IIFE) bundles', async () => {
  const target = await spawnInspectorTarget(`
    globalThis.createFileRoute = function Lwa(path) { return opts => ({ path, opts }); };
  `);
  try {
    const result = await bridgeNativeClosure(target.client, { bindingsSource, declaredNames: [] });
    assert.equal(result.bridged, false);
    assert.equal(result.reason, 'global-scope');
    assert.equal(await target.evalVal('typeof globalThis.__agyNativeHooks'), 'undefined');
  } finally {
    target.close();
  }
});

test('native-client uses __agyNativeHooks slot when present without polluting globalThis', () => {
  const origResolve = () => ({ plannerConfig: {}, checkpointConfig: {} });
  const origSegment = ({ groups = [], leadingSteps = [], running = false }) => ({
    leadingSteps,
    body: { type: 'collapsible', isActive: running, content: { groups } }
  });
  const origSidebar = ({ groups = [] }) => groups.flatMap(g => g.items.map((it, idx) => ({ type: 'row', id: `${g.id}-${idx}`, groupId: g.id, isIndented: true })));
  const hooks = { hid: origResolve, xsd: origSegment, m5c: origSidebar };
  const element = { __reactFiber$test: null };
  const ctx = vm.createContext({
    document: { querySelector: () => element },
    __agyNativeBindings: { names: { resolve: 'hid', segment: 'xsd', menu: 'VId', sidebarItems: 'm5c' } },
    __agyNativeHooks: hooks,
    I: { CascadeConfigSchema: {}, CheckpointConfigSchema: {} },
    tc: (_, value) => structuredClone(value),
    Wb: (_, value) => value
  });
  vm.runInContext(clientSource, ctx);

  ctx.__agyNativeAdapter.setContextLimit(256000);
  ctx.__agyNativeAdapter.setStageUpdates(true);
  ctx.__agyNativeAdapter.setSidebarProjectLimit(1);

  assert.notEqual(hooks.hid, origResolve);
  assert.notEqual(hooks.xsd, origSegment);
  assert.notEqual(hooks.m5c, origSidebar);
  assert.equal(ctx.hid, undefined);
  assert.equal(ctx.xsd, undefined);
  assert.equal(ctx.m5c, undefined);
  assert.equal(hooks.hid({}).checkpointConfig.maxTokenLimit, 256000);

  ctx.__agyNativeAdapter.dispose();
  assert.equal(hooks.hid, origResolve);
  assert.equal(hooks.xsd, origSegment);
  assert.equal(hooks.m5c, origSidebar);
});

test('native-client retrieveUserQuotaSummary supports Antigravity 2.39.0 core.cloudCodeService(boolean) and legacy service({ forceRefresh })', async () => {
  // 1. Antigravity 2.39.0: conversation service has no retrieveUserQuotaSummary; core.cloudCodeService takes boolean
  const ccsCalls = [];
  const fiber239 = {
    tag: 10,
    memoizedProps: { value: { forkConversation() {} } },
    return: {
      tag: 10,
      memoizedProps: {
        value: {
          core: {
            cloudCodeService: {
              async retrieveUserQuotaSummary(force) {
                ccsCalls.push(force);
                return { response: { groups: [{ displayName: 'Gemini Models', buckets: [] }] } };
              }
            }
          }
        }
      },
      return: null
    }
  };
  const ctx239 = vm.createContext({
    document: { querySelector: () => ({ __reactFiber$239: fiber239 }) },
    I: {}, tc: (_, v) => v, Wb: (_, v) => v
  });
  vm.runInContext(clientSource, ctx239);
  const res239a = await ctx239.__agyNativeAdapter.retrieveUserQuotaSummary(false);
  const res239b = await ctx239.__agyNativeAdapter.retrieveUserQuotaSummary(true);
  assert.deepEqual(ccsCalls, [false, true]);
  assert.equal(res239a.response.groups[0].displayName, 'Gemini Models');
  assert.equal(res239b.response.groups[0].displayName, 'Gemini Models');

  // 2. Antigravity <= 2.38.x: conversation service provides retrieveUserQuotaSummary({ forceRefresh })
  const legacyCalls = [];
  const fiber238 = {
    tag: 10,
    memoizedProps: {
      value: {
        forkConversation() {},
        async retrieveUserQuotaSummary(req) {
          legacyCalls.push(req);
          return { response: { groups: [{ displayName: 'Legacy', buckets: [] }] } };
        }
      }
    },
    return: null
  };
  const ctx238 = vm.createContext({
    document: { querySelector: () => ({ __reactFiber$238: fiber238 }) },
    I: {}, tc: (_, v) => v, Wb: (_, v) => v
  });
  vm.runInContext(clientSource, ctx238);
  await ctx238.__agyNativeAdapter.retrieveUserQuotaSummary(false);
  await ctx238.__agyNativeAdapter.retrieveUserQuotaSummary(true);
  assert.deepEqual(JSON.parse(JSON.stringify(legacyCalls)), [{}, { forceRefresh: true }]);
});

test('startNativeIntegration handles native.bridgeClosure binding call and resumes boot on reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-closure-host-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const origFetch = globalThis.fetch;
  let stop;
  try {
    const target = {
      id: 'hub-1',
      type: 'page',
      title: 'Conversation - Antigravity',
      url: 'https://127.0.0.1:5000/c/conv-1',
      webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/1'
    };
    globalThis.fetch = async () => ({ json: async () => [target] });
    const bridgeCalls = [];
    const evalExprs = [];
    let receiveEvent = null;

    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      parseSessionData: () => ({}),
      onStatus: () => {},
      discover: async () => ['sampleName'],
      bridgeClosure: async (_client, opts) => {
        bridgeCalls.push(opts);
        return { bridged: true, reason: 'bridged', hooksInstalled: ['hid'] };
      },
      connect: async () => ({
        onEvent(fn) { receiveEvent = fn; },
        offEvent() {},
        socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
          if (method === 'Runtime.enable') {
            receiveEvent?.({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin: 'https://127.0.0.1:5000', auxData: { frameId: 'f1', isDefault: true } } } });
            return {};
          }
          if (method === 'Runtime.evaluate') {
            evalExprs.push(params.expression);
            if (params.expression.includes('const isHub=')) {
              return { result: { value: { isHub: true, ua: 'Antigravity/2.39.0' } } };
            }
            return { result: { value: false } };
          }
          return {};
        }
      })
    });
    await stop.ready;
    assert.equal(bridgeCalls.length, 1);

    // Simulate reload boot() invoking native.bridgeClosure over Runtime.bindingCalled
    await receiveEvent({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({ id: -1, method: 'native.bridgeClosure' })
      }
    });
    assert.equal(bridgeCalls.length, 2);
    assert.equal(bridgeCalls[1].contextId, 7);
    assert.ok(evalExprs.some(expr => expr.includes('globalThis.__agyOnClosureBridgeDone?.()')));
  } finally {
    await stop?.();
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
