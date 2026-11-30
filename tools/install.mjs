#!/usr/bin/env node
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { downloadPackage, installPackage, recoverInstall } from '../lib/package-installer.mjs';

const args = process.argv.slice(2);
function option(name) {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
    return args[index + 1];
}
let downloaded;
try {
    const target = option('--target');
    if (!target || args.includes('--help')) {
        console.log('Stop SillyTavern first. Usage: node tools/install.mjs --target /absolute/plugin/path [--source /extracted/package | --ref main] [--recover]');
        if (!args.includes('--help')) process.exitCode = 1;
    } else if (args.includes('--recover')) {
        console.log(await recoverInstall(path.resolve(target)) ? 'Interrupted installation recovered.' : 'No interrupted installation.');
    } else {
        const source = option('--source') ?? (downloaded = await downloadPackage({ ref: option('--ref') ?? 'main' }));
        const result = await installPackage({ source, target });
        console.log(`Installed ${result.version} in ${path.resolve(target)}. User data and Git metadata preserved. Temporary installation files removed. Refresh SillyTavern after restarting.`);
    }
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { if (downloaded) await fs.rm(downloaded, { recursive: true, force: true }); }
