import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareModuleGraph } from '../lib/module-graph.js';

const rootUrl = 'https://tavern.local/scripts/extensions/third-party/Demo/';

function fixture(files, token = 'v1') {
    const fetched = [];
    const sources = [];
    const revoked = [];
    return {
        fetched, sources, revoked,
        options: {
            entryUrl: `${rootUrl}index.js`, rootUrl, token,
            fetchSource: async (url) => {
                fetched.push(url);
                const file = new URL(url).pathname.slice(new URL(rootUrl).pathname.length);
                if (!(file in files)) throw new Error(`missing: ${file}`);
                return files[file];
            },
            createUrl: (source) => {
                sources.push(source);
                return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
            },
            revokeUrl: (url) => revoked.push(url),
        },
    };
}

test('executes fresh nested modules, re-exports and lazy imports across successive updates', async () => {
    for (const version of [1, 2]) {
        const f = fixture({
            'index.js': `import { value } from './lib/helper.js';
                export { other } from './other.js';
                export const current = value;
                export const lazy = () => import('./lazy.js');
                export const originalUrl = import.meta.url;`,
            'lib/helper.js': `export const value = ${version};`,
            'other.js': `export { value as other } from './lib/helper.js';`,
            'lazy.js': `export const value = ${version};`,
        }, `v${version}`);
        const graph = await prepareModuleGraph(f.options);
        const module = await import(graph.entryUrl);
        assert.equal(module.current, version);
        assert.equal(module.other, version);
        assert.equal((await module.lazy()).value, version);
        assert.equal(module.originalUrl, `${rootUrl}index.js?st_hot_reload=v${version}`);
        assert.equal(graph.moduleCount, 4);
        assert.equal(f.fetched.length, 4);
        assert.ok(f.fetched.every((url) => new URL(url).searchParams.get('st_hot_reload') === `v${version}`));
        assert.equal(f.revoked.length, 0);
        graph.dispose();
        graph.dispose();
        assert.equal(f.revoked.length, 4);
    }
});

test('keeps host singleton imports canonical and ignores comments, regexes and import-like text', async () => {
    const f = fixture({ 'index.js': `
        import { eventSource } from '../../../extensions.js';
        // import './missing.js';
        const text = "import './also-missing.js'";
        const regex = /import\\(['"]/;
        export { eventSource };` });
    const graph = await prepareModuleGraph(f.options);
    assert.equal(f.fetched.length, 1);
    assert.match(f.sources[0], /https:\/\/tavern.local\/scripts\/extensions.js/);
    assert.doesNotMatch(f.sources[0], /extensions.js\?st_hot_reload/);
    graph.dispose();
});

test('handles commented and escaped specifiers without corrupting quote boundaries', async () => {
    const f = fixture({
        'index.js': `export const lazy = () => import /* comment */ ('./it\\'s.js');`,
        "it's.js": 'export const value = 42;',
    });
    const graph = await prepareModuleGraph(f.options);
    assert.equal((await (await import(graph.entryUrl)).lazy()).value, 42);
    graph.dispose();
});

test('runs Vite-style literal template imports and resolves preload URLs relative to the source module', async () => {
    const f = fixture({
        'index.js': 'export const lazy = () => import(`./child.js`);\n'
            + 'export const preload = (name) => import.meta.resolve ? import.meta.resolve(name) : new URL(name, import.meta.url).href;',
        'child.js': 'export const value = 42;',
    });
    const graph = await prepareModuleGraph(f.options);
    const module = await import(graph.entryUrl);
    assert.equal((await module.lazy()).value, 42);
    assert.equal(module.preload('./child.js'), `${rootUrl}child.js`);
    assert.equal(module.preload('../../../extensions.js'), 'https://tavern.local/scripts/extensions.js');
    assert.throws(() => module.preload('bare-package'), TypeError);
    graph.dispose();
});

test('rejects cycles, computed imports, unsupported meta and workers before execution', async () => {
    for (const files of [
        { 'index.js': `import './child.js';`, 'child.js': `import './index.js';` },
        { 'index.js': `const path = './child.js'; import(path);` },
        { 'index.js': 'const file = "child"; import(`./${file}.js`);' },
        { 'index.js': `import.meta.env;` },
        { 'index.js': `new Worker(new URL('./worker.js', import.meta.url));` },
        { 'index.js': `import 'alias';` },
        { 'index.js': `import data from './data.json' with { type: 'json' };` },
    ]) {
        const f = fixture(files);
        await assert.rejects(prepareModuleGraph(f.options));
        assert.equal(f.revoked.length, f.sources.length);
    }
});

test('releases prepared URLs when another dependency cannot be fetched', async () => {
    const f = fixture({ 'index.js': `import './ok.js'; import './missing.js';`, 'ok.js': 'export {};' });
    await assert.rejects(prepareModuleGraph(f.options), /missing/);
    assert.equal(f.revoked.length, 1);
});

test('bounds graph size and rejects entry points outside the extension directory', async () => {
    const f = fixture({ 'index.js': `import './child.js';`, 'child.js': 'export {};' });
    await assert.rejects(prepareModuleGraph({ ...f.options, maxModules: 1 }), /上限/);
    await assert.rejects(prepareModuleGraph({ ...f.options, entryUrl: 'https://other.local/x.js' }), /目录内/);
});

test('rejects per-module and cumulative UTF-8 source budgets before returning a graph', async () => {
    const largeSingle = fixture({ 'index.js': `export const text = '${'汉'.repeat(12)}';` });
    await assert.rejects(prepareModuleGraph({ ...largeSingle.options, maxModuleBytes: 24 }), /单个模块源码/);
    assert.equal(largeSingle.revoked.length, largeSingle.sources.length);

    const cumulative = fixture({ 'index.js': "import './child.js'; export {};", 'child.js': 'export const value = 1;' });
    await assert.rejects(prepareModuleGraph({ ...cumulative.options, maxTotalBytes: 40 }), /累计大小/);
    assert.equal(cumulative.revoked.length, cumulative.sources.length);
});

test('successive graph replacements and failed preparation release URL ownership without touching the live graph', async () => {
    const liveUrls = new Set();
    let id = 0, previous;
    const make = (files) => {
        const f = fixture(files);
        return {
            ...f.options,
            createUrl() { const url = `blob:test-${++id}`; liveUrls.add(url); return url; },
            revokeUrl(url) { liveUrls.delete(url); },
        };
    };
    for (let i = 0; i < 6; i++) {
        const next = await prepareModuleGraph(make({ 'index.js': "import './child.js';", 'child.js': `export const value = ${i};` }));
        previous?.dispose();
        previous = next;
        assert.equal(liveUrls.size, 2);
    }
    await assert.rejects(prepareModuleGraph(make({ 'index.js': "import './child.js'; import './missing.js';", 'child.js': 'export {};' })), /missing/);
    assert.equal(liveUrls.size, 2);
    previous.dispose();
    assert.equal(liveUrls.size, 0);
});


test('source byte accounting includes surrogate pairs and replacement bytes without an encoded copy', async () => {
    const source = "export const value = '汉é😀\uD800';";
    const bytes = new TextEncoder().encode(source).byteLength;
    const f = fixture({ 'index.js': source });
    const graph = await prepareModuleGraph({ ...f.options, maxModuleBytes: bytes, maxTotalBytes: bytes });
    assert.equal(graph.sourceBytes, bytes);
    graph.dispose();
    await assert.rejects(prepareModuleGraph({ ...f.options, maxModuleBytes: bytes - 1 }), /单个模块源码/);
});

test('cumulative budget failure revokes previously prepared siblings', async () => {
    const files = { 'index.js': "import './a.js'; import './b.js';", 'a.js': 'export const a = 1;', 'b.js': 'export const b = 2;' };
    const f = fixture(files);
    const bytes = Object.values(files).reduce((total, value) => total + new TextEncoder().encode(value).byteLength, 0);
    await assert.rejects(prepareModuleGraph({ ...f.options, maxTotalBytes: bytes - 1 }), /累计大小/);
    assert.equal(f.sources.length, 1);
    assert.equal(f.revoked.length, 1);
});
