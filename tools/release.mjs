import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PACKAGE_NAME, INVENTORY, verifyPackage } from '../lib/package-installer.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json')));
const paths = ['index.js', 'style.css', 'manifest.json', 'package.json', 'README.md', 'CHANGELOG.md', 'HOT_RELOAD_PROTOCOL.md', 'VALIDATION.md', 'LICENSE'];
for (const dir of ['lib', 'tools', 'test', 'vendor']) {
    for (const file of await readdir(path.join(root, dir))) if (/\.(?:js|mjs|md|json|LICENSE)$/.test(file)) paths.push(`${dir}/${file}`);
}
const files = await Promise.all(paths.sort().map(async name => {
    const bytes = await readFile(path.join(root, name));
    return { path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}));
await writeFile(path.join(root, INVENTORY), JSON.stringify({ schema: 1, name: PACKAGE_NAME, version: pkg.version, files }, null, 2) + '\n');
await verifyPackage(root);
console.log(`Verified ${pkg.version}: ${files.length} release files.`);
