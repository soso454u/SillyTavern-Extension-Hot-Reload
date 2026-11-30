# Hot Reload Lifecycle Protocol — 2.0

本协议不改写 SillyTavern 原生扩展注册机制。不认识 `hot_reload` 的宿主会忽略这个可选 hook；更新器优先使用 `hot_reload`，其次 `unload`、官方 `disable`，确认其实际导出为函数后才允许原地停止旧实例。

```json
{
  "js": "index.js",
  "hooks": {
    "activate": "onActivate",
    "update": "onUpdate",
    "disable": "onDisable",
    "hot_reload": "onHotUnload"
  }
}
```

## 资源所有权

2.0 不再安装全局 RuntimeSupervisor 追踪层，不根据调用栈推断其他扩展的资源归属，也不提供无钩子的托管/强制卸载。`force` 这个历史保存值现在只表示“不自动刷新”的策略，不能绕过清理能力检查。

目标扩展必须清理自己本次激活创建的所有运行时资源：DOM/jQuery/宿主事件监听、计时器、Observer、Socket、Worker、DOM、命令注册、未完成请求等。不要删除配置、API 密钥或用户数据，不要清理其他扩展的资源。

```js
let controller;
export function onActivate() {
    if (controller) return;
    controller = new AbortController();
    // 在本扩展自己的 UI 上挂载响应事件；耗时任务由用户操作触发。
    document.querySelector('#my-button')?.addEventListener('click', onClick, { signal: controller.signal });
}
export function onHotUnload() {
    controller?.abort();
    controller = undefined;
    // 同步释放其他资源；清理应幂等。
}
export const onDisable = onHotUnload;
export async function onUpdate(context = {}) {
    // 只做必要且可重复的数据迁移，不调用 activate，不触发后台巡检。
}
```

## 执行过程

更新器先取得当前实例的命名空间和清理能力，更新磁盘并读取新版 manifest，检查运行结构/模块图，再停止旧实例、导入新版并调用 `update`、`activate`。钩子收到：

```js
{
  reason: 'hot-update',
  extensionName: 'third-party/My-Extension',
  previousManifest: { /* 原实例 manifest 副本 */ },
  manifest: { /* 新版 manifest 副本 */ }
}
```

钩子可以使用原生 API，因此不能由超时强制停止。单个 hook 最多等待 5 秒；失败/超时后标记需要刷新，避免超时代码与旧实例恢复同时运行。不在刷新/初始化阶段主动更新其他扩展。

## 模块与缓存

不刷新模式仅对具有清理能力的扩展构建新模块图。支持静态导入、再导出、字符串及纯模板字符串动态导入，`import.meta.url` 和 URL 形式的 `import.meta.resolve` 保留原资源定位；共享宿主模块保持规范 URL。循环依赖、计算路径 import、Worker、裸别名和特殊导入属性暂不支持，卸载前即拒绝执行。

兼容模式检测到本地子模块时要求刷新。若扩展确保**所有**子模块和运行资源每次发布都有新的 URL，可声明：

```json
{"extension_hot_reload": {"self_managed_modules": true}}
```

这仅是模块版本承诺，不能替代 cleanup hook。每个目标在同一页面最多热载入 3 次；浏览器 ESM 注册表只能通过刷新释放。旧命名空间在替换后不再由本插件保存；当前实例的懒加载 URL 保留至该实例明确被替换/删除。禁用更新器不会破坏其他正在运行的扩展。

manifest 的 js、hooks、依赖、加载顺序等运行结构改变时，通过刷新让宿主重建状态。更新器自身升级、宿主启动期专属注册、旧版本不透明资源都要求刷新。热载入过的目标若通过宿主原生按钮切换启用状态，也建议刷新，避免宿主对规范 URL 的模块缓存指向原始实例。

## 删除

`delete` 是删除前钩子，不代表运行时可卸载；运行时仍按上述清理优先级停止。`clean` 只在用户明确勾选清理数据时调用。禁用目标不会因为删除操作重新执行入口；不能安全停止的运行时保留至刷新。
