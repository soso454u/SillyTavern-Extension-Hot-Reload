import { parse } from '../vendor/es-module-lexer.js';

const URL_SPECIFIER = /^(?:\.{1,2}\/|\/|[a-zA-Z][\w+.-]*:)/;

function getImportSpecifier(record, source) {
    if (record.n !== undefined) return record.n;
    if (record.d < 0) return undefined;
    // The lexer version used here only decodes quoted literals. Vite also
    // emits plain template literals. Leave escapes and interpolation unsupported.
    const literal = source.slice(record.s, record.e).trim().match(/^`([^`\\]*)`$/);
    return literal && !literal[1].includes('${') ? literal[1] : undefined;
}

// Count UTF-8 without allocating an encoded copy of a potentially huge source.
// Unpaired surrogates use the same three-byte replacement as TextEncoder.
function sourceByteLength(source, limit) {
    let bytes = 0;
    for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i);
        if (code < 0x80) bytes++;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xD800 && code <= 0xDBFF && source.charCodeAt(i + 1) >= 0xDC00 && source.charCodeAt(i + 1) <= 0xDFFF) { bytes += 4; i++; }
        else bytes += 3;
        if (bytes > limit) return bytes;
    }
    return bytes;
}

function createModuleUrl(source) { return URL.createObjectURL(new Blob([source], { type: 'text/javascript' })); }
function revokeModuleUrl(url) { URL.revokeObjectURL(url); }

// Kept outside preparation so a retained graph cannot retain fetchSource/task,
// the parser's records, or module source strings through its disposer closure.
function graphDisposer(urls, revokeUrl) {
    return () => {
        for (const url of urls) revokeUrl(url);
        urls.length = 0;
    };
}

/**
 * Prepare an isolated, fresh module graph before unloading a running extension.
 * Shared host modules keep their canonical URLs. Blob URLs remain alive for
 * lazy imports until this runtime is replaced. Cycles and computed imports are
 * rejected rather than silently mixing old and new modules.
 */
export async function prepareModuleGraph({ entryUrl, validateEntry, rootUrl, token, fetchSource,
    createUrl = createModuleUrl,
    revokeUrl = revokeModuleUrl, onModule = () => {}, maxModules = 256,
    maxModuleBytes = 2 * 1024 * 1024, maxTotalBytes = 8 * 1024 * 1024 }) {
    const root = new URL(rootUrl);
    const rootPath = root.pathname.endsWith('/') ? root.pathname : `${root.pathname}/`;
    const modules = new Map();
    const visiting = new Set();
    const urls = [];
    let totalBytes = 0;
    const dispose = graphDisposer(urls, revokeUrl);
    const isLocal = (url) => url.origin === root.origin && url.pathname.startsWith(rootPath);
    const versioned = (url) => {
        const fresh = new URL(url);
        fresh.searchParams.set('st_hot_reload', token);
        return fresh.href;
    };

    async function visit(input) {
        const url = new URL(input);
        url.searchParams.delete('st_hot_reload');
        const key = url.href;
        if (visiting.has(key)) throw new Error(`暂不支持循环模块依赖：${url.pathname}`);
        if (modules.has(key)) return modules.get(key);
        if (modules.size + visiting.size >= maxModules) throw new Error('模块数量超过强制热更新上限。');
        visiting.add(key);
        const source = await fetchSource(versioned(url));
        const sourceBytes = sourceByteLength(source, maxModuleBytes);
        if (sourceBytes > maxModuleBytes) throw new Error(`单个模块源码超过内存保护上限：${url.pathname}`);
        if (totalBytes + sourceBytes > maxTotalBytes) throw new Error('模块图源码累计大小超过内存保护上限。');
        totalBytes += sourceBytes;
        if (/\b(?:Worker|SharedWorker)\s*\(/.test(source)) {
            throw new Error(`暂不支持自动换新 Worker 运行资源：${url.pathname}`);
        }
        const [imports, exports] = parse(source, url.pathname);
        if (visiting.size === 1) validateEntry?.(exports);
        const edits = [];
        for (const record of imports) {
            if (record.d === -2) {
                const suffix = source.slice(record.e).match(/^\s*\.\s*(url|resolve)(?![\w$])/);
                if (!suffix) throw new Error(`暂不支持此 import.meta 用法：${url.pathname}`);
                const originalUrl = JSON.stringify(versioned(url));
                const replacement = suffix[1] === 'url' ? originalUrl
                    : `((specifier) => { const value = String(specifier); if (!${URL_SPECIFIER}.test(value)) throw new TypeError('Unsupported bare module specifier: ' + value); return new URL(value, ${originalUrl}).href; })`;
                edits.push({ start: record.s, end: record.e + suffix[0].length, text: replacement });
                continue;
            }
            const specifier = getImportSpecifier(record, source);
            if (specifier === undefined) throw new Error(`暂不支持计算路径的动态 import：${url.pathname}`);
            if (!URL_SPECIFIER.test(specifier)) {
                throw new Error(`暂不支持裸模块别名：${specifier}`);
            }
            const resolved = new URL(specifier, url);
            let target = resolved.href;
            if (isLocal(resolved)) {
                if (record.a >= 0 || ![1, 2].includes(record.t)) {
                    throw new Error(`暂不支持带属性或特殊阶段的本地模块：${specifier}`);
                }
                target = await visit(resolved);
            }
            // Static records exclude quotes; dynamic records include them.
            edits.push({ start: record.d >= 0 ? record.s : record.s - 1,
                end: record.d >= 0 ? record.e : record.e + 1, text: JSON.stringify(target) });
        }
        const pieces = [];
        let offset = 0;
        for (const edit of edits.sort((left, right) => left.start - right.start)) {
            pieces.push(source.slice(offset, edit.start), edit.text);
            offset = edit.end;
        }
        pieces.push(source.slice(offset), `\n//# sourceURL=${versioned(url).replace(/[\r\n]/g, '')}\n`);
        const blobUrl = createUrl(pieces.join(''));
        urls.push(blobUrl);
        onModule(blobUrl, key);
        modules.set(key, blobUrl);
        visiting.delete(key);
        return blobUrl;
    }

    try {
        if (!isLocal(new URL(entryUrl))) throw new Error('模块入口必须位于目标扩展目录内。');
        return { entryUrl: await visit(entryUrl), dispose, moduleCount: modules.size, sourceBytes: totalBytes };
    } catch (error) {
        dispose();
        throw error;
    } finally {
        modules.clear();
        visiting.clear();
    }
}
