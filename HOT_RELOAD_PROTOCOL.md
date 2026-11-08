# Hot Reload Lifecycle Protocol

SillyTavern Extension Hot Reload 支持一个很小的可选协议，让目标扩展明确告诉更新器如何停止旧实例。协议不会改变 SillyTavern 的官方 hook 行为；不认识 `hot_reload` 的 SillyTavern 版本会自然忽略它。

## Manifest

推荐声明专用的 `hot_reload` hook：

```json
{
  "display_name": "My Extension",
  "js": "index.js",
  "hooks": {
    "activate": "onActivate",
    "update": "onUpdate",
    "disable": "onDisable",
    "hot_reload": "onHotUnload"
  }
}
```

查找清理函数的优先级为：

1. `hooks.hot_reload`；
2. `hooks.unload`；
3. `hooks.disable`。

热更新过程中不会调用 `clean` 或 `delete`。

删除扩展是独立流程：更新器会照常调用官方 `hooks.delete`，然后依次查找 `hot_reload`、`unload` 和 `disable` 来停止当前运行实例。`delete` 只表示“删除前执行”，不能单独证明脚本已从页面卸载。只有用户在删除确认框中主动勾选“同时清理扩展保存的数据”时，才会调用 `hooks.clean`。

## Hook context

清理、更新和激活 hook 会收到一个额外的上下文对象。普通 SillyTavern hook 不需要参数，因此已有函数可以忽略它。

```js
{
  reason: 'hot-update',
  extensionName: 'third-party/My-Extension',
  previousManifest: { /* 更新前 manifest 的副本 */ },
  manifest: { /* 更新后 manifest 的副本 */ }
}
```

## Reference implementation

```js
let controller;
let timer;
let observer;

export function onActivate() {
    // Activation must be idempotent.
    onHotUnload();

    controller = new AbortController();
    document.addEventListener('click', onClick, { signal: controller.signal });
    timer = window.setInterval(refresh, 30_000);
    observer = new MutationObserver(onMutation);
    observer.observe(document.body, { childList: true, subtree: true });

    if (!document.querySelector('#my-extension-root')) {
        document.body.append(createUi());
    }
}

export function onHotUnload() {
    controller?.abort();
    controller = undefined;
    window.clearInterval(timer);
    timer = undefined;
    observer?.disconnect();
    observer = undefined;
    document.querySelector('#my-extension-root')?.remove();
}

export function onDisable() {
    onHotUnload();
}

export async function onUpdate({ previousManifest, manifest } = {}) {
    // Only perform fast, repeatable data migrations here.
}
```

## Cleanup checklist

清理 hook 应当撤销该扩展本次激活创建的所有运行时资源：

- `addEventListener` / jQuery `.on()` 事件；
- `setTimeout`、`setInterval`、`requestAnimationFrame`；
- `MutationObserver`、`ResizeObserver`、`IntersectionObserver`；
- WebSocket、EventSource、Worker、媒体流；
- 插入的 DOM、菜单、按钮、弹窗；
- 注册到全局对象、事件总线或 slash command parser 的处理器；
- 未完成的 fetch（推荐集中使用 `AbortController`）。

用户设置和持久数据不应在 `hot_reload` 中删除。

## Module cache

更新器会给 manifest 中的 JS 入口添加 `st_hot_reload=<commit>-<timestamp>` 查询参数。浏览器因此会重新执行入口，但入口里的静态相对导入仍按它们各自的 URL 缓存。

从 `1.3.1` 起，安全模式下更新器检测到入口引用扩展目录内的本地子模块时，会自动改走无感重启，不再报告为直接热载入成功。`1.4.0` 起同样会检测 `new URL(..., import.meta.url)`、`Worker` 和 `SharedWorker` 声明的本地运行资源。扩展作者若希望保留真正的直接热更新，可靠的发布方式有两个：

1. 将扩展打包为一个入口文件；或
2. 每次发布时同步更新本地导入的版本参数。

```js
import { start } from './runtime.js?v=1.4.0';
```

如果依赖图没有版本变化，热更新后可能出现“入口是新版、内部模块仍是旧版”的混合状态。

### Self-managed local modules

如果扩展保证每次发布都会为所有本地子模块、Worker 和运行资源生成新 URL，可以显式允许原地热载入：

```json
{
  "extension_hot_reload": {
    "self_managed_modules": true
  },
  "hooks": {
    "activate": "onActivate",
    "hot_reload": "onHotUnload"
  }
}
```

该声明是扩展作者对模块版本一致性的承诺，不会代替 cleanup hook 或 Runtime Supervisor。如果任何本地导入仍使用稳定旧 URL，不应开启此声明。

## Managed runtime fallback

1.5.0 起，没有 cleanup hook 的常规扩展可在 Runtime Supervisor 完整覆盖、可逆资源账本非空、新旧入口风险审计均通过时自动热载入。这是保守的兼容路径，不会覆盖扩展自带的 hook，也不会将静态扫描宣传为 100% 证明。

## Forced module graph (1.6.0)

强制策略会在当前页面预取并重建支持的本地模块图；静态导入、再导出和字符串动态导入一起换新，外部共享模块保留原 URL，`import.meta.url` 保留原文件定位。循环依赖、计算路径动态导入、Worker、裸别名及特殊导入属性暂不支持；manifest 运行结构变化仍需重建官方生命周期状态。预检在卸载之前执行，不支持时只提示，不自动刷新。`self_managed_modules` 声明仍由扩展作者负责整张图的 URL 一致性。

v1.7.0 起也支持 Vite 生成的无插值、无转义模板字符串路径，以及 `import.meta.resolve` 的 URL 路径解析。若扩展依赖只能在启动时注册的宿主 API，例如 TauriTavern 的托管 ChatSurface，模块能被导入并不代表可以热替换运行实例。

## Error handling

- 每个生命周期 hook 最多等待 5 秒；
- 新入口导入或激活失败时，更新器会尽力重新调用旧模块的 `activate` hook；
- 安全模式下，Git pull 成功且新版 manifest 已验证后，后续生命周期失败会降级到无感重启；强制模式仅提示，保持页面，可能需要手动刷新恢复；
- 激活与卸载函数都应当可重复调用，以便错误恢复。
