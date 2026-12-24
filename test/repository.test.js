import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { normalizeRepositoryUpdateResult, toInternalId } from '../lib/core.js';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('let tauriWriteTail'), source.indexOf('function removeExtensionStyles'));
const conflict = 'Conflict: Another local mutation is already running';
const shallow = "Internal server error: Git fetch failed: 'shallow' file could not be locked in preparation for writing changes";
const network = 'Internal server error: Failed to prepare Git fetch: An IO error occurred when talking to the server';
const failure = message => new Response(message, { status: message === conflict ? 409 : 500 });
const success = () => Response.json({ isUpToDate: false, shortCommitHash: '1234567' });

const selene = { remoteUrl: 'https://github.com/soso454u/-', currentBranchName: 'main',
    currentCommitHash: 'a'.repeat(40), isUpToDate: false };
function fixture(respond, tauri = true, { version = null, confirm = 0 } = {}) {
    const calls = [], delays = [], checks = [], prompts = [];
    let started;
    const retryStarted = new Promise(resolve => { started = resolve; });
    const api = vm.runInNewContext(code + '\n({ updateRepository, deleteRepository })', {
        __TAURITAVERN__: tauri ? {} : undefined, SELF_ID: 'third-party/Self',
        escapeHtml: value => value, log() {}, POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 }, POPUP_TYPE: { CONFIRM: 2 },
        Popup: class {
            constructor(text, type, value, options) { prompts.push({ text, options }); }
            async show() { return confirm; }
        },
        REPOSITORY_REQUEST_TIMEOUT: 120000, getRequestHeaders: () => ({}), normalizeRepositoryUpdateResult, toInternalId,
    });
    const supervisor = createRuntimeSupervisor({
        AbortController, clearTimeout,
        setTimeout(fn, ms) {
            if (ms > 4000) return setTimeout(fn, ms);
            delays.push(ms);
            started();
            return setTimeout(fn, 0);
        },
        async fetch(url, init) {
            if (url === '/api/extensions/version') {
                checks.push(JSON.parse(init.body));
                return Response.json(version);
            }
            calls.push([url, JSON.parse(init.body)]);
            return respond(calls.length);
        },
    });
    return { calls, checks, prompts, delays, supervisor, retryStarted,
        update: (id, global = true, options) => supervisor.run('update', task => api.updateRepository(id, global, task, options)),
        remove: id => supervisor.run('delete', task => api.deleteRepository(id, false, task)) };
}

test('TT serializes different extensions and deletion through response consumption, including after failure', async () => {
    let finish;
    const body = new Promise(resolve => { finish = resolve; });
    const f = fixture(n => n === 1 ? { ok: false, text: () => body } : success());
    const first = assert.rejects(f.update('/A'), /permission denied/);
    const second = f.update('/B');
    const third = f.remove('/C');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    finish('permission denied');
    await Promise.all([first, second, third]);
    assert.deepEqual(f.calls, [
        ['/api/extensions/update', { extensionName: '/A', global: true }],
        ['/api/extensions/update', { extensionName: '/B', global: true }],
        ['/api/extensions/delete', { extensionName: '/C', global: false }],
    ]);
    assert.equal(f.supervisor.state, 'IDLE');
});

for (const [message, delays, hint] of [
    [conflict, [500, 1000, 2000, 4000], /同步/],
    [shallow, [1500], /shallow/],
    [network, [1500], /网络/],
]) {
    test('TT bounds retries and preserves the original cause for ' + message, async () => {
        const f = fixture(() => failure(message));
        await assert.rejects(f.update('/-'), error => {
            assert.match(error.message, hint);
            assert.doesNotMatch(error.message, /HEAD|install\.mjs/);
            assert.equal(error.cause, message);
            return true;
        });
        assert.deepEqual(f.delays, delays);
        assert.equal(f.calls.length, delays.length + 1);
        assert.equal(f.supervisor.state, 'IDLE');
    });
}

test('a successful retry returns the real revision before the next queued write', async () => {
    const f = fixture(n => n === 1 ? failure(conflict) : success());
    const [result] = await Promise.all([f.update('/A'), f.remove('/B')]);
    assert.equal(result.shortCommitHash, '1234567');
    assert.deepEqual(f.calls.map(([, body]) => body.extensionName), ['/A', '/A', '/B']);
});

test('cancelling during backoff stops retries and queued writes, and releases the queue', async () => {
    const f = fixture(n => n === 1 ? failure(conflict) : success());
    const results = Promise.allSettled([f.update('/A'), f.remove('/B')]);
    await f.retryStarted;
    assert.deepEqual(f.delays, [500]);
    f.supervisor.cancelAll();
    for (const result of await results) assert.equal(result.reason.name, 'AbortError');
    await f.update('/C');
    assert.deepEqual(f.calls.map(([, body]) => body.extensionName), ['/A', '/C']);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('no replay after a lost response, unknown conflict, or Git error on delete', async () => {
    const f = fixture(n => {
        if (n === 1) throw new TypeError('Failed to fetch');
        if (n === 2) return new Response('Conflict: local changes', { status: 409 });
        return failure(shallow);
    });
    await assert.rejects(f.update('/A'), /Failed to fetch/);
    await assert.rejects(f.update('/B'), /local changes/);
    await assert.rejects(f.remove('/C'), /shallow/);
    assert.deepEqual(f.delays, []);
    assert.equal(f.calls.length, 3);
});

test('ordinary SillyTavern keeps independent requests and existing recovery guidance', async () => {
    const f = fixture(() => failure(conflict), false);
    const results = [f.update('/A'), f.update('/Self')];
    assert.equal(f.calls.length, 2);
    await Promise.all([assert.rejects(results[0], /Git HEAD/), assert.rejects(results[1], /tools\/install.mjs/)]);
    assert.deepEqual(f.delays, []);
    assert.deepEqual(f.checks, []);
});

test('TT skips writes only for a confirmed current Git revision', async () => {
    const f = fixture(success, true, { version: { ...selene, isUpToDate: true } });
    const result = await f.update('/-', false);
    assert.equal(result.isUpToDate, true);
    assert.equal(result.shortCommitHash, 'aaaaaaa');
    assert.deepEqual(f.checks, [{ extensionName: '/-', global: false }]);
    assert.deepEqual(f.calls, []);
    const unmanaged = fixture(success, true, { version: { isUpToDate: true, currentCommitHash: '', remoteUrl: '' } });
    assert.equal((await unmanaged.update('/-')).isUpToDate, false);
    assert.equal(unmanaged.calls.length, 1);
});

test('persistent TT lock on global Selene offers the same repository and branch in local scope only', async () => {
    const f = fixture(n => n <= 2 ? failure(shallow) : Response.json({ folderName: '-', version: '2.10.182' }),
        true, { version: selene, confirm: 1 });
    const result = await f.update('/-');
    assert.equal(result.installedForUser, true);
    assert.equal(result.version, '2.10.182');
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].options.defaultResult, 0);
    assert.ok(f.prompts[0].text.includes(selene.remoteUrl));
    assert.deepEqual(f.calls, [
        ['/api/extensions/update', { extensionName: '/-', global: true }],
        ['/api/extensions/update', { extensionName: '/-', global: true }],
        ['/api/extensions/install', { url: selene.remoteUrl, branch: 'main', global: false }],
    ]);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('TT does not install on decline, batch, local scope, untrusted source or mismatched directory', async () => {
    const f = fixture(() => failure(shallow), true, { version: selene });
    assert.equal((await f.update('/-')).cancelled, true);
    assert.equal(f.calls.length, 2);
    for (const [global, quiet, remoteUrl] of [
        [true, true, selene.remoteUrl], [false, false, selene.remoteUrl],
        [true, false, 'https://github.com/soso454u/other'], [true, false, 'https://github.com@other.test/soso454u/-'],
    ]) {
        const blocked = fixture(() => failure(shallow), true, { version: { ...selene, remoteUrl }, confirm: 1 });
        await assert.rejects(blocked.update('/-', global, { quiet }), { code: 'TT_SHALLOW_LOCK' });
        assert.equal(blocked.prompts.length, 0);
        assert.equal(blocked.calls.length, 2);
    }
});

test('TT install errors and unexpected folder names do not trigger a delete or a second install', async () => {
    for (const response of [failure('Extension already exists'), Response.json({ folderName: 'other' })]) {
        const f = fixture(n => n <= 2 ? failure(shallow) : response, true, { version: selene, confirm: 1 });
        await assert.rejects(f.update('/-'), /already exists|安装目录/);
        assert.equal(f.calls.length, 3);
        assert.equal(f.calls.at(-1)[0], '/api/extensions/install');
    }
});

test('a second tap on a disabled update icon cannot fall through to the native updater', () => {
    const button = { disabled: true, classList: { contains: () => false } };
    const capture = source.slice(source.indexOf('function captureUpdateClick('), source.indexOf('function findVisibleChatAnchor('));
    const click = vm.runInNewContext('(' + capture + ')', {
        Element: class {}, settings: { interceptUpdateButtons: true },
        findActionButton: () => button, findNativeUpdateAllControl: () => null,
    });
    let stopped = false;
    click({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { stopped = true; } });
    assert.equal(stopped, true);
});
