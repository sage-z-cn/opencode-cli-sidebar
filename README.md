# OpenCode CLI Sidebar

[![Visual Studio Marketplace](https://vsmarketplacebadges.dev/version-short/sagez.opencode-cli-sidebar.svg)](https://marketplace.visualstudio.com/items?itemName=sagez.opencode-cli-sidebar)

[中文文档](https://github.com/sage-z-cn/opencode-cli-sidebar/blob/main/README.zh-cn.md)

Embed the OpenCode AI coding agent in the VS Code sidebar with full terminal management.

![OpenCode CLI Sidebar screenshot](screenshot/screenshot.webp)

## Features

- **Auto-launch**: Start OpenCode in the sidebar when the view opens.
- **Client selector**: Switch between OpenCode and OpenCode Native from the toolbar; the version badge follows the running client.
- **Full TUI**: xterm.js + WebGL terminal with focused single-session instance switching.
- **Context sharing**: Share open files and selections automatically.
- **References & shortcuts**: Send `@file#L10-L20` references with `Alt+A`, or all open files with `Cmd/Ctrl+Alt+A`.
- **Code actions**: Fix errors and warnings directly from the editor.
- **Send anything**: Paste images, drag files with Shift, or use the Explorer, Editor, and tab context menus.
- **Secondary sidebar**: Dock the terminal beside the editor for split-screen workflows.
- **Keymap & CLI settings**: Edit TUI keybinds and `cli.json` options from the sidebar.
- **Native notifications**: Get an OS notification when a session finishes, fails, or needs input, even though the embedded terminal ignores OpenCode's notification sequences.
- **Configurable**: Command, arguments, font, shell, HTTP timeout, and more.
- **magpie startup gate**: Optionally wait for the local magpie gateway before launching, with a bounded timeout and a skip action.

## Architecture

This extension provides a **sidebar-only** terminal experience. OpenCode runs embedded in the VS Code sidebar Activity Bar, not in the native VS Code terminal panel.

### Communication Architecture

The extension uses a hybrid communication approach:

1. **HTTP API**: Primary communication channel with OpenCode CLI

   - OpenCode v2 only; v1 is no longer supported
   - Connects to the OpenCode background service (discovered from its service state file) with Basic authentication
2. **WebView Messaging**: Terminal I/O between extension host and sidebar WebView

   - xterm.js for terminal rendering
   - Bidirectional message passing for input/output

## Usage

1. Click the OpenCode CLI Sidebar icon in the Activity Bar (sidebar)
2. The terminal automatically starts when the view is activated
3. Interact with OpenCode directly in the sidebar

## Commands

### Basic Commands

- **OpenCode CLI Sidebar: Start OpenCode** - Manually start OpenCode
- **OpenCode CLI Sidebar: Paste** - Paste text into the terminal
- **OpenCode CLI Sidebar: Focus Terminal** - Focus the sidebar terminal

### File Reference Commands

- **Send File Reference (@file)** (`Alt+A`) - Send current file with line numbers
  - No selection: `@filename`
  - Single line: `@filename#L10`
  - Multiple lines: `@filename#L10-L20`
- **Send All Open File References** (`Cmd+Alt+A` / `Ctrl+Alt+A`) - Send all open file references
- **Send to Opencode** - Send selected text or file from context menu to the OpenCode terminal
- **Send to Active Terminal** - Send selected text to the active terminal

### Keyboard Shortcuts

| Shortcut                       | Command             | Context                        |
| ------------------------------ | ------------------- | ------------------------------ |
| `Alt+A`                      | Send File Reference | Editor or Terminal             |
| `Cmd+Alt+A` / `Ctrl+Alt+A` | Send All Open Files | Editor or Terminal             |
| `Cmd+V` / `Ctrl+V`         | Paste               | Terminal focused               |
| `Ctrl+P`                     | Pass through        | Terminal focused (passthrough) |

### Context Menu Options

- **Explorer**: Right-click any file or folder → "Send to Opencode"
- **Editor**: Right-click anywhere → "Send to Opencode" (still sends `@file` with selection line numbers via the `sendAtMention` command, identical to `Alt+A`)
- **Editor Tab**: Right-click any editor tab → "Send to Opencode" (sends the active editor's `@file` reference)

> All three menus appear at the top of their respective context menus with the same label. The Editor menu and `Alt+A` shortcut preserve selection line numbers (`@file#L10-L20`); the Explorer and Tab menus send plain `@file` references.

### Drag & Drop

- Hold **Shift** and drag files/folders to the terminal to send as `@file` references

## Client Selection

The toolbar pill is a client selector:

- **OpenCode**: the TypeScript CLI configured by `opencode.commandPath`
- **OpenCode Native**: the Rust CLI configured by `opencode.nativeCommandPath` (`opencode-native`, preview)

Switching writes `opencode.client`, restarts the sidebar terminal, and keeps the shared background service running. The version badge next to the pill shows the running client's version: the TypeScript CLI's version for OpenCode, or the `opencode-native` version for OpenCode Native.

When OpenCode Native is detected on first activation, the extension offers a one-time switch. The same choice is always available from the toolbar dropdown and from **Startup and command line** in the extension settings. The client and command settings support user and workspace scope; the toolbar updates the workspace value when one already exists, otherwise the user value.

> OpenCode v1 is no longer supported. Upgrade to v2 before using this extension. Detection is advisory: a client that cannot be probed is still selectable, and a failed launch falls back to the TypeScript client with a warning.

## OpenCode v2 Keymap

A keymap icon appears in the sidebar toolbar (between font size and settings).

- Lists all OpenCode TUI shortcuts with search, status filter (bound / modified / unbound), and category navigation
- Shows custom bindings from `~/.config/opencode/cli.json` (`keybinds`); modified entries display the default value
- Click a key chip (or double-click a row) to open the editor and record a new binding
- A command can have **multiple shortcuts**; add, replace, or delete individual bindings
- Binding a key another command already uses lists every conflict at once: **Keep** allows multiple commands to share the key, **Overwrite** removes it from the other commands
- Leader sequences (for example `Ctrl+X` then `N`) are recorded by pressing Leader then the follow-up key
- Saves back to `cli.json` immediately; empty bindings write `none`, and restoring defaults removes the override key
- Reset requires confirmation

## OpenCode Updates

The extension can update the TypeScript OpenCode CLI from the sidebar. OpenCode Native is not updated here; the version badge shows its installed version instead.

- **Auto check**: checks the official npm registry (falling back to the npmmirror and Tencent npm mirrors) in the background shortly after activation and then every `update.checkIntervalHours` hours; silent unless an update is found
- **Manual check**: run the `OpenCode CLI Sidebar: Check for OpenCode Updates` command from the Command Palette, or use the check item in the settings menu
- **Version badge**: when an update is available, the toolbar version pill becomes the update entry; clicking it opens the new version's release notes first, then the install-method list (curl/npm/pnpm/bun/yarn/vp/brew, detected and last-used methods are marked)
- **Progress and restart**: updates run without stopping your session; the dialog shows step progress and live command output, can be minimized to the toolbar line, and offers restarting the terminal onto the new version afterwards
- **nvm handling**: on nvm-windows the required `reshim` runs automatically, and nvm firewall blocks are trusted and retried automatically; if the automatic fix fails, the commands to run manually are shown
- **Settings**: `update.autoCheck` (default `true`) enables the background check; `update.checkIntervalHours` (default `24`, minimum `1`) sets the interval

## OpenCode CLI Settings

An **OpenCode CLI Settings** button appears next to the keymap button (between keymap and extension settings) for editing TUI options in `cli.json`.

- Grouped views: appearance, input & scroll, session, tabs, diff, terminal, notifications & sound, Mini mode, debug & experimental, plugins
- The side nav only jumps to a group; the content area stacks all settings
- Theme name is a dropdown with built-in themes plus `themes/*.json` custom themes
- Toggles/dropdowns save immediately; text and number fields save on blur; sliders save on release
- The Keybindings group is a jump link that opens the Keymap modal
- Rust Native adds two native-only options: `session.footer_cost` and `session.context_ring`.
- Writes preserve other `cli.json` fields; restoring a default removes that key

## WebDAV Config Sync

The config sync panel keeps OpenCode configuration files in sync across devices through a WebDAV server. `sync.preStartSync` is independent of the startup reconcile and is off by default: it makes the launch wait, so it must be switchable on its own. When enabled, the key files (`opencode.json`, `cli.json`, and the oh-my-opencode-slim config) sync before OpenCode starts, and the remaining items (`AGENTS.md`, `skills/`) are reconciled in the background afterwards. The launch sync is skipped when it already ran within `sync.preStartSyncCooldownMinutes` minutes, default `5`; `0` syncs on every launch. Clicking **Skip** in the sidebar overlay or the status-bar entry aborts the running pass: files already transferred are kept, and the next launch syncs again. With launch sync on, `sync.autoSyncOnStartup` no longer triggers its own pass, so the same tree is not scanned twice.

## HTTP API Integration

The extension communicates with OpenCode CLI via an HTTP API for reliable bidirectional communication:

### Features

- **Version Check**: Requires OpenCode v2; `--version` or a valid v2 service registration confirms support
- **Auto-Discovery**: Discovers the background service from its state file, with `opencode service status` as fallback
- **Health Checks**: `GET /api/info` validates availability before sending commands
- **Retry Logic**: Exponential backoff for reliable communication
- **Context Sharing**: Optionally shares the active file and selection with OpenCode

### How It Works

**OpenCode v2:**

1. The TUI attaches to the OpenCode background service; no `--port` is passed
2. The extension reads the service URL and credentials from the service state file (`~/.local/state/opencode/service.json`; on Windows `AppData\Local\opencode\service.json` or `AppData\Roaming\opencode\service.json`), falling back to `opencode service status`
3. All requests use HTTP Basic auth (user `opencode`, password from the service state file)
4. Health checks use `GET /api/info`; workspace directories are resolved via `GET /api/location`
5. `/tui/append-prompt` was removed in v2, so plain-text sends go directly to terminal input. Editor context and file attachments use a separate editor connection.

### Configuration

```json
{
  "opencode-cli-sidebar.httpTimeout": 5000,
  "opencode-cli-sidebar.autoShareContext": true
}
```

## Auto-Context Sharing

When enabled, the extension automatically shares the active file and selection with OpenCode as they change. Turning this off stops new updates and does not affect manual attachments. If editor context is still shown below the OpenCode prompt, open the OpenCode command palette (Ctrl+P by default) and choose **Remove editor context** before sending. This keeps your draft and manual attachments intact.

If automatic sharing is off and the file send mode is **Path text**, the sidebar does not reserve an editor connection. When the channel is available, switching back to **Attachment** lets OpenCode reconnect without restarting the terminal.

> **Note on line numbers**: The extension shares 1-based line numbers (matching VS Code's displayed line numbers). However, OpenCode internally uses 0-based line numbers, so auto-context references like `#L52` may appear as `#51` inside OpenCode's context display. This is expected behavior, not a bug.

## Configuration

Available settings in VS Code settings (`Cmd+,` / `Ctrl+,`):

### Terminal Settings

| Setting                                            | Type    | Default            | Description                                                                                       |
| -------------------------------------------------- | ------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| `opencode-cli-sidebar.fontSize`                  | number  | `12`             | Terminal font size in pixels (6-25)                                                               |
| `opencode-cli-sidebar.fontFamily`                | string  | Nerd Font stack\*  | Terminal font family                                                                              |
| `opencode-cli-sidebar.autoFocusOnSend`           | boolean | `true`           | Auto-focus sidebar after sending file references                                                  |
| `opencode-cli-sidebar.fileSendMode`              | string  | `"attachment"`   | File send method: `attachment` (falls back to path text) or `path`                            |
| `opencode-cli-sidebar.fileReferenceTextFormat`   | string  | `"mention"`      | Text reference style: `mention` (default), `code` (inline code), `compact`, or `xml` |
| `opencode-cli-sidebar.fileAttachmentMaxKiB`      | number  | `32`             | Max file size sent as an attachment in KiB (1-64); larger files go as `@path` text. Image files are exempt; directory listings over the configured caps go as `@path` text |
| `opencode-cli-sidebar.fileAttachmentDirectoryMaxEntries` | number | `256` | Max direct entries listed when a directory is sent as an attachment (1-1024); larger listings go as `@path` text |
| `opencode-cli-sidebar.fileAttachmentDirectoryMaxKiB`    | number | `8`   | Max directory listing size sent as an attachment in KiB (1-64); larger listings go as `@path` text |
| `opencode-cli-sidebar.shellPath`                 | string  | `""`             | Custom shell path (empty = VS Code default)                                                       |
| `opencode-cli-sidebar.shellArgs`                 | array   | `[]`             | Custom shell arguments                                                                            |
| `opencode-cli-sidebar.sendKeybindingsToShell`    | boolean | `true`           | Send Ctrl/Cmd shortcuts to terminal                                                               |
| `opencode-cli-sidebar.focusIndicatorMode`        | string  | `"bottomBorder"` | Focus indicator when the sidebar has keyboard focus: `off`, `bottomBorder`, or `fullBorder` |
| `opencode-cli-sidebar.focusIndicatorBorderWidth` | number  | `2`              | Focus indicator border width in pixels (1-8)                                                      |

\* Default: `'JetBrainsMono Nerd Font', 'FiraCode Nerd Font', 'CascadiaCode NF', Menlo, monospace`

### HTTP API Settings

| Setting                                    | Type    | Default  | Description                                      |
| ------------------------------------------ | ------- | -------- | ------------------------------------------------ |
| `opencode-cli-sidebar.httpTimeout`       | number  | `5000` | HTTP API request timeout in ms (1000-30000)      |
| `opencode-cli-sidebar.autoShareContext`  | boolean | `true` | Auto-share the active file and selection; does not affect manual file attachments |
| `opencode-cli-sidebar.contextDebounceMs` | number  | `500`  | Debounce delay for context updates (100-5000 ms) |
| `opencode-cli-sidebar.clearEditorContextOnClose` | boolean | `false` | Clear the cached editor context when no editor is open so a newly connected TUI does not receive a stale file |

### OpenCode Settings

| Setting                                               | Type    | Default               | Description                                                               |
| ----------------------------------------------------- | ------- | --------------------- | ------------------------------------------------------------------------- |
| `opencode-cli-sidebar.opencode.client`              | string  | `"typescript"`      | Client to launch: `typescript` (OpenCode) or `rust` (OpenCode Native) |
| `opencode-cli-sidebar.opencode.commandPath`         | string  | `"opencode"`        | Command or executable path used to launch the TypeScript CLI              |
| `opencode-cli-sidebar.opencode.nativeCommandPath`   | string  | `"opencode-native"` | Command or executable path used to launch OpenCode Native                 |
| `opencode-cli-sidebar.opencode.args`                | array   | `[]`                | Extra arguments passed to the selected client                             |
| `opencode-cli-sidebar.opencode.continueLastSession` | boolean | `true`              | Append `-c` to the launch command to continue the last OpenCode session when the terminal starts |
| `opencode-cli-sidebar.startup.coordinate`           | boolean | `true`              | Coordinate OpenCode background service startup across VS Code windows     |

### Advanced Settings

| Setting                                       | Type   | Default                  | Description                                         |
| --------------------------------------------- | ------ | ------------------------ | --------------------------------------------------- |
| `opencode-cli-sidebar.logLevel`             | string | `"info"`               | Log level: `debug`, `info`, `warn`, `error` |
| `opencode-cli-sidebar.maxDiagnosticLength`  | number | `500`                  | Maximum length of diagnostic messages (100-2000)    |
| `opencode-cli-sidebar.codeActionSeverities` | array  | `["error", "warning"]` | Diagnostic severities that trigger code actions     |

### Notification Settings

| Setting                                          | Type    | Default        | Description                                                                 |
| ------------------------------------------------ | ------- | -------------- | --------------------------------------------------------------------------- |
| `opencode-cli-sidebar.notify.enabled`           | boolean | `true`         | Show a native system notification when OpenCode needs attention             |
| `opencode-cli-sidebar.notify.skipWhenFocused`   | boolean | `true`         | Do not notify while this VS Code window is in the foreground; notify after switching to another app or another VS Code window |
| `opencode-cli-sidebar.notify.focusRule`         | string  | `"unfocused"`  | `unfocused`: notify only while the sidebar terminal is not focused; `always`: notify for every enabled event (applies when `skipWhenFocused` is off) |
| `opencode-cli-sidebar.notify.onDone`            | boolean | `true`         | Notify when a session finishes or is interrupted                            |
| `opencode-cli-sidebar.notify.onError`           | boolean | `true`         | Notify when a session fails (usage-limit errors are skipped)                |
| `opencode-cli-sidebar.notify.onInput`           | boolean | `true`         | Notify when OpenCode asks for permission or user input                      |
| `opencode-cli-sidebar.notify.sound`             | boolean | `false`        | Let the system play its notification sound; off keeps notifications silent  |
| `opencode-cli-sidebar.notify.duration`          | string  | `"auto"`       | `auto`: long when the session took at least the threshold, short otherwise; `long`: always long; `short`: always short |
| `opencode-cli-sidebar.notify.longAfterSeconds`  | number  | `300`          | Under `auto`, sessions taking at least this many seconds send a long notification |

These settings are grouped under **Notifications** in the in-sidebar settings dialog, which also has a **Send test notification** button. The extension sends the notification itself from OpenCode's v2 event feed (Windows toast, macOS `osascript`, Linux `notify-send`), so it does not depend on the terminal emulator or the shell. Clicking a Windows toast focuses the sidebar. When the native notifier is unavailable, the extension falls back to a VS Code notification.

### Magpie Integration

| Setting                                            | Type    | Default                        | Description                                                |
| -------------------------------------------------- | ------- | ------------------------------ | ---------------------------------------------------------- |
| `opencode-cli-sidebar.magpie.waitForStartup`     | boolean | `false`                      | Wait for the local magpie service before starting OpenCode |
| `opencode-cli-sidebar.magpie.baseUrl`            | string  | `"http://127.0.0.1:3425/v1"` | magpie service base URL                                    |
| `opencode-cli-sidebar.magpie.probePath`          | string  | `"/models"`                  | Readiness probe path appended to the base URL              |
| `opencode-cli-sidebar.magpie.waitTimeoutSeconds` | number  | `180`                        | Longest wait for magpie in seconds (5-1800)                |
| `opencode-cli-sidebar.magpie.pollIntervalMs`     | number  | `1000`                       | Delay between readiness probes in ms (200-5000)            |

These settings are grouped under **Magpie integration** in the in-sidebar settings dialog. magpie is a local OpenAI-compatible model gateway. With `magpie.waitForStartup` on, a launch parks until the configured endpoint answers or `magpie.waitTimeoutSeconds` elapses. Any HTTP response counts as reachable, including an authorization error, because it proves the process is listening. The sidebar overlay shows the wait and offers **Skip** (also available as the `opencode-cli-sidebar.skipMagpieWait` command) to start OpenCode immediately. A timeout is logged and shown as a warning, and the launch always continues. The setting is off by default.

### Example Configuration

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

## Installation

### From Source

1. Clone the repository:

```bash
git clone https://github.com/sage-z-cn/opencode-cli-sidebar.git
cd opencode-cli-sidebar
```

2. Install dependencies:

```bash
npm install
```

3. Build the extension:

```bash
npm run compile
```

4. Package the extension:

```bash
npx @vscode/vsce package
```

5. Install in VS Code:

- Open VS Code
- Go to Extensions (`Cmd+Shift+X` / `Ctrl+Shift+X`)
- Click "..." menu → "Install from VSIX"
- Select the generated `.vsix` file

## License

MIT — see [LICENSE](LICENSE) for details.
