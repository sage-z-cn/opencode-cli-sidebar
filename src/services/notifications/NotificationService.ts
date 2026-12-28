/**
 * Extension-side attention notifications.
 *
 * OpenCode's built-in notifications go through the TUI and the terminal (OSC
 * escape sequences). Under this extension the terminal is the embedded
 * xterm.js, which discards those sequences, and OpenTUI never selects a
 * notification protocol for it; on Windows the focus reports do not reach the
 * TUI either. Notifications therefore bypass the terminal: the extension
 * subscribes to the OpenCode v2 SSE event feed, applies the same attention
 * rules as the built-in `opencode.notifications` plugin, and hands eligible
 * events to the native OS notifier.
 *
 * The rule chain mirrors the built-in plugin so both agree on what counts as
 * an event: deduplicated permission/form requests, usage-limit failures
 * skipped, an error suppressing the following completion, subagents staying
 * quiet, and completions waiting for running direct children.
 */
import * as vscode from "vscode";
import { l10n } from "../../i18n";
import type { ILogger } from "../ILogger";
import { buildOpenCodeV2AuthHeader } from "../OpenCodeCliCompat";
import {
  OpenCodeEventStream,
  type OpenCodeEvent,
  type OpenCodeEventConnection,
} from "./OpenCodeEventStream";
import {
  DEFAULT_NOTIFICATION_TITLE,
  normalizeNotificationText,
  type NotificationDuration,
  type SystemNotification,
  type SystemNotifier,
} from "./SystemNotifier";

export type NotificationFocusRule = "unfocused" | "always";
export type NotificationKind = "done" | "error" | "input";
export type NotificationDurationMode = "auto" | "long" | "short";

export interface NotificationSettings {
  enabled: boolean;
  skipWhenFocused: boolean;
  focusRule: NotificationFocusRule;
  onDone: boolean;
  onError: boolean;
  onInput: boolean;
  sound: boolean;
  duration: NotificationDurationMode;
  longAfterSeconds: number;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  skipWhenFocused: true,
  focusRule: "unfocused",
  onDone: true,
  onError: true,
  onInput: true,
  sound: false,
  duration: "auto",
  longAfterSeconds: 300,
};

export function readNotificationSettings(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration(
    "opencode-cli-sidebar",
  ),
): NotificationSettings {
  return {
    enabled: config.get<boolean>(
      "notify.enabled",
      DEFAULT_NOTIFICATION_SETTINGS.enabled,
    ),
    skipWhenFocused: config.get<boolean>(
      "notify.skipWhenFocused",
      DEFAULT_NOTIFICATION_SETTINGS.skipWhenFocused,
    ),
    focusRule:
      config.get<string>("notify.focusRule", DEFAULT_NOTIFICATION_SETTINGS.focusRule) ===
      "always"
        ? "always"
        : "unfocused",
    onDone: config.get<boolean>(
      "notify.onDone",
      DEFAULT_NOTIFICATION_SETTINGS.onDone,
    ),
    onError: config.get<boolean>(
      "notify.onError",
      DEFAULT_NOTIFICATION_SETTINGS.onError,
    ),
    onInput: config.get<boolean>(
      "notify.onInput",
      DEFAULT_NOTIFICATION_SETTINGS.onInput,
    ),
    sound: config.get<boolean>(
      "notify.sound",
      DEFAULT_NOTIFICATION_SETTINGS.sound,
    ),
    duration: normalizeDurationMode(
      config.get<string>(
        "notify.duration",
        DEFAULT_NOTIFICATION_SETTINGS.duration,
      ),
    ),
    longAfterSeconds: normalizePositiveNumber(
      config.get<number>(
        "notify.longAfterSeconds",
        DEFAULT_NOTIFICATION_SETTINGS.longAfterSeconds,
      ),
      DEFAULT_NOTIFICATION_SETTINGS.longAfterSeconds,
    ),
  };
}

/** Events the service needs to reproduce the built-in notification rules. */
export const NOTIFICATION_EVENT_TYPES: readonly string[] = [
  "form.created",
  "form.replied",
  "form.cancelled",
  "permission.asked",
  "permission.replied",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  // Session info feed: keeps titles and parent links fresh without a lookup.
  "session.created",
  "session.renamed",
];

/** Failure types the built-in plugin leaves to the TUI instead of notifying. */
const USAGE_LIMIT_ERROR_TYPES = new Set([
  "provider.free-limit",
  "provider.go-limit",
  "provider.go-access",
]);

const TITLE_LIMIT = 80;
const MESSAGE_LIMIT = 240;
const SESSION_CACHE_LIMIT = 200;
const DEFAULT_SESSION_TTL_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3_000;

/**
 * Form owners include the `"global"` sentinel MCP elicitations use; it is not
 * a session id and would only produce a 404 lookup.
 */
const GLOBAL_FORM_OWNER = "global";

export interface NotificationServiceOptions {
  logger: ILogger;
  notifier: Pick<SystemNotifier, "notify">;
  getSettings?: () => NotificationSettings;
  fetchImpl?: typeof fetch;
  /** Returns false when another window already claimed `eventId`. */
  claimEvent?: (eventId: string) => boolean | Promise<boolean>;
  /** Shown through VS Code when the native notifier is unavailable. */
  fallbackNotify?: (title: string, body: string) => void;
  /** Protocol URI opened when a toast is clicked (Windows only). */
  clickUri?: string;
  /** Workspace name shown when the session's own directory is unknown. */
  getWorkspaceName?: () => string | undefined;
  /** Folders opened in this VS Code window; sessions from other workspaces are ignored. */
  getWorkspaceDirectories?: () => readonly string[];
  /** Initial VS Code window focus state; kept current by setWindowFocused. */
  windowFocused?: boolean;
  sessionInfoTtlMs?: number;
  requestTimeoutMs?: number;
}

interface SessionInfo {
  title?: string;
  parentID?: string;
  directory?: string;
  busyAt?: number;
  idleAt?: number;
}

interface CachedSessionInfo {
  info: SessionInfo;
  expiresAt: number;
}

interface NotificationRequest {
  kind: NotificationKind;
  title: string;
  body: string;
  eventId?: string;
  /** Session workspace label; falls back to the current window's workspace. */
  workspaceLabel?: string;
  /** Execution duration in ms, used by the `auto` toast-duration rule. */
  durationMs?: number;
}

const defaultFallbackNotify = (title: string, body: string): void => {
  const message =
    title && title !== DEFAULT_NOTIFICATION_TITLE ? `${title}: ${body}` : body;
  void vscode.window.showInformationMessage(message);
};

export class NotificationService {
  private readonly logger: ILogger;
  private readonly notifier: Pick<SystemNotifier, "notify">;
  private readonly getSettings: () => NotificationSettings;
  private readonly fetchImpl: typeof fetch;
  private readonly claimEvent?: (eventId: string) => boolean | Promise<boolean>;
  private readonly fallbackNotify: (title: string, body: string) => void;
  private readonly clickUri?: string;
  private readonly getWorkspaceName: () => string | undefined;
  private readonly getWorkspaceDirectories: () => readonly string[];
  private readonly sessionInfoTtlMs: number;
  private readonly requestTimeoutMs: number;

  private windowFocused: boolean;
  private sidebarFocused = false;
  private disposed = false;

  private stream?: OpenCodeEventStream;
  private connection?: OpenCodeEventConnection;
  private connectionKey = "";
  private eventChain: Promise<void> = Promise.resolve();

  private readonly sessionInfo = new Map<string, CachedSessionInfo>();
  private readonly sessionLookups = new Map<
    string,
    Promise<SessionInfo | undefined>
  >();

  // Tracker state, mirroring the built-in notifications plugin.
  private readonly errored = new Set<string>();
  private readonly terminal = new Set<string>();
  private readonly forms = new Set<string>();
  private readonly permissions = new Set<string>();
  /** Event-created start timestamp of the current execution per session. */
  private readonly executionStarted = new Map<string, number>();

  constructor(options: NotificationServiceOptions) {
    this.logger = options.logger;
    this.notifier = options.notifier;
    this.getSettings = options.getSettings ?? (() => readNotificationSettings());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.claimEvent = options.claimEvent;
    this.fallbackNotify = options.fallbackNotify ?? defaultFallbackNotify;
    this.clickUri = options.clickUri;
    this.getWorkspaceName = options.getWorkspaceName ?? (() => undefined);
    this.getWorkspaceDirectories = options.getWorkspaceDirectories ?? (() => []);
    this.windowFocused = options.windowFocused ?? true;
    this.sessionInfoTtlMs =
      options.sessionInfoTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Subscribes to the OpenCode v2 event feed; `undefined` detaches. */
  public setConnection(connection?: OpenCodeEventConnection): void {
    const key = connection
      ? `${connection.baseUrl.replace(/\/+$/, "")}\u0000${connection.password ?? ""}`
      : "";
    if (key === this.connectionKey) {
      return;
    }
    this.stopStream();
    this.connectionKey = key;
    this.connection = connection;
    this.resetTracker();
    this.sessionInfo.clear();
    this.sessionLookups.clear();
    if (!connection || this.disposed) {
      return;
    }
    this.stream = new OpenCodeEventStream({
      connection,
      types: NOTIFICATION_EVENT_TYPES,
      onEvent: (event) => this.enqueueEvent(event),
      logger: this.logger,
      fetchImpl: this.fetchImpl,
    });
    this.stream.start();
  }

  public setWindowFocused(focused: boolean): void {
    this.windowFocused = focused;
  }

  public setSidebarFocused(focused: boolean): void {
    this.sidebarFocused = focused;
  }

  /** True when a toast should be shown under the current focus rule. */
  public shouldNotifyByFocus(
    settings: NotificationSettings = this.getSettings(),
  ): boolean {
    // With a focused VS Code window the user is already looking at this
    // window (even at an editor rather than the sidebar), so stay quiet.
    if (settings.skipWhenFocused && this.windowFocused) {
      return false;
    }
    if (settings.focusRule === "always") {
      return true;
    }
    return !(this.windowFocused && this.sidebarFocused);
  }

  /**
   * Shows a notification immediately, ignoring the enabled and focus rules;
   * the settings dialog uses it to verify that the OS displays notifications.
   */
  public async sendTestNotification(): Promise<boolean> {
    const settings = this.getSettings();
    return this.notifier.notify({
      title: DEFAULT_NOTIFICATION_TITLE,
      body: l10n.t("This is a test notification."),
      silent: !settings.sound,
      duration: this.resolveNotificationDuration(settings),
    });
  }

  /**
   * Handles one OpenCode event after earlier ones, preserving arrival order.
   * The SSE subscription feeds this; tests call it directly.
   */
  public ingestEvent(event: OpenCodeEvent): Promise<void> {
    const run = this.eventChain.then(() => this.handleEvent(event));
    this.eventChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public dispose(): void {
    this.disposed = true;
    this.stopStream();
    this.connection = undefined;
    this.connectionKey = "";
    this.resetTracker();
    this.sessionInfo.clear();
    this.sessionLookups.clear();
  }

  private stopStream(): void {
    this.stream?.stop();
    this.stream = undefined;
  }

  private resetTracker(): void {
    this.errored.clear();
    this.terminal.clear();
    this.forms.clear();
    this.permissions.clear();
    this.executionStarted.clear();
  }

  private enqueueEvent(event: OpenCodeEvent): void {
    void this.ingestEvent(event).catch((error) => {
      this.logger.debug(
        `[NotificationService] event handling failed: ${describeError(error)}`,
      );
    });
  }

  private async handleEvent(event: OpenCodeEvent): Promise<void> {
    if (this.disposed) {
      return;
    }
    const data = isRecord(event.data) ? event.data : {};
    switch (event.type) {
      case "session.created": {
        const sessionID = stringField(data, "sessionID");
        if (!sessionID) {
          return;
        }
        this.rememberSessionInfo(sessionID, {
          title: stringField(data, "title"),
          parentID: stringField(data, "parentID"),
          directory: locationDirectory(data),
        });
        return;
      }
      case "session.renamed": {
        const sessionID = stringField(data, "sessionID");
        const title = stringField(data, "title");
        if (!sessionID || !title) {
          return;
        }
        const cached = this.sessionInfo.get(sessionID);
        if (cached) {
          this.rememberSessionInfo(sessionID, { ...cached.info, title });
        }
        return;
      }
      case "form.created": {
        const form = isRecord(data.form) ? data.form : undefined;
        const formID = form ? stringField(form, "id") : undefined;
        if (!formID) {
          return;
        }
        if (this.forms.has(formID)) {
          return;
        }
        this.forms.add(formID);
        await this.notifyForm(
          stringField(form ?? {}, "sessionID") ?? "",
          stringField(form ?? {}, "title") ?? "",
          event.id,
        );
        return;
      }
      case "form.replied":
      case "form.cancelled": {
        const formID = stringField(data, "id");
        if (formID) {
          this.forms.delete(formID);
        }
        return;
      }
      case "permission.asked": {
        const requestID = stringField(data, "id");
        if (!requestID) {
          return;
        }
        if (this.permissions.has(requestID)) {
          return;
        }
        this.permissions.add(requestID);
        await this.notifyPermission(
          stringField(data, "sessionID") ?? "",
          event.id,
        );
        return;
      }
      case "permission.replied": {
        const requestID = stringField(data, "requestID");
        if (requestID) {
          this.permissions.delete(requestID);
        }
        return;
      }
      case "session.execution.started": {
        const sessionID = stringField(data, "sessionID");
        if (sessionID) {
          this.errored.delete(sessionID);
          this.terminal.delete(sessionID);
          if (typeof event.created === "number") {
            this.executionStarted.set(sessionID, event.created);
          }
        }
        return;
      }
      case "session.execution.succeeded": {
        const sessionID = stringField(data, "sessionID");
        if (!sessionID) {
          return;
        }
        // A running direct child reports to its parent and wakes it again, so
        // the parent's completion is only final once no child is running.
        const info = await this.getSessionInfo(sessionID);
        if (!info?.parentID && (await this.hasRunningChild(sessionID))) {
          return;
        }
        await this.ended(sessionID, event.id, event.created);
        return;
      }
      case "session.execution.interrupted": {
        const sessionID = stringField(data, "sessionID");
        if (sessionID) {
          await this.ended(sessionID, event.id, event.created);
        }
        return;
      }
      case "session.execution.failed": {
        const sessionID = stringField(data, "sessionID");
        if (!sessionID) {
          return;
        }
        const error = isRecord(data.error) ? data.error : undefined;
        await this.handleFailed(sessionID, error, event.id, event.created);
        return;
      }
    }
  }

  private async ended(
    sessionID: string,
    eventId?: string,
    endedAt?: number,
  ): Promise<void> {
    if (this.terminal.has(sessionID)) {
      return;
    }
    this.terminal.add(sessionID);
    if (this.errored.delete(sessionID)) {
      this.executionStarted.delete(sessionID);
      return;
    }
    await this.notifySessionEvent("done", sessionID, { eventId, endedAt });
    this.executionStarted.delete(sessionID);
  }

  private async handleFailed(
    sessionID: string,
    error: Record<string, unknown> | undefined,
    eventId?: string,
    endedAt?: number,
  ): Promise<void> {
    if (this.terminal.has(sessionID)) {
      return;
    }
    if (this.errored.has(sessionID)) {
      await this.ended(sessionID, eventId, endedAt);
      return;
    }
    this.errored.add(sessionID);
    const errorType = error ? stringField(error, "type") : undefined;
    if (!errorType || !USAGE_LIMIT_ERROR_TYPES.has(errorType)) {
      const message = error ? stringField(error, "message") : undefined;
      await this.notifySessionEvent("error", sessionID, {
        errorMessage: message,
        eventId,
        endedAt,
      });
    }
    await this.ended(sessionID, eventId, endedAt);
  }

  private async notifySessionEvent(
    kind: "done" | "error",
    sessionID: string,
    options: { errorMessage?: string; eventId?: string; endedAt?: number },
  ): Promise<void> {
    const info = await this.getSessionInfo(sessionID);
    if (info?.parentID) {
      // Subagents stay quiet, like the built-in plugin.
      return;
    }
    if (this.isOtherWorkspace(info)) {
      return;
    }
    const title = info?.title?.trim() || DEFAULT_NOTIFICATION_TITLE;
    const baseBody =
      kind === "done"
        ? l10n.t("Session done")
        : options.errorMessage?.trim() || l10n.t("Session failed");
    const duration = await this.resolveDuration(sessionID, options.endedAt);
    const body =
      duration === undefined
        ? baseBody
        : l10n.t("{0} ({1})", baseBody, formatDuration(duration));
    await this.deliver({
      kind,
      title,
      body,
      eventId: options.eventId,
      workspaceLabel: this.workspaceLabelFor(info),
      durationMs: duration,
    });
  }

  private async notifyForm(
    sessionID: string,
    formTitle: string,
    eventId?: string,
  ): Promise<void> {
    const info = await this.getSessionInfo(sessionID);
    if (info?.parentID || this.isOtherWorkspace(info)) {
      return;
    }
    // The form title is often a generic label (e.g. "Questions"); the session
    // name identifies what is actually asking.
    const title =
      info?.title?.trim() || formTitle.trim() || DEFAULT_NOTIFICATION_TITLE;
    await this.deliver({
      kind: "input",
      title,
      body: l10n.t("Input needs response"),
      eventId,
      workspaceLabel: this.workspaceLabelFor(info),
    });
  }

  private async notifyPermission(
    sessionID: string,
    eventId?: string,
  ): Promise<void> {
    const info = await this.getSessionInfo(sessionID);
    if (info?.parentID || this.isOtherWorkspace(info)) {
      return;
    }
    const title = info?.title?.trim() || DEFAULT_NOTIFICATION_TITLE;
    await this.deliver({
      kind: "input",
      title,
      body: l10n.t("Permission needs input"),
      eventId,
      workspaceLabel: this.workspaceLabelFor(info),
    });
  }

  /**
   * The v2 event feed is global, so ignore sessions belonging to a different
   * workspace than the folders opened in this VS Code window. The instance
   * slot directory is not used here: a discovered shared service can carry
   * another window's directory.
   */
  private isOtherWorkspace(info: SessionInfo | undefined): boolean {
    const sessionDirectory = info?.directory;
    if (!sessionDirectory) {
      return false;
    }
    const directories = this.workspaceDirectories();
    if (directories.length === 0) {
      return false;
    }
    return !directories.some((directory) =>
      isWithinDirectory(sessionDirectory, directory),
    );
  }

  private workspaceDirectories(): string[] {
    return this.getWorkspaceDirectories()
      .map((directory) => directory.trim())
      .filter(Boolean);
  }

  /**
   * Label for the session's workspace: the basename of the opened workspace
   * folder that contains the session, or of the session directory itself.
   */
  private workspaceLabelFor(info: SessionInfo | undefined): string | undefined {
    const sessionDirectory = info?.directory;
    if (!sessionDirectory) {
      return this.getWorkspaceName()?.trim();
    }
    const matching = this.workspaceDirectories().find((directory) =>
      isWithinDirectory(sessionDirectory, directory),
    );
    return (
      (matching ? directoryLabel(matching) : undefined) ||
      directoryLabel(sessionDirectory) ||
      this.getWorkspaceName()?.trim()
    );
  }

  /**
   * Prefixes the workspace name so notifications from different VS Code
   * windows stay distinguishable when several are open.
   */
  private withWorkspace(
    title: string,
    workspaceLabel?: string,
  ): string {
    const workspace =
      workspaceLabel?.trim() || this.getWorkspaceName()?.trim();
    if (!workspace || !title.trim()) {
      return title;
    }
    return `${workspace} · ${title}`;
  }

  private resolveNotificationDuration(
    settings: NotificationSettings,
    durationMs?: number,
  ): NotificationDuration {
    if (settings.duration === "long") {
      return "long";
    }
    if (settings.duration === "short") {
      return "short";
    }
    if (durationMs === undefined || !Number.isFinite(durationMs)) {
      return "short";
    }
    return durationMs >= settings.longAfterSeconds * 1000 ? "long" : "short";
  }

  private isKindEnabled(
    kind: NotificationKind,
    settings: NotificationSettings,
  ): boolean {
    if (kind === "done") {
      return settings.onDone;
    }
    if (kind === "error") {
      return settings.onError;
    }
    return settings.onInput;
  }

  private async deliver(request: NotificationRequest): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    const settings = this.getSettings();
    if (!settings.enabled || !this.isKindEnabled(request.kind, settings)) {
      return false;
    }
    if (!this.shouldNotifyByFocus(settings)) {
      return false;
    }
    if (request.eventId && this.claimEvent) {
      let claimed = true;
      try {
        claimed = await this.claimEvent(request.eventId);
      } catch {
        claimed = true;
      }
      if (!claimed) {
        return false;
      }
    }
    const payload: SystemNotification = {
      title: normalizeNotificationText(
        this.withWorkspace(request.title, request.workspaceLabel),
        TITLE_LIMIT,
      ) || DEFAULT_NOTIFICATION_TITLE,
      body: normalizeNotificationText(request.body, MESSAGE_LIMIT),
      silent: !settings.sound,
      onClickUri: this.clickUri,
      duration: this.resolveNotificationDuration(settings, request.durationMs),
    };
    let ok = false;
    try {
      ok = await this.notifier.notify(payload);
    } catch (error) {
      this.logger.debug(
        `[NotificationService] native notifier failed: ${describeError(error)}`,
      );
      ok = false;
    }
    if (ok) {
      this.logger.debug(
        `[NotificationService] delivered ${request.kind} notification`,
      );
      return true;
    }
    this.logger.debug(
      "[NotificationService] native notifier unavailable; using VS Code notification",
    );
    try {
      this.fallbackNotify(payload.title, payload.body);
    } catch (error) {
      this.logger.debug(
        `[NotificationService] fallback notification failed: ${describeError(error)}`,
      );
    }
    return false;
  }

  private rememberSessionInfo(sessionID: string, info: SessionInfo): void {
    this.sessionInfo.delete(sessionID);
    this.sessionInfo.set(sessionID, {
      info: {
        title: info.title,
        parentID: info.parentID,
        directory: info.directory,
        busyAt: info.busyAt,
        idleAt: info.idleAt,
      },
      expiresAt: Date.now() + this.sessionInfoTtlMs,
    });
    while (this.sessionInfo.size > SESSION_CACHE_LIMIT) {
      const oldest = this.sessionInfo.keys().next();
      if (oldest.done) {
        break;
      }
      this.sessionInfo.delete(oldest.value);
    }
  }

  private async getSessionInfo(
    sessionID: string,
  ): Promise<SessionInfo | undefined> {
    if (!sessionID || sessionID === GLOBAL_FORM_OWNER) {
      return undefined;
    }
    const cached = this.sessionInfo.get(sessionID);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return cached.info;
      }
      this.sessionInfo.delete(sessionID);
    }
    const pending = this.sessionLookups.get(sessionID);
    if (pending) {
      return pending;
    }
    const lookup = this.fetchSessionInfo(sessionID);
    this.sessionLookups.set(sessionID, lookup);
    void lookup.then(() => {
      if (this.sessionLookups.get(sessionID) === lookup) {
        this.sessionLookups.delete(sessionID);
      }
    });
    return lookup;
  }

  private async fetchSessionInfo(
    sessionID: string,
  ): Promise<SessionInfo | undefined> {
    const payload = await this.getJson(
      `/api/session/${encodeURIComponent(sessionID)}`,
    );
    const data = payload && isRecord(payload.data) ? payload.data : undefined;
    if (!data) {
      return undefined;
    }
    const title =
      typeof data.title === "string" && data.title.trim()
        ? data.title.trim()
        : undefined;
    const parentID =
      typeof data.parentID === "string" && data.parentID
        ? data.parentID
        : undefined;
    const location = isRecord(data.location) ? data.location : undefined;
    const directory = location ? stringField(location, "directory") : undefined;
    const time = isRecord(data.time) ? data.time : undefined;
    const busyAt =
      time && typeof time.busy === "number" ? time.busy : undefined;
    const idleAt =
      time && typeof time.idle === "number" ? time.idle : undefined;
    const info: SessionInfo = { title, parentID, directory, busyAt, idleAt };
    this.rememberSessionInfo(sessionID, info);
    return info;
  }

  /**
   * Duration of the last execution in milliseconds. Prefers the SSE event
   * timestamps (`execution.started` → terminal event); falls back to the
   * session API's `time.busy` / `time.idle` when the start event was missed.
   */
  private async resolveDuration(
    sessionID: string,
    endedAt?: number,
  ): Promise<number | undefined> {
    const startedAt = this.executionStarted.get(sessionID);
    if (
      startedAt !== undefined &&
      endedAt !== undefined &&
      endedAt >= startedAt
    ) {
      return endedAt - startedAt;
    }
    if (!sessionID || sessionID === GLOBAL_FORM_OWNER) {
      return undefined;
    }
    let info = await this.fetchSessionInfo(sessionID);
    if (!info) {
      const cached = this.sessionInfo.get(sessionID);
      if (cached && cached.expiresAt > Date.now()) {
        info = cached.info;
      }
    }
    if (
      info?.busyAt !== undefined &&
      info.idleAt !== undefined &&
      info.idleAt >= info.busyAt
    ) {
      return info.idleAt - info.busyAt;
    }
    return undefined;
  }

  private async hasRunningChild(sessionID: string): Promise<boolean> {
    const active = await this.getJson("/api/session/active");
    const sessions = active && isRecord(active.data) ? active.data : undefined;
    if (!sessions) {
      return false;
    }
    for (const activeID of Object.keys(sessions)) {
      if (activeID === sessionID) {
        continue;
      }
      const info = await this.getSessionInfo(activeID);
      if (info?.parentID === sessionID) {
        return true;
      }
    }
    return false;
  }

  private async getJson(
    path: string,
  ): Promise<Record<string, unknown> | undefined> {
    const connection = this.connection;
    if (!connection) {
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const base = connection.baseUrl.replace(/\/+$/, "");
      const headers: Record<string, string> = { Accept: "application/json" };
      if (connection.password) {
        headers.Authorization = buildOpenCodeV2AuthHeader(connection.password);
      }
      const response = await this.fetchImpl(`${base}${path}`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        return undefined;
      }
      return (await response.json()) as Record<string, unknown>;
    } catch (error) {
      this.logger.debug(
        `[NotificationService] request ${path} failed: ${describeError(error)}`,
      );
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function locationDirectory(record: Record<string, unknown>): string | undefined {
  const location = isRecord(record.location) ? record.location : undefined;
  return location ? stringField(location, "directory") : undefined;
}

function normalizeDirectory(directory: string): string {
  return directory.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function isWithinDirectory(child: string, parent: string): boolean {
  const childPath = normalizeDirectory(child);
  const parentPath = normalizeDirectory(parent);
  if (!childPath || !parentPath) {
    return false;
  }
  const normalize = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const c = normalize(childPath);
  const p = normalize(parentPath);
  return c === p || c.startsWith(`${p}/`);
}

function directoryLabel(directory: string): string | undefined {
  const parts = normalizeDirectory(directory).split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

function normalizeDurationMode(value: unknown): NotificationDurationMode {
  return value === "long" || value === "short" ? value : "auto";
}

function normalizePositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/** Compact elapsed time: `mm:ss` under an hour, `h:mm:ss` above. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}
