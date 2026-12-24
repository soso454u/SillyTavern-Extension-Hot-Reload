import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as core from '../lib/core.js';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const updateSource = source.slice(source.indexOf('async function updateOne('), source.indexOf('\nasync function updateAllInstalled('));
function fixture(overrides = {}) {
    const calls = [];
    const oldManifest = { js: 'index.js', version: '1' };
    const nextManifest = { ...oldManifest, version: '2' };
    const supervisor = createRuntimeSupervisor();
    const context = {
        ...core, structuredClone, ASSET_REQUEST_TIMEOUT: 15000, LOG_PREFIX: '[test]', console: { error() {}, warn() {} },
        SELF_ID: 'third-party/Self', MAX_HOT_RELOADS: 3, reloadCounts: new Map(),
        settings: { mode: 'force', seamlessFallback: true, reloadStyles: false },
        runtimeManifests: new Map(), runtimeModules: new Map(), runtimeGraphs: new Map(), pendingApplications: new Map(),
        updating: new Set(), deleting: new Set(), extensionsApi: { extensionTypes: {} }, extension_settings: {},
        notify: (...args) => calls.push(['notify', ...args]), log() {},
        getManifest: async () => context.runtimeManifests.get('third-party/Demo') ?? oldManifest,
        importExtensionModule: async (_id, manifest, token) => {
            calls.push(['import', token]);
            return token ? { version: 2, cleanup() {} } : { version: 1, cleanup() { calls.push(['cleanup']); } };
        },
        updateRepository: async () => ({ isUpToDate: false, shortCommitHash: 'abc' }),
        evictExtensionAssetCaches: async () => {}, fetchFreshManifest: async () => nextManifest,
        inspectExtensionEntry: async () => ({ risks: [], localDependencies: ['./child.js'] }),
        prepareFreshGraph: async () => { calls.push(['prepare']); return null; },
        promiseWithTimeout: async promise => promise,
        invokeManifestHook: async (module, _manifest, hook) => { calls.push(['hook', module.version, hook]); return true; },
        runAction: (label, callback) => supervisor.run(label, callback), updateManagerRow() {},
        ...overrides,
    };
    const update = vm.runInNewContext(`(${updateSource})`, context);
    return { context, calls, update, oldManifest, nextManifest, supervisor };
}
const helper = { version: '4.11.3', display_name: '酒馆助手', js: 'dist/index.js',
    homePage: 'https://github.com/N0VI028/JS-Slash-Runner', hooks: { activate: 'activateTauriTavernChatSurface' } };
const hooks = { hot_reload: 'cleanup', activate: 'start', update: 'upgrade' };
function withHooks(extra = {}) {
    return fixture({ getManifest: async () => ({ js: 'index.js', version: '1', hooks }),
        fetchFreshManifest: async () => ({ js: 'index.js', version: '2', hooks }), ...extra });
}

test('helper without cleanup remains untouched in both policies, preserving its APIs and panel', async () => {
    for (const mode of ['safe', 'force']) {
        const api = { getPreset() {}, replacePreset() {}, getLoadedPresetName() {}, getTavernHelperVersion: () => '4.11.3' };
        const f = fixture({ settings: { mode, seamlessFallback: true }, getManifest: async () => helper,
            fetchFreshManifest: async () => ({ ...helper, version: '4.12.0' }), TavernHelper: api });
        const result = await f.update('JS-Slash-Runner');
        assert.equal(result.status, 'needs-page-reload');
        assert.equal(result.allowAutoRestart, mode === 'safe');
        assert.equal(f.calls.some(([name]) => ['import', 'prepare', 'cleanup', 'hook'].includes(name)), false);
        assert.equal(f.context.TavernHelper, api);
        assert.equal(f.supervisor.state, 'IDLE');
    }
});

test('TT local recovery verifies the active scope and manifest, never activating over the global runtime', async () => {
    for (const [type, version, expected] of [
        ['local', '2', 'needs-page-reload'], ['global', '2', 'updated-unverified'], ['local', '1', 'updated-unverified'],
    ]) {
        let writes = 0;
        const f = withHooks({ updateRepository: async () => { writes++; return { installedForUser: true, version }; } });
        f.context.runAction = (label, callback) => f.supervisor.run(label, task => {
            task.fetch = async url => {
                assert.equal(url, '/api/extensions/discover');
                return [{ name: 'third-party/Demo', type }];
            };
            return callback(task);
        });
        const result = await f.update('Demo');
        assert.equal(result.status, expected);
        assert.equal(core.shouldAutoRestartUpdate(result), false);
        assert.equal(f.calls.some(([name]) => ['cleanup', 'hook', 'prepare'].includes(name)), false);
        assert.equal((await f.update('Demo')).status, 'needs-page-reload');
        assert.equal(writes, 1);
    }
});

test('declining TT local recovery does not update files or touch the running extension', async () => {
    const f = fixture({ updateRepository: async () => ({ cancelled: true }) });
    assert.equal((await f.update('Demo')).status, 'cancelled');
    assert.deepEqual(f.calls, []);
    assert.equal(f.context.updating.size, 0);
    assert.equal(f.context.pendingApplications.size, 0);
});

test('no-refresh policy cannot force a script without a cleanup hook', async () => {
    const f = fixture();
    const result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(result.allowAutoRestart, false);
    assert.equal(f.calls.some(([name]) => ['import', 'prepare', 'cleanup'].includes(name)), false);
    assert.equal(f.context.pendingApplications.size, 1);
});

test('repository errors identify the extension by display name and leave the old runtime alone', async () => {
    const f = fixture({ updateRepository: async () => { throw new Error('Git 无法锁定 shallow 文件'); } });
    f.oldManifest.display_name = '缓存记忆';
    const result = await f.update('/-');
    assert.equal(result.status, 'failed');
    assert.deepEqual(f.calls, [['notify', 'error', '缓存记忆 更新失败：Git 无法锁定 shallow 文件']]);
    assert.equal(f.context.updating.size, 0);
    assert.equal(f.context.pendingApplications.size, 0);
});

test('cleanup-enabled modules prepare first, stop old code and retain only the new namespace', async () => {
    const f = withHooks();
    const result = await f.update('Demo');
    assert.equal(result.status, 'force-reloaded');
    assert.deepEqual(f.calls.filter(([name]) => name !== 'notify').map(([name]) => name), ['import', 'prepare', 'cleanup', 'import', 'hook', 'hook']);
    assert.equal(f.context.runtimeModules.get('third-party/Demo').version, 2);
    assert.equal(f.context.pendingApplications.size, 0);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('graph preparation failure preserves the old runtime and an already downloaded release can retry', async () => {
    const f = withHooks({ prepareFreshGraph: async () => { throw new Error('unsupported cycle'); } });
    let result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(f.calls.some(([name]) => name === 'cleanup'), false);
    assert.equal(f.context.runtimeManifests.get('third-party/Demo').version, '1');
    f.context.prepareFreshGraph = async () => null;
    f.context.updateRepository = async () => ({ isUpToDate: true });
    result = await f.update('Demo');
    assert.equal(result.status, 'force-reloaded');
    assert.equal(f.context.pendingApplications.size, 0);
});

test('partial activation requires refresh and never races an old-runtime rollback against timed-out code', async () => {
    const f = withHooks({ invokeManifestHook: async () => { throw new Error('activation failed'); } });
    const result = await f.update('Demo');
    assert.equal(result.recoveryReason, 'runtime-touched');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    const retry = await f.update('Demo');
    assert.equal(retry.status, 'needs-page-reload');
    assert.equal(f.calls.filter(([name]) => name === 'cleanup').length, 1);
    assert.equal(f.supervisor.getStatus().resources, 0);
});

test('self-update and ESM budget always preserve runtime and styles for a clean refresh', async () => {
    for (const self of [true, false]) {
        const f = withHooks();
        if (!self) f.context.reloadCounts.set('third-party/Demo', 3);
        const result = await f.update(self ? 'Self' : 'Demo');
        assert.equal(result.status, 'needs-page-reload');
        assert.equal(f.calls.some(([name]) => ['prepare', 'cleanup', 'hook'].includes(name)), false);
        assert.match(result.message, self ? /自身升级/ : /模块换新上限/);
    }
});

test('disabled extensions update files without importing or executing their runtime', async () => {
    const f = withHooks({ extension_settings: { disabledExtensions: ['third-party/Demo'] } });
    const result = await f.update('Demo');
    assert.equal(result.status, 'updated-disabled');
    assert.equal(f.calls.some(([name]) => ['import', 'prepare', 'cleanup'].includes(name)), false);
});

test('unknown manifest or failed repository request releases locks and never dereferences a null manifest', async () => {
    const f = fixture({ getManifest: async () => null });
    const result = await f.update('Demo');
    assert.equal(result.status, 'failed');
    assert.equal(f.context.updating.size, 0);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('existing user preferences, API keys and unknown configuration fields survive migration', () => {
    const a = source.indexOf('const DEFAULT_SETTINGS = ');
    const defaults = source.slice(a, source.indexOf('\nconst { extension_settings', a));
    const b = source.indexOf('function loadSettings(');
    const fn = source.slice(b, source.indexOf('\nfunction persistSettings(', b));
    const extension_settings = { test: { mode: 'safe', apiKey: 'fixture', custom: { x: 1 }, interceptUpdateButtons: false }, apiKey: 'native' };
    const context = { extension_settings, MODULE_ID: 'test', HOT_RELOAD_MODE: core.HOT_RELOAD_MODE };
    const load = vm.runInNewContext(`${defaults}\nlet settings;\n(${fn})`, context);
    load(); load();
    assert.equal(extension_settings.test.mode, 'safe');
    assert.equal(extension_settings.test.apiKey, 'fixture');
    assert.equal(extension_settings.test.custom.x, 1);
    assert.equal(extension_settings.test.interceptUpdateButtons, false);
    assert.equal(extension_settings.apiKey, 'native');
});

test('an explicit batch checks all installed targets and stops before the next item on cancellation', async () => {
    const a = source.indexOf('async function updateAllInstalled(');
    const fn = source.slice(a, source.indexOf('\nfunction scheduleEnsureUi(', a));
    const supervisor = createRuntimeSupervisor();
    const calls = [];
    let scans = 0, passedIndex;
    const context = { ...core, BULK_BUTTON_CLASS: 'bulk', bulkUpdating: false,
        managerUiState: null, settings: { mode: 'force' }, runAction: (label, cb) => supervisor.run(label, cb),
        document: { querySelectorAll() { scans++; return [{ dataset: { name: 'third-party/one' }, matches: () => true }]; } },
        indexManagerSubtree(index, root) { root.querySelectorAll('.extensions_info .extension_block').forEach(block => index.set(block.dataset.name, new Set([block]))); },
        addIndexedBlock(index, block) { let rows = index.get(block.dataset.name); if (!rows) index.set(block.dataset.name, rows = new Set()); rows.add(block); },
        batchRowIndexes: new Set(),
        getInstalledUpdateTargets: () => [{ id: 'third-party/one' }, { id: 'third-party/two' }],
        updateOne: async (id, _button, { task, rowIndex }) => { calls.push(id); passedIndex = rowIndex; task.close('cancelled'); return { status: 'up-to-date' }; },
        notify() {}, console };
    const update = vm.runInNewContext(`(${fn})`, context);
    const button = { disabled: false, classList: { contains: () => false }, querySelector: () => null };
    await assert.rejects(update(button), { name: 'AbortError' });
    assert.deepEqual(calls, ['third-party/one']);
    assert.equal(scans, 1);
    assert.equal(passedIndex.size, 0);
    assert.equal(context.batchRowIndexes.size, 0);
    assert.equal(button.disabled, false);
    assert.equal(supervisor.state, 'IDLE');
});

test('cancelling after a verified download never schedules an automatic restart', async () => {
    const f = withHooks({ settings: { mode: 'safe', seamlessFallback: true },
        inspectExtensionEntry: async () => ({ localDependencies: [] }),
        invokeManifestHook: async () => { throw new DOMException('cancelled', 'AbortError'); } });
    const result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(result.allowAutoRestart, false);
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.equal(f.supervisor.state, 'IDLE');
});


test('a prepared but unactivated graph is disposed on import failure without touching the live graph', async () => {
    let disposed = 0;
    const f = withHooks({ prepareFreshGraph: async () => ({ entryUrl: 'blob:unloadable', dispose() { disposed++; } }) });
    const oldGraph = { dispose() { throw new Error('live graph must survive failed preparation/import'); } };
    f.context.runtimeGraphs.set('third-party/Demo', oldGraph);
    const result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(disposed, 1);
    assert.equal(f.context.runtimeGraphs.get('third-party/Demo'), oldGraph);
});

test('on-demand diagnostics distinguish runtime namespaces, graph modules and temporary resources', () => {
    const a = source.indexOf('export function getDiagnostics()');
    const fn = source.slice(a, source.indexOf('\nexport function onActivate()', a)).replace('export ', '');
    const cacheClear = { durationMs: 12, cacheCount: 2, scannedEntries: 100, deleted: 3, status: '完成' };
    const context = { runtimeSupervisor: { getStatus: () => ({ state: 'IDLE', tasks: 0, resources: 0 }) },
        runtimeGraphs: new Map([['a', { moduleCount: 3 }], ['b', { moduleCount: 4 }]]),
        runtimeModules: new Map([['a', {}], ['b', {}]]), pendingApplications: new Map(), lastCacheClear: cacheClear };
    const diagnostics = vm.runInNewContext(`(${fn})`, context)();
    assert.equal(diagnostics.runningNamespaces, 2);
    assert.equal(diagnostics.retainedGraphs, 2);
    assert.equal(diagnostics.graphModules, 7);
    assert.equal(diagnostics.temporaryTasks, 0);
    assert.equal(diagnostics.temporaryResources, 0);
    diagnostics.cacheClear.deleted = 999;
    assert.equal(cacheClear.deleted, 3);
});

test('update-only and unconfirmed runtimes leave the current instance alone', async () => {
    const onlyUpdate = { js: 'index.js', hooks: { update: 'upgrade' } };
    const f = fixture({ getManifest: async () => onlyUpdate, fetchFreshManifest: async () => onlyUpdate });
    assert.equal((await f.update('Demo')).status, 'needs-page-reload');
    assert.ok(!f.calls.some(([name]) => name === 'import'));
    for (const module of [null, {}, { cleanup: 1 }, { cleanup: () => false }]) {
        let fresh = 0;
        const g = withHooks({ importExtensionModule: async (_, __, token) => {
            if (token) fresh++;
            return module;
        } });
        assert.equal((await g.update('Demo')).status, 'needs-page-reload');
        assert.equal(fresh, 0);
    }
});

test('host inventory excludes ghost manifests and legacy hosts can fetch directly', async () => {
    const code = source.slice(source.indexOf('async function getManifest('), source.indexOf('\n}', source.indexOf('async function getManifest(')) + 2);
    let reads = 0;
    const extensionsApi = { getExtensionManifest: () => null };
    const get = vm.runInNewContext('(' + code + ')', { extensionsApi, runtimeManifests: new Map(),
        fetchFreshManifest: async () => ({ version: ++reads }) });
    assert.equal(await get('third-party/Demo'), null);
    assert.equal(reads, 0);
    delete extensionsApi.getExtensionManifest;
    assert.equal((await get('third-party/Demo')).version, 1);
});

test('missing or ambiguous module scripts never trigger a speculative import', async () => {
    const start = source.indexOf('async function importExtensionModule(');
    const code = source.slice(start, source.indexOf('\n}', start) + 2);
    const script = { type: 'module', src: 'https://local/scripts/extensions/third-party/Demo/index.js?v=1' };
    for (const scripts of [[], [script, script]]) {
        const load = vm.runInNewContext('(' + code + ')', { ...core, URL, runtimeModules: new Map(),
            document: { scripts }, location: { origin: 'https://local' } });
        assert.equal(await load('third-party/Demo', { js: 'index.js' }, '', { check() {} }), null);
    }
});

test('new entry missing cleanup is rejected before creating a module URL', async () => {
    const { prepareModuleGraph } = await import('../lib/module-graph.js');
    const start = source.indexOf('function validateEntryHooks(');
    const check = vm.runInNewContext('(' + source.slice(start, source.indexOf('\n}', start) + 2) + ')');
    const rootUrl = 'https://local/Demo/';
    await assert.rejects(prepareModuleGraph({
        rootUrl, entryUrl: rootUrl + 'index.js', token: 'v2',
        fetchSource: async () => 'export function start() {} export function upgrade() {}',
        validateEntry: exports => check({ hooks }, exports),
        createUrl: () => assert.fail('unexpected module URL'),
    }), /生命周期/);
});

test('native disable during cleanup or update prevents the next activation stage', async () => {
    for (const stage of ['cleanup', 'update']) {
        const events = [];
        const state = { disabledExtensions: [] };
        const stop = async name => {
            events.push(name);
            await Promise.resolve();
            if (stage === name) state.disabledExtensions.push('third-party/Demo');
        };
        const f = withHooks({
            extension_settings: state,
            importExtensionModule: async (_id, _manifest, token) => {
                if (token) events.push('import');
                return { cleanup: () => stop('cleanup') };
            },
            invokeManifestHook: async (_module, _manifest, hook) => { await stop(hook); return true; },
        });
        const result = await f.update('Demo');
        assert.equal(result.status, 'needs-page-reload');
        assert.deepEqual(events, stage === 'cleanup' ? ['cleanup'] : ['cleanup', 'import', 'update']);
        assert.equal(f.context.runtimeModules.size, 0);
    }
});
