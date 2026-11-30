# 2.0.0 验收与维护记录

日期：2026-11-30（Asia/Shanghai）。本次未修改、提交或推送其他仓库；云酒馆加速器仅复制到独立临时酒馆用于兼容性验证。

## 确认的原因与修复

1. **1.8.1 资源账本确有引用泄漏。** `track()` 把记录 push 到数组，`deactivate()` / `deactivateWhere()` 只写 `active=false`，没有移除记录或清除 cleanup/meta。在真实 SillyTavern 1.19.1 中，账本 343 条变为 2343 条：创建并取消 2000 个定时器仍增加 2000 条；总计 2002 条 inactive 记录仍保留 cleanup 函数。路径是全局 Supervisor → ledgers → resources 数组 → cleanup/meta → 回调/资源对象。此前 1.8.2/1.8.3 已修过部分释放，但仍保留启动期全局补丁和常驻观察。
2. **空闲负担不限于账本。** 旧版在加载时 patch 事件、计时器、Observer、fetch、jQuery 和 DOM，反复解析调用栈，且管理器观察器常驻。2.0 替换为仅管理自身临时任务的 TaskScope，不探测其他扩展所有权；空闲没有这类调用开销。
3. **不安全热载入和助手接管。** 旧 `classifyScriptReload` 的 force 分支允许没有 cleanup 的脚本重新执行；`prepareTavernHelperHandoff` 可卸载 Vue/删除助手面板，再由推断的资源归属清理旧运行时。2.0 移除此分支与整个旧助手接管文件，保留纯 manifest/ChatSurface 检测。无 cleanup 时更新文件后刷新，不修改助手核心或全局 API。
4. **关于“刷新后助手消失”。** 在本次独立环境中，1.8.1 + 官方助手 4.12.2 并未复现每次刷新消失，因此不能把用户原环境的具体触发器写成已证实。已证实的高风险交互是上述全局补丁、推断归属清理、强制重复执行及 Vue handoff；这些路径已被移除。2.0 下真实宿主反复刷新及更新检查通过。仍需原环境日志才能证明其历史消失事件的唯一原因。
5. **其他引用边界。** 完成/取消资源立即从 Set 注销，cleanup 置空；关闭任务清空 Set，退出 supervisor.tasks。诊断仅保留 50 条标量记录，最多 5 条截断后的错误原因。当前仍运行扩展的命名空间和懒加载 URL 是必要的实时状态，每个目标只保留一份；替换时释放旧图，删除时清空目标条目。不能在禁用更新器时撤销其他扩展仍需使用的 URL。
6. **额外修复。** 请求超时覆盖响应正文消费；取消后不触发自动重启；CSS 失败不虚报成功；无法终止的失败 import/hook 标记需要刷新；不并发执行旧实例激活回滚；设置迁移保留有效策略和未知字段；删除确认期间持有操作锁，禁用目标不被重新执行。

## 修改范围

- `index.js`、`lib/runtime-supervisor.js`：任务生命周期、按需界面与更新/删除编排。
- `lib/core.js`、`lib/module-graph.js`：安全策略、纯助手检测和模块图释放。
- 删除 `lib/tavern-helper.js`，由覆盖安装器明确清理旧文件。
- 新增 `lib/package-installer.mjs`、`tools/install.mjs`、`tools/release.mjs`、`tools/package.mjs`、`release-files.json`：安装、校验与完整包构建。
- `package.json`、`manifest.json`、`README.md`、`CHANGELOG.md`、`HOT_RELOAD_PROTOCOL.md`、本记录及 `.gitignore`：版本、升级说明和构建产物排除。
- `test/`：更新生命周期/安全策略检查，新增安装事务与重复启用检查。

官方加载与更新实现参考：[前端生命周期与扩展加载](https://github.com/SillyTavern/SillyTavern/blob/release/public/scripts/extensions.js)、[后端 Git 更新接口](https://github.com/SillyTavern/SillyTavern/blob/release/src/endpoints/extensions.js)。

## 针对性自动检查

`npm run check`、`npm run release:verify`、`npm test`：65 项通过。

| 验收 | 结果 |
| --- | --- |
| 默认空闲，无全局 API 替换 | 通过 |
| 2000 个定时器取消后账本、底层定时器归零 | 通过 |
| 2000 个定时器完成后账本归零 | 通过 |
| 100 次管理器开关、幂等清理、50 条诊断上限 | 通过 |
| 响应正文失败/卡住/取消后的计时器及监听释放 | 通过 |
| 重复 activate、disable、重新启用后必要监听不重复 | 通过 |
| 禁用更新器不撤销其他仍在运行扩展的图与模块 | 通过 |
| 无 cleanup 的助手不被 import、卸载、执行 hook | 通过 |
| 模块预检、失败时保留旧实例、部分激活需要刷新 | 通过 |
| 同页面热载入次数上限、自身升级刷新 | 通过 |
| 批量取消不继续下一项，取消后不自动重启 | 通过 |
| 用户策略、设置及测试 API 密钥保留 | 通过 |
| 1.8.1 → 2.0 覆盖：ZIP、无 HEAD Git、正常 Git | 通过 |
| 重复覆盖不创建重复目录、不留下事务暂存 | 通过 |
| 废弃助手程序删除、未知 .bak 文件和用户数据保留 | 通过 |
| 损坏包预检拒绝、写入错误回滚、进程中断恢复 | 通过 |
| 符号链接/路径穿越拒绝，下载固定单一上游提交 | 通过 |

## Chrome 隔离测试页

直接加载本项目真实入口/模块，宿主边界用夹具代替：

- 100 次实际 DOM 管理器开关，关闭后 `IDLE / tasks=0 / resources=0`。
- 打开后只保留当前弹窗的 4 个临时资源；关闭后全部注销。
- 设置面板保持一份；全局事件、计时器、Observer、DOM API 身份保持不变。
- 模拟助手文件更新后提示刷新，原助手 API/DOM 及加速器 DOM 保持原实例。

## 真实 SillyTavern 集成验证

独立临时安装，不使用用户的真实酒馆数据和密钥：

- SillyTavern `release` 1.19.1，提交 `82b64a4`。
- 官方 JS-Slash-Runner 4.12.2。
- 用户工作区云酒馆加速器 2.3.5 的现有构建，仅复制用于加载验证。
- 先安装历史 1.8.1（提交 `e780b8a`），复现上面的 2000 条 inactive 引用泄漏。
- 用本次安装工具覆盖同一个无 Git 目录，完整刷新，确认旧 Supervisor 全局符号消失、设置面板版本更新、默认 `IDLE / 0 / 0`。
- 连续 3 次完整刷新，更新器/助手/加速器的设置 DOM 均各 1 份；助手版本和三个预设 API 正常。
- 实际管理器连续 5 次打开/关闭；每次关闭后任务和临时资源归零。
- 重复激活、禁用、重新启用更新器：面板只保留 1 份，助手/加速器面板及助手 API 身份不变；更新器没有改动宿主当前 fetch。
- 使用单独更新入口检查官方助手：显示已是最新，助手面板/API 和加速器 DOM 保持原实例；`getLoadedPresetName()` 返回 `Default`，`getPreset('in_use')` 返回对象。

宿主或其他扩展本身可能包装 fetch；不能将页面上所有 API 差异都归因于更新器。测试同时检查了更新器禁用前后的函数身份。

## 升级边界与未验证事项

- 旧版浏览器入口无法修复宿主的 Git 后端。正常 Git 入口在新提交发布后可更新；无 HEAD/ZIP 安装必须使用随包安装工具，不能宣称 1.8.1 的旧下载图标能无须本地步骤自动迁移。新版失败提示和 README 已明确路径。没有运行 `reset --hard` 或 `clean -fd`。
- 安装器不改变本地 `.git`，不修复其历史。用覆盖工具更新的 Git 工作区可能显示程序改动；不要随后强行清理未知文件。正常原生 Git 用户优先使用原生入口，无 HEAD/ZIP 用户继续使用工具。
- 原子性是受控程序文件逐一替换 + 可恢复事务，不是多文件系统事务。应停止酒馆后安装；强制杀进程后需要 `--recover`。回滚本身遇到磁盘/权限错误时保留必要恢复材料并明确报错。
- Android/Termux 的无 HEAD、Unicode/空格路径、权限/重命名失败已在模拟目录验证；没有 Android 真机，未宣称真机通过。安装在 Termux 私有目录，避免 Android 共享存储的权限/文件系统差异。
- 未做数小时或数日浸泡测试，未宣称整个酒馆没有内存泄漏。测试覆盖本插件资源引用链、注销及宿主实际行为；其他扩展自身资源不属于本次清理范围。
- Chrome 堆快照导出工具拒绝了当前可写目录，未获得可分析的 heap snapshot，因此没有编造 Detached DOM 或保留大小数字。已使用代码引用链、真实账本复现、浏览器任务/Observer 生命周期和重复加载验证；Detached DOM 的 GC 后堆量化仍是后续诊断事项。
- 任意目标的 cleanup hook、延迟执行的 import 和浏览器 ESM 注册表有宿主限制；每目标最多 3 次热载入后要求刷新。TauriTavern 托管 ChatSurface 保留刷新限制，未在 Tauri 或 Android WebView 实机验证。
- 正式版本包含完整源码、文件清单、安装工具和本地 ZIP。正常 Git 安装从本仓库 `main` 更新；ZIP/无 HEAD 安装使用随包工具。发布源码不等同于创建 GitHub Release 或版本 tag。
