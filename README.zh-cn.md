# OpenCode CLI Sidebar

[![Visual Studio Marketplace](https://vsmarketplacebadges.dev/version-short/sagez.opencode-cli-sidebar.svg)](https://marketplace.visualstudio.com/items?itemName=sagez.opencode-cli-sidebar)

[English](https://github.com/sage-z-cn/opencode-cli-sidebar/blob/main/README.md)

在 VS Code 侧边栏中嵌入 OpenCode AI 编程助手，提供完整终端管理。

![OpenCode CLI Sidebar 截图](screenshot/screenshot.webp)

## 功能特性

- **自动启动**：侧边栏打开时自动启动 OpenCode。
- **客户端选择**：通过工具栏在 OpenCode 与 OpenCode Native 之间切换，版本角标跟随当前运行的客户端。
- **完整 TUI**：xterm.js + WebGL 终端，支持会话/实例切换。
- **上下文共享**：自动共享打开的文件与选区。
- **文件引用与快捷键**：用 `Alt+A` 发送 `@file#L10-L20` 引用，用 `Cmd/Ctrl+Alt+A` 发送全部打开文件。
- **代码操作**：在编辑器中直接修复错误与警告。
- **多种发送方式**：粘贴图片、按住 Shift 拖放文件，或使用资源管理器、编辑器与选项卡右键菜单。
- **辅助侧边栏**：将终端停靠在编辑器旁，实现分屏工作流。
- **快捷键与 CLI 设置**：在侧边栏编辑 TUI 快捷键与 `cli.json` 选项。
- **系统原生通知**：会话结束、失败或需要输入时弹出系统通知，不依赖内嵌终端对通知序列的支持。
- **高度可配置**：命令、参数、字体、Shell、HTTP 超时等均可调整。
- **magpie 启动等待**：可选地在启动前等待本机 magpie 网关，带超时上限与跳过操作。

## 架构

本扩展提供**仅侧边栏**的终端体验。OpenCode 内嵌在 VS Code 侧边栏活动栏中运行，而非原生 VS Code 终端面板。

### 通信架构

扩展采用混合通信方式：

1. **HTTP API**: 与 OpenCode CLI 的主要通信通道
   - 仅支持 OpenCode v2，不再兼容 v1
   - 连接 OpenCode 后台服务（从服务状态文件自动发现），使用 Basic 认证

2. **WebView 消息**: 扩展宿主与侧边栏 WebView 之间的终端 I/O
   - xterm.js 终端渲染
   - 双向消息传递用于输入/输出

## 使用方法

1. 点击活动栏中的 OpenCode CLI Sidebar 图标
2. 终端视图激活时自动启动
3. 直接在侧边栏中与 OpenCode 交互

## 命令

### 基础命令

- **OpenCode CLI Sidebar: Start OpenCode** - 手动启动 OpenCode
- **OpenCode CLI Sidebar: Paste** - 粘贴文本到终端
- **OpenCode CLI Sidebar: Focus Terminal** - 聚焦侧边栏终端

### 文件引用命令

- **Send File Reference (@file)** (`Alt+A`) - 发送当前文件及行号
  - 无选中：`@filename`
  - 单行：`@filename#L10`
  - 多行：`@filename#L10-L20`
- **Send All Open File References** (`Cmd+Alt+A` / `Ctrl+Alt+A`) - 发送所有打开的文件引用
- **Send to Opencode** - 通过右键菜单发送选中文本或文件
- **Send to Active Terminal** - 发送选中文本到活动终端

### 键盘快捷键

| 快捷键                    | 功能             | 适用场景                  |
| ------------------------- | ---------------- | ------------------------- |
| `Alt+A`                    | 发送文件引用     | 编辑器或终端              |
| `Cmd+Alt+A` / `Ctrl+Alt+A` | 发送所有打开文件 | 编辑器或终端              |
| `Cmd+V` / `Ctrl+V`         | 粘贴             | 终端聚焦时                |
| `Ctrl+P`                   | 透传             | 终端聚焦时（透传）        |

### 右键菜单

- **资源管理器**: 右键任意文件或文件夹 → "Send to Opencode"
- **编辑器**: 右键任意位置 → "Send to Opencode"（仍走 `sendAtMention` 命令，带选区行号 `@file#L10-L20`，与 `Alt+A` 一致）
- **编辑器选项卡**: 右键任意编辑器选项卡 → "Send to Opencode"（发送当前活动编辑器的 `@file` 引用）

> 三处菜单均位于各自右键菜单的顶部，显示文字一致。编辑器菜单和 `Alt+A` 快捷键保留选区行号；资源管理器和选项卡菜单发送纯 `@file` 引用。

### 拖放

- 按住 **Shift** 拖动文件/文件夹到终端，以 `@file` 引用方式发送

## 客户端选择

工具栏 pill 是客户端选择器：

- **OpenCode**：由 `opencode.commandPath` 指定的 TypeScript CLI
- **OpenCode Native**：由 `opencode.nativeCommandPath` 指定的 Rust CLI（`opencode-native`，预览）

切换会写入 `opencode.client`、重启侧边栏终端，并保持共享后台服务继续运行。pill 旁的版本角标显示当前实际运行客户端的版本：OpenCode 显示 TypeScript CLI 版本，OpenCode Native 显示 `opencode-native` 版本。

首次激活时如果检测到 OpenCode Native，扩展会提示一次是否切换。之后仍可随时通过工具栏下拉或扩展设置中的“启动与命令行”调整。客户端与命令设置都支持用户级与工作区级；工具栏在已有工作区值时更新工作区，否则更新用户设置。

> 不再支持 OpenCode v1，请先升级到 v2。客户端探测只作提示：探测失败仍可选择，启动失败时会回退到 TypeScript 客户端并给出警告。

## OpenCode v2 快捷键

侧边栏工具栏会出现快捷键图标（在字体大小与设置之间）。

- 列出全部 OpenCode TUI 快捷键，支持搜索、状态筛选（已绑定 / 已修改 / 未绑定）和分类导航
- 读取 `~/.config/opencode/cli.json` 中的自定义绑定（`keybinds`）；已修改项会显示默认值
- 点击快捷键 chip（或双击行）打开编辑弹窗并录制新绑定
- 一个命令可绑定**多个快捷键**，可对单个绑定进行添加、替换、删除
- 绑定的按键若已被其他命令占用，会一次性列出全部冲突：选择**保留**可让多个命令共用该按键，选择**覆盖**会从其他命令中移除该按键
- Leader 序列（如先按 `Ctrl+X` 再按 `N`）通过先按 Leader 再按后续键录入
- 立即写回 `cli.json`：清空绑定写入 `none`，恢复默认则删除对应覆盖项
- 重置前会二次确认



## OpenCode 更新

扩展可以在侧边栏内更新 TypeScript 版 OpenCode CLI。OpenCode Native 不在此更新；版本角标会显示它当前安装的版本。

- **自动检查**：激活后不久在后台检查一次（npm 官方源优先，失败时回退 npmmirror 与腾讯云 npm 镜像），之后按 `update.checkIntervalHours` 小时的间隔定期检查；未发现更新时保持安静
- **手动检查**：在命令面板运行 `OpenCode CLI Sidebar: Check for OpenCode Updates` 命令，或使用设置菜单中的检查入口
- **版本角标**：发现新版本后，工具栏的版本号即更新入口；点击后先展示新版本的更新日志，再进入安装方式列表（curl/npm/pnpm/bun/yarn/vp/brew，自动标记检测到的与上次使用的安装方式）
- **进度与重启**：更新过程不会中断当前会话；对话框内展示步骤进度与实时命令输出，可最小化到工具栏进度行，完成后可选择立即重启终端切到新版本
- **nvm 自动处理**：在 nvm-windows 上自动执行所需的 `reshim`，遇到 nvm 防火墙拦截时自动信任并重试；自动处理失败时展示需要手动执行的命令
- **设置项**：`update.autoCheck`（默认 `true`）开关后台检查；`update.checkIntervalHours`（默认 `24`，最小 `1`）设置检查间隔



## OpenCode CLI 设置

快捷键按钮旁会出现 **OpenCode CLI 设置** 按钮（在快捷键与扩展设置之间），用于编辑 `cli.json` 中的 TUI 配置。

- 按分组展示：外观、输入与滚动、会话展示、标签、差异视图、终端、通知与声音、Mini 模式、调试与实验、插件
- 侧栏只用于定位到对应分组；内容区一次铺开全部设置
- 主题名称为下拉，选项含内置主题与 `themes/*.json` 自定义主题
- 开关/下拉即时保存；文本与数字失焦保存；滑杆松手保存
- 「快捷键绑定」分组为跳转链接，打开上方的 Keymap 弹窗
- OpenCode Native 额外提供两个独占选项：`session.footer_cost` 与 `session.context_ring`。
- 写回 `cli.json` 时保留其它字段；改回默认值会删除对应键



## WebDAV 配置同步

配置同步面板通过 WebDAV 服务器在多台设备之间同步 OpenCode 配置文件。`sync.preStartSync` 与扩展启动后的同步相互独立，默认关闭：它会让启动等待，必须能单独关闭。开启后，关键文件会在 OpenCode 启动前完成同步，包括 `opencode.json`、`cli.json` 与 oh-my-opencode-slim 配置；其余同步项 `AGENTS.md` 与 `skills/` 在启动后由后台补齐。若在 `sync.preStartSyncCooldownMinutes` 分钟内的冷却窗口里已经同步过，启动前同步会被跳过，默认 5 分钟；设为 0 表示每次启动都同步。点击侧边栏覆盖层或状态栏上的「跳过」，会中止本次同步，已完成的文件保留，下次启动时重新同步。开启启动前同步后，`sync.autoSyncOnStartup` 不再单独触发一次全量，避免同一份目录被扫描两遍。

## HTTP API 集成

扩展通过 HTTP API 与 OpenCode CLI 通信，实现可靠的双向通信：

### 功能

- **版本检查**：要求 OpenCode v2；`--version` 或有效的 v2 服务注册用于确认支持
- **自动发现**：从服务状态文件发现后台服务，失败时回退 `opencode service status`
- **健康检查**：使用 `GET /api/info`，发送命令前验证可用性
- **重试逻辑**：指数退避确保可靠通信
- **上下文共享**：可选择向 OpenCode 自动共享当前文件和选区

### 工作方式

**OpenCode v2：**

1. TUI 连接 OpenCode 后台服务，不再传入 `--port`
2. 扩展从服务状态文件读取服务地址与凭据（`~/.local/state/opencode/service.json`；Windows 下为 `AppData\Local\opencode\service.json` 或 `AppData\Roaming\opencode\service.json`），失败时回退到 `opencode service status`
3. 所有请求使用 HTTP Basic 认证（用户名 `opencode`，密码来自服务状态文件）
4. 健康检查使用 `GET /api/info`，工作区目录通过 `GET /api/location` 解析
5. v2 移除了 `/tui/append-prompt`，纯文本直接写入终端输入；编辑器上下文和文件附件通过独立的编辑器连接传递

## 自动上下文共享

启用后，扩展会在当前文件或选区变化时自动向 OpenCode 共享对应信息。关闭后停止共享新内容，不影响手动发送附件。如果 OpenCode 输入框下方仍显示编辑器上下文，请在发送前打开 OpenCode 命令面板（默认 Ctrl+P），选择 **Remove editor context**。这不会清除草稿或手动添加的附件。

关闭自动共享且文件发送方式为「路径文本」时，侧边栏不会占用编辑器连接。通道可用时，切回「附件」后 OpenCode 无需重启终端即可重新连接。

> **关于行号的说明**：扩展共享的是 1-based 行号（与 VS Code 显示的行号一致）。但 OpenCode 内部使用 0-based 行号，因此自动上下文中的 `#L52` 在 OpenCode 的上下文显示中可能表现为 `#51`。这是预期行为，并非 Bug。

## 配置

在 VS Code 设置中可用（`Cmd+,` / `Ctrl+,`）：

### 终端设置

| 设置                                   | 类型    | 默认值            | 描述                                      |
| -------------------------------------- | ------- | ----------------- | ----------------------------------------- |
| `opencode-cli-sidebar.fontSize`         | number  | `12`              | 终端字号（像素，6-25）                    |
| `opencode-cli-sidebar.fontFamily`       | string  | Nerd Font 字体栈* | 终端字体族                                |
| `opencode-cli-sidebar.autoFocusOnSend`  | boolean | `true`            | 发送文件引用后自动聚焦侧边栏              |
| `opencode-cli-sidebar.fileSendMode`     | string  | `"attachment"`    | 文件发送方式：`attachment` 以附件发送，失败或超限时回退路径文本；`path` 始终发送路径文本 |
| `opencode-cli-sidebar.fileReferenceTextFormat` | string | `"mention"` | 文本引用格式：`mention`（默认）、`code`（行内代码）、`compact` 或 `xml` |
| `opencode-cli-sidebar.fileAttachmentMaxKiB` | number | `32`          | 附件大小上限（KiB，1-64）；超过的文件改为发送 `@path` 路径文本；图片文件不受此限；目录清单超过所设上限时同样改为 `@path` 路径文本 |
| `opencode-cli-sidebar.fileAttachmentDirectoryMaxEntries` | number | `256` | 以附件发送目录时允许的最大直属条目数（1-1024）；超过的目录改为发送 `@path` 路径文本 |
| `opencode-cli-sidebar.fileAttachmentDirectoryMaxKiB` | number | `8` | 以附件发送的目录清单大小上限（KiB，1-64）；超过的目录清单改为发送 `@path` 路径文本 |
| `opencode-cli-sidebar.shellPath`        | string  | `""`              | 自定义 Shell 路径（空 = VS Code 默认）    |
| `opencode-cli-sidebar.shellArgs`        | array   | `[]`              | 自定义 Shell 参数                         |
| `opencode-cli-sidebar.sendKeybindingsToShell` | boolean | `true`       | 将 Ctrl/Cmd 快捷键发送到终端              |
| `opencode-cli-sidebar.focusIndicatorMode` | string | `"bottomBorder"` | 侧边栏获得键盘焦点时的指示样式：`off`、`bottomBorder` 或 `fullBorder` |
| `opencode-cli-sidebar.focusIndicatorBorderWidth` | number | `2` | 焦点指示器边框宽度（像素，1-8） |

\* 默认：`'JetBrainsMono Nerd Font', 'FiraCode Nerd Font', 'CascadiaCode NF', Menlo, monospace`

### HTTP API 设置

| 设置                                   | 类型    | 默认值  | 描述                                        |
| -------------------------------------- | ------- | ------- | ------------------------------------------- |
| `opencode-cli-sidebar.httpTimeout`      | number  | `5000`  | HTTP API 请求超时（毫秒，1000-30000）        |
| `opencode-cli-sidebar.autoShareContext` | boolean | `true`  | 自动共享当前文件和选区；不影响手动发送附件 |
| `opencode-cli-sidebar.contextDebounceMs` | number  | `500`   | 上下文更新防抖延迟（毫秒，100-5000）        |
| `opencode-cli-sidebar.clearEditorContextOnClose` | boolean | `false` | 关闭所有编辑器时清空缓存的编辑器上下文，避免新连接的 TUI 收到已失效的文件 |

### OpenCode 设置

| 设置                                        | 类型    | 默认值       | 描述                                       |
| ------------------------------------------- | ------- | ------------ | ------------------------------------------ |
| `opencode-cli-sidebar.opencode.client` | string | `"typescript"` | 启动的客户端：`typescript`（OpenCode）或 `rust`（OpenCode Native） |
| `opencode-cli-sidebar.opencode.commandPath` | string | `"opencode"` | 启动 TypeScript CLI 的命令或可执行文件路径 |
| `opencode-cli-sidebar.opencode.nativeCommandPath` | string | `"opencode-native"` | 启动 OpenCode Native 的命令或可执行文件路径 |
| `opencode-cli-sidebar.opencode.args` | array | `[]` | 传给所选客户端的额外参数 |
| `opencode-cli-sidebar.opencode.continueLastSession` | boolean | `true` | 在启动命令中追加 `-c` 参数，终端启动时续接上一次 OpenCode 会话 |
| `opencode-cli-sidebar.startup.coordinate`    | boolean | `true`       | 在多个 VS Code 窗口之间协调 OpenCode 后台服务的启动 |

### 高级设置

| 设置                                            | 类型   | 默认值                 | 描述                                     |
| ----------------------------------------------- | ------ | ---------------------- | ---------------------------------------- |
| `opencode-cli-sidebar.logLevel`                  | string | `"info"`               | 日志级别：`debug`、`info`、`warn`、`error` |
| `opencode-cli-sidebar.maxDiagnosticLength`       | number | `500`                  | 诊断消息最大长度（100-2000）              |
| `opencode-cli-sidebar.codeActionSeverities`      | array  | `["error", "warning"]` | 触发代码操作的诊断严重级别                |

### 通知设置

| 设置                                          | 类型    | 默认值        | 描述                                                                          |
| --------------------------------------------- | ------- | ------------- | ----------------------------------------------------------------------------- |
| `opencode-cli-sidebar.notify.enabled`         | boolean | `true`        | OpenCode 需要关注时弹出系统原生通知                                           |
| `opencode-cli-sidebar.notify.skipWhenFocused` | boolean | `true`        | 当前 VS Code 窗口处于前台时不通知；切换到其他程序或其他 VS Code 窗口后才通知  |
| `opencode-cli-sidebar.notify.focusRule`       | string  | `"unfocused"` | `unfocused`：仅在侧边栏终端未聚焦时通知；`always`：每个已启用事件都通知（关闭 `skipWhenFocused` 时生效） |
| `opencode-cli-sidebar.notify.onDone`          | boolean | `true`        | 会话结束或被中断时通知                                                        |
| `opencode-cli-sidebar.notify.onError`         | boolean | `true`        | 会话失败时通知（额度类错误不通知）                                            |
| `opencode-cli-sidebar.notify.onInput`         | boolean | `true`        | OpenCode 请求权限或用户输入时通知                                             |
| `opencode-cli-sidebar.notify.sound`           | boolean | `false`       | 播放系统通知提示音；关闭则静音                                                |
| `opencode-cli-sidebar.notify.duration`        | string  | `"auto"`      | `auto`：会话耗时达到阈值发长通知，否则发短通知；`long`：始终长通知；`short`：始终短通知 |
| `opencode-cli-sidebar.notify.longAfterSeconds`| number  | `300`         | `auto` 模式下，会话耗时达到该秒数时发送长通知                                 |

以上设置对应侧边栏设置弹窗中的「通知」分组，该分组还带「发送测试通知」按钮。通知由扩展监听 OpenCode v2 事件流后直接发送（Windows toast、macOS `osascript`、Linux `notify-send`），不经过终端，因此不依赖所配置的 shell 与终端实现。点击 Windows 通知会聚焦侧边栏。原生通知不可用时会回退为 VS Code 通知。

### Magpie 联动

| 设置                                            | 类型   | 默认值                 | 描述                                     |
| ----------------------------------------------- | ------ | ---------------------- | ---------------------------------------- |
| `opencode-cli-sidebar.magpie.waitForStartup`     | boolean | `false`               | 启动 OpenCode 前等待本机 magpie 服务就绪  |
| `opencode-cli-sidebar.magpie.baseUrl`            | string | `"http://127.0.0.1:3425/v1"` | magpie 服务的基础地址              |
| `opencode-cli-sidebar.magpie.probePath`          | string | `"/models"`            | 追加在基础地址后的探活路径                |
| `opencode-cli-sidebar.magpie.waitTimeoutSeconds` | number | `180`                  | 等待 magpie 的最长秒数（5-1800）          |
| `opencode-cli-sidebar.magpie.pollIntervalMs`     | number | `1000`                 | 两次探活之间的间隔（毫秒，200-5000）      |

以上设置对应侧边栏设置弹窗中的「Magpie 联动」分组。magpie 是本机的 OpenAI 兼容模型网关。开启 `magpie.waitForStartup` 后，启动会等待配置的端点响应或 `magpie.waitTimeoutSeconds` 到期。任意 HTTP 响应都视为服务可达，包括鉴权失败，因为这说明进程已在监听。侧边栏覆盖层会显示等待状态并提供「跳过」（也可通过 `opencode-cli-sidebar.skipMagpieWait` 命令触发），立即启动 OpenCode。超时会写入日志并以警告提示，启动始终会继续。该设置默认关闭。

### 示例配置

```json
{
  "opencode-cli-sidebar.fontSize": 12,
  "opencode-cli-sidebar.fontFamily": "'JetBrainsMono Nerd Font', monospace",
  "opencode-cli-sidebar.httpTimeout": 5000,
  "opencode-cli-sidebar.autoShareContext": true,
  "opencode-cli-sidebar.startup.coordinate": true,
  "opencode-cli-sidebar.opencode.client": "typescript",
  "opencode-cli-sidebar.opencode.commandPath": "opencode"
}
```

## 安装

### 从源码构建

1. 克隆仓库：

```bash
git clone https://github.com/sage-z-cn/opencode-cli-sidebar.git
cd opencode-cli-sidebar
```

2. 安装依赖：

```bash
npm install
```

3. 构建扩展：

```bash
npm run install-ext
```

4. 打包扩展：

```bash
npx @vscode/vsce package
```

5. 在 VS Code 中安装：

- 打开 VS Code
- 打开扩展面板（`Cmd+Shift+X` / `Ctrl+Shift+X`）
- 点击"..."菜单 → "从 VSIX 安装"
- 选择生成的 `.vsix` 文件

## 许可证

MIT — 详见 [LICENSE](LICENSE)。
