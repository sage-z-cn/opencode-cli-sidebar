# OpenCode 在 Windows 上的系统通知

> 适用版本：OpenCode v2.6.7、OpenTUI 0.9.18、Windows Terminal 稳定版 1.25.3131.0。
> 核实日期：2026-12-25。终端与 OpenCode 的版本都会影响结论，升级后需重新核实。

## 结论

OpenCode 能发系统通知，但它不调用 Windows 通知 API，而是给终端发 OSC 转义序列，弹不弹由终端决定。

Windows Terminal 稳定版不认这些序列，所以在默认环境下不会弹窗。要弹窗，需要换用 Windows Terminal Preview 1.26+ 并手动开启，或者写插件直接调 PowerShell。

## 内置通知

配置位置：`~/.config/opencode/cli.json`。

```json
{
  "attention": {
    "notifications": true,
    "sound": false
  }
}
```

| 设置                        | 取值           | 含义                                                                                                             |
| --------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `attention.notifications` | boolean        | 显示系统通知，通常在终端未聚焦时。默认 `false`。                                                               |
| `attention.sound`         | boolean        | 播放提示音。默认 `false`。                                                                                     |
| `attention.volume`        | `0` 到 `1` | 提示音音量。                                                                                                     |
| `attention.sound_pack`    | string         | 提示音包 ID。                                                                                                    |
| `attention.sounds`        | object         | 按事件覆盖提示音文件，事件为 `default`、`question`、`permission`、`error`、`done`、`subagent_done`。 |

行为要点：

- **触发时机**：会话结束（完成或被中断）、会话失败（部分额度类错误除外）、需要权限、需要用户输入。
- **默认规则**：只在终端窗口失焦时弹通知。
- **子代理结束**：只播放提示音，不弹通知。若 `attention.sound` 为 `false`，子代理结束时没有任何提醒。
- **焦点前提**：终端必须支持焦点上报（DECSET 1004）。终端从未上报过焦点时，依赖焦点规则的通知会被跳过。
- **关闭内置通知**：在 `cli.json` 的 `plugins` 数组里加 `"-opencode.notifications"`。

## 工作机制

链路：内置 TUI 插件 `opencode.notifications` → `attention` 请求 → OpenTUI `App.notify` → 终端。

OpenTUI 按以下顺序选择协议，前者优先：

1. `OPENTUI_NOTIFICATION_PROTOCOL` 环境变量覆盖。
2. OSC 99 与 iTerm2 的能力查询应答。
3. XTVERSION 上报的终端身份。
4. 环境变量启发式判断。

| 协议    | 选用该协议的终端                                                              |
| ------- | ----------------------------------------------------------------------------- |
| OSC 99  | Kitty、foot                                                                   |
| OSC 777 | Ghostty、WezTerm、Warp、hterm、Blink、Contour、VTE 系、rxvt、Windows Terminal |
| OSC 9   | iTerm、Apple Terminal                                                         |

- 检测到 `WT_SESSION` 时选用 OSC 777。
- 发送接口返回成功只表示已选中协议并写入输出，不代表终端真的显示了通知。

## Windows Terminal 的支持情况

| 版本                                     | OSC 777 通知   | 说明                                            |
| ---------------------------------------- | -------------- | ----------------------------------------------- |
| 稳定版 1.25.x（截至 2026-12-25）         | 不支持         | 也不支持 iTerm 式的 OSC 9，强制换协议同样无效。 |
| Preview 1.26（v1.26.2734.0 起，2026-10） | 支持，默认关闭 | 需在 profile 中开启；窗口处于聚焦状态时不弹。   |

焦点上报（DECSET 1004）自 Windows Terminal 1.14 起支持，OpenCode 的失焦判定在 Windows Terminal 中可用。

## 让通知弹出来的方法

### 方法一：换用 Windows Terminal Preview 1.26+

在 Preview 的 `settings.json` 中为 profile 开启：

```json
{
  "profiles": {
    "defaults": {
      "compatibility": {
        "allowOSC777": true
      }
    }
  }
}
```

点击通知会把发出通知的窗口带到前台。通知内容仍然只在窗口失焦时出现。

### 方法二：用 server 插件调 PowerShell 弹原生 toast

这条路不依赖终端，任何终端下都能弹。此方案尚未实测。

订阅事件的写法：

```ts
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "windows-toast",
  setup(ctx) {
    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["permission.asked", "session.execution.succeeded", "session.execution.failed"],
        signal: controller.signal,
      })) {
        // 在这里调用 PowerShell 弹出 toast
      }
    })()
    return () => controller.abort()
  },
})
```

### 方法三：改用提示音

把 `attention.sound` 设为 `true`。提示音不经过终端转义序列，在 Windows 上的实际效果未验证。

## 本扩展内的通知（VS Code 扩展）

扩展启动的 OpenCode 跑在自带的 xterm.js 6.0.0 里（配置的 `shellPath` 只是 PTY 后面的 shell），所以文档上面的终端结论不适用，但弹窗同样不会出现：xterm.js 不认 OSC 777 / 9 / 99 / 7501；xterm.js 不应答 XTVERSION 与 OSC 99 / iTerm2 能力查询，环境里也没有 `WT_SESSION` / `TERM_PROGRAM` / `TERM_FEATURES`，OpenTUI 因此选不出通知协议，连序列都不会发；另外 ConPTY 把 `CSI I` / `CSI O` 转成 `FOCUS_EVENT` 记录，Bun 的 stdin 和 OpenTUI Rust 的 Windows 输入解码都丢弃它，OpenCode 的焦点始终是 `Unknown`，默认的"失焦才弹"规则会被 `FocusUnknown` 跳过。

扩展因此自行发通知，不经过终端：

- `NotificationService` 订阅 v2 服务的 SSE 事件流 `GET /api/event?types=...`（与 server 插件同一事件源），复用内置 `opencode.notifications` 插件的规则（权限/表单去重、额度类错误不通知、失败抑制随后的完成、子代理不通知、等待运行中的直接子会话），并通过 `GET /api/session/:id` 与 `GET /api/session/active` 取会话标题、父会话与运行中子会话。
- 焦点判定由扩展自己完成：默认 `notify.skipWhenFocused` 为开，当前 VS Code 窗口处于前台时不弹通知（无论焦点在侧边栏还是编辑器），只有切到其他程序或其他 VS Code 窗口才弹；关闭后按 `notify.focusRule` 判定：`unfocused`（默认）时仅在侧边栏未聚焦时弹，`always` 时总是弹。侧边栏焦点由 webview 上报 `webviewFocus`。
- 完成与失败通知会在正文后附加本次执行耗时（如 `（01:23）`），优先取 SSE 的 `execution.started` 与结束事件时间戳，缺失时用会话 API 的 `time.busy` / `time.idle`。
- 通知标题带工作区名称前缀（`<工作区> · <会话名>`），多窗口时能分辨来源；每个窗口只处理 `location.directory` 位于本窗口打开文件夹（`vscode.workspace.workspaceFolders`）内的会话，标题取匹配文件夹或会话目录的 basename，不依赖实例槽位目录。需要输入响应的通知以会话名作标题，只有会话没有标题时才退回表单标题（如 `Questions`）。
- 通知停留时长由 `notify.duration` 控制：`auto`（默认）按会话耗时判断，达到 `notify.longAfterSeconds`（默认 300 秒，即 5 分钟）发长通知，否则发短通知；输入类通知没有会话耗时，一律短通知。`long` / `short` 为强制指定。Windows 映射为 toast 的 `duration="long"`（省略即默认短通知），Linux 映射为 `notify-send -t`（5000 / 25000 ms）；macOS 由系统设置决定，无法由程序控制。
- 展示走系统原生通知：Windows 用 Windows PowerShell 5.1 + WinRT Toast（AppUserModelID 优先匹配 `vscode.env.appName` 对应的开始菜单项，找不到则回退 PowerShell 自带 ID；点击 toast 通过 `vscode://` 协议激活聚焦侧边栏），macOS 用 `osascript`，Linux 用 `notify-send`；原生通知不可用时回退为 VS Code 通知。
- 多窗口去重：`NotificationClaimStore` 在系统临时目录的共享文件夹下用独占文件创建为每个事件 ID 认领一次（跨 profile / VS Code 发行版），只有一个满足条件的窗口会弹。
- 设置位于扩展设置的「通知」页签（`opencode-cli-sidebar.notify.*`），并提供「发送测试通知」按钮。
- 提示音仍由 TUI 自己播放（`attention.sound`，不走终端序列），与扩展通知的 `notify.sound` 相互独立。

## 排查

- `OPENTUI_NOTIFICATION_PROTOCOL` 可取 `osc9`、`osc777`、`osc99` 强制指定协议，取 `none`、`0`、`false`、`off` 关闭。在 Windows Terminal 稳定版下指定任何协议都无效。
- `OPENTUI_NOTIFICATIONS=0` 可关闭通知。

## 来源

- [OpenCode CLI 设置文档](https://opencode.ai/docs/cli/config/)：`attention` 各项设置。
- [OpenCode TUI 插件文档](https://opencode.ai/docs/build/plugins/cli/)：`context.attention.notify`。
- [OpenCode server 插件文档](https://opencode.ai/docs/build/plugins/server/)：`ctx.event.subscribe`。
- [OpenTUI 通知文档 v0.9.18](https://github.com/anomalyco/opentui/blob/v0.9.18/packages/web/src/content/docs/core-concepts/notifications.mdx)：协议选择与终端对应关系。
- [Windows Terminal Preview v1.26.2734.0 发行说明](https://github.com/microsoft/terminal/releases/tag/v1.26.2734.0)：OSC 777 支持与默认关闭。
- [Windows Terminal v1.14.1861.0 发行说明](https://github.com/microsoft/terminal/releases/tag/v1.14.1861.0)：焦点事件透传。
- OpenCode 源码 `packages/cli-rs/crates/tui/src/` 下的 `features/attention/notify.rs`、`features/attention/focus.rs`、`plugins/notifications.rs`。
