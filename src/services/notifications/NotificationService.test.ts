import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationService,
  type NotificationSettings,
} from "./NotificationService";
import type { OpenCodeEvent } from "./OpenCodeEventStream";

const CLICK_URI = "vscode://sagez.opencode-cli-sidebar/notify";
const createdServices: NotificationService[] = [];

afterEach(() => {
  for (const service of createdServices.splice(0)) {
    service.dispose();
  }
});

interface SessionSeed {
  title?: string;
  parentID?: string;
  location?: { directory?: string };
  time?: { busy?: number; idle?: number };
}

interface HarnessOptions {
  settings?: Partial<NotificationSettings>;
  sessions?: Record<string, SessionSeed>;
  active?: string[];
  windowFocused?: boolean;
  sessionInfoTtlMs?: number;
  fetchThrows?: boolean;
  claimEvent?: (eventId: string) => boolean | Promise<boolean>;
  notifyResult?: boolean;
  notifierThrows?: boolean;
  workspaceName?: string;
  workspaceDirectories?: string[];
  connectionDirectory?: string;
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

function createLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function event(
  type: string,
  data: Record<string, unknown>,
  id = "evt_test",
  created?: number,
): OpenCodeEvent {
  return created === undefined
    ? { id, type, data }
    : { id, type, data, created };
}

function createHarness(options: HarnessOptions = {}) {
  const settings: NotificationSettings = {
    ...DEFAULT_NOTIFICATION_SETTINGS,
    ...options.settings,
  };
  const sessions = options.sessions ?? {};
  const active = options.active ?? [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (options.fetchThrows) {
      throw new Error("offline");
    }
    if (url.endsWith("/api/session/active")) {
      const data: Record<string, { type: string }> = {};
      for (const id of active) {
        data[id] = { type: "running" };
      }
      return jsonResponse({ data });
    }
    const sessionMatch = /\/api\/session\/([^/?]+)$/.exec(url);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      const seed = sessions[id];
      if (!seed) {
        return jsonResponse({}, false, 404);
      }
      return jsonResponse({ data: { id, ...seed } });
    }
    if (url.includes("/api/event")) {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () =>
              new Promise<{ value?: Uint8Array; done: boolean }>((_, reject) => {
                const abort = (): void => {
                  const error = new Error("aborted");
                  error.name = "AbortError";
                  reject(error);
                };
                if (signal?.aborted) {
                  abort();
                  return;
                }
                signal?.addEventListener("abort", abort, { once: true });
              }),
            cancel: async () => undefined,
          }),
        },
      } as unknown as Response;
    }
    return jsonResponse({}, false, 404);
  });

  const notify = vi.fn(async () => {
    if (options.notifierThrows) {
      throw new Error("notifier down");
    }
    return options.notifyResult ?? true;
  });
  const logger = createLogger();
  const fallbackNotify = vi.fn();
  const service = new NotificationService({
    logger,
    notifier: { notify },
    getSettings: () => settings,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    claimEvent: options.claimEvent,
    fallbackNotify,
    clickUri: CLICK_URI,
    getWorkspaceName: () => options.workspaceName,
    getWorkspaceDirectories: () => options.workspaceDirectories ?? [],
    windowFocused: options.windowFocused ?? false,
    sessionInfoTtlMs: options.sessionInfoTtlMs,
  });
  createdServices.push(service);
  service.setConnection({
    baseUrl: "http://127.0.0.1:4096",
    password: "secret",
    directory: options.connectionDirectory,
  });

  return { service, notify, logger, fallbackNotify, fetchImpl, settings, sessions };
}

describe("NotificationService: completions and failures", () => {
  it("notifies completion with the session title and click URI", async () => {
    const harness = createHarness({
      sessions: { ses_1: { title: "Refactor auth" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_1"),
    );

    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith({
      title: "Refactor auth",
      body: "Session done",
      silent: true,
      onClickUri: CLICK_URI,
      duration: "short",
    });
  });

  it("keeps silent off when sound is enabled", async () => {
    const harness = createHarness({
      settings: { sound: true },
      sessions: { ses_1: { title: "T" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ silent: false }),
    );
  });

  it("appends the execution duration from event timestamps", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_e", 84_000),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Session done (01:23)" }),
    );
  });

  it("recovers the duration from the session API when started was missed", async () => {
    const harness = createHarness({
      sessions: {
        ses_1: { title: "T", time: { busy: 10_000, idle: 133_000 } },
      },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_e", 140_000),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Session done (02:03)" }),
    );
  });

  it("formats durations of an hour or more as h:mm:ss", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await harness.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_1" },
        "evt_e",
        3_724_000,
      ),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Session done (1:02:03)" }),
    );
  });

  it("appends the duration to failure bodies", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await harness.service.ingestEvent(
      event(
        "session.execution.failed",
        { sessionID: "ses_1", error: { type: "unknown", message: "boom" } },
        "evt_f",
        31_000,
      ),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "boom (00:30)" }),
    );
  });

  it("sends a long notification under auto once the session reaches the threshold", async () => {
    const harness = createHarness({
      settings: { duration: "auto", longAfterSeconds: 60 },
      sessions: { ses_1: { title: "T" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await harness.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_1" },
        "evt_e",
        61_000,
      ),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "long" }),
    );
  });

  it("keeps auto notifications short below the threshold and for input prompts", async () => {
    const done = createHarness({
      settings: { duration: "auto", longAfterSeconds: 60 },
      sessions: { ses_1: { title: "T" } },
    });
    await done.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await done.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_1" },
        "evt_e",
        60_000,
      ),
    );
    expect(done.notify).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "short" }),
    );

    const input = createHarness({
      settings: { duration: "auto", longAfterSeconds: 60 },
      sessions: { ses_1: { title: "T" } },
    });
    await input.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }),
    );
    expect(input.notify).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "short" }),
    );
  });

  it("applies forced long and short durations regardless of elapsed time", async () => {
    const forcedLong = createHarness({
      settings: { duration: "long" },
      sessions: { ses_1: { title: "T" } },
    });
    await forcedLong.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await forcedLong.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_1" },
        "evt_e",
        2_000,
      ),
    );
    expect(forcedLong.notify).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "long" }),
    );

    const forcedShort = createHarness({
      settings: { duration: "short" },
      sessions: { ses_1: { title: "T" } },
    });
    await forcedShort.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_s", 1_000),
    );
    await forcedShort.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_1" },
        "evt_e",
        601_000,
      ),
    );
    expect(forcedShort.notify).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "short" }),
    );
  });

  it("dedupes repeated completion events until the session starts again", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_1"),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_2"),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);

    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }, "evt_3"),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_4"),
    );
    expect(harness.notify).toHaveBeenCalledTimes(2);
  });

  it("announces interrupted executions as completion", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.interrupted", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Session done" }),
    );
  });

  it("waits for running direct children before reporting completion", async () => {
    const active = ["ses_child"];
    const harness = createHarness({
      sessions: {
        ses_parent: { title: "Parent" },
        ses_child: { parentID: "ses_parent", title: "Child" },
      },
      active,
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_parent" }),
    );
    expect(harness.notify).not.toHaveBeenCalled();

    active.length = 0;
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_parent" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_parent" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Parent" }),
    );
  });

  it("stays quiet for subagent sessions", async () => {
    const harness = createHarness({
      sessions: { ses_child: { parentID: "ses_parent", title: "Child" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_child" }),
    );
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_child" }),
    );
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("notifies a failure once and skips usage-limit errors", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.failed", {
        sessionID: "ses_1",
        error: { type: "unknown", message: "boom" },
      }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "T", body: "boom" }),
    );
    // A second failure in the same execution only ends the session.
    await harness.service.ingestEvent(
      event("session.execution.failed", {
        sessionID: "ses_1",
        error: { type: "unknown", message: "boom" },
      }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
    // The error suppresses the following completion of that execution.
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);

    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.failed", {
        sessionID: "ses_1",
        error: { type: "provider.free-limit", message: "limit" },
      }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
  });

  it("falls back to a generic body when the failure has no message", async () => {
    const harness = createHarness({ sessions: { ses_1: {} } });
    await harness.service.ingestEvent(
      event("session.execution.failed", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "OpenCode", body: "Session failed" }),
    );
  });

  it("ignores events without the fields they need", async () => {
    const harness = createHarness();
    await harness.service.ingestEvent(event("session.execution.succeeded", {}));
    await harness.service.ingestEvent(event("permission.asked", {}));
    await harness.service.ingestEvent(event("form.created", {}, "evt_x"));
    await harness.service.ingestEvent(event("unrelated.event", { sessionID: "s" }));
    await harness.service.ingestEvent({ type: "session.execution.failed" });
    expect(harness.notify).not.toHaveBeenCalled();
  });
});

describe("NotificationService: permission and input requests", () => {
  it("dedupes permission prompts until the request is answered", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }, "evt_1"),
    );
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }, "evt_2"),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "T", body: "Permission needs input" }),
    );

    await harness.service.ingestEvent(
      event("permission.replied", { requestID: "per_1", sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }, "evt_3"),
    );
    expect(harness.notify).toHaveBeenCalledTimes(2);
  });

  it("prefixes the workspace name to notification titles", async () => {
    const harness = createHarness({
      workspaceName: "opencode-cli-sidebar",
      sessions: { ses_1: { title: "Refactor auth" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "opencode-cli-sidebar · Refactor auth",
        body: "Session done",
      }),
    );
  });

  it("labels the title with the session directory when it is another workspace", async () => {
    const harness = createHarness({
      workspaceName: "window-workspace",
      sessions: {
        ses_1: {
          title: "Other session",
          location: { directory: "/work/other-repo" },
        },
      },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "other-repo · Other session" }),
    );
  });

  it("skips sessions from another workspace than the attached window", async () => {
    const claimEvent = vi.fn(() => true);
    const harness = createHarness({
      workspaceDirectories: ["D:\\Apexsoft\\project\\ydzq"],
      workspaceName: "ydzq",
      claimEvent,
      sessions: {
        ses_other: {
          title: "Other session",
          location: { directory: "D:\\Apexsoft\\project\\LivePush" },
        },
        ses_same: {
          title: "Same session",
          location: { directory: "D:\\Apexsoft\\project\\ydzq" },
        },
      },
    });
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_other" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_other" }),
    );
    expect(harness.notify).not.toHaveBeenCalled();
    expect(claimEvent).not.toHaveBeenCalled();

    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_same" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "ydzq · Same session" }),
    );
  });

  it("labels from the session directory even when the window workspace name differs", async () => {
    const harness = createHarness({
      workspaceName: "LivePush",
      workspaceDirectories: ["D:\\Apexsoft\\project\\ydzq"],
      sessions: {
        ses_1: {
          title: "Cowork 工单 155383",
          location: { directory: "D:/Apexsoft/project/ydzq/" },
        },
      },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "ydzq · Cowork 工单 155383" }),
    );
  });

  it("uses the session title for form prompts instead of the form title", async () => {
    const harness = createHarness({ sessions: { ses_1: { title: "T" } } });
    const created = event(
      "form.created",
      {
        form: { id: "frm_1", sessionID: "ses_1", title: "Questions" },
      },
      "evt_1",
    );
    await harness.service.ingestEvent(created);
    await harness.service.ingestEvent({ ...created, id: "evt_2" });
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "T",
        body: "Input needs response",
      }),
    );

    await harness.service.ingestEvent(
      event("form.cancelled", { id: "frm_1" }),
    );
    await harness.service.ingestEvent({ ...created, id: "evt_3" });
    expect(harness.notify).toHaveBeenCalledTimes(2);

    await harness.service.ingestEvent(event("form.replied", { id: "frm_1" }));
    await harness.service.ingestEvent({ ...created, id: "evt_4" });
    expect(harness.notify).toHaveBeenCalledTimes(3);
  });

  it("falls back to the form title when the session has no title", async () => {
    const harness = createHarness({ sessions: { ses_1: {} } });
    await harness.service.ingestEvent(
      event("form.created", {
        form: { id: "frm_1", sessionID: "ses_1", title: "Confirm deployment" },
      }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Confirm deployment" }),
    );
  });

  it("handles global form owners without a session lookup", async () => {
    const harness = createHarness();
    await harness.service.ingestEvent(
      event("form.created", {
        form: { id: "frm_g", sessionID: "global", title: "MCP asks" },
      }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "MCP asks" }),
    );
    expect(
      harness.fetchImpl.mock.calls.filter(([url]) =>
        String(url).includes("/api/session"),
      ),
    ).toEqual([]);
  });
});

describe("NotificationService: settings and focus", () => {
  it("honors the master switch", async () => {
    const harness = createHarness({
      settings: { enabled: false },
      sessions: { ses_1: { title: "T" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }),
    );
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("honors the per-event switches", async () => {
    const done = createHarness({
      settings: { onDone: false },
      sessions: { ses_1: { title: "T" } },
    });
    await done.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(done.notify).not.toHaveBeenCalled();

    const error = createHarness({
      settings: { onError: false },
      sessions: { ses_1: { title: "T" } },
    });
    await error.service.ingestEvent(
      event("session.execution.failed", {
        sessionID: "ses_1",
        error: { type: "unknown", message: "boom" },
      }),
    );
    expect(error.notify).not.toHaveBeenCalled();

    const input = createHarness({
      settings: { onInput: false },
      sessions: { ses_1: { title: "T" } },
    });
    await input.service.ingestEvent(
      event("permission.asked", { id: "per_1", sessionID: "ses_1" }),
    );
    expect(input.notify).not.toHaveBeenCalled();
  });

  it("skips notifications while the VS Code window is focused by default", async () => {
    const harness = createHarness({
      windowFocused: true,
      sessions: { ses_1: { title: "T" } },
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).not.toHaveBeenCalled();

    const elsewhereInWindow = createHarness({
      windowFocused: true,
      sessions: { ses_1: { title: "T" } },
    });
    elsewhereInWindow.service.setSidebarFocused(false);
    await elsewhereInWindow.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(elsewhereInWindow.notify).not.toHaveBeenCalled();

    harness.service.setWindowFocused(false);
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_1" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
  });

  it("falls back to the sidebar focus rule when skipWhenFocused is off", () => {
    const harness = createHarness({
      windowFocused: true,
      settings: { skipWhenFocused: false },
    });
    expect(harness.service.shouldNotifyByFocus()).toBe(true);
    harness.service.setSidebarFocused(true);
    expect(harness.service.shouldNotifyByFocus()).toBe(false);
  });

  it("treats an unfocused window as eligible even when the sidebar had focus", async () => {
    const harness = createHarness({
      sessionInfoTtlMs: 60_000,
      sessions: { ses_1: { title: "T" } },
    });
    harness.service.setSidebarFocused(true);
    harness.service.setWindowFocused(false);
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
  });

  it("notifies regardless of focus when the rule is always and the foreground skip is off", async () => {
    const harness = createHarness({
      windowFocused: true,
      settings: { focusRule: "always", skipWhenFocused: false },
      sessions: { ses_1: { title: "T" } },
    });
    harness.service.setSidebarFocused(true);
    expect(harness.service.shouldNotifyByFocus()).toBe(true);
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
  });

  it("keeps the foreground skip ahead of the always rule", () => {
    const harness = createHarness({
      windowFocused: true,
      settings: { focusRule: "always" },
    });
    expect(harness.service.shouldNotifyByFocus()).toBe(false);
  });

  it("skips a notification another window already claimed", async () => {
    const denied = createHarness({
      sessions: { ses_1: { title: "T" } },
      claimEvent: () => false,
    });
    await denied.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_1"),
    );
    expect(denied.notify).not.toHaveBeenCalled();

    const failing = createHarness({
      sessions: { ses_1: { title: "T" } },
      claimEvent: () => {
        throw new Error("disk full");
      },
    });
    await failing.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }, "evt_1"),
    );
    expect(failing.notify).toHaveBeenCalledTimes(1);
  });
});

describe("NotificationService: native fallback and session lookups", () => {
  it("falls back to a VS Code notification when the native notifier fails", async () => {
    const harness = createHarness({
      sessions: { ses_1: { title: "T" } },
      notifyResult: false,
    });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_1" }),
    );
    expect(harness.fallbackNotify).toHaveBeenCalledWith("T", "Session done");
  });

  it("survives a throwing notifier and still falls back", async () => {
    const harness = createHarness({
      sessions: { ses_1: { title: "T" } },
      notifierThrows: true,
    });
    await expect(
      harness.service.ingestEvent(
        event("session.execution.succeeded", { sessionID: "ses_1" }),
      ),
    ).resolves.toBeUndefined();
    expect(harness.fallbackNotify).toHaveBeenCalledWith("T", "Session done");
    expect(harness.logger.debug).toHaveBeenCalled();
  });

  it("uses the default title when the session lookup fails", async () => {
    const harness = createHarness({ fetchThrows: true });
    await harness.service.ingestEvent(
      event("session.execution.succeeded", { sessionID: "ses_missing" }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "OpenCode", body: "Session done" }),
    );
  });

  it("caches session info from creation events and updates it on rename", async () => {
    const harness = createHarness();
    await harness.service.ingestEvent(
      event("session.created", {
        sessionID: "ses_9",
        title: "First title",
        parentID: undefined,
      }),
    );
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_9" }, "evt_s1", 1_000),
    );
    await harness.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_9" },
        "evt_1",
        61_000,
      ),
    );
    expect(harness.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "First title" }),
    );
    expect(
      harness.fetchImpl.mock.calls.filter(([url]) =>
        String(url).includes("/api/session/ses_9"),
      ),
    ).toHaveLength(0);

    await harness.service.ingestEvent(
      event("session.renamed", { sessionID: "ses_9", title: "Second title" }),
    );
    await harness.service.ingestEvent(
      event("session.execution.started", { sessionID: "ses_9" }, "evt_s2", 100_000),
    );
    await harness.service.ingestEvent(
      event(
        "session.execution.succeeded",
        { sessionID: "ses_9" },
        "evt_2",
        160_000,
      ),
    );
    expect(harness.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Second title" }),
    );
  });

  it("sends a test notification regardless of focus and enable switches", async () => {
    const harness = createHarness({
      settings: { enabled: false, focusRule: "unfocused" },
    });
    harness.service.setSidebarFocused(true);
    await expect(harness.service.sendTestNotification()).resolves.toBe(true);
    expect(harness.notify).toHaveBeenCalledWith({
      title: "OpenCode",
      body: "This is a test notification.",
      silent: true,
      duration: "short",
    });

    const failing = createHarness({ notifyResult: false });
    await expect(failing.service.sendTestNotification()).resolves.toBe(false);
  });
});

describe("NotificationService: connection lifecycle", () => {
  function streamFetch(calls: Array<{ url: string; init?: RequestInit }>) {
    return vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const signal = init?.signal;
      const body = {
        getReader: () => ({
          read: () =>
            new Promise<{ value?: Uint8Array; done: boolean }>((_, reject) => {
              const abort = (): void => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              };
              if (signal?.aborted) {
                abort();
                return;
              }
              signal?.addEventListener("abort", abort, { once: true });
            }),
          cancel: async () => undefined,
        }),
      };
      return { ok: true, status: 200, body } as unknown as Response;
    });
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("subscribes once per endpoint and unsubscribes when detached", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const notify = vi.fn(async () => true);
    const service = new NotificationService({
      logger: createLogger(),
      notifier: { notify },
      getSettings: () => ({ ...DEFAULT_NOTIFICATION_SETTINGS }),
      fetchImpl: streamFetch(calls) as unknown as typeof fetch,
    });
    createdServices.push(service);

    service.setConnection({
      baseUrl: "http://127.0.0.1:4096/",
      password: "secret",
    });
    await waitFor(() => calls.length > 0);
    service.setConnection({
      baseUrl: "http://127.0.0.1:4096",
      password: "secret",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(1);
    const url = calls[0].url;
    expect(url).toContain("http://127.0.0.1:4096/api/event?");
    expect(url).toContain("types=form.created");
    expect(url).toContain("types=session.execution.failed");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("opencode:secret", "utf8").toString("base64")}`,
    );
    const signal = calls[0].init?.signal as AbortSignal;

    service.setConnection(undefined);
    expect(signal.aborted).toBe(true);

    service.setConnection({ baseUrl: "http://127.0.0.1:5000" });
    await waitFor(() => calls.length > 1);
    expect(calls[1].url).toContain("http://127.0.0.1:5000/api/event?");
    service.dispose();
  });
});
