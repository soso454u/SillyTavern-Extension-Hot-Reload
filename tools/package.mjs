import './release.mjs';
import { readFile, mkdir, rename, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const inventory = JSON.parse(await readFile(path.join(root, 'release-files.json')));
const directory = path.join(root, 'artifacts');
await mkdir(directory, { recursive: true });
const output = path.join(directory, `SillyTavern-Extension-Hot-Reload-${inventory.version}.zip`);
const temporary = path.join(directory, `package-${process.pid}.zip`);
try {
    await exec('zip', ['-q', temporary, 'release-files.json', ...inventory.files.map(file => file.path)], { cwd: root });
    await rename(temporary, output);
    console.log(output);
} finally { await rm(temporary, { force: true }); }
