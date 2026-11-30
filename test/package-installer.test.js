import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { downloadPackage, installPackage, recoverInstall, verifyPackage, INVENTORY } from '../lib/package-installer.mjs';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
    const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ehr-install-test-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const target = path.join(temp, 'Termux 含 空格', 'SillyTavern-Extension-Hot-Reload');
    const source = path.join(temp, 'package');
    await fs.mkdir(target, { recursive: true });
    await fs.mkdir(source);
    const inventory = JSON.parse(await fs.readFile(path.join(root, INVENTORY)));
    for (const file of [...inventory.files.map(file => file.path), INVENTORY]) {
        await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
        await fs.copyFile(path.join(root, file), path.join(source, file));
    }
    for (const name of ['manifest.json', 'package.json']) {
        const value = JSON.parse(await fs.readFile(path.join(root, name)));
        value.version = '1.8.1';
        await fs.writeFile(path.join(target, name), JSON.stringify(value));
    }
    await fs.writeFile(path.join(target, 'index.js'), '/* usable old program */');
    await fs.mkdir(path.join(target, 'lib'));
    await fs.writeFile(path.join(target, 'lib/tavern-helper.js'), '/* obsolete handoff program */');
    await fs.writeFile(path.join(target, '.env'), 'TEST_API_KEY=preserve-fixture');
    await fs.mkdir(path.join(target, 'data'));
    await fs.writeFile(path.join(target, 'data/settings.json'), '{"keep":true}');
    await fs.writeFile(path.join(target, 'user-script.js.bak'), 'unknown user file');
    return { temp, target, source };
}
async function assertPreserved(target) {
    assert.equal(await fs.readFile(path.join(target, '.env'), 'utf8'), 'TEST_API_KEY=preserve-fixture');
    assert.equal(await fs.readFile(path.join(target, 'data/settings.json'), 'utf8'), '{"keep":true}');
    assert.equal(await fs.readFile(path.join(target, 'user-script.js.bak'), 'utf8'), 'unknown user file');
    await assert.rejects(fs.access(path.join(path.dirname(target), `.${path.basename(target)}.ehr-install`)));
}

for (const kind of ['zip', 'unborn-head', 'git']) test(`1.8.1 → release overlay for ${kind} keeps user data and no temporary directory`, async t => {
    const f = await fixture(t);
    let head;
    if (kind !== 'zip') {
        await exec('git', ['init', f.target]);
        if (kind === 'git') {
            await exec('git', ['-C', f.target, 'add', '.']);
            await exec('git', ['-C', f.target, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'fixture']);
            head = (await exec('git', ['-C', f.target, 'rev-parse', 'HEAD'])).stdout;
        }
    }
    const result = await installPackage(f);
    assert.equal(result.version, JSON.parse(await fs.readFile(path.join(root, 'package.json'))).version);
    await verifyPackage(f.target);
    await assertPreserved(f.target);
    await assert.rejects(fs.access(path.join(f.target, 'lib/tavern-helper.js')));
    if (head) assert.equal((await exec('git', ['-C', f.target, 'rev-parse', 'HEAD'])).stdout, head);
    if (kind === 'unborn-head') await assert.rejects(exec('git', ['-C', f.target, 'rev-parse', '--verify', 'HEAD']));
    // A repeated install is an overlay in the SAME folder, never a version copy.
    await installPackage(f);
    await assertPreserved(f.target);
    assert.deepEqual(await fs.readdir(path.dirname(f.target)), [path.basename(f.target)]);
});

test('corrupt package fails before changing any old program file', async t => {
    const f = await fixture(t);
    await fs.appendFile(path.join(f.source, 'index.js'), 'tampered');
    await assert.rejects(installPackage(f), /Integrity/);
    assert.equal(await fs.readFile(path.join(f.target, 'index.js'), 'utf8'), '/* usable old program */');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.target, 'manifest.json'))).version, '1.8.1');
    await assertPreserved(f.target);
});

test('write failure rolls back earlier program writes and keeps retired files until success', async t => {
    const f = await fixture(t);
    let writes = 0;
    await assert.rejects(installPackage({ ...f, beforeWrite() { if (++writes === 5) throw new Error('simulated permission/rename failure'); } }), /simulated/);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.target, 'package.json'))).version, '1.8.1');
    assert.equal(await fs.readFile(path.join(f.target, 'index.js'), 'utf8'), '/* usable old program */');
    assert.equal(await fs.readFile(path.join(f.target, 'lib/tavern-helper.js'), 'utf8'), '/* obsolete handoff program */');
    await assertPreserved(f.target);
});

test('unsafe inventory and symlink destinations cannot overwrite files outside the plugin', async t => {
    const f = await fixture(t);
    const outside = path.join(f.temp, 'outside');
    await fs.writeFile(outside, 'preserve');
    await fs.symlink(outside, path.join(f.target, 'style.css'));
    await assert.rejects(installPackage(f), /symbolic link/);
    assert.equal(await fs.readFile(outside, 'utf8'), 'preserve');
    await fs.unlink(path.join(f.target, 'style.css'));
    const inventory = JSON.parse(await fs.readFile(path.join(f.source, INVENTORY)));
    inventory.files[0].path = '../outside';
    await fs.writeFile(path.join(f.source, INVENTORY), JSON.stringify(inventory));
    await assert.rejects(installPackage(f), /Unsafe/);
    await assertPreserved(f.target);
});

test('process interruption is recovered before retry and never requires a permanent backup', async t => {
    const f = await fixture(t);
    const url = pathToFileURL(path.join(root, 'lib/package-installer.mjs')).href;
    await assert.rejects(exec(process.execPath, ['--input-type=module', '-e',
        `import { installPackage } from ${JSON.stringify(url)}; let n=0; await installPackage({source:${JSON.stringify(f.source)},target:${JSON.stringify(f.target)},beforeWrite(){if(++n===6)process.exit(77)}});`]), error => error.code === 77);
    assert.equal(await recoverInstall(f.target), true);
    assert.equal(await fs.readFile(path.join(f.target, 'index.js'), 'utf8'), '/* usable old program */');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.target, 'manifest.json'))).version, '1.8.1');
    await assertPreserved(f.target);
    assert.equal(await recoverInstall(f.target), false);
});

test('network download pins package files to one upstream commit independent of local HEAD', async t => {
    const inventory = JSON.parse(await fs.readFile(path.join(root, INVENTORY)));
    const sha = 'a'.repeat(40), urls = [];
    const source = await downloadPackage({ fetchImpl: async url => {
        urls.push(url);
        if (url.includes('api.github.com')) return new Response(JSON.stringify({ sha }));
        assert.ok(url.includes(`/${sha}/`));
        if (url.endsWith(INVENTORY)) return new Response(JSON.stringify(inventory));
        const file = inventory.files.find(file => url.endsWith('/' + file.path));
        return new Response(await fs.readFile(path.join(root, file.path)));
    } });
    t.after(() => fs.rm(source, { recursive: true, force: true }));
    await verifyPackage(source);
    assert.equal(urls.length, inventory.files.length + 2);
    await assert.rejects(downloadPackage({ fetchImpl: async () => new Response('failed', { status: 503 }) }), /network request failed \(503\)/);
});
