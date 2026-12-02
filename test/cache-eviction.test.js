import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const start = source.indexOf('async function evictExtensionAssetCaches(');
const end = source.indexOf('\nasync function fetchExtensionEntrySource(', start);
const code = source.slice(start, end);

test('cache eviction scans caches sequentially, deletes only target-prefix URLs and records diagnostics', async () => {
    const events = [];
    const entries = {
        first: [
            'https://tavern.local/scripts/extensions/third-party/Demo/index.js?old=1',
            'https://tavern.local/scripts/extensions/third-party/Other/index.js',
        ],
        second: ['https://tavern.local/scripts/extensions/third-party/Demo/lib.js'],
    };
    const caches = {
        async keys() { events.push('cache-names'); return Object.keys(entries); },
        async open(name) {
            events.push(`open:${name}`);
            return {
                async keys() { events.push(`keys:${name}`); return entries[name].map((url) => ({ url })); },
                async delete(request) { events.push(`delete:${name}:${request.url}`); return true; },
            };
        },
    };
    const context = vm.createContext({ caches, URL, performance, location: { origin: 'https://tavern.local' },
        buildAssetUrl: (_id, file) => `/scripts/extensions/third-party/Demo/${file}`,
        LOG_PREFIX: '[test]', lastCacheClear: {}, log() {}, console });
    const run = vm.runInContext(`let lastCacheClear; ${code}\n(async () => { const deleted = await evictExtensionAssetCaches('third-party/Demo'); return { deleted, diagnostics: lastCacheClear }; })()`, context);
    const result = await run;
    assert.equal(result.deleted, 2);
    assert.deepEqual(events, [
        'cache-names', 'open:first', 'keys:first',
        `delete:first:${entries.first[0]}`,
        'open:second', 'keys:second', `delete:second:${entries.second[0]}`,
    ]);
    assert.equal(result.diagnostics.cacheCount, 2);
    assert.equal(result.diagnostics.scannedEntries, 3);
    assert.equal(result.diagnostics.deleted, 2);
    assert.equal(result.diagnostics.status, '完成');
    assert.ok(result.diagnostics.durationMs >= 0);
});

test('cache and deletion failures remain isolated and diagnostics retain partial progress', async () => {
    const deleted = [];
    const prefix = 'https://tavern.local/scripts/extensions/third-party/Demo/';
    const urls = [prefix + 'manifest.json?old=1', prefix + 'removed-image.png', prefix + 'style.css',
        'https://tavern.local/scripts/extensions/third-party/Demo2/index.js',
        'https://other.local/scripts/extensions/third-party/Demo/index.js'];
    const context = vm.createContext({ URL, performance, location: { origin: 'https://tavern.local' },
        buildAssetUrl: (_id, file) => `/scripts/extensions/third-party/Demo/${file}`,
        LOG_PREFIX: '[test]', log() {}, console: { warn() {} }, caches: {
            async keys() { return ['unreadable', 'readable']; },
            async open(name) {
                if (name === 'unreadable') throw new Error('denied');
                return { async keys() { return urls.map(url => ({ url })); }, async delete({ url }) {
                    if (url.endsWith('style.css')) throw new Error('delete failed');
                    deleted.push(url); return true;
                } };
            },
        } });
    const result = await vm.runInContext(`let lastCacheClear; ${code}\n(async () => ({ deleted: await evictExtensionAssetCaches('third-party/Demo'), diagnostics: lastCacheClear }))()`, context);
    assert.deepEqual(deleted, urls.slice(0, 2));
    assert.equal(result.deleted, 2);
    assert.equal(result.diagnostics.status, '部分失败');
    assert.equal(result.diagnostics.scannedEntries, 5);
    assert.equal(result.diagnostics.cacheCount, 2);
});

test('missing or inaccessible Cache Storage is recorded without blocking an update', async () => {
    for (const caches of [undefined, { async keys() { throw new Error('denied'); } }]) {
        const context = vm.createContext({ URL, performance, location: { origin: 'https://tavern.local' },
            buildAssetUrl: (_id, file) => `/scripts/extensions/third-party/Demo/${file}`,
            LOG_PREFIX: '[test]', log() {}, console: { warn() {} }, ...(caches ? { caches } : {}) });
        const result = await vm.runInContext(`let lastCacheClear; ${code}\n(async () => ({ deleted: await evictExtensionAssetCaches('third-party/Demo'), diagnostics: lastCacheClear }))()`, context);
        assert.equal(result.deleted, 0);
        assert.equal(result.diagnostics.status, caches ? '扫描失败' : 'Cache Storage 不可用');
    }
});
