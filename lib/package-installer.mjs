import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const PACKAGE_NAME = 'sillytavern-extension-hot-reload';
export const REPOSITORY = 'soso454u/SillyTavern-Extension-Hot-Reload';
export const INVENTORY = 'release-files.json';
// Explicit historic program paths only. Never infer deletions from directory
// contents, Git status, filename suffixes or a user-writable old inventory.
export const RETIRED_FILES = ['lib/tavern-helper.js'];
const MAX_FILE_SIZE = 8 * 1024 * 1024;
const MAX_PACKAGE_SIZE = 32 * 1024 * 1024;
const SAFE_FILE = /^(?:index\.js|style\.css|manifest\.json|package\.json|README\.md|CHANGELOG\.md|HOT_RELOAD_PROTOCOL\.md|VALIDATION\.md|LICENSE|(?:lib|tools|test|vendor)\/[a-zA-Z0-9_.-]+\.(?:js|mjs|json|md|LICENSE))$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = async file => { try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

async function noSymlinks(file) {
    const absolute = path.resolve(file);
    let current = path.parse(absolute).root;
    for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        try {
            if ((await fs.lstat(current)).isSymbolicLink()) throw new Error(`Refusing symbolic link: ${current}`);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

export async function verifyPackage(directory, { syntax = true } = {}) {
    const inventory = await json(path.join(directory, INVENTORY));
    if (inventory.name !== PACKAGE_NAME || inventory.schema !== 1 || !Array.isArray(inventory.files)
        || !/^2\.\d+\.\d+(?:-[\w.-]+)?$/.test(inventory.version) || inventory.files.length > 128) {
        throw new Error('Invalid release inventory or package identity.');
    }
    const seen = new Set();
    let total = 0;
    for (const entry of inventory.files) {
        if (!SAFE_FILE.test(entry.path) || seen.has(entry.path) || RETIRED_FILES.includes(entry.path)
            || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE_SIZE
            || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error(`Unsafe inventory entry: ${entry.path}`);
        seen.add(entry.path);
        if ((total += entry.size) > MAX_PACKAGE_SIZE) throw new Error('Package too large.');
        const file = path.join(directory, entry.path);
        await noSymlinks(file);
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size !== entry.size) throw new Error(`Integrity check failed: ${entry.path}`);
        const bytes = await fs.readFile(file);
        if (bytes.length !== entry.size || hash(bytes) !== entry.sha256) throw new Error(`Integrity check failed: ${entry.path}`);
        if (syntax && /\.(?:m?js)$/.test(file)) await exec(process.execPath, ['--check', file]);
    }
    for (const file of ['index.js', 'style.css', 'manifest.json', 'package.json', 'lib/core.js', 'lib/runtime-supervisor.js', 'lib/module-graph.js', 'vendor/es-module-lexer.js', 'tools/install.mjs', 'lib/package-installer.mjs']) {
        if (!seen.has(file)) throw new Error(`Required program file missing: ${file}`);
    }
    const pkg = await json(path.join(directory, 'package.json'));
    const manifest = await json(path.join(directory, 'manifest.json'));
    const entry = await fs.readFile(path.join(directory, 'index.js'), 'utf8');
    if (pkg.name !== PACKAGE_NAME || pkg.version !== inventory.version || manifest.version !== inventory.version
        || !entry.includes(`const PLUGIN_VERSION = '${inventory.version}'`)
        || manifest.js !== 'index.js' || manifest.css !== 'style.css') throw new Error('Release versions or entry points disagree.');
    return inventory;
}

async function validateTarget(target) {
    await noSymlinks(target);
    const pkg = await json(path.join(target, 'package.json')).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    const manifest = await json(path.join(target, 'manifest.json'));
    if ((pkg && pkg.name !== PACKAGE_NAME) || manifest.js !== 'index.js' || manifest.css !== 'style.css'
        || manifest.hooks?.hot_reload !== 'onHotUnload' || !/^Extension Hot Reload\b/.test(manifest.display_name ?? '')) {
        throw new Error('Target is not an existing Extension Hot Reload installation.');
    }
}

const transactionPath = target => path.join(path.dirname(target), `.${path.basename(target)}.ehr-install`);

async function rollback(target, transaction, journal) {
    for (const entry of [...journal.entries].reverse()) {
        const destination = path.join(target, entry.path);
        await noSymlinks(destination);
        if (entry.existed) {
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.copyFile(path.join(transaction, 'previous', entry.path), path.join(transaction, 'restore'));
            await fs.chmod(path.join(transaction, 'restore'), entry.mode);
            await fs.rename(path.join(transaction, 'restore'), destination);
        } else await fs.rm(destination, { force: true });
    }
}

// A journal survives process termination. Recovery is explicit and completes
// before a later install. It is never a long-term historical backup facility.
export async function recoverInstall(target) {
    if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Refusing symbolic-link target.');
    target = await fs.realpath(target);
    await validateTarget(target);
    const transaction = transactionPath(target);
    if (!await exists(transaction)) return false;
    await noSymlinks(transaction);
    const marker = await json(path.join(transaction, 'owner.json'));
    if (marker.name !== PACKAGE_NAME || marker.target !== target) throw new Error('Unrecognized installation transaction.');
    if (!await exists(path.join(transaction, 'journal.json'))) {
        await fs.rm(transaction, { recursive: true });
        return true; // no program file is written before the journal exists
    }
    const journal = await json(path.join(transaction, 'journal.json'));
    if (journal.target !== target || !Array.isArray(journal.entries)
        || journal.entries.some(entry => entry.path !== INVENTORY && !SAFE_FILE.test(entry.path))
        || new Set(journal.entries.map(entry => entry.path)).size !== journal.entries.length) throw new Error('Unsafe recovery journal.');
    // A committed install only needs its temporary files removed.
    if (!journal.committed) await rollback(target, transaction, journal);
    await fs.rm(transaction, { recursive: true });
    return true;
}

export async function installPackage({ source, target, beforeWrite = async () => {} }) {
    if ((await fs.lstat(source)).isSymbolicLink() || (await fs.lstat(target)).isSymbolicLink()) throw new Error('Refusing symbolic-link installation root.');
    source = await fs.realpath(source);
    target = await fs.realpath(target);
    if (source === target || source.startsWith(target + path.sep) || target.startsWith(source + path.sep)) throw new Error('Source and target must be separate directories.');
    await validateTarget(target);
    const transaction = transactionPath(target);
    await fs.mkdir(transaction); // exclusive lock; never remove another updater's lock
    let journal;
    try {
        await fs.writeFile(path.join(transaction, 'owner.json'), JSON.stringify({ name: PACKAGE_NAME, target }));
        const inventory = await verifyPackage(source);
        const files = [...inventory.files.map(entry => entry.path), INVENTORY];
        const changes = [...new Set([...files, ...RETIRED_FILES])];
        journal = { target, committed: false, entries: [] };
        // Validate ALL destinations before modifying a single program file.
        for (const file of changes) {
            const destination = path.join(target, file);
            await noSymlinks(destination);
            const stat = await fs.lstat(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
            if (stat && !stat.isFile()) throw new Error(`Program path is not a regular file: ${destination}`);
            journal.entries.push({ path: file, existed: Boolean(stat), mode: stat ? stat.mode & 0o777 : 0o644 });
        }
        for (const entry of journal.entries.filter(entry => entry.existed)) {
            const previous = path.join(transaction, 'previous', entry.path);
            await fs.mkdir(path.dirname(previous), { recursive: true });
            await fs.copyFile(path.join(target, entry.path), previous);
        }
        // Stage a verified immutable copy, so a changing source cannot produce a
        // partially verified install. No symlinks or directory merge deletion.
        const staged = path.join(transaction, 'next');
        for (const file of files) {
            await fs.mkdir(path.dirname(path.join(staged, file)), { recursive: true });
            await fs.copyFile(path.join(source, file), path.join(staged, file));
        }
        await verifyPackage(staged);
        await fs.writeFile(path.join(transaction, 'journal-next.json'), JSON.stringify(journal));
        await fs.rename(path.join(transaction, 'journal-next.json'), path.join(transaction, 'journal.json'));
        // manifest is the final visible version marker.
        const ordered = [...files.filter(file => file !== 'manifest.json'), 'manifest.json'];
        for (const file of ordered) {
            await beforeWrite(file);
            const destination = path.join(target, file);
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.chmod(path.join(staged, file), journal.entries.find(entry => entry.path === file).mode);
            await fs.rename(path.join(staged, file), destination);
        }
        for (const file of RETIRED_FILES) await fs.rm(path.join(target, file), { force: true });
        await verifyPackage(target);
        journal.committed = true;
        await fs.writeFile(path.join(transaction, 'journal-next.json'), JSON.stringify(journal));
        await fs.rename(path.join(transaction, 'journal-next.json'), path.join(transaction, 'journal.json'));
        await fs.rm(transaction, { recursive: true });
        return { version: inventory.version, installed: files.length, retired: RETIRED_FILES };
    } catch (error) {
        if (journal && await exists(path.join(transaction, 'journal.json'))) {
            try { if (!journal.committed) await rollback(target, transaction, journal); }
            catch (rollbackError) { throw new Error(`Install failed: ${error.message}; recovery required: ${rollbackError.message}. Stop SillyTavern and run --recover before retrying. Temporary recovery files: ${transaction}`); }
        }
        await fs.rm(transaction, { recursive: true, force: true });
        throw error;
    }
}

async function readResponseBytes(response, limit) {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('Release response exceeds size limit.');
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks = [];
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((length += value.byteLength) > limit) {
                await reader.cancel();
                throw new Error('Release response exceeds size limit.');
            }
            chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks, length);
    } finally { reader.releaseLock(); }
}

async function downloadJson(url, fetchImpl) {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(120000), headers: { 'User-Agent': 'Extension-Hot-Reload-Installer', Accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error(`GitHub network request failed (${response.status}): ${url}`);
    return JSON.parse((await readResponseBytes(response, 2 * 1024 * 1024)).toString('utf8'));
}

export async function downloadPackage({ ref = 'main', fetchImpl = fetch } = {}) {
    // Pin every file to ONE upstream commit. Never inspect the target's HEAD.
    const commit = await downloadJson(`https://api.github.com/repos/${REPOSITORY}/commits/${encodeURIComponent(ref)}`, fetchImpl);
    if (!/^[a-f0-9]{40}$/.test(commit.sha)) throw new Error('GitHub did not return a valid release commit.');
    const base = `https://raw.githubusercontent.com/${REPOSITORY}/${commit.sha}/`;
    const inventory = await downloadJson(base + INVENTORY, fetchImpl);
    if (!Array.isArray(inventory.files) || inventory.files.length > 128) throw new Error('Invalid download inventory.');
    const source = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ehr-download-'));
    try {
        await fs.writeFile(path.join(source, INVENTORY), JSON.stringify(inventory));
        let total = 0;
        for (const file of inventory.files) {
            if (!SAFE_FILE.test(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_SIZE
                || (total += file.size) > MAX_PACKAGE_SIZE) throw new Error(`Unsafe release download: ${file.path}`);
            const response = await fetchImpl(base + file.path, { signal: AbortSignal.timeout(120000) });
            if (!response.ok) throw new Error(`Package download failed (${response.status}): ${file.path}`);
            const bytes = await readResponseBytes(response, file.size);
            if (bytes.length !== file.size || hash(bytes) !== file.sha256) throw new Error(`Downloaded file integrity failed: ${file.path}`);
            await fs.mkdir(path.dirname(path.join(source, file.path)), { recursive: true });
            await fs.writeFile(path.join(source, file.path), bytes);
        }
        await verifyPackage(source);
        return source;
    } catch (error) { await fs.rm(source, { recursive: true, force: true }); throw error; }
}
