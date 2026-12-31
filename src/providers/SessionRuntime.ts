import * as os from "os";
import * as vscode from "vscode";
import { l10n } from "../i18n";
import { canonicalizeWorkspacePath } from "../utils/pathUtils";
import { OutputCaptureManager } from "../services/OutputCaptureManager";
import { OpenCodeApiClient } from "../services/OpenCodeApiClient";
import type { OpenCodeGenerateConnection } from "../services/OpenCodeGenerateClient";
import { PortManager } from "../services/PortManager";
import { ContextSharingService } from "../services/ContextSharingService";
import { OutputChannelService } from "../services/OutputChannelService";
import { InstanceId, InstanceStore } from "../services/InstanceStore";
import { isOhMyOpenCodeSlimAvailable } from "../services/openCodeConfigPath";
import {
  OpenCodeClientKind,
  ServiceRestartPromptAction,
  TerminalBackendType,
} from "../types";
import {
  OpenCodeFileReference,
  OpenCodeToolOperator,
  type FileReferenceTextFormat,
} from "../services/aiTools/OpenCodeToolOperator";
import { TerminalManager } from "../terminals/TerminalManager";
import {
  detectOpenCodeMajorVersion,
  resolveOpenCodeV2Service,
  extractCliBinary,
  commandBypassesSharedService,
  runOpenCodeCliCommand,
} from "../services/OpenCodeCliCompat";
import {
  getConfiguredClientKind,
  probeOpenCodeClientsInShell,
  resolveOpenCodeClient,
} from "../services/OpenCodeClientResolver";
import { TerminalBackendRegistry } from "../services/terminalBackends";
import type { IdeContextServer } from "../services/ideContext/IdeContextServer";
import type {
  BackendLaunchPlan,
} from "../services/terminalBackends";
import { NativeTerminalManager } from "../services/NativeTerminalManager";
import type { OpenCodeEventConnection } from "../services/notifications/OpenCodeEventStream";
import type { StartupGateOutcome } from "../services/StartupCoordinator";
import type { LaunchGate } from "../services/LaunchGate";

interface StartupWorkspaceResolution {
  workspacePath: string;
  isWorkspaceScoped: boolean;
}

/**
 * Policy for the shared OpenCode v2 background service during a restart.
 * - "prompt": ask the user with a modal dialog (manual restarts).
 * - "always": restart the service without asking (restart-after-update,
 *   where the updated binary requires a fresh service).
 */
export type ServiceRestartPolicy = "prompt" | "always" | "never";

interface SessionRuntimeCallbacks {
  postMessage: (message: unknown) => void;
  onActiveInstanceChanged: (instanceId: InstanceId) => void;
  requestStartOpenCode: () => Promise<void>;
  /**
   * Reports the active OpenCode v2 service endpoint (or `undefined` when it is
   * not attached) so extension-side features can subscribe to the event feed.
   */
  onV2ConnectionChanged?: (connection: OpenCodeEventConnection | undefined) => void;
}

export interface SessionState {
  instanceId: InstanceId;
  terminalKey: string;
  port?: number;
  backendState?: import("../services/terminalBackends").BackendSessionState;
  backend: TerminalBackendType;
}

export class SessionRuntime {
  private static readonly LEGACY_TERMINAL_ID: InstanceId = "ai-sidebar-terminal-main";

  private activeInstanceId: InstanceId = "default";
  private isStarted = false;
  private isStarting = false;
  private apiClient?: OpenCodeApiClient;
  /** Live endpoint used for text generation (changelog translation). */
  private translationConnection?: OpenCodeGenerateConnection;
  private httpAvailable = false;
  private dataListener?: vscode.Disposable;
  private exitListener?: vscode.Disposable;
  private activeInstanceSubscription?: vscode.Disposable;
  private lastKnownCols = 0;
  private lastKnownRows = 0;
  private activeBackend: TerminalBackendType = "native";
  /** Resolves the pending in-webview service-restart prompt (see promptServiceRestartInWebview). */
  private serviceRestartPromptResolver?: (action: ServiceRestartPromptAction) => void;
  /**
   * Launch command snapshot taken when the session last started. Restart
   * and reconnect judgments use it so mid-session settings changes cannot
   * drift the decision away from what actually runs.
   */
  private activeLaunchCommand?: string;
  private activeClientKind: OpenCodeClientKind = "typescript";
  /** Single-flight start queue; state transitions never overlap. */
  private lifecycle: Promise<unknown> = Promise.resolve();
  private pendingStart?: Promise<SessionState | undefined>;
  private disposal?: Promise<void>;
  private editorContextSettingsSubscription?: vscode.Disposable;
  private editorContextRefreshQueued = false;
  private editorContextUpdate?: Promise<void>;
  private openCodeCliMajor: number | undefined;
  private openCodeMajorRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private session?: SessionState;
  /**
   * Pre-launch config sync only makes sense once per window: restart and
   * instance switching reuse startDefaultSession, and rewriting cli.json
   * under a running TUI would race that process's own writes.
   */
  private hasLaunchedOnce = false;

  public constructor(
    private readonly terminalManager: TerminalManager,
    _captureManager: OutputCaptureManager,
    _openCodeApiClient: OpenCodeApiClient | undefined,
    _portManager: PortManager,
    private readonly backendRegistry: TerminalBackendRegistry,
    private readonly instanceStore: InstanceStore | undefined,
    private readonly logger: OutputChannelService,
    private readonly contextSharingService: ContextSharingService,
    private readonly opencodeOperator: OpenCodeToolOperator,
    private readonly callbacks: SessionRuntimeCallbacks,
    private readonly nativeTerminalManager?: NativeTerminalManager,
    private readonly ideContextServer?: IdeContextServer,
    private readonly launchGate?: LaunchGate,
  ) {
    if (this.instanceStore) {
      this.subscribeToActiveInstanceChanges();
    } else {
      this.activeInstanceId = SessionRuntime.LEGACY_TERMINAL_ID;
    }
    if (this.ideContextServer) {
      this.editorContextSettingsSubscription = vscode.workspace.onDidChangeConfiguration(
        (event) => {
          if (
            event.affectsConfiguration("opencode-cli-sidebar.autoShareContext") ||
            event.affectsConfiguration("opencode-cli-sidebar.fileSendMode")
          ) {
            this.scheduleEditorContextRefresh();
          }
        },
      );
    }
  }

  public getActiveInstanceId(): InstanceId {
    return this.activeInstanceId;
  }

  public getActiveTerminalId(): string {
    return (
      this.session?.terminalKey ??
      this.resolveTerminalIdForInstance(this.activeInstanceId)
    );
  }

  public getLastKnownTerminalSize(): { cols: number; rows: number } {
    return { cols: this.lastKnownCols, rows: this.lastKnownRows };
  }

  public setLastKnownTerminalSize(cols: number, rows: number): void {
    this.lastKnownCols = cols;
    this.lastKnownRows = rows;
  }

  public isStartedFlag(): boolean {
    return this.isStarted;
  }

  /**
   * Currently resolved OpenCode CLI major version. Undefined while the
   * binary has not been resolved yet, including a session "started" while
   * the CLI was missing (the version parse can never succeed there).
   */
  public getCliMajorVersion(): number | undefined {
    return this.openCodeCliMajor;
  }

  /** True while a session launch is in progress and not yet settled. */
  public isStartingSession(): boolean {
    return this.isStarting;
  }

  /** Client flavor the running session actually launched with. */
  public getActiveClientKind(): OpenCodeClientKind {
    return this.activeClientKind;
  }

  public getApiClient(): OpenCodeApiClient | undefined {
    return this.apiClient;
  }

  /** Connection used for text generation, or undefined when HTTP is unavailable. */
  public getGenerateConnection(): OpenCodeGenerateConnection | undefined {
    return this.translationConnection;
  }

  public getActiveBackend(): TerminalBackendType {
    return this.activeBackend;
  }

  public isHttpAvailable(): boolean {
    return this.httpAvailable;
  }

  public hasLiveTerminalProcess(): boolean {
    return (
      this.isStarted &&
      this.terminalManager.getTerminal(this.getActiveTerminalId()) !== undefined
    );
  }

  public getActiveSession(): SessionState | undefined {
    return this.session ? { ...this.session } : undefined;
  }

  public async startOpenCode(): Promise<void> {
    if (this.pendingStart) {
      await this.pendingStart;
      return;
    }
    const run = this.enqueue(() => this.startDefaultSession());
    this.pendingStart = run;
    try {
      await run;
    } finally {
      if (this.pendingStart === run) {
        this.pendingStart = undefined;
      }
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(task, task);
    this.lifecycle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public async switchToInstance(
    instanceId: InstanceId,
    options?: { forceRestart?: boolean },
  ): Promise<void> {
    if (this.disposal) {
      return;
    }
    const forceRestart = options?.forceRestart ?? false;
    if (instanceId === this.activeInstanceId && !forceRestart) {
      return;
    }

    this.disposeListeners();
    this.resetState(false);
    this.activeInstanceId = instanceId;

    this.callbacks.postMessage({ type: "clearTerminal" });

    const existingTerminal =
      this.terminalManager.getByInstance(instanceId) ||
      this.terminalManager.getTerminal(instanceId);

    if (existingTerminal && !forceRestart) {
      this.isStarted = true;
      this.openCodeCliMajor = 2;
      this.activeClientKind = getConfiguredClientKind();
      this.reconnectListeners();
      this.syncActiveInstance(instanceId);

      const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
      const httpTimeout = config.get<number>("httpTimeout", 5000);
      const directory = this.resolveStartupWorkspacePath().workspacePath;
      const command = this.resolveActiveLaunchCommand();
      const v2Service = await resolveOpenCodeV2Service(command);
      if (v2Service) {
        this.apiClient = OpenCodeApiClient.fromV2Service(v2Service, {
          maxRetries: 10,
          baseDelay: 200,
          timeoutMs: httpTimeout,
          directory,
        });
        this.translationConnection = {
          protocol: "v2",
          baseUrl: v2Service.url,
          password: v2Service.password,
          directory,
        };
        await this.pollForHttpReadiness();
      } else {
        this.scheduleOpenCodeV2Attach(command);
      }
      this.notifyV2ConnectionChanged();

      if (this.lastKnownCols && this.lastKnownRows) {
        this.terminalManager.resizeTerminal(
          this.getActiveTerminalId(),
          this.lastKnownCols,
          this.lastKnownRows,
        );
      }
      return;
    }

    if (existingTerminal && forceRestart) {
      this.terminalManager.killByInstance(instanceId);
      this.terminalManager.killTerminal(instanceId);
    }

    await this.callbacks.requestStartOpenCode();
    this.syncActiveInstance(instanceId);
  }

  private async startDefaultSession(): Promise<SessionState | undefined> {
    if (this.disposal) {
      return;
    }
    if (this.isStarted || this.isStarting) {
      return (
        this.session ?? {
          instanceId: this.activeInstanceId,
          terminalKey: this.getActiveTerminalId(),
          backend: "native",
        }
      );
    }

    this.isStarting = true;

    try {
      this.disposeListeners();

      const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
      const httpTimeout = config.get<number>("httpTimeout", 5000);
      const { workspacePath } = this.resolveStartupWorkspacePath();

      const client = resolveOpenCodeClient(config);
      const opencodeArgs = config.get<string[]>("opencode.args", []);
      const continueLastSession = config.get<boolean>(
        "opencode.continueLastSession",
        true,
      );
      if (opencodeArgs.some((arg) => arg === "--port" || arg.startsWith("--port="))) {
        this.isStarting = false;
        void vscode.window.showErrorMessage(
          l10n.t(
            "OpenCode v2 does not accept --port. Remove it from the OpenCode launch arguments.",
          ),
        );
        return;
      }

      const command = this.opencodeOperator.getLaunchCommand({
        commandPath: client.binary,
        args: opencodeArgs,
        continueLastSession,
      });
      if (!command) {
        this.isStarting = false;
        void vscode.window.showWarningMessage(
          l10n.t(
            "OpenCode launch command is empty. Check the opencode.commandPath setting.",
          ),
        );
        return;
      }

      let v2Service: Awaited<ReturnType<typeof resolveOpenCodeV2Service>>;
      try {
        v2Service = await resolveOpenCodeV2Service(command);
      } catch (error) {
        this.logger.debug(
          `[SessionRuntime] v2 service probe failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        v2Service = undefined;
      }

      let major =
        client.kind === "rust"
          ? 2
          : ((await detectOpenCodeMajorVersion(command)) ?? (v2Service ? 2 : undefined));
      if (client.kind === "typescript" && major === undefined && !v2Service) {
        const probes = await probeOpenCodeClientsInShell(config);
        const version = probes.typescript.version;
        const parsed = version ? Number(version.split(".")[0]) : undefined;
        if (parsed !== undefined && Number.isFinite(parsed) && parsed > 0) {
          major = parsed;
        }
      }
      if (client.kind === "typescript" && major !== undefined && major < 2) {
        this.isStarting = false;
        void vscode.window.showErrorMessage(
          l10n.t(
            "OpenCode v1 is no longer supported. Upgrade OpenCode to v2 to use this extension.",
          ),
        );
        return;
      }
      if (client.kind === "typescript" && major === undefined && !v2Service) {
        this.isStarting = false;
        void vscode.window.showErrorMessage(
          l10n.t(
            "Could not verify an OpenCode v2 installation. Upgrade OpenCode and try again.",
          ),
        );
        return;
      }

      this.activeClientKind = client.kind;
      this.activeLaunchCommand = command;
      this.logger.info(
        `[SessionRuntime] launch client=${client.kind} binary=${JSON.stringify(client.binary)}`,
      );
      this.openCodeCliMajor = 2;
      const port = v2Service?.port;

      let nativeLaunchPlan: BackendLaunchPlan | undefined;
      if (this.nativeTerminalManager) {
        nativeLaunchPlan = this.nativeTerminalManager.create(
          this.activeInstanceId,
          {
            command,
            args: opencodeArgs,
            cwd: workspacePath,
          },
        );
      }

      if (this.disposal) {
        return;
      }

      const firstLaunch = !this.hasLaunchedOnce;
      this.hasLaunchedOnce = true;
      if (this.launchGate) {
        let outcome: StartupGateOutcome = "skipped";
        if (this.launchGate.beforeStart) {
          outcome = await this.launchGate.beforeStart();
          this.logger.info(`[TerminalProvider] OpenCode startup gate: ${outcome}`);
        }
        if (this.disposal) {
          return;
        }
        if (firstLaunch) {
          await this.launchGate.beforeOpenCodeStart(outcome);
        }
        if (!this.disposal && this.launchGate.beforeSpawn) {
          try {
            await this.launchGate.beforeSpawn();
          } catch (error) {
            this.logger.warn(
              `[TerminalProvider] Launch gate beforeSpawn failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }

      // Read the latest settings after any launch gates, but publish the channel
      // before the TUI starts discovering it.
      await this.refreshEditorContextWs(true);
      if (this.disposal) {
        return;
      }
      this.terminalManager.createTerminal(
        this.activeInstanceId,
        command,
        { OPENCODE_CALLER: "vscode" },
        port,
        this.lastKnownCols || undefined,
        this.lastKnownRows || undefined,
        this.activeInstanceId,
        workspacePath,
        // The native client drops typographic punctuation, symbols and emoji
        // when they arrive as raw UTF-8 on the pty; key-code form is reliable.
        client.kind === "rust" ? "csiu" : "raw",
      );

      this.session = {
        instanceId: this.activeInstanceId,
        terminalKey: this.activeInstanceId,
        port,
        backendState: nativeLaunchPlan?.state,
        backend: "native",
      };

      if (this.instanceStore) {
        try {
          const existing = this.instanceStore.get(this.activeInstanceId);
          if (existing) {
            this.instanceStore.upsert({
              ...existing,
              config: {
                ...existing.config,
                terminalBackend: "native",
              },
              runtime: {
                ...existing.runtime,
                terminalKey: this.activeInstanceId,
                terminalBackend: "native",
                backendState: nativeLaunchPlan?.state,
                port: port ?? existing.runtime.port,
              },
            });
          } else {
            this.instanceStore.upsert({
              config: {
                id: this.activeInstanceId,
                terminalBackend: "native",
              },
              runtime: {
                terminalKey: this.activeInstanceId,
                terminalBackend: "native",
                backendState: nativeLaunchPlan?.state,
                port,
              },
              state: "connected",
            });
          }
        } catch (err) {
          this.logger.warn(
            `[TerminalProvider] Failed to update instance store with terminal key: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      this.reconnectListeners();

      this.isStarted = true;

      this.notifyActiveSession();

      this.callbacks.postMessage({ type: "openCodeSessionStarted" });

      if (!v2Service) {
        this.scheduleOpenCodeV2Attach(command);
      }

      if (v2Service) {
        this.apiClient = OpenCodeApiClient.fromV2Service(v2Service, {
          maxRetries: 10,
          baseDelay: 200,
          timeoutMs: httpTimeout,
          directory: workspacePath,
        });
        this.translationConnection = {
          protocol: "v2",
          baseUrl: v2Service.url,
          password: v2Service.password,
          directory: workspacePath,
        };
        await this.pollForHttpReadiness();
      } else {
        this.translationConnection = undefined;
        this.logger.info(
          "[TerminalProvider] OpenCode v2 service is not up yet; waiting for it in the background",
        );
        this.httpAvailable = false;
      }
      this.notifyV2ConnectionChanged();

      return { ...this.session };
    } finally {
      this.isStarting = false;
      if (!this.isStarted && this.ideContextServer?.isRunning()) {
        this.scheduleEditorContextRefresh();
      }
    }
  }

  /**
   * Restarts the active session. Kept synchronous for existing callers;
   * the teardown, optional v2 service restart, and relaunch happen in
   * restartSession().
   */
  public restart(serviceRestart: ServiceRestartPolicy = "prompt"): void {
    void this.enqueue(() => this.restartSession(serviceRestart));
  }

  /** Restarts and resolves only after the relaunched session settles. */
  public async restartAndWait(
    serviceRestart: ServiceRestartPolicy = "never",
  ): Promise<void> {
    await this.enqueue(() => this.restartSession(serviceRestart));
  }

  /**
   * Tears down the active session and relaunches it. When the session being
   * restarted is OpenCode v2 and the TUI attaches to the shared background
   * service, the service is restarted per the given policy: "prompt" asks
   * the user through an in-webview prompt (cancelling it aborts the
   * restart), "always" restarts it without asking (restart-after-update). Standalone (`--standalone`) and explicit-server
   * (`--server <url>`) TUIs skip the service restart entirely because they
   * never attach to the shared service. A failed service restart is logged
   * but non-fatal: the terminal relaunch below must always proceed.
   */
  private async restartSession(
    serviceRestart: ServiceRestartPolicy = "prompt",
  ): Promise<void> {
    if (this.disposal) {
      return;
    }
    // Capture the v2 service-restart target BEFORE resetState() clears
    // openCodeCliMajor — the gate and the launch command are only readable
    // from the session being torn down.
    let serviceRestartBinary: string | undefined;
    if (this.isOpenCodeV2Active()) {
      const command = this.resolveActiveLaunchCommand();
      if (commandBypassesSharedService(command)) {
        this.logger.info(
          "[SessionRuntime] OpenCode v2 TUI runs without the shared background service; skipping background service restart",
        );
      } else {
        const binary = extractCliBinary(command);
        if (binary) {
          serviceRestartBinary = binary;
        } else {
          this.logger.warn(
            "[SessionRuntime] Could not extract OpenCode CLI binary for background service restart",
          );
        }
      }
    }

    // Resolve the service decision before tearing anything down so the
    // current session stays untouched while the prompt is open; cancelling
    // the prompt aborts the restart entirely.
    let restartService = false;
    if (serviceRestartBinary) {
      if (serviceRestart === "never") {
        restartService = false;
        this.logger.info(
          "[SessionRuntime] Keeping the background service running (client switch)",
        );
      } else if (serviceRestart === "always") {
        restartService = true;
        this.logger.info(
          "[SessionRuntime] Restarting background service without prompting (restart-after-update)",
        );
      } else {
        const answer = await this.promptServiceRestartInWebview();
        if (answer === "cancel") {
          this.logger.info(
            "[SessionRuntime] Terminal restart cancelled from the service-restart prompt",
          );
          return;
        }
        restartService = answer === "restartService";
        this.logger.info(
          `[SessionRuntime] Background service restart on terminal restart: ${restartService ? "yes" : "no"}`,
        );
      }
    }

    this.disposeListeners();
    this.destroyActiveSession();
    this.resetState();

    this.callbacks.postMessage({ type: "clearTerminal" });

    if (serviceRestartBinary && restartService) {
      this.logger.info(
        `[SessionRuntime] Restarting OpenCode v2 background service (${serviceRestartBinary} service restart)`,
      );
      try {
        const output = await runOpenCodeCliCommand(
          serviceRestartBinary,
          ["service", "restart"],
          15000,
        );
        this.logger.info(
          `[SessionRuntime] OpenCode v2 background service restarted: ${output.trim()}`,
        );
      } catch (error) {
        // Non-fatal: the TUI relaunch below still runs and will start or
        // reconnect to a service on its own.
        this.logger.warn(
          `[SessionRuntime] OpenCode v2 background service restart failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    await this.startDefaultSession();
  }

  /**
   * Shows the service-restart prompt inside the webview and resolves with
   * the user's answer. Any previous unanswered prompt is cancelled first so
   * a stale restart cannot linger.
   */
  private promptServiceRestartInWebview(): Promise<ServiceRestartPromptAction> {
    this.serviceRestartPromptResolver?.("cancel");
    return new Promise<ServiceRestartPromptAction>((resolve) => {
      this.serviceRestartPromptResolver = resolve;
      this.callbacks.postMessage({ type: "showServiceRestartPrompt" });
    });
  }

  /** Resolves the pending prompt; called by MessageRouter with the webview answer. */
  public answerServiceRestartPrompt(action: ServiceRestartPromptAction): void {
    const resolve = this.serviceRestartPromptResolver;
    this.serviceRestartPromptResolver = undefined;
    resolve?.(action);
  }

  public resetState(releasePorts: boolean = true): void {
    this.isStarted = false;
    this.isStarting = false;
    this.httpAvailable = false;
    this.apiClient = undefined;
    this.translationConnection = undefined;
    this.notifyV2ConnectionChanged();
    this.openCodeCliMajor = undefined;
    if (this.openCodeMajorRetryTimer) {
      clearTimeout(this.openCodeMajorRetryTimer);
      this.openCodeMajorRetryTimer = null;
    }
    this.session = undefined;
  }

  public disposeListeners(): void {
    if (this.dataListener) {
      this.dataListener.dispose();
      this.dataListener = undefined;
    }
    if (this.exitListener) {
      this.exitListener.dispose();
      this.exitListener = undefined;
    }
  }

  public reconnectListeners(): void {
    this.disposeListeners();

    this.dataListener = this.terminalManager.onData((event) => {
      const session = this.findSessionByTerminalKey(event.id);
      if (!session) {
        return;
      }
      this.callbacks.postMessage({
        type: "terminalOutput",
        data: event.data,
      });
    });

    this.exitListener = this.terminalManager.onExit((id) => {
      const session = this.findSessionByTerminalKey(id);
      if (!session) {
        return;
      }

      this.resetState();
      this.scheduleEditorContextRefresh();
      this.callbacks.postMessage({
        type: "terminalExited",
      });
    });
  }

  public async pollForHttpReadiness(): Promise<void> {
    if (!this.apiClient) {
      return;
    }

    // Outer-retry-only window sized for real OpenCode startup latency.
    // Previous value (10 attempts * 200 ms = 2 s) was far too short, and the
    // inner exponential backoff inside healthCheck() amplified each failed
    // outer attempt to ~100 s while logging nothing — leaving auto-context
    // permanently stuck. We now call healthCheckOnce() (no inner retry) and
    // surface every failure so the operator can see what is happening.
    const maxRetries = 30;
    const delayMs = 500;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const isHealthy = await this.apiClient.healthCheckOnce();
        if (isHealthy) {
          this.httpAvailable = true;
          this.logger.info("[TerminalProvider] HTTP API is ready");
          return;
        }
        this.logger.info(
          `[TerminalProvider] Health check attempt ${attempt}/${maxRetries} returned unhealthy`,
        );
      } catch (error) {
        this.logger.info(
          `[TerminalProvider] Health check attempt ${attempt}/${maxRetries} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (attempt < maxRetries) {
        await this.sleep(delayMs);
      }
    }

    this.logger.info(
      "[TerminalProvider] HTTP API not available after retries, using message passing fallback",
    );
    this.httpAvailable = false;
  }

  public sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  public resolveStartupWorkspacePath(): StartupWorkspaceResolution {
    const instanceWorkspacePath = this.resolveWorkspacePathFromActiveInstance();
    if (instanceWorkspacePath) {
      return {
        workspacePath: canonicalizeWorkspacePath(instanceWorkspacePath),
        isWorkspaceScoped: true,
      };
    }

    const workspaceFolderPath =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (workspaceFolderPath) {
      return {
        workspacePath: canonicalizeWorkspacePath(workspaceFolderPath),
        isWorkspaceScoped: true,
      };
    }

    return {
      workspacePath: canonicalizeWorkspacePath(os.homedir()),
      isWorkspaceScoped: false,
    };
  }

  public resolveWorkspacePathFromActiveInstance(): string | undefined {
    if (!this.instanceStore) {
      return undefined;
    }

    const record = this.instanceStore.get(this.activeInstanceId);
    const workspaceUri = record?.config.workspaceUri;
    if (!workspaceUri) {
      return undefined;
    }

    try {
      const parsed = vscode.Uri.parse(workspaceUri);
      return parsed.fsPath || undefined;
    } catch {
      return undefined;
    }
  }

  public resolveInstanceIdFromSessionId(sessionId: string): InstanceId {
    if (!this.instanceStore) {
      return this.activeInstanceId;
    }

    if (this.instanceStore.get(sessionId)) {
      return sessionId;
    }

    return this.activeInstanceId;
  }

  public formatDroppedFiles(
    paths: string[],
    options: { useAtSyntax: boolean; format?: FileReferenceTextFormat },
  ): string {
    return this.opencodeOperator.formatDroppedFiles(paths, options);
  }

  public formatFileReference(
    reference: OpenCodeFileReference,
    format?: FileReferenceTextFormat,
  ): string {
    return this.opencodeOperator.formatFileReference(reference, format);
  }

  public formatPastedImage(tempPath: string): string | undefined {
    return this.opencodeOperator.formatPastedImage(tempPath);
  }

  public subscribeToActiveInstanceChanges(): void {
    if (!this.instanceStore) {
      return;
    }

    try {
      this.activeInstanceId = this.instanceStore.getActive().config.id;
    } catch {
      // intentionally empty: no active instance is fine during init
    }

    this.activeInstanceSubscription = this.instanceStore.onDidSetActive(
      (id) => {
        this.callbacks.onActiveInstanceChanged(id);
      },
    );
  }

  private syncActiveInstance(instanceId: InstanceId): void {
    if (!this.instanceStore) {
      return;
    }
    try {
      const currentActive = this.instanceStore.getActive().config.id;
      if (currentActive !== instanceId) {
        this.instanceStore.setActive(instanceId);
      }
    } catch {
      // intentionally empty: getActive() may throw if instance removed
    }
  }

  /**
   * Polls for the v2 background service after the TUI is up. The service
   * file may appear only after launch, and the CLI version probe can fail
   * when the binary lives on the user's shell PATH.
   */
  private scheduleOpenCodeV2Attach(command: string, attempt = 0): void {
    if (this.openCodeMajorRetryTimer) {
      clearTimeout(this.openCodeMajorRetryTimer);
    }
    this.openCodeMajorRetryTimer = setTimeout(
      () => {
        this.openCodeMajorRetryTimer = null;
        if (!this.isStarted || this.apiClient) {
          return;
        }
        void resolveOpenCodeV2Service(command).then((service) => {
          if (!service) {
            if (attempt < 10 && this.isStarted && !this.apiClient) {
              this.scheduleOpenCodeV2Attach(command, attempt + 1);
            }
            return;
          }
          if (this.apiClient || !this.isStarted) {
            return;
          }
          const workspacePath = this.resolveStartupWorkspacePath().workspacePath;
          this.apiClient = OpenCodeApiClient.fromV2Service(service, {
            maxRetries: 10,
            baseDelay: 200,
            timeoutMs: 5000,
            directory: workspacePath,
          });
          this.translationConnection = {
            protocol: "v2",
            baseUrl: service.url,
            password: service.password,
            directory: workspacePath,
          };
          this.openCodeCliMajor = 2;
          this.notifyV2ConnectionChanged();
          this.notifyActiveSession();
          void this.pollForHttpReadiness();
        });
      },
      attempt === 0 ? 1500 : 3000,
    );
  }

  /**
   * True when the resolved OpenCode CLI major is >= 2.
   */
  public isOpenCodeV2Active(): boolean {
    return (this.openCodeCliMajor ?? 0) >= 2;
  }

  /**
   * Reports the current OpenCode v2 endpoint to listeners. Duplicate reports
   * are harmless: consumers compare the endpoint before resubscribing.
   */
  private notifyV2ConnectionChanged(): void {
    const connection = this.translationConnection;
    this.callbacks.onV2ConnectionChanged?.(
      connection
        ? {
            baseUrl: connection.baseUrl,
            password: connection.password,
            directory: connection.directory,
          }
        : undefined,
    );
  }

  private notifyActiveSession(): void {
    this.callbacks.postMessage({
      type: "activeSession",
      backend: "native",
      clientKind: this.activeClientKind,
      openCodeV2: this.isOpenCodeV2Active(),
      hasOhMyOpenCodeSlim: isOhMyOpenCodeSlimAvailable(),
    });
  }

  public dispose(): Promise<void> {
    if (this.disposal) {
      return this.disposal;
    }
    // Queued refreshes bail out once disposed. Wait only for an in-flight WS
    // operation, not for unrelated work such as a launch gate or HTTP polling.
    this.disposal = (this.editorContextUpdate ?? Promise.resolve()).finally(() =>
      this.stopEditorContextWs(),
    );
    this.editorContextSettingsSubscription?.dispose();
    this.editorContextSettingsSubscription = undefined;
    this.disposeListeners();
    this.serviceRestartPromptResolver?.("cancel");
    this.serviceRestartPromptResolver = undefined;
    if (this.openCodeMajorRetryTimer) {
      clearTimeout(this.openCodeMajorRetryTimer);
      this.openCodeMajorRetryTimer = null;
    }
    this.activeInstanceSubscription?.dispose();
    this.activeInstanceSubscription = undefined;
    if (this.session) {
      this.terminalManager.killByInstance(this.session.instanceId);
      this.terminalManager.killTerminal(this.session.terminalKey);
    }
    this.session = undefined;
    this.translationConnection = undefined;
    this.notifyV2ConnectionChanged();
    return this.disposal;
  }

  private scheduleEditorContextRefresh(): void {
    if (this.disposal || !this.ideContextServer || this.editorContextRefreshQueued) {
      return;
    }
    this.editorContextRefreshQueued = true;
    void this.enqueue(() => {
      this.editorContextRefreshQueued = false;
      return this.refreshEditorContextWs(this.isStarted);
    });
  }

  private async refreshEditorContextWs(allowStart: boolean): Promise<void> {
    const server = this.ideContextServer;
    if (this.disposal || !server) {
      return;
    }
    const needsTransport = allowStart && this.needsEditorContextTransport();
    if (needsTransport === server.isRunning()) {
      return;
    }
    const update = needsTransport ? this.startEditorContextWs(server) : this.stopEditorContextWs();
    this.editorContextUpdate = update;
    try {
      await update;
    } finally {
      this.editorContextUpdate = undefined;
    }
  }

  private needsEditorContextTransport(): boolean {
    const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
    return (
      config.get<boolean>("autoShareContext", true) ||
      config.get<string>("fileSendMode", "attachment") !== "path"
    );
  }

  private async startEditorContextWs(server: IdeContextServer): Promise<void> {
    const folders =
      vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    if (folders.length === 0) {
      this.logger.warn(
        "[TerminalProvider] Editor context WS not started: no workspace folders",
      );
      return;
    }
    try {
      const result = await server.start(folders);
      if (result.started) {
        this.logger.info(
          `[TerminalProvider] Editor context WS on port ${result.port} (${result.reason})`,
        );
      } else {
        this.logger.info(
          `[TerminalProvider] Editor context WS deferred: ${result.reason}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `[TerminalProvider] Failed to start editor context WS: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async stopEditorContextWs(): Promise<void> {
    const server = this.ideContextServer;
    if (!server?.isRunning()) {
      return;
    }
    try {
      await server.stop();
    } catch (error) {
      this.logger.warn(
        `[TerminalProvider] Failed to stop editor context WS: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private destroyActiveSession(): void {
    if (!this.session) {
      return;
    }

    this.terminalManager.killByInstance(this.session.instanceId);
    this.terminalManager.killTerminal(this.session.terminalKey);
    this.session = undefined;

    this.disposeListeners();
    this.isStarted = false;
    this.isStarting = false;
    this.httpAvailable = false;
    this.apiClient = undefined;
    this.translationConnection = undefined;
    this.notifyV2ConnectionChanged();
    this.activeLaunchCommand = undefined;
  }

  private findSessionByTerminalKey(terminalKey: string): SessionState | undefined {
    if (this.session?.terminalKey === terminalKey) {
      return this.session;
    }
    return undefined;
  }

  private resolveTerminalIdForInstance(instanceId: InstanceId): string {
    if (!this.instanceStore) {
      return instanceId;
    }

    try {
      return (
        this.instanceStore.get(instanceId)?.runtime.terminalKey ?? instanceId
      );
    } catch {
      return instanceId;
    }
  }

  /**
   * Builds the OpenCode launch command from the `opencode.commandPath`,
   * `opencode.args`, and `opencode.continueLastSession` settings,
   * e.g. `"opencode -c"`.
   */
  private resolveOpenCodeLaunchCommand(
    config = vscode.workspace.getConfiguration("opencode-cli-sidebar"),
  ): string {
    return this.opencodeOperator.getLaunchCommand({
      commandPath: resolveOpenCodeClient(config).binary,
      args: config.get<string[]>("opencode.args", []),
      continueLastSession: config.get<boolean>(
        "opencode.continueLastSession",
        true,
      ),
    });
  }

  /**
   * Launch command pinned at session start; falls back to the current
   * settings when no session has been started yet.
   */
  private resolveActiveLaunchCommand(): string {
    return this.activeLaunchCommand ?? this.resolveOpenCodeLaunchCommand();
  }
}
