// 验证 beta 分支只读侧边栏自动生成 commit 请求记录、抓包落盘与统计整合。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  createEphemeralRequestStore,
  EPHEMERAL_RETENTION_MS,
  normalizeEphemeralRequest,
  readEphemeralRequests
} from '../lib/ephemeral-requests.mjs';
import { invalidateUsageDashboardCache, usageDashboard } from '../lib/analytics.mjs';
import { annotateCacheAnomalies, dateRange, summarizeRequests } from '../lib/dashboard.mjs';
import { preparePeerRequests, sanitizePeerRequest } from '../lib/usage-sync.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';

const nativeClientSource = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

test('ephemeral commit store normalizes enum models, upgrades rpc stubs, deduplicates, and preserves trajectory retries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ephemeral-'));
  try {
    const store = createEphemeralRequestStore(dir);
    const now = Date.now();
    const ws = 'file:///home/tz/workspace/pet_wallpaper';

    const rpcRes = store.record({
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 500,
      durationMs: 18830,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(rpcRes.recorded, true);
    assert.equal(rpcRes.event.kind, 'commit');
    assert.equal(rpcRes.event.role, 'commit');
    assert.equal(rpcRes.event.projectName, 'pet_wallpaper');
    assert.equal(rpcRes.event.projectPath, '/home/tz/workspace/pet_wallpaper');
    assert.equal(rpcRes.event.captureSource, 'rpc');

    const trajRes = store.record({
      requestId: 'req-commit-001',
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 1000,
      modelEnum: 1132,
      inputTokens: 2400,
      cacheReadTokens: 600,
      outputTokens: 120,
      thinkingTokens: 30,
      responseTokens: 90,
      ttftMs: 420,
      streamingMs: 1200,
      workspaceUri: ws,
      accountEmail: 'USER@Example.com'
    }, { now });
    assert.equal(trajRes.recorded, true);
    assert.equal(trajRes.upgraded, true);
    assert.equal(trajRes.event.id, 'req-commit-001');
    assert.equal(trajRes.event.model, 'Gemini 3.5 Flash (High)');
    assert.equal(trajRes.event.cacheHitPercent, 20);
    assert.equal(trajRes.event.captureSource, 'trajectory');
    assert.equal(trajRes.event.accountEmail, 'user@example.com');
    assert.equal(trajRes.event.status, 'success');
    assert.equal(store.list({ now }).length, 1);

    const dupStub = store.record({
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'rpc',
      timestampMs: now - 200,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(dupStub.deduplicated, true);
    assert.equal(store.list({ now }).length, 1);

    const secondGen = store.record({
      requestId: 'req-commit-002',
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 100,
      model: 'Gemini 3.5 Flash (High)',
      inputTokens: 1000,
      outputTokens: 80
    }, { now });
    assert.equal(secondGen.recorded, true);
    assert.equal(secondGen.upgraded, false);

    const reloaded = readEphemeralRequests(dir, { now });
    assert.equal(reloaded.length, 2);
    assert.equal(normalizeEphemeralRequest({ kind: 'unknown', timestampMs: now }, { now }), null);
    assert.equal(normalizeEphemeralRequest({ kind: 'commit', timestampMs: now + 999999999 }, { now }), null);
    const expired = store.record({
      kind: 'commit',
      timestampMs: now - EPHEMERAL_RETENTION_MS - 1000
    }, { now });
    assert.equal(expired.recorded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-client observes auto-commit cascades read-only without mutating payloads, emits events and debug captures, and restores on dispose', async () => {
  const captured = [];
  const debugs = [];
  const starts = [];
  const sends = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 1800;

  const parentUserInfo = '<user_information>\nActive Workspaces:\n- /home/tz/repo\nConversation ID: parent-1\n</user_information>';
  const childUserInfo = '<user_information>\nThe user does not have any active workspace.\nConversation ID: commit-ro-1\n</user_information>';

  const lsClient = {
    async startCascade(req) {
      starts.push(req);
      return { cascadeId: req.cascadeId };
    },
    async sendUserCascadeMessage(payload) {
      sends.push(payload);
      return { ok: true };
    },
    async getCascadeTrajectory() {
      return {
        trajectory: {
          metadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/tz/repo' }] },
          steps: [
            { metadata: { createdAt: { seconds: BigInt(oldSec), nanos: 0 } }, step: { case: 'userInput', value: { items: [{ text: 'old parent msg' }] } } },
            { metadata: { createdAt: { seconds: BigInt(oldSec + 3), nanos: 0 } }, step: { case: 'errorMessage', value: { error: { message: 'old timeout error' } } } },
            { metadata: { createdAt: { seconds: BigInt(nowSec), nanos: 0 } }, step: { case: 'userInput', value: { items: [{ text: 'Generate a commit message' }] } } },
            { metadata: { createdAt: { seconds: BigInt(nowSec + 1), nanos: 0 } }, step: { case: 'plannerResponse', value: { response: '修复: 提交说明' } } }
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              error: 'old timeout error',
              metadata: {
                case: 'chatModel',
                value: {
                  model: 1532,
                  systemPrompt: 'sys\n' + parentUserInfo,
                  promptSections: [{ title: 'user_information', content: parentUserInfo }],
                  usage: { inputTokens: 100n, outputTokens: 20n }
                }
              }
            },
            {
              stepIndices: [3],
              metadata: {
                case: 'chatModel',
                value: {
                  model: 1532,
                  systemPrompt: 'sys\n' + childUserInfo,
                  promptSections: [{ title: 'user_information', content: childUserInfo }],
                  usage: {
                    inputTokens: 350228n,
                    cacheReadTokens: 0n,
                    outputTokens: 465n,
                    thinkingOutputTokens: 120n,
                    responseOutputTokens: 345n
                  },
                  timeToFirstToken: { seconds: 15n, nanos: 960000000 },
                  streamingDuration: { seconds: 3n, nanos: 592000000 },
                  customMetadata: { request_id: 'req-ro-commit-1' }
                }
              }
            }
          ]
        }
      };
    },
    async cancelCascadeInvocation() { return { ok: true }; },
    async deleteCascadeTrajectory() { return { ok: true }; }
  };

  const state = {
    userStatus: {
      email: 'dev@example.com',
      cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { value: 1532 } }]
      }
    },
    trajectorySummaries: {
      summaries: {
        'parent-1': { summary: 'Parent Chat' },
        'commit-ro-1': { status: 2, trajectoryMetadata: { trajectoryType: 23 } }
      }
    }
  };
  const svc = {
    store: { getState: () => state, dispatch() {} },
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient } },
    sendUserCascadeMessage: async payload => ({ ok: true, payload })
  };
  const element = { '__reactFiber$f': { tag: 10, memoizedProps: { value: svc } } };
  const I = { CascadeConfigSchema: 'CascadeConfig', CascadePlannerConfigSchema: 'Planner', PromptSectionCustomizationConfigSchema: 'Prompts', PromptSectionSchema: 'Section' };
  const context = vm.createContext({
    document: { title: 'Antigravity', querySelector: () => element },
    location: { pathname: '/c/parent-1' },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.setStageUpdates(true);
  adapter.onCommitRequest(ev => captured.push(ev));
  adapter.onCommitDebug(cap => debugs.push(cap));

  const origStart = Object.freeze({
    cascadeId: 'commit-ro-1',
    trajectoryType: 23,
    workspaceUris: [],
    baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'parent-1' } }
  });
  const origSend = Object.freeze({
    cascadeId: 'commit-ro-1',
    blocking: false,
    items: [{ text: 'Generate a commit message' }],
    cascadeConfig: {
      plannerConfig: {
        planModel: 1532,
        toolConfig: { forceDisableToolCalling: true },
        plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'parent-1' } }
      }
    }
  });

  await lsClient.startCascade(origStart);
  await lsClient.sendUserCascadeMessage(origSend);
  // Read-only: exact original request references passed untouched
  assert.equal(starts[0], origStart);
  assert.equal(sends[0], origSend);

  await lsClient.cancelCascadeInvocation({ cascadeId: 'commit-ro-1' });
  await lsClient.deleteCascadeTrajectory({ cascadeId: 'commit-ro-1' });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'req-ro-commit-1');
  assert.equal(captured[0].model, 'Gemini 4 Neon (High)');
  assert.equal(captured[0].inputTokens, 350228);
  assert.equal(captured[0].cacheReadTokens, 0);
  assert.equal(captured[0].outputTokens, 465);
  assert.equal(captured[0].thinkingTokens, 120);
  assert.equal(captured[0].responseTokens, 345);
  assert.equal(captured[0].ttftMs, 15960);
  assert.equal(captured[0].streamingMs, 3592);
  assert.equal(captured[0].error, '');
  assert.equal(captured[0].status, 'success');

  assert.equal(debugs.length, 1);
  assert.equal(debugs[0].cascadeId, 'commit-ro-1');
  assert.equal(debugs[0].parentCascadeId, 'parent-1');
  assert.equal(debugs[0].newSteps.length, 2);
  assert.equal(debugs[0].newGeneratorMetadata.length, 1);
  assert.equal(debugs[0].parentComparison.userInformationEqual, false);
  assert.equal(debugs[0].parentComparison.systemPromptEqual, false);
  assert.equal(debugs[0].startReq.trajectoryType, 23);
  assert.equal(debugs[0].sendPayload.cascadeConfig.plannerConfig.planModel, 1532);

  // SSH windows skip capture cleanly
  context.document.title = 'Antigravity [SSH: devbox]';
  await lsClient.startCascade({ cascadeId: 'commit-ssh-1', trajectoryType: 23 });
  await lsClient.deleteCascadeTrajectory({ cascadeId: 'commit-ssh-1' });
  assert.equal(captured.length, 1);
  assert.equal(debugs.length, 1);

  const origStartFn = lsClient.startCascade;
  adapter.dispose();
  assert.notEqual(lsClient.startCascade, origStartFn);
  assert.equal(Object.hasOwn(lsClient, 'startCascade'), true);
});

test('analytics, dashboard, and usage-sync integrate commit requests with speed and cache-anomaly isolation', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-commit-analytics-'));
  try {
    const appDataDir = join(root, 'antigravity');
    const pluginDataDir = join(appDataDir, 'plugin_data', 'agy-powertools');
    mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
    const now = Date.now();
    const store = createEphemeralRequestStore(pluginDataDir);
    store.record({
      requestId: 'req-commit-dash-1',
      cascadeId: 'commit-cascade-1',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 5000,
      model: 'Gemini 3.5 Flash (High)',
      inputTokens: 5000,
      cacheReadTokens: 0,
      outputTokens: 100,
      ttftMs: 500,
      streamingMs: 2000,
      workspaceUri: 'file:///home/tz/workspace/demo'
    }, { now });

    invalidateUsageDashboardCache();
    const dash = usageDashboard(appDataDir, { force: true, includeCli: false });
    assert.equal(dash.requests.length, 1);
    assert.equal(dash.requests[0].kind, 'commit');
    assert.equal(dash.requests[0].role, 'commit');
    assert.equal(dash.requests[0].projectName, 'demo');

    const chatReq = {
      id: 'chat-1',
      conversationId: 'conv-1',
      timestampMs: now - 10000,
      model: 'Gemini 3.5 Flash (High)',
      role: 'planner',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 300,
      ttftMs: 1000,
      streamingMs: 3000,
      durationMs: 4000,
      tpsDurationMs: 3000,
      tps: 100,
      wholeTps: 75,
      tpsMode: 'stream',
      status: 'success',
      costUsd: 0.05,
      retryErrors: []
    };
    const commitReq = { ...dash.requests[0], conversationId: 'conv-1', costUsd: 0.01 };
    const summary = summarizeRequests([chatReq, commitReq], dateRange('today', now));
    assert.equal(summary.requests.length, 2);
    assert.equal(summary.tokens, 15400);
    assert.equal(Number(summary.cost.toFixed(2)), 0.06);
    assert.equal(summary.models[0].avgTps, 100);
    assert.equal(summary.models[0].avgTtftMs, 1000);
    assert.equal(summary.avgTtftMs, 1000);

    const anomalies = annotateCacheAnomalies([chatReq, commitReq]);
    assert.equal(anomalies.size, 0);

    const prepared = preparePeerRequests([commitReq], {
      deviceId: 'dev-1',
      deviceName: 'Workstation',
      fallbackEmail: 'dev@example.com',
      privacyMode: true,
      now
    });
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].kind, 'commit');
    assert.equal(prepared[0].captureSource, 'trajectory');
    const sanitized = sanitizePeerRequest(prepared[0], { deviceId: 'dev-1', deviceName: 'Workstation', now });
    assert.equal(sanitized.kind, 'commit');
    assert.equal(sanitized.captureSource, 'trajectory');
  } finally {
    invalidateUsageDashboardCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('native-host records usage.recordEphemeral and usage.recordCommitDebug and serves commit requests in dashboard', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-commit-'));
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-appdata-'));
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998');
  writeFileSync(join(dataDir, 'account-timeline.json'), JSON.stringify([{ email: 'previous@example.com', sinceMs: 0 }]));
  const origin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receive;
  let reqSeq = 0;
  let multiAccount = false;
  let confirmedEmail = '';
  const replies = new Map();

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    settings: { get: () => ({ enabled: true, includeCliUsage: false, multiAccount, pricingMode: 'standard', syncEnabled: false }) },
    accountsStore: {
      list: () => ({ accounts: [] }),
      canRecordQuota: (email, { multiAccountEnabled }) => !multiAccountEnabled || email === confirmedEmail
    },
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } }
          });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });

  t.after(async () => {
    await host();
    invalidateUsageDashboardCache();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appDataDir, { recursive: true, force: true });
  });

  await host.ready;

  const rpc = async (method, payload = {}) => {
    const id = ++reqSeq;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };

  const now = Date.now();
  const rec = await rpc('usage.recordEphemeral', {
    accountKey: 'dev@example.com',
    event: {
      requestId: 'req-commit-rpc-1',
      cascadeId: 'cascade-commit-1',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 30000,
      model: 'Gemini 4 Neon (High)',
      inputTokens: 350228,
      cacheReadTokens: 0,
      outputTokens: 465,
      ttftMs: 15960,
      streamingMs: 3592,
      workspaceUri: pathToFileURL('/home/tz/workspace/pet_wallpaper').href
    }
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.recorded, true);

  const dbg = await rpc('usage.recordCommitDebug', {
    capture: {
      cascadeId: 'cascade-commit-1',
      capturedAtMs: now,
      startReq: { trajectoryType: 23, workspaceUris: [] },
      sendPayload: { cascadeId: 'cascade-commit-1' }
    }
  });
  assert.equal(dbg.ok, true);
  assert.equal(dbg.saved, true);
  const debugFile = join(dataDir, 'commit-debug-capture.json');
  assert.equal(existsSync(debugFile), true);
  const savedDebug = JSON.parse(readFileSync(debugFile, 'utf8'));
  assert.equal(savedDebug.captures.length, 1);
  assert.equal(savedDebug.captures[0].cascadeId, 'cascade-commit-1');

  const dash = await rpc('dashboard', { force: true, accountKey: 'dev@example.com' });
  const commitReqs = (dash.requests || []).filter(r => r.kind === 'commit');
  assert.equal(commitReqs.length, 1);
  assert.equal(commitReqs[0].id, 'req-commit-rpc-1');
  assert.equal(commitReqs[0].inputTokens, 350228);
  assert.equal(commitReqs[0].cacheReadTokens, 0);

  multiAccount = true;
  const recordForAccount = (id, accountEmail) => rpc('usage.recordEphemeral', {
    accountKey: ' NEW@example.com ',
    event: { id, conversationId: id, kind: 'commit', captureSource: 'trajectory', timestampMs: now - 10000, inputTokens: 123, accountEmail }
  });
  assert.equal((await recordForAccount('unconfirmed-renderer', 'previous@example.com')).recorded, true);
  assert.equal((await recordForAccount('unconfirmed-timeline')).recorded, true);
  confirmedEmail = 'new@example.com';
  assert.equal((await recordForAccount('confirmed-window', 'previous@example.com')).recorded, true);

  const persisted = new Map(readEphemeralRequests(dataDir).map(row => [row.id, row]));
  assert.equal(persisted.get('unconfirmed-renderer').accountEmail, undefined);
  assert.equal(persisted.get('unconfirmed-timeline').accountEmail, undefined);
  assert.equal(persisted.get('confirmed-window').accountEmail, 'new@example.com');
  const attributed = (await rpc('dashboard')).requests.find(row => row.id === 'unconfirmed-timeline');
  assert.equal(attributed.accountEmail, 'previous@example.com');
});

function createPrefixFixFixture({
  activeId = 'parent-main',
  summaries = {},
  agentState = null,
  onMetaCall = null,
  withEditDom = false
} = {}) {
  const events = [];
  const storeListeners = new Set();
  const projects = {
    'proj-1': { workspaceFolderAbsoluteUri: 'file:///home/tz/proj' }
  };
  const state = {
    projects: { projects },
    trajectorySummaries: {
      summaries: {
        'parent-main': {
          stepCount: 2,
          lastModifiedTime: { seconds: 1000, nanos: 0 },
          trajectoryMetadata: {
            projectId: 'proj-1',
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/tz/proj' }]
          }
        },
        ...summaries
      }
    }
  };
  const store = {
    getState: () => state,
    dispatch() {},
    subscribe(fn) {
      storeListeners.add(fn);
      return () => storeListeners.delete(fn);
    }
  };
  const lsCalls = { starts: [], sends: [], forks: [], deletes: [], meta: [] };
  const lsClient = {
    async startCascade(req) {
      lsCalls.starts.push(req);
      if (req?.trajectoryType === 23) return { cascadeId: `commit-${lsCalls.starts.length}` };
      if (req?.trajectoryType === 22) return { cascadeId: `sq-${lsCalls.starts.length}` };
      return { cascadeId: `new-${lsCalls.starts.length}` };
    },
    async forkConversation(req) {
      lsCalls.forks.push(req);
      return { cascadeId: `fork-${lsCalls.forks.length}` };
    },
    async sendUserCascadeMessage(payload) {
      lsCalls.sends.push(payload);
      return { ok: true, payload };
    },
    async deleteCascadeTrajectory(req) {
      lsCalls.deletes.push(req);
      return {};
    },
    async getCascadeTrajectoryGeneratorMetadata(req) {
      lsCalls.meta.push(req);
      return onMetaCall ? onMetaCall(req) : { generatorMetadata: [] };
    }
  };
  const serviceCalls = { sends: [] };
  const sendService = {
    lsClient,
    forkConversation(req, ...args) {
      return lsClient.forkConversation(req, ...args);
    },
    async cancelCascadeInvocation() {},
    async sendUserCascadeMessage(payload) {
      serviceCalls.sends.push(payload);
      return lsClient.sendUserCascadeMessage(payload);
    }
  };
  const projectService = {
    lsClient,
    projectsStateProvider: { getState: () => [] }
  };
  let currentAgentState = agentState || {
    conversationId: activeId,
    status: 1,
    turns: [{ startStepIndex: 1 }],
    trajectorySlice: null
  };

  let editHandlers = null;
  const baseFiber = {
    tag: 10,
    type: {},
    memoizedProps: { value: { store } },
    return: {
      tag: 10,
      type: {},
      memoizedProps: { value: { core: { projectManagementService: projectService } } },
      return: {
        tag: 10,
        type: {},
        memoizedProps: { value: { cascadeContext: { state: { agentStateProvider: { getState: () => currentAgentState } } } } },
        return: { tag: 10, type: {}, memoizedProps: { value: sendService }, return: null }
      }
    }
  };
  const rootElement = { __reactFiber$root: baseFiber };
  if (withEditDom) {
    let editorState = { toJSON: () => ({ root: { text: 'draft' } }) };
    let attachments = [];
    const editor = { getEditorState: () => editorState, setEditorState: v => { editorState = v; }, focus() {} };
    const box = {
      lexicalRef: { current: editor },
      getMediaAttachments: () => attachments,
      setMediaAttachments: v => { attachments = v; },
      floatingContentRef: { current: {} }
    };
    const inputBox = { parentNode: null, nextSibling: null };
    const bottomDock = {
      isConnected: true, children: [inputBox],
      insertBefore(node, before) {
        node.parentNode?.children?.splice?.(node.parentNode.children.indexOf(node), 1);
        const idx = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(idx < 0 ? this.children.length : idx, 0, node);
        node.parentNode = this; node.nextSibling = before || null;
      }
    };
    inputBox.parentNode = bottomDock;
    inputBox.parentElement = bottomDock;
    const stepHandler = {
      resolveArtifactUrl: uri => uri,
      async revertToIndex(cid, idx, opts) { events.push(['revert', cid, idx, opts]); }
    };
    const message = {
      cascadeId: 'parent-main',
      metadata: { index: 2 },
      step: { items: [{ chunk: { case: 'text', value: 'edit me' } }], media: [], artifactComments: [] }
    };
    const msgElement = {
      isConnected: true, attrs: new Set(), children: [],
      setAttribute(k) { this.attrs.add(k); },
      removeAttribute(k) { this.attrs.delete(k); },
      prepend(node) { node.parentNode = this; this.children.unshift(node); },
      closest: () => ({ querySelector: () => inputBox }),
      __reactFiber$msg: {
        tag: 0, memoizedProps: message,
        return: {
          tag: 10, type: {}, memoizedProps: { value: { stepHandler } },
          return: {
            tag: 10, type: {}, memoizedProps: { value: { inputBoxRef: { current: box }, getLexicalEditor: () => editor } },
            return: baseFiber
          }
        }
      }
    };
    editHandlers = { msgElement, sendService };
  }

  const nativeResolve = arg => ({ plannerConfig: { ...(arg?.plannerConfig || {}) } });
  const routerEl = { __reactFiber$router: { memoizedProps: { currentConversationId: activeId }, return: null } };
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    document: {
      querySelector: sel => (sel === '[data-testid="conversation-view"]' ? routerEl : rootElement),
      createElement: tag => ({ tag, dataset: {}, className: '', textContent: '', children: [], append() {}, addEventListener() {}, remove() {} })
    },
    __agyNativeBindings: { names: { resolve: 'sjc', segment: 'Yyc', menu: 'lHc', sidebarItems: 'VWc' } },
    sjc: nativeResolve,
    HU: m => m.index,
    LN: items => ({ serialized: items }),
    IJ: (_, json) => ({ parsed: json }),
    I: {
      CascadeConfigSchema: {},
      CheckpointConfigSchema: {},
      CascadePlannerConfigSchema: {},
      PromptSectionCustomizationConfigSchema: {},
      PromptSectionSchema: {}
    },
    tc: (_, v) => structuredClone(v || {}),
    Wb: (_, v) => v
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook(rootElement);
  return {
    context,
    adapter,
    state,
    storeListeners,
    lsClient,
    sendService,
    lsCalls,
    serviceCalls,
    nativeResolve,
    events,
    editHandlers,
    setActiveId: id => {
      routerEl.__reactFiber$router.memoizedProps.currentConversationId = id;
    },
    setAgentState: next => {
      currentAgentState = next;
    },
    notifyStore: () => {
      for (const fn of storeListeners) fn();
    }
  };
}

test('native-client warms parent prompt snapshot in background and invalidates on edit', async () => {
  let metaVersion = 1;
  const fixture = createPrefixFixFixture({
    withEditDom: true,
    onMetaCall: req => {
      assert.equal(req.includeMessages, false);
      return {
        generatorMetadata: [{
          chatModel: {
            promptSections: [
              { title: 'user_information', content: `<user_information>v${metaVersion}</user_information>` },
              ...(metaVersion === 1 ? [{ title: 'powertools_stage_updates', content: 'old-stage' }] : [])
            ],
            systemPrompt: metaVersion === 1 ? 'BEFORE powertools_stage_updates AFTER' : 'CLEAN'
          }
        }]
      };
    }
  });

  // 1. ExecutionState inspects trajectorySlice synchronously with 0 metadata RPCs.
  fixture.setAgentState({
    conversationId: 'parent-main',
    status: 2,
    turns: [{ startStepIndex: 1 }],
    trajectorySlice: {
      generatorMetadatasInSlice: [{
        chatModel: {
          promptSections: [
            { title: 'user_information', content: '<user_information>slice-v1</user_information>' },
            { title: 'powertools_stage_updates', content: 'slice-stage' }
          ],
          systemPrompt: 'sys powertools_stage_updates end'
        }
      }]
    }
  });
  fixture.adapter.executionState('parent-main');
  const metaCallsBeforeCommit = fixture.lsCalls.meta.length;

  const commitStarted = await fixture.lsClient.startCascade({
    trajectoryType: 23,
    parentConversationId: 'parent-main'
  });
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: commitStarted.cascadeId,
    trajectoryType: 23,
    cascadeConfig: { plannerConfig: {} }
  });
  // Synchronous send path must NOT issue metadata RPCs; it consumes the warmed slice snapshot.
  assert.equal(fixture.lsCalls.meta.length, metaCallsBeforeCommit);
  const firstCommitSend = fixture.lsCalls.sends.at(-1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(firstCommitSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>slice-v1</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(firstCommitSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    [{ title: 'powertools_stage_updates', content: 'slice-stage' }]
  );

  // 2. Edit invalidates cached parent snapshot and re-warms via background RPC on resend.
  metaVersion = 2;
  await fixture.adapter.beginEdit(fixture.editHandlers.msgElement);
  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'parent-main', items: [{ chunk: { case: 'text', value: 'edited' } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(fixture.lsCalls.meta.some(call => call.generatorMetadataOffset === 0 && call.includeMessages === false));

  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: 'commit-after-edit',
    trajectoryType: 23,
    baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'parent-main' } },
    cascadeConfig: { plannerConfig: {} }
  });
  const afterEditSend = fixture.lsCalls.sends.at(-1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(afterEditSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>v2</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(afterEditSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    []
  );
  fixture.adapter.dispose();
});

test('commit (trajectoryType 23) backfills workspaceUris synchronously, aligns prompt idempotently, and passes through on cold miss', async () => {
  const fixture = createPrefixFixFixture({
    onMetaCall: () => ({
      generatorMetadata: [{
        plannerConfig: { planModel: 1526, modelName: 'gemini-4-hydrogen-medium' },
        chatModel: {
          model: 1526,
          promptSections: [
            { title: 'user_information', content: '<user_information>parent-cached</user_information>' }
          ],
          systemPrompt: 'no plugin sections in parent'
        }
      }]
    })
  });

  // Enable Powertools overrides AFTER parent started native (stageUpdates=false, contextLimit=0).
  fixture.adapter.setContextLimit(256000);
  fixture.adapter.setStageUpdates(true);
  fixture.adapter.setEfficientIO(true);

  // Warm parent cache via normal turn completion in background.
  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'parent-main', items: [] });
  await new Promise(resolve => setImmediate(resolve));
  const warmedMetaCalls = fixture.lsCalls.meta.length;
  assert.ok(warmedMetaCalls >= 1);

  // resolve hook must exempt commit args from Powertools overrides.
  const commitResolved = fixture.context.sjc({ trajectoryType: 23 });
  assert.equal(commitResolved.checkpointConfig, undefined);
  assert.equal(commitResolved.plannerConfig.promptSectionCustomizationConfig, undefined);

  // startCascade fills workspaceUris synchronously from Redux/cache without blocking on RPCs.
  const started = await fixture.lsClient.startCascade({
    trajectoryType: 23,
    parentConversationId: 'parent-main',
    workspaceUris: []
  });
  assert.equal(fixture.lsCalls.meta.length, warmedMetaCalls);
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.lsCalls.starts[0].workspaceUris)), ['file:///home/tz/proj']);

  // sendUserCascadeMessage through sendService -> lsClient runs applyDerivedParentPrompt once (idempotent)
  // and strips Powertools checkpointConfig + mismatched plugin sections while replacing user_information
  // and aligning commit planModel to parent.
  const resolvedBase = fixture.context.sjc({ cascadeId: 'normal-polluted' });
  resolvedBase.plannerConfig.planModel = 1527;
  resolvedBase.plannerConfig.modelName = 'gemini-4-hydrogen-low';
  const rawCommitPayload = {
    cascadeId: started.cascadeId,
    trajectoryType: 23,
    cascadeConfig: resolvedBase
  };
  await fixture.sendService.sendUserCascadeMessage(rawCommitPayload);
  assert.equal(fixture.lsCalls.meta.length, warmedMetaCalls);
  const sent = fixture.lsCalls.sends.at(-1);
  assert.equal(sent.cascadeConfig.checkpointConfig, undefined);
  assert.equal(sent.cascadeConfig.plannerConfig.planModel, 1526);
  assert.equal(sent.cascadeConfig.plannerConfig.modelName, '');
  assert.equal('noToolExplanation' in sent.cascadeConfig.plannerConfig, false);
  assert.equal('noToolSummary' in sent.cascadeConfig.plannerConfig, false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(sent.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>parent-cached</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(sent.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    []
  );
  assert.equal(fixture.lsCalls.sends.at(-1), sent);

  // Cold miss parent -> zero blocking RPCs, original payloads forwarded unchanged.
  const coldStartReq = { trajectoryType: 23, parentConversationId: 'cold-parent', workspaceUris: [] };
  await fixture.lsClient.startCascade(coldStartReq);
  assert.equal(fixture.lsCalls.starts.at(-1), coldStartReq);
  const coldSendPayload = { cascadeId: 'commit-2', trajectoryType: 23, cascadeConfig: {} };
  await fixture.lsClient.sendUserCascadeMessage(coldSendPayload);
  assert.equal(fixture.lsCalls.sends.at(-1), coldSendPayload);
  assert.equal(fixture.lsCalls.meta.length, warmedMetaCalls);
  fixture.adapter.dispose();
});

test('side question (trajectoryType 22) backfills workspaceUris, locks snapshot across turns, and preserves cold fallbackNative', async () => {
  const fixture = createPrefixFixFixture({
    onMetaCall: req => {
      if (req.cascadeId === 'parent-main') {
        return {
          generatorMetadata: [{
            chatModel: {
              promptSections: [
                { title: 'user_information', content: '<user_information>sq-parent-v1</user_information>' },
                { title: 'powertools_stage_updates', content: 'parent-stage-rule' }
              ],
              systemPrompt: 'prefix powertools_stage_updates suffix'
            }
          }]
        };
      }
      if (req.cascadeId === 'cold-parent') {
        return {
          generatorMetadata: [{
            chatModel: {
              promptSections: [{ title: 'user_information', content: '<user_information>cold-warmed-later</user_information>' }]
            }
          }]
        };
      }
      return { generatorMetadata: [] };
    }
  });

  // Warm parent-main in background.
  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'parent-main', items: [] });
  await new Promise(resolve => setImmediate(resolve));

  fixture.adapter.setContextLimit(500000);
  fixture.adapter.setEfficientIO(true);

  const startedSq = await fixture.lsClient.startCascade({
    trajectoryType: 22,
    parentConversationId: 'parent-main',
    overrideWorkspaceUris: []
  });
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.lsCalls.starts[0].workspaceUris)), ['file:///home/tz/proj']);
  assert.equal(fixture.context.sjc({ trajectoryType: 22 }).checkpointConfig, undefined);

  // Turn 1 locks parent snapshot (hasStageUpdates: true, no efficientIO, no checkpointConfig).
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: startedSq.cascadeId,
    cascadeConfig: { checkpointConfig: undefined, plannerConfig: {} }
  });
  const turn1 = fixture.lsCalls.sends.at(-1);
  assert.equal(turn1.cascadeConfig.plannerConfig.noToolExplanation, false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(turn1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>sq-parent-v1</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(turn1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    [{ title: 'powertools_stage_updates', content: 'parent-stage-rule' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(turn1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.removePromptSections)),
    ['side_question']
  );

  // Even if Powertools cache entry for parent updates later, Turn 2 stays locked to Turn 1's snapshot.
  fixture.setAgentState({
    conversationId: 'parent-main',
    status: 2,
    turns: [{ startStepIndex: 2 }],
    trajectorySlice: {
      generatorMetadatasInSlice: [{
        chatModel: {
          promptSections: [{ title: 'user_information', content: '<user_information>sq-parent-v2-mutated</user_information>' }],
          systemPrompt: 'mutated'
        }
      }]
    }
  });
  fixture.adapter.executionState('parent-main');

  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: startedSq.cascadeId,
    cascadeConfig: { plannerConfig: {} }
  });
  const turn2 = fixture.lsCalls.sends.at(-1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(turn2.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>sq-parent-v1</user_information>' }]
  );

  await fixture.lsClient.deleteCascadeTrajectory({ cascadeId: startedSq.cascadeId });

  // Cold miss side question locks fallbackNative across Turn 1 and Turn 2 even if parent warms afterward.
  fixture.adapter.setStageUpdates(false);
  fixture.adapter.setEfficientIO(true);
  const coldSq = await fixture.lsClient.startCascade({
    trajectoryType: 22,
    parentConversationId: 'cold-parent',
    workspaceUris: []
  });
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: coldSq.cascadeId,
    cascadeConfig: { plannerConfig: {} }
  });
  const coldTurn1 = fixture.lsCalls.sends.at(-1);
  assert.equal(coldTurn1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections, undefined);
  assert.equal(coldTurn1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections[0].title, 'powertools_efficient_io');

  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'cold-parent', items: [] });
  await new Promise(resolve => setImmediate(resolve));

  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: coldSq.cascadeId,
    cascadeConfig: { plannerConfig: {} }
  });
  const coldTurn2 = fixture.lsCalls.sends.at(-1);
  assert.equal(coldTurn2.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections, undefined);

  // When schema declares removePromptSections as message list, emit PromptSection object instead of string.
  fixture.context.I.PromptSectionCustomizationConfigSchema.fields = [
    { localName: 'removePromptSections', listKind: 'message', message: fixture.context.I.PromptSectionSchema }
  ];
  const msgSq = await fixture.lsClient.startCascade({
    trajectoryType: 22,
    parentConversationId: 'parent-main',
    workspaceUris: []
  });
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: msgSq.cascadeId,
    cascadeConfig: { plannerConfig: {} }
  });
  const msgSqSend = fixture.lsCalls.sends.at(-1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(msgSqSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.removePromptSections)),
    [{ title: 'side_question', content: '' }]
  );
  fixture.adapter.dispose();
});

test('forkConversation chains resolve root parent snapshot, exempt resolve, keep checkpointConfig, and clean up on dispose', async () => {
  const fixture = createPrefixFixFixture({
    onMetaCall: () => ({
      generatorMetadata: [{
        chatModel: {
          promptSections: [
            { title: 'user_information', content: '<user_information>root-fork-user</user_information>' },
            { title: 'powertools_efficient_io', content: 'root-io-rule' }
          ],
          systemPrompt: 'root powertools_efficient_io'
        }
      }]
    })
  });

  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'parent-main', items: [] });
  await new Promise(resolve => setImmediate(resolve));

  fixture.adapter.setContextLimit(256000);
  fixture.adapter.setStageUpdates(true);

  // Direct fork then chained fork (parent-main -> fork-1 -> fork-2), plus sideQuestion temp deletion.
  const f1 = await fixture.lsClient.forkConversation({ sourceCascadeId: 'parent-main' });
  const sqTemp = await fixture.lsClient.startCascade({ trajectoryType: 22, parentConversationId: f1.cascadeId });
  const f2 = await fixture.lsClient.forkConversation({ sourceCascadeId: sqTemp.cascadeId });
  await fixture.lsClient.deleteCascadeTrajectory({ cascadeId: sqTemp.cascadeId });

  // resolve hook exempts registered fork-2 from stageUpdates override.
  const resolvedFork = fixture.context.sjc({ cascadeId: f2.cascadeId });
  assert.equal(resolvedFork.checkpointConfig, undefined);

  // Explicit checkpointConfig and user-selected planModel on fork-2 stay preserved while prompt aligns to root-fork-user.
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: f2.cascadeId,
    cascadeConfig: { checkpointConfig: { maxTokenLimit: 256000 }, plannerConfig: { planModel: 1532 } }
  });
  const forkSend1 = fixture.lsCalls.sends.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(forkSend1.cascadeConfig.checkpointConfig)), { maxTokenLimit: 256000 });
  assert.equal(forkSend1.cascadeConfig.plannerConfig.planModel, 1532);
  assert.deepEqual(
    JSON.parse(JSON.stringify(forkSend1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>root-fork-user</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(forkSend1.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    [{ title: 'powertools_efficient_io', content: 'root-io-rule' }]
  );

  // Store subscription warms on state change and unsubscribes + restores RPCs cleanly on dispose.
  fixture.state.trajectorySummaries.summaries['parent-main'].stepCount = 5;
  fixture.notifyStore();
  await new Promise(resolve => setImmediate(resolve));

  const origStart = fixture.lsClient.startCascade;
  assert.notEqual(origStart, undefined);
  assert.ok(fixture.storeListeners.size > 0);
  fixture.adapter.dispose();
  assert.equal(fixture.storeListeners.size, 0);
  assert.notEqual(fixture.lsClient.startCascade, origStart);
  assert.equal(fixture.context.sjc, fixture.nativeResolve);
});

test('warmParentSnapshot traverses nested lsClient when sendService exposes getCascadeTrajectory only and falls back to getCascadeTrajectory on active->idle', async () => {
  const fixture = createPrefixFixFixture({
    onMetaCall: () => ({
      generatorMetadata: [{
        chatModel: {
          usage: { inputTokens: 100, outputTokens: 10 }
          // Intentionally omit promptSections/systemPrompt to simulate includeMessages:false stripping.
        }
      }]
    })
  });

  // Expose getCascadeTrajectory ONLY on sendService (matching real Antigravity service()),
  // and full promptSections via lsClient.getCascadeTrajectory after turn completes.
  const trajCalls = [];
  let turnDone = false;
  fixture.sendService.getCascadeTrajectory = async req => {
    trajCalls.push(req);
    return {
      trajectory: {
        steps: turnDone ? [{ step: { case: 'userInput' } }, { step: { case: 'plannerResponse', value: { response: 'ok' } } }] : [],
        generatorMetadata: turnDone ? [{
          stepIndices: [1],
          plannerConfig: { planModel: 1526 },
          chatModel: {
            model: 1526,
            systemPrompt: '<identity>ok</identity>',
            promptSections: [
              { title: 'user_information', content: '<user_information>parent-traj-fallback</user_information>' },
              { title: 'powertools_stage_updates', content: 'stage-from-traj' }
            ]
          }
        }] : []
      }
    };
  };
  fixture.lsClient.getCascadeTrajectory = async req => fixture.sendService.getCascadeTrajectory(req);

  // Send returns while turn is still running (generatorMetadata has no promptSections yet).
  await fixture.sendService.sendUserCascadeMessage({ cascadeId: 'parent-main', items: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(fixture.lsCalls.meta.length >= 1, 'should reach lsClient.getCascadeTrajectoryGeneratorMetadata despite sendService.getCascadeTrajectory');
  assert.ok(trajCalls.length >= 1, 'should attempt getCascadeTrajectory fallback when metadata lacked promptSections');

  // Simulate turn active -> idle transition via executionState once model finishes.
  turnDone = true;
  fixture.setAgentState({ conversationId: 'parent-main', status: 2, turns: [{ startStepIndex: 0 }] });
  fixture.adapter.executionState('parent-main');
  fixture.setAgentState({ conversationId: 'parent-main', status: 1, turns: [{ startStepIndex: 0 }] });
  fixture.adapter.executionState('parent-main');
  await new Promise(resolve => setImmediate(resolve));

  const debugCaptures = [];
  fixture.adapter.onCommitDebug(cap => debugCaptures.push(cap));
  const started = await fixture.lsClient.startCascade({
    trajectoryType: 23,
    baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'parent-main' } },
    workspaceUris: []
  });
  await fixture.sendService.sendUserCascadeMessage({
    cascadeId: started.cascadeId,
    trajectoryType: 23,
    cascadeConfig: { plannerConfig: { planModel: 1527, modelName: 'gemini-4-hydrogen-low' } }
  });

  const commitSend = fixture.lsCalls.sends.at(-1);
  assert.equal(commitSend.cascadeConfig.plannerConfig.planModel, 1526);
  assert.equal(commitSend.cascadeConfig.plannerConfig.modelName, '');
  assert.deepEqual(
    JSON.parse(JSON.stringify(commitSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections)),
    [{ title: 'user_information', content: '<user_information>parent-traj-fallback</user_information>' }]
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(commitSend.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)),
    [{ title: 'powertools_stage_updates', content: 'stage-from-traj' }]
  );

  // Verify debug capture records cachedParentHit, cachedParentSource, and aligned planModel.
  fixture.sendService.getCascadeTrajectory = async req => {
    if (req.cascadeId === started.cascadeId) {
      return {
        trajectory: {
          steps: [{ metadata: { createdAt: { seconds: Math.floor(Date.now() / 1000) } }, step: { case: 'userInput' } }],
          generatorMetadata: [{
            stepIndices: [0],
            plannerConfig: { planModel: 1526 },
            metadata: {
              case: 'chatModel',
              value: {
                model: 1526,
                systemPrompt: '<identity>ok</identity>',
                promptSections: [
                  { title: 'user_information', content: '<user_information>parent-traj-fallback</user_information>' },
                  { title: 'powertools_stage_updates', content: 'stage-from-traj' }
                ],
                usage: { inputTokens: 1000, cacheReadTokens: 900, outputTokens: 20 }
              }
            }
          }]
        }
      };
    }
    return { trajectory: { steps: [], generatorMetadata: [] } };
  };
  await fixture.lsClient.deleteCascadeTrajectory({ cascadeId: started.cascadeId });
  assert.equal(debugCaptures.length, 1);
  assert.equal(debugCaptures[0].parentComparison.cachedParentHit, true);
  assert.equal(debugCaptures[0].parentComparison.cachedParentSource, 'trajRpc');
  assert.equal(debugCaptures[0].parentComparison.parentPlanModel, 1526);
  assert.equal(debugCaptures[0].parentComparison.childPlanModel, 1526);
  assert.equal(debugCaptures[0].parentComparison.userInformationEqual, true);
  fixture.adapter.dispose();
});
