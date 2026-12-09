# opencode-native 支持方案

## 摘要

在工具栏 `#pill-ai-tool` 上提供客户端下拉选择，用户可在 TypeScript 与 Rust Native（`opencode-native`，Preview）之间切换。同一组选项出现在扩展设置的“启动与命令行”分组。选择写入用户级配置，切换后重启当前终端；不提供安装、下载或更新能力。

扩展启动时会探测本地是否安装了 `opencode-native`。首次检测到时提示一次是否切换，之后不再提示；用户也可以随时通过工具栏下拉或扩展设置调整。

同时移除 OpenCode v1 兼容：扩展只连接 v2 后台服务，v1 的 TUI 自带 HTTP、`--port` 端口分配与进程扫描发现全部删除。

## 术语

- **TypeScript 客户端**：现有默认客户端，`opencode.commandPath` 指向的 `opencode`。
- **Rust Native 客户端**：`opencode-native`，Rust + OpenTUI 实现的 v2 TUI。
- **客户端类型**：内部与设置值统一为 `"typescript" | "rust"`（`OpenCodeClientKind`）。不使用 `"native"` 作为取值，避免与已有的 `TerminalBackendType = "native"`（VS Code 终端后端）混淆。
- **effective 客户端**：当前会话实际启动的客户端；可能与设置值不同（Rust Native 未检测到或启动失败时本次回退 TypeScript）。
- **v2-only**：只支持 OpenCode v2。v1 客户端不启动，只在检测到时提示升级。

## 目标

- 只支持 OpenCode v2；检测到 v1 时不启动，给出升级提示。
- 用户可在工具栏下拉中显式选择客户端，默认保持 TypeScript。
- 扩展设置的“启动与命令行”分组提供客户端选择与 Rust Native 命令路径，并与工具栏下拉共享同一份配置。
- 启动时检测到 Rust Native 已安装则提示一次，用户可在提示中直接切换。
- Rust Native 按 v2 协议启动：不分配端口、不注入端口环境变量、不等待 HTTP 健康检查。
- Rust Native 模式下 v2 相关 UI（keymap、服务状态等）正常显示。
- Rust Native 模式下不出现基于 npm 的更新提示，不执行 `opencode upgrade`。
- 选择结果全局持久化，重载窗口后仍然生效。

## 非目标

- 安装、下载、升级 Rust Native 或 TypeScript 客户端。
- 自动探测 PATH 中的 `opencode-native` 并静默切换。
- 为 Rust Native 注入 `OPENCODE_TS_BIN`、新增 server 路径设置。
- 同时运行两个客户端或按实例区分配置。
- 修改 Rust Native 自身的服务启动、会话存储与插件机制。
- 兼容 OpenCode v1（`--port`、`_EXTENSION_OPENCODE_PORT`、TUI 自带 HTTP、进程扫描发现）。

## 当前实现与问题

### 客户端识别与协议

`detectOpenCodeMajorVersion` 只匹配 `^opencode[/\s]+v?(\d+)`（`src/services/OpenCodeCliCompat.ts` 的 `parseOpenCodeMajorVersion`）。`opencode-native --version` 输出形如 `opencode-native v0.1.0-preview.3`，匹配失败；即使匹配，`major = 0` 也会被过滤。

因此 `openCodeCliMajor` 为 `undefined`，`detectOpenCodeApiProtocol` 返回 `"v1"`。但 `buildOpenCodeHttpPortArg` 在版本未知时返回 `undefined`（`OpenCodeCliCompat.ts` 有明确注释：v2 TUI 拒绝 `--port`，v1 TUI 只会降级），所以 **不会追加 `--port`，也不会因参数错误退出**。

真实影响是：

- 进入 v1 分支，分配一个无人监听的端口，并写入 `session.port` 与 `InstanceStore.runtime.port`；
- `createTerminal` 注入 `_EXTENSION_OPENCODE_PORT`；
- `pollForHttpReadiness` 对死端口轮询约 15 秒，HTTP 能力始终不可用；
- 不会解析 v2 服务，`apiClient` / `translationConnection` 不建立；
- v2 UI 被隐藏。

### v2 补挂路径不可达

`SessionRuntime.scheduleOpenCodeMajorRetry` 只在解析出 `major >= 2` 时才调用 `resolveOpenCodeV2Service` 并补建 `apiClient`。Rust Native 的 major 恒为 `undefined`，所以即使服务在 TUI 启动后才出现，补挂也不会发生。冷启动时上下文共享、`appendPrompt`、日志翻译都会长期退化。

### 版本来源

上游 `cli-rs-v*` Release 用同一个 tag 给 `opencode-native` 与随包 TS server 打版本（发布工作流注释明确写明 `opencode-native` 和 `opencode --version` 打印同一版本）。因此“客户端版本独立于 server 版本”的表述不成立。

真实差异是：用户可能从不同 Release 或不同安装方式获得 `opencode-native` 与 PATH 上的 `opencode`，两者版本可能不同步。另一个隐患是：同包的 `opencode` 版本可能是 `0.1.0-preview.x`，major 为 0；移除 v1 兼容后这类版本会直接进入“不受支持”分支，因此支持检查必须允许“major 未知但存在 v2 注册”的情况。

### 更新与本地版本

`OpenCodeUpdateService` 以 npm `@opencode/cli/latest` 为最新版，当前版本来自 `--version`。Rust Native 的输出无法按 semver 解析，`isVersionNewer` 退化为字符串不等比较，导致持续提示更新；升级动作还会调用 `opencode upgrade`，而 Rust Native 的 `upgrade` 以状态 1 退出并提示自身不由该命令更新。

此外 `ExtensionLifecycle` 激活时会调用 `refreshOpenCodeLocalVersion`，它读取 `opencode.commandPath`；Rust Native 模式下会把 TypeScript 客户端版本推到 pill。

### 服务与进程

- `ExtensionLifecycle` 构造 `OpenCodeReadiness` 与 `StartupCoordinator` 时只读取 `opencode.commandPath` + `opencode.args`。Rust Native 模式下：
  - `commandBypassesSharedService` 用错误的命令判断 `--standalone` / `--server`；
  - 无 `service.json` 时 `OpenCodeReadiness` 会用不存在的 `opencode` 执行 `service status`。
- `InstanceDiscoveryService.spawnOpenCode` 与端口注入使用同一个 `buildOpenCodeHttpPortArg`，未知版本不会追加端口；但 Rust Native 模式仍应跳过这条 spawn 兜底。
- `createTerminal` 的 env 目前是 `port ? {_EXTENSION_OPENCODE_PORT, OPENCODE_CALLER} : {}`。Rust Native 解析到 v2 服务后 `port` 存在，仍会注入 `_EXTENSION_OPENCODE_PORT`。

### 工具栏与设置

- `#pill-ai-tool` 当前是静态徽标：`data-single="true"` 且 CSS 设置 `pointer-events: none`，没有选择能力。
- 扩展设置对话框是**即时应用**：控件 change 立即 `postMessage`，没有“保存”按钮；成功只刷新快照与状态行，失败回滚单个控件。`TerminalProvider.updateExtensionSetting` 只写配置，不重启终端、不推送客户端状态。
- `registerDropdownClose` 是模块私有函数，当前只支持 `"settings" | "fontSize"`，Escape 只关闭字号下拉。

### v1 兼容面（本次移除）

以下代码路径只服务于 v1，改动时一并删除，避免保留两套启动/发现逻辑：

- `OpenCodeCliCompat`：`OpenCodeApiProtocol` 的 `"v1"` 分支、`protocolForMajorVersion`、`buildOpenCodeHttpPortArg`，以及“未知版本回退 v1”的注释与测试。
- `OpenCodeToolOperator`：`buildPortArg` 与 `cliMajorVersion` 选项。
- `SessionRuntime`：`startDefaultSession` 与 reattach 路径中的 v1 分支、`_EXTENSION_OPENCODE_PORT` 注入、v1 `translationConnection`、v1 端口健康检查；`StartupGateOutcome | "v1"`。
- `LaunchGate`：`beforeOpenCodeStart` 的 `"v1"` 参数。
- `InstanceDiscoveryService`：进程扫描（`scanWindowsProcesses` / `scanUnixProcesses`）、`enableProcessScan`、`spawnOpenCode`、端口参数与端口解析；只保留 v2 服务注册发现。
- `ConnectionResolver`：stored-port、进程发现、spawn 三个 v1 tier；只保留 v2 服务解析。
- `InstanceController`：当前未接入，整文件及其测试随 v1 清理删除。
- `OpenCodeApiClient` / `OpenCodeGenerateClient`：v1 构造方式、v1 路由与 `protocol` 分支；只保留 v2。
- `PortManager`：只服务于 v1 的终端端口分配与释放，整文件及其注入点删除。
- `InstanceStore`：v1 的 `preferredPort` 与端口持久化字段；`runtime.port` 只保存 v2 服务端口。

## 方案设计

### 1. 配置模型

新增两个全局设置，均只允许在用户设置中配置：

| 设置 | 类型 | 默认值 | scope | 说明 |
|---|---|---|---|---|
| `opencode-cli-sidebar.opencode.client` | `"typescript" \| "rust"` | `"typescript"` | `application` | 当前客户端 |
| `opencode-cli-sidebar.opencode.nativeCommandPath` | `string` | `"opencode-native"` | `application` | Rust Native 可执行文件路径或命令名 |

`opencode.commandPath` 只作用于 TypeScript 客户端。`opencode.args` 与 `opencode.continueLastSession` 对两个客户端共用：`-c` 两者都支持；`opencode.args` 由用户自行保证参数对所选客户端合法。若参数包含 `--port`，启动前拒绝并提示从参数中移除，不修改用户配置。

`scope: "application"` 表示只能写入用户设置，工作区无法覆盖。下拉与对话框均写入 `ConfigurationTarget.Global`，不会改写项目内的 `.vscode/settings.json`。

### 2. 客户端解析与探测

保留现有 `OpenCodeToolOperator.getLaunchCommand` 作为唯一的启动命令拼装点，给它增加客户端类型入参；不新增第二套命令拼装逻辑。

新增 `src/services/OpenCodeClientResolver.ts`，只负责读取设置与探测：

```ts
export type OpenCodeClientKind = "typescript" | "rust";

export interface ResolvedOpenCodeClient {
  kind: OpenCodeClientKind;
  binary: string;
}

export function resolveOpenCodeClient(): ResolvedOpenCodeClient;
export interface OpenCodeClientProbe {
  detected: boolean;
  version?: string;
}

/** 仅用于提示、一次性提示与 TypeScript 的 v2 支持检查，不用布尔值做可用性门禁。 */
export function probeOpenCodeClientsInShell(): Promise<
  Record<OpenCodeClientKind, OpenCodeClientProbe>
>;
```

解析规则：

1. `client === "rust"` 时使用 `nativeCommandPath`，否则使用 `commandPath`。
2. 参数为 `opencode.args`，`continueLastSession` 为真时追加 `-c`。
3. Rust Native 不追加任何端口参数。
4. 不注入 `OPENCODE_TS_BIN`：Rust Native 按自身规则查找 server（`OPENCODE_TS_BIN` → 同目录 → PATH）。

#### 探测方式

不使用 `where` / `which`，也不只用扩展宿主的 `execFile`。探测在**终端将要使用的同一个 shell** 里执行，保证 PATH 与用户实际运行环境一致：

- shell 解析顺序与 `TerminalManager` 一致：`shellPath` 设置 → `vscode.env.shell` → 平台默认 shell。
- 用一次性命令执行 `<binary> --version`：
  - cmd：`/d /s /c "<binary> --version"`；
  - PowerShell：`-Command "& '<binary>' --version"`；
  - POSIX：`-lc "<binary> --version"`（加载登录 profile）。
- 超时 3 秒，超时后终止子进程树；输出走现有 `sanitizeOutputLine` 与版本解析。
- 正结果按 `(shell, binary, kind)` 缓存；负结果不缓存，下次激活或会话启动时重新探测，避免用户中途安装后仍显示“未检测到”。

#### 不作为门禁

探测结果用于三处：

- 下拉项与 tooltip 的“未检测到”提示；
- 启动时是否展示一次性切换提示；
- TypeScript 的 v2 支持检查（读取 `version`，不用 `detected` 作为门禁）。

它**不影响**选择、设置写入、启动与回退：

- Rust Native 未被探测到时，下拉仍可选、设置仍可保存、启动仍会尝试真实命令；
- 终端里真实执行失败时，才按 §3 回退 TypeScript 并提示；
- 因此 `where` / `which` 的假阴性不会把功能锁死，最坏只是不弹一次性提示。

### 3. 协议与启动（仅 v2）

- 协议类型收缩为单一 `"v2"`，不再保留 `"v1"` 分支。`OpenCodeApiProtocol` 可以删除，`OpenCodeApiClient` / `OpenCodeGenerateClient` 只保留 v2 请求路径。
- `OpenCodeCliCompat` 的 `detectOpenCodeApiProtocol` 改为 v2 支持检查：
  - `kind === "rust"`：直接通过；Rust Native 自身版本是 `0.x`，不参与判断。
  - `kind === "typescript"`：在终端 shell 中执行 `--version`，major >= 2；或 `service.json` 中存在有效的 v2 注册。两者都不满足则视为不支持。
- `parseOpenCodeMajorVersion` 与 `parseOpenCodeFullVersion` 放宽前缀匹配到 `opencode(?:-native)?`，仅用于展示、日志与 TypeScript 的支持检查。
- v2 支持检查在启动协调（`StartupCoordinator.beforeStart`）之前执行；不支持时直接结束，不占用启动租约。
- `SessionRuntime.startDefaultSession` 只走 v2：
  - 调用 `resolveOpenCodeV2Service` 获取服务；服务尚未就绪时进入等待状态，由 late attach 轮询补挂，不分配临时端口；
  - 不分配端口、不注入 `_EXTENSION_OPENCODE_PORT`、不执行 v1 端口健康检查；
  - `session.port` 只保存 v2 服务端口；
  - 不支持的 v1：不启动终端，通过现有启动错误路径提示“OpenCode v1 不再受支持，请升级到 v2”，并保留 TypeScript 的更新入口用于升级。
- `createTerminal` 的 env 固定包含 `OPENCODE_CALLER=vscode`，不再有端口相关环境变量。
- 启动命令记录为 `activeLaunchCommand` 的同时记录 `activeClientKind`，作为当前会话的实际客户端快照；`resetState` 清空。
- 原 `scheduleOpenCodeMajorRetry` 改为 `scheduleOpenCodeV2Attach`：只要会话已启动且 `apiClient` 为空，就轮询 `resolveOpenCodeV2Service`，服务出现后补建 `apiClient` / `translationConnection`，不依赖 major。
- `isOpenCodeV2Active()` 在会话启动后恒为 `true`；读取 `activeClientKind` / 已解析协议，不读实时配置。
- 用户在 `settings.json` 直接改 `opencode.client` 时，不改变运行中的会话；状态推送标记“待重启生效”，下一次启动使用新值。
- Rust Native 已选择但未检测到：启动前给出警告，本次会话临时使用 `commandPath` 启动，配置保持不变；状态推送带 `effective` 与 `reason`。

### 4. 工具栏下拉

#### 结构

`src/webview/terminal/toolbar.html`：

```html
<div class="pill-host" id="pill-ai-tool">
  <button
    type="button"
    class="toolbar-pill"
    id="btn-pill-ai-tool"
    aria-haspopup="menu"
    aria-expanded="false"
    aria-label="{{t:openCodeClient}}"
  >
    <span class="pill-label" id="pill-ai-tool-label">{{t:openCode}}</span>
    <span class="pill-caret" aria-hidden="true"></span>
  </button>
  <div class="settings-dropdown client-dropdown hidden" id="dropdown-ai-tool" role="menu">
    <div class="settings-option" role="menuitemradio" aria-checked="true" data-client="typescript">
      <span class="client-check">✓</span>
      <span>{{t:openCodeClientTypescript}}</span>
    </div>
    <div class="settings-option" role="menuitemradio" aria-checked="false" data-client="rust">
      <span class="client-check"></span>
      <span>{{t:openCodeClientRust}}</span>
    </div>
  </div>
</div>
```

- 移除 `data-single="true"` 及对应的 `pointer-events: none` 规则。
- `client-dropdown` 复用 `.settings-dropdown` 的定位、边框、阴影与配色，只补 `left: 0; right: auto;` 与选中/警告样式。
- 新增文案全部走 `{{t:key}}`，在 `Toolbar.tsx` 的 `buildTitleKeys()` 登记，并同步 `l10n/bundle.l10n.zh-cn.json`；`npm run compile` 会执行 `check-l10n`，缺键会失败。

#### 状态渲染

`src/webview/toolbar/Toolbar.tsx` 注册事件，`src/webview/toolbar/index.ts` 增加：

```ts
export function setupClientMenu(): void;
export function renderClientState(state: OpenCodeClientState): void;
```

- 标签文案：`typescript` → `OpenCode`；`rust` → `Rust Native`。
- 选中项打勾并设置 `aria-checked="true"`。
- Rust Native 未检测到时，选项显示提示副标题“未检测到 opencode-native，仍可选择”；不设置 `aria-disabled`，避免 PATH 误判锁死功能。
- 下拉关闭扩展 `registerDropdownClose`：签名改为 `"settings" | "fontSize" | "client"`，`document` 的 click 与 Escape 监听同时关闭三个下拉。
- 点击选项后先本地更新选中态，收到 host 状态后以 host 为准；失败回滚。

#### 消息

`src/types.ts` 新增：

```ts
export type OpenCodeClientKind = "typescript" | "rust";

export interface OpenCodeClientState {
  selected: OpenCodeClientKind;
  /** 当前会话实际使用的客户端；未启动时等于 selected。 */
  effective: OpenCodeClientKind;
  /** 仅提示，不参与门禁。 */
  detected: Record<OpenCodeClientKind, boolean>;
  versions?: { client?: string; server?: string };
  reason?: string;
}

export interface OpenCodeSessionInfo {
  backend?: TerminalBackendType;
  clientKind: OpenCodeClientKind;
  openCodeV2?: boolean;
  hasOhMyOpenCodeSlim?: boolean;
}
```

`WebviewMessage`：

```ts
| { type: "selectOpenCodeClient"; client: OpenCodeClientKind }
| { type: "requestOpenCodeClientState" }
```

`HostMessage`：

```ts
| { type: "openCodeClientState"; state: OpenCodeClientState }
```

`activeSession` 增加 `clientKind`。有两处构造 `activeSession`：`SessionRuntime.notifyActiveSession` 与 `TerminalProvider.postCurrentSessionState`，两者必须同时更新；webview 侧同时改 `src/webview/messages/index.ts` 与 `host-handlers.ts` 的 `onActiveSession`。

推送时机：webview `ready` 之后、两处 `activeSession` 下发时、切换成功或失败后、`openCodeSessionStarted` 之后。

### 5. 扩展设置：启动与命令行

#### 设置项

`EXTENSION_SETTINGS_CATALOG` 增加与 `package.json` 一致的两项：

| 键（省略前缀） | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `opencode.client` | `enum("typescript" \| "rust")` | `"typescript"` | 当前客户端 |
| `opencode.nativeCommandPath` | `string` | `"opencode-native"` | Rust Native 可执行文件路径或命令名 |

webview 的 `GROUPS` 中，`launch`（“Startup and command line / 启动与命令行”）分组新增两行，放在 `opencode.commandPath` 之前：

- **Client**：TypeScript / Rust Native (Preview)。说明切换会重启终端，Rust Native 需要单独安装。
- **Rust Native command**：仅在选择 Rust Native 时使用；可为命令名或绝对路径。

#### 仅用户级设置

两个设置都是 `scope: "application"`，对话框需要支持“只能写用户级”的行：

- `SettingDef` 增加 `userOnly?: boolean`；该行显示 `User setting` 标记。
- 顶部作用域切换到 Workspace 时，这两行置为禁用，并提示只能保存到用户设置。
- `ExtensionSettingsService.update` / `reset` 对 `userOnly` 键拒绝 `workspace` scope，返回本地化错误。
- `ExtensionSettingSpec` 增加 `userOnly?: boolean`，与 package.json 的 `scope` 保持一致。

#### 即时应用

对话框没有“保存”按钮，控件 change 会立即提交。因此：

- `TerminalProvider.updateExtensionSetting` 对 `opencode.client` 特判：写入成功后调用 `applyClientSelection()`，由它负责会话重启与状态推送；`opencode.nativeCommandPath` 写入后只刷新客户端状态与 pill，不重启。
- 写入失败时沿用现有行为：回滚单个控件并显示行内错误。
- 保存 `opencode.client` 成功后立即推送 `openCodeClientState`，并刷新 pill 标签。

### 6. 启动时的一次性提示

在 `ExtensionLifecycle.activate` 末尾调用 `promptSwitchToNativeOnce()`，不阻塞激活。

判定顺序：

1. `context.globalStorageUri` 下的一次性标记文件（`native-client-prompt`）已存在 → 跳过。
2. `opencode.client` 已在用户设置中显式赋值（`inspect().globalValue !== undefined`）→ 跳过，尊重用户已有选择。
3. 当前客户端已是 `rust` → 跳过。
4. 在终端 shell 中未检测到 Rust Native（`probeOpenCodeClientsInShell()`）→ 跳过。
5. 全部通过：以 `flag: "wx"` 原子创建标记文件，创建成功才继续；并发窗口抢先则跳过。

标记文件先于展示创建，用户直接关闭通知（X）也视为“已提示”，满足只提示一次。多窗口同时激活时，`wx` 的文件创建语义保证只有一个窗口能拿到标记。

提示文案：

> 检测到本地已安装 Rust Native（opencode-native），是否切换到 Rust Native？后续也可以在工具栏左侧下拉或扩展设置中调整。

按钮：

- **切换到 Rust Native**：调用 `applyClientSelection("rust", { source: "startupPrompt" })`。
- **暂不**：保持 TypeScript，不修改配置。

约束：

- 使用 `vscode.window.showInformationMessage`。这是单次选择提示，不是启动进度反馈；即使侧边栏未展开也需要让用户看到。该取舍与“启动进度走侧边栏内 UI”的既有约定不同，仅用于这一次性决策。
- 探测与提示过程中的异常只写日志，不影响激活。
- 与缺少 CLI 安装提示的关系：检测到 Rust Native 时，本次激活跳过 `promptInstallIfCliMissing()`；未检测到时，安装提示保持现有行为。这样同一启动不会同时出现两个通知，也不会因为等待用户点击而阻塞安装检查。
- 用户暂不后，若 TypeScript 也缺失，pill 与更新流程仍会给出安装入口。

### 7. 切换流程

工具栏下拉、扩展设置对话框、启动提示三个入口都调用同一个 `applyClientSelection(kind, { source })`。

#### 生命周期串行化

`SessionRuntime` 增加单一生命周期队列，所有启动与重启都排队执行，不再依赖 `isStarting` 的早退判断：

```ts
private lifecycle: Promise<void> = Promise.resolve();

private enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = this.lifecycle.then(task, task);
  this.lifecycle = run.then(() => undefined, () => undefined);
  return run;
}
```

- `startOpenCode()` 入队 `startDefaultSession()`；用 `pendingStart` 去重，启动中再次调用返回同一个 Promise。
- `restart(policy)` 入队 `restartSession(policy)`；`restartSession` 末尾直接 `await this.startDefaultSession()`，不再通过 `requestStartOpenCode()` 回调，避免在同一队列里自等待。
- `resetState()` 只在队列任务内部调用，避免在启动进行中清掉 `isStarting`，导致第二次 `createTerminal`。
- `isStarting` / `isStarted` 保留为状态标记与断言，但不再作为并发控制的唯一依据。

#### 切换步骤

1. 入口提交目标客户端；`applyClientSelection` 维护 `switchInFlight`，重复调用合并到同一次切换。
2. Host 校验：
   - 目标与当前一致：推送状态，不重启。
   - 目标为 `rust` 且未检测到：仍然写入配置（探测可能假阴性），启动时按 §3 回退；状态推送 `effective` 与 `reason`。
3. 写入 `opencode.client` 到用户设置（`ConfigurationTarget.Global`）。
4. 若已有会话或启动进行中：调用 `restartAndWait("never")`。它把重启任务排到当前启动之后，并在重启后的 `startDefaultSession()` 完成时 resolve；调用方 `await` 后再推送 `openCodeClientState`。
5. 若尚未启动：只更新配置与状态，下次启动生效。
6. 切换过程中再次切换：合并为最后一次目标，当前队列完成后只执行一次重启。

#### 重启策略

- `ServiceRestartPolicy` 增加 `"never"`：不弹服务重启提示，不主动执行 `service restart`。
- 共享服务是否被替换由 Rust Native 自己决定：发现版本不匹配时，它可能重启并交接服务（上游 `connect` / `ensure` 行为）。扩展不阻止，但要在切换后强制重探测 `OpenCodeReadiness`，并记录其他窗口可能短暂重连。
- `openCodeSessionStarted` 继续作为 UI 刷新信号，不作为切换完成的同步原语；切换完成以 `restartAndWait` 的 Promise 为准。

#### 失败与超时

- 当前启动失败时，队列继续执行排队的重启；`activeClientKind` 以最终成功启动的客户端为准。
- `restartAndWait` 对等待设置上限，复用 readiness 的默认超时（60 秒）。超时后保留新配置，推送 `reason`，用户可手动重启；不无限期挂住下拉。

切换会终止当前会话进程，进行中的对话会随终端重启中断；不额外增加确认弹窗，沿用现有“重启终端”的交互预期。

### 8. 版本展示

- `versions.server`：优先取 `resolveOpenCodeV2Service().version`，缺失时请求 `/api/info` 的 `version`。这是更新判断与展示使用的权威版本。
- `versions.client`：对当前客户端执行 `--version` 的原始解析结果，仅用于 tooltip 与日志。
- Rust Native 与随包 server 通常来自同一 Release、版本相同；但用户可能分别安装，扩展不假设两者一致，发现差异时在 tooltip 提示。
- 不把 Rust Native 的客户端版本当作 OpenCode 版本参与任何比较。
- TypeScript 客户端版本 major < 2 时视为不受支持，不进入版本展示的“可使用”路径，直接走升级提示。
- Rust Native 模式下禁用 `refreshOpenCodeLocalVersion` 对 TypeScript 版本的 pill 回填，改由 `openCodeClientState` 提供客户端版本。

### 9. 更新行为

- `OpenCodeUpdateService` 在 `client === "rust"` 时：
  - 直接返回 `{ ok: true, state: "disabled" }`；
  - 同时触发 `onDidChangeStatus` 推送 `disabled`，清掉上一次的版本/更新状态，避免 pill 保留旧信息；
  - 不请求 npm、不比较版本。
- “检查更新”命令与设置菜单项在 Rust Native 模式下不产生网络请求，提示“当前客户端由安装方式管理”。
- 不调用 `opencode upgrade`。
- `refreshOpenCodeLocalVersion` 在 Rust Native 模式下跳过 TypeScript CLI 版本探测。
- TypeScript 客户端保持现有更新流程：v1 被拒绝启动后，用户仍可通过现有更新入口升级到 v2；Rust Native 不参与该流程。

### 10. 服务协调与进程

- 只保留 v2 服务模型：扩展不主动启动服务，由 TUI 拉起；`OpenCodeReadiness` 读取 `service.json` 并探测 `/api/info`。
- `ExtensionLifecycle` 构造 `OpenCodeReadiness` 与 `StartupCoordinator` 时改用客户端解析结果：
  - `OpenCodeReadiness.command` 返回当前 effective 客户端命令；
  - `StartupCoordinator.launchCommand` 使用 `resolveOpenCodeClient()` + `getLaunchCommand` 的结果；
  - `commandBypassesSharedService` 因此能看到 Rust Native 的 `--standalone` / `--server`。
- `StartupGateOutcome` 删除 `"v1"`；`beforeOpenCodeStart` 只接收 `ready` / `owner` / `timeout` / `skipped`。
- `InstanceDiscoveryService` 只保留 v2 服务注册发现；删除进程扫描、端口解析与 `spawnOpenCode` 兜底。
- `ConnectionResolver` 只解析 v2 服务；删除 stored-port、进程发现、spawn 三个 tier。
- `InstanceController` 当前未接入，整文件及其测试删除。
- Rust Native 重启共享服务时，`OpenCodeReadiness` 在切换后强制重探测，按现有轮询收敛；日志记录 `clientKind`、`clientVersion`、`serverVersion`。

### 11. 参数校验

- `opencode.args` 由两个客户端共用。启动前扫描参数：
  - 出现 `--port` 时拒绝启动，提示“OpenCode v2 不再接受 `--port`，请从启动参数中移除”；
  - 不修改用户配置，不静默丢弃参数；
  - `--standalone`、`--server` 保持有效，沿用现有跳过服务协调的判断。

### 12. 日志与诊断

启动、切换、客户端探测、版本解析各记录一条结构化日志，至少包含：

```text
[OpenCodeClient] kind=rust binary="opencode-native" detected=true effective=rust
[OpenCodeClient] switch typescript -> rust, restart=terminal
[OpenCodeClient] version client="0.1.0-preview.3" server="0.1.0-preview.3"
```

不记录认证信息与完整环境变量。

## 改动清单

| 文件 | 改动 |
|---|---|
| `src/services/OpenCodeClientResolver.ts`（新增） | 读取设置、在终端 shell 中探测；启动命令仍由 `OpenCodeToolOperator` 拼装 |
| `src/services/OpenCodeClientResolver.test.ts`（新增） | 解析矩阵与探测单测 |
| `src/services/OpenCodeToolOperator.ts` | `getLaunchCommand` 增加客户端类型；删除 `buildPortArg`；修正路径含空格时的引号 |
| `src/services/OpenCodeCliCompat.ts` | 删除 v1 协议与端口参数；改为 v2 支持检查；版本解析容忍 `opencode-native` 前缀 |
| `src/providers/SessionRuntime.ts` | 删除全部 v1 分支；`activeClientKind` 快照；`ServiceRestartPolicy` 增加 `"never"`；v2 服务晚挂轮询；生命周期队列与 `restartAndWait` |
| `src/providers/TerminalProvider.ts` | `applyClientSelection` 与 `switchInFlight` 合并；`updateExtensionSetting` 对客户端键特判；两处 `activeSession` 增加 `clientKind` |
| `src/providers/MessageRouter.ts` | 路由 `selectOpenCodeClient`、`requestOpenCodeClientState` |
| `src/core/ExtensionLifecycle.ts` | 启动探测与一次性提示；`OpenCodeReadiness` / `StartupCoordinator` 使用 effective 命令；Rust Native 跳过本地版本回填 |
| `src/services/ExtensionSettingsService.ts` | 设置目录新增两项；`userOnly` 拒绝 workspace 写入 |
| `src/services/StartupCoordinator.ts` / `src/services/LaunchGate.ts` | 删除 `"v1"` outcome；消费 effective launchCommand |
| `src/services/OpenCodeUpdateService.ts` | Rust Native 模式跳过检查与升级；推送 `disabled` 状态；本地版本探测跳过 |
| `src/services/InstanceDiscoveryService.ts` | 只保留 v2 服务发现；删除进程扫描、端口解析与 spawn 兜底 |
| `src/services/ConnectionResolver.ts` | 只解析 v2 服务；删除 v1 的三个 tier |
| `src/services/InstanceController.ts` | 未接入的 v1 代码，整文件及测试删除 |
| `src/services/OpenCodeApiClient.ts` / `OpenCodeGenerateClient.ts` | 删除 v1 构造方式、v1 路由与 protocol 分支 |
| `src/services/PortManager.ts` | 只服务于 v1，整文件删除，并清理构造函数注入 |
| `src/services/InstanceStore.ts` | 删除 v1 `preferredPort` 与端口持久化；`runtime.port` 只存 v2 服务端口 |
| `src/types.ts` | 客户端类型、状态、消息；`activeSession.clientKind` |
| `src/webview/terminal/toolbar.html` | pill 改为下拉触发器与选项菜单；文案走 `{{t:}}` |
| `src/webview/toolbar/Toolbar.tsx` | 注册下拉事件、初始状态请求、文案登记 |
| `src/webview/toolbar/index.ts` | `setupClientMenu` / `renderClientState`；`registerDropdownClose` 扩展第三个 target |
| `src/webview/terminal.css` | 下拉定位、选中、警告、caret 样式 |
| `src/webview/messages/index.ts` / `host-handlers.ts` | 处理 `openCodeClientState`；`onActiveSession` 读取 `clientKind` |
| `src/webview/extension-settings/index.ts` | “启动与命令行”新增两行；用户级标记与工作区禁用态 |
| `package.json` | 新增两个设置（`scope: "application"`，enum 值 `typescript` / `rust`） |
| `package.nls.json` / `package.nls.zh-cn.json` | 设置描述 |
| `l10n/bundle.l10n.zh-cn.json` | 下拉、提示、按钮、设置行文案 |
| `README.md` / `README.zh-cn.md` | 客户端切换与 Rust Native 预览说明 |
| `src/webview/AGENTS.md` | 更新“pill 为静态徽标”的说明 |

## 测试计划

### 单元测试

- 客户端解析矩阵：
  - 设置 × 二进制是否存在 × `--version` 是否可执行；
  - Rust Native 参数不含 `--port`；
  - `continueLastSession` 正确追加 `-c`；
  - 未检测到时 `effective` 回退 TypeScript、配置不变。
- 协议判定：
  - `kind === "rust"` 恒为 `v2`；
  - TypeScript major >= 2 通过；major < 2 或未知且无 v2 注册时拒绝启动；
  - 删除 v1 相关单测，新增 v1 拒绝路径的断言。
- 版本展示：`opencode-native --version` 可被展示层解析，但不参与协议与更新比较。
- 更新服务：Rust Native 模式返回 `disabled`、推送事件、且不发起网络请求；`refreshOpenCodeLocalVersion` 被跳过。
- 消息路由：`selectOpenCodeClient` 的正常、重复选择、未检测到三条路径；两处 `activeSession` 均带 `clientKind`。
- 启动提示：
  - 标记文件、显式用户设置、当前客户端、探测结果四种跳过条件；
  - 标记先创建后展示；关闭通知后不再出现；
  - Rust Native 检测到时跳过安装提示，未检测到时保留安装提示。
- 设置对话框：
  - 两个新设置在“启动与命令行”渲染；
  - workspace 作用域下 `userOnly` 行禁用；
  - `updateExtensionSetting` 对客户端键触发 `applyClientSelection`；
  - 服务层拒绝 workspace 写入并返回本地化错误。

### 集成测试

- 伪造 `opencode-native`：响应 `--version`、`service status`，TUI 阶段挂起；
- 断言启动命令、参数、env、`activeClientKind`；
- 断言不分配端口、不注入 `_EXTENSION_OPENCODE_PORT`、不执行 v1 端口健康检查、不写入 v1 端口字段；
- 伪造 v1 CLI：断言不启动终端，并给出升级提示；
- 断言服务晚于 TUI 出现时 `apiClient` 被补建；
- 断言启动进行中切换时：重启排在当前启动之后，不出现双重 `createTerminal`、不出现“配置 rust、实际 TS”；
- 断言连续切换被合并为最后一次目标；启动失败时队列继续执行重启；`restartAndWait` 超时后不挂住 UI；
- 断言切换后调用了 `restart("never")`，未调用 `service restart`；
- 只有 Rust Native 被检测到、PATH 上没有 `opencode` 的机器能正常启动；
- v1 CLI：不启动，提示升级，现有 TypeScript 更新入口可用；
- `InstanceDiscoveryService` 不再扫描进程；只有 v2 服务时也能发现实例。

### 手工验证

使用 `cli-rs-v0.1.0-preview.*` Release 整包：

- 默认 TypeScript 启动行为与现状一致；
- 下拉切到 Rust Native：终端重启、TUI 正常渲染、无端口参数错误、无 15 秒空转；
- keymap 入口可见，编辑器上下文可用；
- 下拉切回 TypeScript：行为恢复；
- Rust Native 不在 PATH 时选项仍可选，显示警告；启动回退 TypeScript 并提示；
- 扩展设置“启动与命令行”中可见客户端与 Rust Native 命令两项，工作区作用域下不可写；
- 首次启动且本地有 Rust Native 时提示一次，点“暂不”或关闭后不再出现；
- 提示中直接切换后终端重启并进入 Rust Native；
- 直接编辑 `settings.json` 后，pill 显示“待重启生效”，当前会话不被强杀；
- 重载窗口后选择保持；
- 备用屏、鼠标、粘贴、IME、resize 正常；
- 更新提示不再出现，检查更新不产生 npm 请求；
- `npm run check:l10n` 与 `npm run test:coverage` 通过。

## 验收标准

- 默认配置下，TypeScript v2 客户端行为、更新流程、keymap 门控无回归。
- OpenCode v1 不启动，提示可执行；不存在 `--port`、`_EXTENSION_OPENCODE_PORT` 或端口分配的运行路径。
- 选择 Rust Native 后：不分配端口、不注入 `_EXTENSION_OPENCODE_PORT`、不产生健康检查等待，终端正常进入 TUI。
- 服务晚于 TUI 启动时，HTTP 能力可以补挂。
- 下拉正确反映 `selected` 与 `effective`，未检测到的项仍可选择但明确提示可能回退。
- Rust Native 模式下 v2 UI 正常显示，更新检查被跳过，本地版本不误填 TypeScript 版本。
- “启动与命令行”分组包含客户端与 Rust Native 命令两项，且均为用户级。
- 本地已安装 Rust Native 时只提示一次；提示关闭或选择后不再出现。
- 选择写入用户设置，工作区设置文件不被修改。
- 启动中切换不会造成双启动或配置/实际客户端不一致。
- 切换与重载后状态一致，日志可定位客户端与服务端版本。

## 风险与限制

- `opencode-native` 仍为 preview（`cli-rs-v0.1.0-preview.*`），CLI 与渲染行为可能变化；该选项标注 `Preview`，不做能力承诺。
- Rust Native 可能按版本规则重启共享服务并交接，扩展侧表现为短暂重连；不阻断，只记录日志并重新探测就绪状态。
- xterm.js 6 不实现 kitty keyboard protocol 与 kitty graphics，Rust Native 会降级到传统按键与替代渲染；与现有 TypeScript TUI 的限制一致。
- 不做更新意味着 Rust Native 可能长期停留在旧版本；通过 tooltip 展示客户端与服务端版本，便于用户自查。
- `scope: "application"` 禁止工作区覆盖，用户无法按项目选择客户端，属于有意设计。
- 客户端设置是用户级全局配置，切换只重启当前窗口的终端；其它已打开的窗口在下一次会话启动时生效，不会被强制重启。
- 一次性标记保存在扩展全局存储目录，按 VS Code 配置档案隔离；不同 profile 会各自提示一次。
- 探测是提示而非门禁：极端情况下用户可能选择到未检测到的 Rust Native，启动时会回退并提示，不会锁死 UI。
- 启动提示使用系统通知，与“启动进度走侧边栏内 UI”的既有约定不同；仅用于一次性选择，不承载进度反馈。
- 移除 v1 兼容是破坏性变更：仍在 v1 的用户升级前无法使用本扩展。需要在 README 与启动错误文案中给出明确的升级指引，并把“检查更新”作为可执行入口。

## 变更记录

| 日期 | 内容 |
|---|---|
| 2026-12-09 | 初版：确定全局配置、工具栏下拉、切换重启、不包含安装与更新。 |
| 2026-12-09 | 增加扩展设置“启动与命令行”中的客户端与 Rust Native 命令项；增加启动时一次性的切换提示。 |
| 2026-12-09 | 依据审查修订：修正 `--port` 故障定性；可用性探测改为提示；补 v2 晚挂、启动中切换、effective 状态、服务协调、l10n 与测试项。 |
| 2026-12-09 | 移除 v1 兼容：只支持 v2；删除端口分配、`_EXTENSION_OPENCODE_PORT`、进程扫描与 v1 API 路径；v1 启动时提示升级。 |