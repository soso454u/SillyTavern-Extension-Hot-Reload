# Extension Hot Reload / 扩展热更新 2.0.3

用于 SillyTavern 的按需扩展更新器。启用后默认空闲；点击更新或打开扩展管理器时才创建临时任务，结束或取消后恢复空闲。

2.0 不再接管其他扩展的计时器、事件、Observer、DOM 或全局 API。只有目标扩展明确提供可用的清理钩子时才尝试热载入；否则先更新文件，再提示刷新。酒馆助手没有清理钩子时保留原实例，避免重复初始化或移除其面板。

## 安装

在 SillyTavern 的“扩展 → 安装扩展”中填写：

```text
https://github.com/soso454u/SillyTavern-Extension-Hot-Reload
```

正式目录名为 `SillyTavern-Extension-Hot-Reload`。支持全局与用户安装，目标通常是以下之一：

- `SillyTavern/public/scripts/extensions/third-party/SillyTavern-Extension-Hot-Reload`
- `SillyTavern/data/<用户>/extensions/SillyTavern-Extension-Hot-Reload`

不要同时安装两份。优先核对管理器显示的实际路径；用户安装会遮蔽同名全局安装。

## 从 1.8.1 安全升级

### 正常 Git 安装

已有有效 HEAD、无本地程序修改时，可从旧版单独更新入口或 SillyTavern 原生更新按钮获取本仓库的 2.0.3。原生后端仍负责 Git 更新，会删除新版不再跟踪的程序文件。升级完成后**完整刷新一次页面**，释放旧版已安装的全局补丁；不要在 1.x 页面的旧运行环境中直接运行 2.0。

旧面板在刷新前仍可能显示旧版本，这是运行中实例的版本，不表示磁盘覆盖失败。新页面右下角应显示 `v2.0.3`。

### ZIP、Android / Termux 或无有效 Git HEAD

SillyTavern 原生 `/api/extensions/update` 依赖 Git HEAD，`/version` 对无 HEAD 目录甚至会返回“已是最新”。浏览器扩展无权替换服务器文件，也无法修改已经在运行的 1.8.1 后端。因此这类旧安装需要**一次手动运行覆盖安装工具**，不能承诺旧下载图标会自动完成迁移。不要反复点击、删除重装，或执行 `git reset --hard` / `git clean -fd`。

1. 下载 2.0.3 完整源码包或本项目提供的完整安装包，解压到独立临时目录；不要直接解压进旧插件目录。
2. 停止 SillyTavern。确认旧插件的实际安装路径；保留原目录和用户数据。
3. 使用解压包内的 Node 工具覆盖原目录（Node.js ≥ 18）：

```sh
node "/path/to/unpacked-2.0.3/tools/install.mjs" \
  --source "/path/to/unpacked-2.0.3" \
  --target "/path/to/SillyTavern/public/scripts/extensions/third-party/SillyTavern-Extension-Hot-Reload"
```

Termux 示例，`$HOME` 仅表示你的实际安装位置，请按实际目录替换：

```sh
node "$HOME/unpacked-2.0.3/tools/install.mjs" \
  --source "$HOME/unpacked-2.0.3" \
  --target "$HOME/SillyTavern/public/scripts/extensions/third-party/SillyTavern-Extension-Hot-Reload"
```

4. 工具显示安装成功后启动酒馆，完整刷新页面，确认版本及酒馆助手。确认后可删除自己下载的解压包；安装器自行创建的下载/暂存目录会自动清理。

安装 2.0 后，工具也可以直接下载上游完整文件包更新，无需本地 Git HEAD：

```sh
node "/actual/plugin/path/tools/install.mjs" --target "/actual/plugin/path"
```

下载先解析上游 `main` 的单一提交，再按该提交下载完整清单和文件，防止下载过程中混入不同版本。可用 `--ref <分支或提交>` 固定来源。仅访问本插件的固定官方仓库；安装工具不更新其他插件。

工具保留 `.git` 原样，**不会把 ZIP/无 HEAD 目录伪装成完整 Git 仓库**。这类安装以后继续使用该工具；正常 Git 安装仍可用原生按钮。下载、网络或版本校验失败时保留当前版本，不会虚报成功。

## 覆盖安装与数据保护

`release-files.json` 包含每个程序文件的 SHA-256 和长度。安装器执行以下步骤：

1. 校验包名、版本、必需文件、JS 语法、路径和校验和。
2. 验证目标确为本插件，拒绝符号链接、目录占用和跨路径写入。
3. 在目标同一文件系统建立临时事务目录，完整暂存并再次校验新版。
4. 短暂保存本次受影响的程序文件，逐文件原子重命名覆盖；最后更新 manifest。
5. 清理明确废弃的 `lib/tavern-helper.js`（旧 Vue 接管模块），验证已安装文件，立即删除事务目录。

只覆盖清单中的程序文件、只删除代码中明确列出的历史程序路径。**不使用旧清单推断删除范围**，不扫描并删除未知文件。用户配置、API 密钥、`extension_settings`、数据目录、未知文件、Git 元数据、其他扩展和酒馆核心文件保留。不会搜索或删除用户自己的 `.bak` / `.old` 文件。

下载、完整性检查或预检失败时，旧程序不变。写入/校验失败时恢复本次受影响的程序文件，随后清理暂存。并发安装被锁阻止。进程被强制终止时，临时事务可能保留；停止酒馆并执行以下命令，恢复未提交事务或清理已成功提交事务，再重新安装：

```sh
node "/path/to/unpacked-2.0.3/tools/install.mjs" --target "/actual/plugin/path" --recover
```

如果权限/存储故障使回滚也失败，工具会明确报告恢复目录并保留恢复材料，不会假装成功或删除唯一可恢复副本。成功及正常回滚后不留下长期备份、版本副本或重复插件目录。

## 使用与生命周期

- 选择插件后可点“清理所选插件文件缓存”，只清理该目录的 Cache Storage。更新确认文件有变化后，也会在读取新资源前自动清理。
- 达到模块换新上限时，文件已经更新。点击“保存现场并刷新”即可释放页面模块缓存并应用新版，无需再次下载。生成中会等到生成结束。
- 单独更新：在设置抽屉选择已安装的第三方扩展，点击“不刷新更新”。
- 批量更新：主动打开扩展管理器后显示“更新全部（不刷新）”。串行处理，关闭管理器或取消操作时停止后续队列。
- 原生按钮接管：保留单独更新、全部更新和删除入口，可在本插件设置中关闭。
- 默认“不刷新”：安全热载入不成立时提示手动刷新；“兼容模式”可在验证文件更新成功后保存草稿/位置并重启。
- “取消当前任务”中止客户端请求和后续工作。服务器已接收的 Git 更新/删除可能继续完成，取消后应重新检查磁盘版本。
- “查看任务诊断”只在点击时读取资源状态，不做后台内存监控。

在 TauriTavern（TT）中，本插件发出的更新和删除请求共用一个队列。遇到 TT 正在写入其他数据时会短暂等待并重试。更新时若 Git 无法锁定 `shallow` 文件，或准备拉取时与远端通信失败，也会有限重试。取消会停止排队和重试，已经交给 TT 的操作仍可能完成。

若同一扩展持续报锁错误，请等其他更新或同步完成后重启 TT，再检查该扩展的仓库。插件不会删除 Git 锁文件。若持续报连接错误，请检查 TT 到远端仓库的网络或代理。TT 自己发起的操作和后端错误通知仍由宿主管理。

状态为 `IDLE → ACTIVE → CLEANUP → IDLE`。关闭界面、任务成功/异常/取消、禁用和卸载都释放临时计时器、监听器、Observer、请求、队列及临时引用。清理幂等；失败记录仅保存最近 50 条任务名称及失败数量，不保存 DOM、函数、错误对象或模块。

空闲时仅保留自身设置 UI 的必要事件、一个委托点击入口和原生设置加载事件；没有轮询、`setInterval`、全局 DOM Observer、模块巡检或全局 API 补丁。打开管理器后的全页挂载发现最长 4 秒，随后只观察当前管理器及关闭所需的直接父节点；关闭即断开。重启现场恢复仅在之前主动操作留下有效恢复状态时运行，且有明确截止时间。

## 热载入边界

清理钩子优先级为 `hot_reload → unload → disable`。热更新从不调用 `clean` 或 `delete`；删除数据必须在删除确认框中单独勾选。禁用扩展不会为了查询钩子而重新执行其入口。

多文件模块在卸载前预取并检查依赖图，拒绝不支持的循环、计算路径 import、Worker 等情况。共享酒馆模块使用原 URL，避免复制宿主单例；目标扩展的旧图在成功替换/删除后释放。协议见 [HOT_RELOAD_PROTOCOL.md](HOT_RELOAD_PROTOCOL.md)。

浏览器 ESM 模块注册表无法由扩展清除。每个扩展在同一页面最多热载入 3 次，之后要求刷新；同一目标只保留**当前仍在运行**的命名空间及懒加载 URL，不保存历史版本。禁用更新器不会撤销其他仍在运行扩展需要的 URL；下次明确更新/删除目标时才释放它们。使用原生开关切换已被热载入的扩展时，建议刷新，使宿主的原始模块缓存和当前实例一致。

更新器自身升级始终要求刷新。没有清理钩子的酒馆助手只更新文件，不卸载 Vue、不覆盖 `TavernHelper`、不删除其 DOM，也不修改 `getPreset` / `replacePreset` / `getLoadedPresetName`。TauriTavern 启动期专属 ChatSurface 注册仍需刷新。预设分类、预设列表 DOM 与云酒馆加速器的模块不属于本插件的管理范围。

任意扩展的 import 或钩子无法被 JavaScript 强制终止；超时/部分激活会标记“需要刷新”，不会冒险同时重新激活旧实例。清理钩子的正确性由目标扩展负责。CSS 失败不报告为成功热更新。

## 验证与开发

```sh
npm run check
npm run release:verify
npm test
```

生成完整包：

```sh
node tools/package.mjs
```

此命令需要开发环境提供 `zip`，安装器本身没有第三方依赖，也不依赖 `zip`、`unzip`、系统 Git 或有效 HEAD。详细验收记录、已确认原因和实机限制见 [VALIDATION.md](VALIDATION.md)。

## 协议与许可

本插件 MIT；本地 `es-module-lexer` 的许可见 `vendor/es-module-lexer.LICENSE`。没有运行时 CDN 依赖。
