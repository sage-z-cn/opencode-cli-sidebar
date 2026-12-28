import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_TITLE,
  SystemNotifier,
  WINDOWS_POWERSHELL_APP_ID,
  WINDOWS_TOAST_SCRIPT,
  buildWindowsToastXml,
  escapeXml,
  normalizeNotificationText,
  runCommand,
  type CommandResult,
  type CommandRunner,
} from "./SystemNotifier";

function runnerReturning(...results: CommandResult[]): {
  runner: CommandRunner;
  calls: Array<{ command: string; args: string[]; options?: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } }>;
} {
  const calls: Array<{ command: string; args: string[]; options?: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } }> = [];
  const queue = [...results];
  const runner: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, options });
    return queue.shift() ?? { ok: true, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

const ok: CommandResult = { ok: true, stdout: "", stderr: "" };
const failed: CommandResult = { ok: false, stdout: "", stderr: "boom" };

describe("normalizeNotificationText", () => {
  it("collapses control characters and whitespace, then truncates by code point", () => {
    expect(normalizeNotificationText("  a\x00b\n\t c  ", 80)).toBe("a b c");
    expect(normalizeNotificationText("😀😀😀", 2)).toBe("😀😀");
    expect(normalizeNotificationText(" \x07 ", 80)).toBe("");
  });
});

describe("buildWindowsToastXml", () => {
  it("builds a silent ToastGeneric toast with escaped text", () => {
    const xml = buildWindowsToastXml({
      title: "A <B> & 'C'",
      body: '"quoted"',
    });
    expect(xml).toBe(
      '<toast><visual><binding template="ToastGeneric"><text>A &lt;B&gt; &amp; &apos;C&apos;</text><text>&quot;quoted&quot;</text></binding></visual><audio silent="true"/></toast>',
    );
  });

  it("falls back to the default title and omits an empty body", () => {
    const xml = buildWindowsToastXml({ title: "   ", body: "" });
    expect(xml).toContain(`<text>${DEFAULT_NOTIFICATION_TITLE}</text>`);
    expect(xml.match(/<text>/g)).toHaveLength(1);
  });

  it("plays the system sound when silent is false", () => {
    const xml = buildWindowsToastXml({ title: "t", body: "b", silent: false });
    expect(xml).not.toContain("<audio");
  });

  it("adds protocol activation for click-through when a URI is given", () => {
    const xml = buildWindowsToastXml({
      title: "t",
      body: "b",
      onClickUri: "vscode://sagez.opencode-cli-sidebar/notify",
    });
    expect(xml).toContain(
      '<toast activationType="protocol" launch="vscode://sagez.opencode-cli-sidebar/notify">',
    );
  });

  it("marks long toasts with duration long", () => {
    const xml = buildWindowsToastXml({ title: "t", body: "b", duration: "long" });
    expect(xml).toContain('<toast duration="long">');
    expect(
      buildWindowsToastXml({ title: "t", body: "b", duration: "short" }),
    ).not.toContain("duration=");
  });

  it("escapes xml special characters", () => {
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
  });
});

describe("SystemNotifier", () => {
  it("shows a Windows toast with a resolved AppUserModelID", async () => {
    const { runner, calls } = runnerReturning(
      { ok: true, stdout: "Microsoft.VisualStudioCode\n", stderr: "" },
      ok,
      ok,
    );
    const notifier = new SystemNotifier({
      platform: "win32",
      appName: "Visual Studio Code",
      runner,
    });

    await expect(
      notifier.notify({ title: "OpenCode", body: "Session done" }),
    ).resolves.toBe(true);
    await expect(
      notifier.notify({ title: "OpenCode", body: "Again", silent: false }),
    ).resolves.toBe(true);

    expect(calls).toHaveLength(3);
    expect(calls[0].options?.env?.OPENCODE_NOTIFY_APP_NAME).toBe(
      "Visual Studio Code",
    );
    expect(calls[1].command).toBe("powershell.exe");
    expect(calls[1].args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "-",
    ]);
    expect(calls[1].options?.input).toBe(WINDOWS_TOAST_SCRIPT);
    expect(calls[1].options?.env?.OPENCODE_NOTIFY_APP_ID).toBe(
      "Microsoft.VisualStudioCode",
    );
    expect(calls[1].options?.env?.OPENCODE_NOTIFY_XML).toContain(
      "<text>Session done</text>",
    );
    expect(calls[2].options?.env?.OPENCODE_NOTIFY_XML).not.toContain("<audio");
    // The lookup runs once and is cached.
    expect(calls.filter((call) => call.options?.env?.OPENCODE_NOTIFY_APP_NAME)).toHaveLength(1);
  });

  it("falls back to the PowerShell AppUserModelID when no match exists", async () => {
    const { runner, calls } = runnerReturning(
      { ok: true, stdout: "", stderr: "" },
      ok,
    );
    const notifier = new SystemNotifier({
      platform: "win32",
      appName: "Unknown Editor",
      runner,
    });

    await expect(
      notifier.notify({ title: "t", body: "b" }),
    ).resolves.toBe(true);
    expect(calls[1].options?.env?.OPENCODE_NOTIFY_APP_ID).toBe(
      WINDOWS_POWERSHELL_APP_ID,
    );
  });

  it("skips the AppUserModelID lookup when no app name is configured", async () => {
    const { runner, calls } = runnerReturning(ok);
    const notifier = new SystemNotifier({ platform: "win32", runner });

    await expect(notifier.notify({ title: "t", body: "b" })).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.env?.OPENCODE_NOTIFY_APP_ID).toBe(
      WINDOWS_POWERSHELL_APP_ID,
    );
  });

  it("reports failure when the toast script fails", async () => {
    const { runner, calls } = runnerReturning(failed);
    const notifier = new SystemNotifier({
      platform: "win32",
      appName: "",
      runner,
    });
    await expect(notifier.notify({ title: "t", body: "b" })).resolves.toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("uses osascript on macOS", async () => {
    const { runner, calls } = runnerReturning(ok);
    const notifier = new SystemNotifier({ platform: "darwin", runner });

    await expect(
      notifier.notify({ title: "OpenCode", body: "Session done" }),
    ).resolves.toBe(true);
    expect(calls[0].command).toBe("osascript");
    expect(calls[0].args).toEqual([
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv as text) with title (item 1 of argv as text)",
      "-e",
      "end run",
      "OpenCode",
      "Session done",
    ]);
  });

  it("uses notify-send on Linux", async () => {
    const { runner, calls } = runnerReturning(ok);
    const notifier = new SystemNotifier({
      platform: "linux",
      appName: "Visual Studio Code",
      runner,
    });

    await expect(
      notifier.notify({ title: "OpenCode", body: "Session done" }),
    ).resolves.toBe(true);
    expect(calls[0].command).toBe("notify-send");
    expect(calls[0].args).toEqual([
      "-a",
      "Visual Studio Code",
      "OpenCode",
      "Session done",
    ]);
  });

  it("passes short and long timeouts to notify-send on Linux", async () => {
    const { runner, calls } = runnerReturning(ok);
    const notifier = new SystemNotifier({
      platform: "linux",
      appName: "Visual Studio Code",
      runner,
    });

    await notifier.notify({
      title: "OpenCode",
      body: "b",
      duration: "short",
    });
    await notifier.notify({
      title: "OpenCode",
      body: "b",
      duration: "long",
    });
    expect(calls[0].args).toEqual([
      "-a",
      "Visual Studio Code",
      "-t",
      "5000",
      "OpenCode",
      "b",
    ]);
    expect(calls[1].args).toEqual([
      "-a",
      "Visual Studio Code",
      "-t",
      "25000",
      "OpenCode",
      "b",
    ]);
  });

  it("returns false on unsupported platforms and when the runner throws", async () => {
    const unsupported = new SystemNotifier({ platform: "freebsd", runner: async () => ok });
    await expect(unsupported.notify({ title: "t", body: "b" })).resolves.toBe(false);

    const throwing = new SystemNotifier({
      platform: "linux",
      runner: async () => {
        throw new Error("spawn failed");
      },
    });
    await expect(throwing.notify({ title: "t", body: "b" })).resolves.toBe(false);
  });

  it("reports false when the platform runner returns failure", async () => {
    const notifier = new SystemNotifier({
      platform: "darwin",
      runner: async () => failed,
    });
    await expect(notifier.notify({ title: "t", body: "b" })).resolves.toBe(false);
  });
});

describe("runCommand", () => {
  it("feeds stdin and collects stdout", async () => {
    const result = await runCommand(
      process.execPath,
      [
        "-e",
        "process.stdout.write(require('fs').readFileSync(0, 'utf8'))",
      ],
      { input: "payload", timeoutMs: 10_000 },
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("payload");
  });

  it("reports spawn errors", async () => {
    const result = await runCommand(
      "definitely-not-a-real-command-opencode-notify",
      [],
      { timeoutMs: 5_000 },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("kills the process after the timeout", async () => {
    const result = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      input: "",
      timeoutMs: 150,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout");
  });
});
