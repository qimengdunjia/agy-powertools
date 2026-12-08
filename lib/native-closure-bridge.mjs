const OBJECT_GROUP = 'agy-closure-bridge';
const CHUNK_SIZE = 1000;
const PROBE_FLAG = '__agyBridgeProbeActive';
const PROBE_ARG = '__agy_bridge_probe__';

const inflightByClient = new WeakMap();

function evalParams(expression, { contextId, returnByValue = false, objectGroup } = {}) {
  const params = { expression };
  if (Number.isInteger(contextId)) params.contextId = contextId;
  if (returnByValue) params.returnByValue = true;
  if (objectGroup) params.objectGroup = objectGroup;
  return params;
}

function isClosureScopeEntry(entry) {
  const value = entry?.value;
  if (!value?.objectId) return false;
  const desc = String(value.description || '');
  return desc === 'Closure' || desc.startsWith('Closure (');
}

function isBridgeCandidate(prop) {
  const v = prop?.value;
  if (!prop?.name || !v?.objectId) return false;
  if (v.type === 'function') return true;
  return v.type === 'object' && !v.subtype && v.className === 'Object';
}

async function resolveHookNamesInPage(client, { bindingsSource, declaredNames = [], contextId }) {
  if (typeof bindingsSource === 'string' && bindingsSource.trim()) {
    await client.send('Runtime.evaluate', evalParams(bindingsSource, { contextId }));
  }
  const res = await client.send('Runtime.evaluate', evalParams(
    `(() => {
      if (typeof globalThis.__agyResolveNativeBindings !== 'function') return { ok: false, error: 'missing resolver' };
      try {
        const resolved = globalThis.__agyResolveNativeBindings(${JSON.stringify(declaredNames)});
        const rawNames = resolved?.bindings?.names || {};
        const hookNames = [...new Set(Object.values(rawNames).filter(n => typeof n === 'string' && n))];
        const originals = globalThis.__agyNativeHookOriginals || {};
        const pending = hookNames.filter(n => typeof originals[n] !== 'function');
        return { ok: true, hookNames, pending };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    })()`,
    { contextId, returnByValue: true }
  ));
  return res?.result?.value || { ok: false, error: 'resolver evaluation failed' };
}

async function installClosureTrampolines(client, {
  routeLocation,
  hookEntries,
  contextId,
  timeoutMs
}) {
  if (!hookEntries.length) return [];
  if (!routeLocation || routeLocation.scriptId == null || !Number.isInteger(routeLocation.lineNumber)) {
    return [];
  }

  const trampolines = [];
  for (const entry of hookEntries) {
    const res = await client.send('Runtime.callFunctionOn', {
      objectId: entry.objectId,
      objectGroup: OBJECT_GROUP,
      arguments: [{ value: entry.name }],
      functionDeclaration: `function(varName) {
        const orig = this;
        const trampoline = function(...args) {
          const target = globalThis.__agyNativeHooks?.[varName];
          return (typeof target === 'function' ? target : orig).apply(this, args);
        };
        try { Object.defineProperty(trampoline, '__agyTrampolineFor', { value: varName }); } catch {}
        return trampoline;
      }`
    });
    if (res?.result?.objectId) {
      trampolines.push({ name: entry.name, origObjectId: entry.objectId, objectId: res.result.objectId });
    }
  }
  if (!trampolines.length) return [];

  let debuggerEnabled = false;
  let breakpointId = null;
  let listener = null;
  const installed = [];

  try {
    await client.send('Debugger.enable');
    debuggerEnabled = true;

    const bp = await client.send('Debugger.setBreakpoint', {
      location: {
        scriptId: String(routeLocation.scriptId),
        lineNumber: routeLocation.lineNumber,
        columnNumber: Number.isInteger(routeLocation.columnNumber) ? routeLocation.columnNumber : 0
      },
      condition: `globalThis.${PROBE_FLAG} === true`
    });
    breakpointId = bp?.breakpointId || null;
    if (!breakpointId) return [];

    let settled = false;
    let pausedHit = false;
    let resolvePaused;
    const pausedDone = new Promise(resolve => { resolvePaused = resolve; });
    const finish = () => {
      if (settled) return;
      settled = true;
      resolvePaused();
    };

    const timer = setTimeout(finish, Math.max(1000, timeoutMs));

    listener = async message => {
      if (settled || message?.method !== 'Debugger.paused') return;
      const hitIds = message?.params?.hitBreakpoints;
      if (Array.isArray(hitIds) && hitIds.length > 0 && !hitIds.includes(breakpointId)) return;
      pausedHit = true;
      try {
        const frame = message?.params?.callFrames?.[0];
        if (frame?.callFrameId && Array.isArray(frame.scopeChain)) {
          const closureIndices = [];
          for (let i = 0; i < frame.scopeChain.length; i++) {
            if (frame.scopeChain[i]?.type === 'closure') closureIndices.push(i);
          }
          for (const item of trampolines) {
            for (const scopeNumber of closureIndices) {
              try {
                await client.send('Debugger.setVariableValue', {
                  scopeNumber,
                  variableName: item.name,
                  newValue: { objectId: item.objectId },
                  callFrameId: frame.callFrameId
                });
                installed.push(item.name);
                break;
              } catch {
                // Variable may live in another enclosing closure scope; try next.
              }
            }
          }
        }
      } finally {
        try {
          if (breakpointId) {
            const id = breakpointId;
            breakpointId = null;
            await client.send('Debugger.removeBreakpoint', { breakpointId: id });
          }
        } catch {}
        try { await client.send('Debugger.resume'); } catch {}
        clearTimeout(timer);
        finish();
      }
    };

    client.onEvent?.(listener);

    const probeExpr = `(globalThis.${PROBE_FLAG} = true, (() => { try { return globalThis.createFileRoute(${JSON.stringify(PROBE_ARG)}); } finally { delete globalThis.${PROBE_FLAG}; } })())`;
    const evalPromise = client.send('Runtime.evaluate', evalParams(probeExpr, { contextId }))
      .catch(() => null)
      .finally(() => {
        if (!pausedHit) {
          clearTimeout(timer);
          finish();
        }
      });

    await Promise.all([pausedDone, evalPromise]);
  } finally {
    if (listener && typeof client.offEvent === 'function') {
      try { client.offEvent(listener); } catch {}
    }
    if (breakpointId) {
      await client.send('Debugger.removeBreakpoint', { breakpointId }).catch(() => {});
    }
    await client.send('Runtime.evaluate', evalParams(`delete globalThis.${PROBE_FLAG};`, { contextId })).catch(() => {});
    if (debuggerEnabled) {
      await client.send('Debugger.disable').catch(() => {});
    }
  }

  if (installed.length) {
    const installedSet = new Set(installed);
    for (const item of trampolines) {
      if (!installedSet.has(item.name)) continue;
      await client.send('Runtime.callFunctionOn', {
        objectId: item.origObjectId,
        arguments: [{ value: item.name }],
        functionDeclaration: `function(varName) {
          const orig = this;
          const hooks = globalThis.__agyNativeHooks || (globalThis.__agyNativeHooks = Object.create(null));
          const originals = globalThis.__agyNativeHookOriginals || (globalThis.__agyNativeHookOriginals = Object.create(null));
          if (typeof originals[varName] !== 'function') originals[varName] = orig;
          if (typeof hooks[varName] !== 'function') hooks[varName] = originals[varName];
        }`
      }).catch(() => {});
    }
  }

  return installed;
}

async function runClosureBridge(client, {
  bindingsSource = '',
  declaredNames = [],
  contextId,
  timeoutMs = 8000
} = {}) {
  try {
    const stateRes = await client.send('Runtime.evaluate', evalParams(
      `({ hasRoute: typeof globalThis.createFileRoute === 'function', ready: globalThis.__agyClosureBridgeReady === true })`,
      { contextId, returnByValue: true }
    ));
    const state = stateRes?.result?.value;
    if (!state?.hasRoute) {
      return { bridged: false, reason: 'no-route-fn' };
    }

    if (state.ready) {
      const check = await resolveHookNamesInPage(client, { bindingsSource, declaredNames, contextId });
      if (check?.ok && Array.isArray(check.pending) && check.pending.length === 0) {
        return { bridged: true, reason: 'already-bridged', hooksInstalled: [] };
      }
    }

    const routeRes = await client.send('Runtime.evaluate', evalParams('globalThis.createFileRoute', {
      contextId,
      objectGroup: OBJECT_GROUP
    }));
    const routeObj = routeRes?.result;
    if (routeObj?.type !== 'function' || !routeObj?.objectId) {
      return { bridged: false, reason: 'no-route-fn' };
    }

    const routeProps = await client.send('Runtime.getProperties', {
      objectId: routeObj.objectId,
      ownProperties: false
    });
    const internalProps = Array.isArray(routeProps?.internalProperties) ? routeProps.internalProperties : [];
    const scopesProp = internalProps.find(p => p?.name === '[[Scopes]]');
    if (!scopesProp?.value?.objectId) {
      return { bridged: false, reason: 'no-scopes' };
    }

    const scopesRes = await client.send('Runtime.getProperties', {
      objectId: scopesProp.value.objectId,
      ownProperties: true
    });
    const closureScopes = (scopesRes?.result || []).filter(isClosureScopeEntry);
    if (!closureScopes.length) {
      return { bridged: false, reason: 'global-scope' };
    }

    const locationProp = internalProps.find(p => p?.name === '[[FunctionLocation]]');
    const routeLocation = locationProp?.value?.value || null;

    const byName = new Map();
    for (const scope of closureScopes) {
      const propsRes = await client.send('Runtime.getProperties', {
        objectId: scope.value.objectId,
        ownProperties: true
      });
      for (const prop of (propsRes?.result || [])) {
        if (!isBridgeCandidate(prop)) continue;
        if (!byName.has(prop.name)) {
          byName.set(prop.name, { name: prop.name, objectId: prop.value.objectId, type: prop.value.type });
        }
      }
    }

    const candidates = [...byName.values()];
    if (!candidates.length) {
      return { bridged: false, reason: 'empty-closure' };
    }

    const globalRes = await client.send('Runtime.evaluate', evalParams('globalThis', {
      contextId,
      objectGroup: OBJECT_GROUP
    }));
    const globalId = globalRes?.result?.objectId;
    if (!globalId) {
      return { bridged: false, reason: 'no-global' };
    }

    await client.send('Runtime.evaluate', evalParams(
      `globalThis.__agyClosureBindings = Object.create(null);`,
      { contextId }
    ));

    for (let i = 0; i < candidates.length; i += CHUNK_SIZE) {
      const chunk = candidates.slice(i, i + CHUNK_SIZE);
      const names = chunk.map(c => c.name);
      await client.send('Runtime.callFunctionOn', {
        objectId: globalId,
        arguments: [{ value: names }, ...chunk.map(c => ({ objectId: c.objectId }))],
        functionDeclaration: `function(names, ...vals) {
          const map = globalThis.__agyClosureBindings || (globalThis.__agyClosureBindings = Object.create(null));
          const originals = globalThis.__agyNativeHookOriginals;
          for (let i = 0; i < names.length; i++) {
            const name = names[i];
            const orig = originals && typeof originals[name] === 'function' ? originals[name] : null;
            map[name] = orig || vals[i];
          }
        }`
      });
    }

    const resolved = await resolveHookNamesInPage(client, { bindingsSource, declaredNames, contextId });
    const pendingNames = resolved?.ok && Array.isArray(resolved.pending) ? resolved.pending : [];
    const hookEntries = pendingNames
      .map(name => byName.get(name))
      .filter(entry => entry && entry.type === 'function');

    const hooksInstalled = await installClosureTrampolines(client, {
      routeLocation,
      hookEntries,
      contextId,
      timeoutMs
    });

    await client.send('Runtime.evaluate', evalParams(
      `globalThis.__agyClosureBridgeReady = true;`,
      { contextId }
    ));

    return {
      bridged: true,
      reason: 'bridged',
      count: candidates.length,
      hooksInstalled,
      resolveOk: Boolean(resolved?.ok)
    };
  } finally {
    await client.send('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch(() => {});
  }
}

export function bridgeNativeClosure(client, options = {}) {
  if (!client || typeof client.send !== 'function') {
    return Promise.resolve({ bridged: false, reason: 'no-client' });
  }
  const existing = inflightByClient.get(client);
  if (existing) return existing;
  const work = runClosureBridge(client, options)
    .finally(() => {
      if (inflightByClient.get(client) === work) inflightByClient.delete(client);
    });
  inflightByClient.set(client, work);
  return work;
}
