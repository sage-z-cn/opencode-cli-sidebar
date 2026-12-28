/**
 * Native OS notification delivery.
 *
 * VS Code's own notification API renders in-window toasts and does not turn an
 * extension's `showInformationMessage` into an OS notification while the
 * window is unfocused, so attention events are sent straight to the platform:
 *   - Windows: a WinRT toast rendered through Windows PowerShell 5.1
 *     (PowerShell 7 cannot load the WinRT projection types without extra
 *     modules)
 *   - macOS:   `osascript -e 'display notification ...'`
 *   - Linux:   `notify-send`
 */
import { spawn } from "node:child_process";

export type NotificationDuration = "short" | "long";

export interface SystemNotification {
  title: string;
  body: string;
  /**
   * Keep the notification silent. Defaults to silent; pass `false` to let the
   * system play its notification sound (Windows only).
   */
  silent?: boolean;
  /** Protocol URI opened when the notification is clicked (Windows only). */
  onClickUri?: string;
  /** How long the toast stays on screen. Defaults to the platform's short toast. */
  duration?: NotificationDuration;
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number },
) => Promise<CommandResult>;

export interface SystemNotifierOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /**
   * Product name, e.g. `vscode.env.appName`. On Windows it is matched against
   * installed Start Menu entries to find an AppUserModelID that Windows
   * accepts for toasts; without a match the built-in PowerShell ID is used.
   */
  appName?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
}

export const DEFAULT_NOTIFICATION_TITLE = "OpenCode";

/**
 * Windows PowerShell's own AppUserModelID. Every Windows 10/11 install has a
 * Start Menu entry with this ID, so toasts always display (shown as
 * "Windows PowerShell" unless an app-specific ID resolves).
 */
export const WINDOWS_POWERSHELL_APP_ID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

const TITLE_LIMIT = 80;
const MESSAGE_LIMIT = 240;
const DEFAULT_TIMEOUT_MS = 10_000;
/** Linux short/long toast timeouts passed to `notify-send -t` (ms). */
const SHORT_TOAST_MS = 5_000;
const LONG_TOAST_MS = 25_000;

/** Strips control characters, joins whitespace and truncates to `limit` code points. */
export function normalizeNotificationText(
  value: string,
  limit: number,
): string {
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, limit).join("");
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Builds the full `ToastGeneric` XML in Node so the PowerShell side never has
 * to escape user text.
 */
export function buildWindowsToastXml(
  notification: SystemNotification,
): string {
  const title =
    normalizeNotificationText(notification.title, TITLE_LIMIT) ||
    DEFAULT_NOTIFICATION_TITLE;
  const body = normalizeNotificationText(notification.body, MESSAGE_LIMIT);
  const activation = notification.onClickUri
    ? ` activationType="protocol" launch="${escapeXml(notification.onClickUri)}"`
    : "";
  const duration =
    notification.duration === "long" ? ' duration="long"' : "";
  const audio = notification.silent === false ? "" : '<audio silent="true"/>';
  const bodyText = body ? `<text>${escapeXml(body)}</text>` : "";
  return `<toast${duration}${activation}><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text>${bodyText}</binding></visual>${audio}</toast>`;
}

/** Reads the toast XML and AppUserModelID from the environment and shows it. */
export const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "$document = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$document.LoadXml($env:OPENCODE_NOTIFY_XML)",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($document)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:OPENCODE_NOTIFY_APP_ID).Show($toast)",
].join("\n");

/** Looks up the Start Menu AppUserModelID whose display name matches the app. */
export const WINDOWS_APP_ID_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$entry = Get-StartApps | Where-Object { $_.Name -eq $env:OPENCODE_NOTIFY_APP_NAME } | Select-Object -First 1",
  "if ($entry -and $entry.AppID) { [Console]::Out.Write($entry.AppID) }",
].join("\n");

/** Default runner: spawns the command hidden, feeds stdin, collects output. */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (result: CommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: options.env,
        windowsHide: true,
      });
    } catch (error) {
      finish({ ok: false, stdout: "", stderr: "", error: describeError(error) });
      return;
    }

    let stdout = "";
    let stderr = "";
    const timer = options.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {
            // The process may have exited already.
          }
          finish({ ok: false, stdout, stderr, error: "timeout" });
        }, options.timeoutMs)
      : undefined;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      finish({ ok: false, stdout, stderr, error: describeError(error) });
    });
    child.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      finish({ ok: code === 0, stdout, stderr });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // The process may exit before reading stdin; the close handler reports it.
      });
      child.stdin.end(options.input ?? "");
    }
  });

export class SystemNotifier {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly appName: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private windowsAppIdPromise?: Promise<string>;

  constructor(options: SystemNotifierOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.appName = options.appName?.trim() ?? "";
    this.runner = options.runner ?? runCommand;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Returns true when the platform accepted the notification. */
  public async notify(notification: SystemNotification): Promise<boolean> {
    try {
      if (this.platform === "win32") {
        return await this.notifyWindows(notification);
      }
      if (this.platform === "darwin") {
        return await this.notifyMac(notification);
      }
      if (this.platform === "linux") {
        return await this.notifyLinux(notification);
      }
      return false;
    } catch {
      return false;
    }
  }

  private async notifyWindows(
    notification: SystemNotification,
  ): Promise<boolean> {
    const appId = await this.resolveWindowsAppId();
    const result = await this.runner(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "-"],
      {
        env: {
          ...this.env,
          OPENCODE_NOTIFY_XML: buildWindowsToastXml(notification),
          OPENCODE_NOTIFY_APP_ID: appId,
        },
        input: WINDOWS_TOAST_SCRIPT,
        timeoutMs: this.timeoutMs,
      },
    );
    return result.ok;
  }

  private resolveWindowsAppId(): Promise<string> {
    this.windowsAppIdPromise ??= this.lookupWindowsAppId();
    return this.windowsAppIdPromise;
  }

  private async lookupWindowsAppId(): Promise<string> {
    if (!this.appName) {
      return WINDOWS_POWERSHELL_APP_ID;
    }
    const result = await this.runner(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "-"],
      {
        env: { ...this.env, OPENCODE_NOTIFY_APP_NAME: this.appName },
        input: WINDOWS_APP_ID_SCRIPT,
        timeoutMs: this.timeoutMs,
      },
    );
    const appId = result.ok ? result.stdout.trim() : "";
    return appId || WINDOWS_POWERSHELL_APP_ID;
  }

  private async notifyMac(notification: SystemNotification): Promise<boolean> {
    const title =
      normalizeNotificationText(notification.title, TITLE_LIMIT) ||
      DEFAULT_NOTIFICATION_TITLE;
    const body = normalizeNotificationText(notification.body, MESSAGE_LIMIT);
    const result = await this.runner(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv as text) with title (item 1 of argv as text)",
        "-e",
        "end run",
        title,
        body,
      ],
      { timeoutMs: this.timeoutMs },
    );
    return result.ok;
  }

  private async notifyLinux(
    notification: SystemNotification,
  ): Promise<boolean> {
    const title =
      normalizeNotificationText(notification.title, TITLE_LIMIT) ||
      DEFAULT_NOTIFICATION_TITLE;
    const body = normalizeNotificationText(notification.body, MESSAGE_LIMIT);
    const args = ["-a", this.appName || DEFAULT_NOTIFICATION_TITLE];
    if (notification.duration) {
      args.push(
        "-t",
        notification.duration === "long"
          ? String(LONG_TOAST_MS)
          : String(SHORT_TOAST_MS),
      );
    }
    args.push(title, body);
    const result = await this.runner("notify-send", args, {
      env: this.env,
      timeoutMs: this.timeoutMs,
    });
    return result.ok;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
