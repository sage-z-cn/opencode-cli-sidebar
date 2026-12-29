import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { l10n } from "../i18n";
import { TerminalProvider } from "../providers/TerminalProvider";
import { OpenCodeCodeActionProvider } from "../providers/CodeActionProvider";
import { TerminalManager } from "../terminals/TerminalManager";
import { OutputCaptureManager } from "../services/OutputCaptureManager";
import { ContextSharingService } from "../services/ContextSharingService";
import { ContextManager } from "../services/ContextManager";
import { OutputChannelService } from "../services/OutputChannelService";
import { SettingsMigrationService } from "../services/SettingsMigrationService";
import { setOpenCodeCliCompatDiagnostics } from "../services/OpenCodeCliCompat";
import { InstanceDiscoveryService } from "../services/InstanceDiscoveryService";
import { OpenCodeApiClient } from "../services/OpenCodeApiClient";
import { InstanceStore } from "../services/InstanceStore";
import { InstanceRegistry } from "../services/InstanceRegistry";
import { InstanceQuickPick } from "../services/InstanceQuickPick";
import { NativeTerminalManager } from "../services/NativeTerminalManager";
import {
  getOpenCodeUpdateConfig,
  OpenCodeUpdateService,
} from "../services/OpenCodeUpdateService";
import { OpenCodeChangelogService } from "../services/OpenCodeChangelogService";
import { ChangelogTranslationService } from "../services/ChangelogTranslationService";
import { ConfigSyncService } from "../services/sync/ConfigSyncService";
import {
  getActiveConfigSyncService,
  setActiveConfigSyncService,
} from "../services/sync/syncServiceRegistry";
import {
  PreStartSyncGate,
  asPreStartSyncRunner,
  type PreStartSyncOutcome,
} from "../services/sync/PreStartSyncGate";
import type { LaunchGate } from "../services/LaunchGate";
import { MagpieReadinessGate } from "../services/MagpieReadinessGate";
import { OpenCodeReadiness } from "../services/OpenCodeReadiness";
import { StartupCoordinator } from "../services/StartupCoordinator";
import { IdeContextServer } from "../services/ideContext/IdeContextServer";
import { NotificationService } from "../services/notifications/NotificationService";
import { createNotificationClaimStore } from "../services/notifications/NotificationClaimStore";
import { SystemNotifier } from "../services/notifications/SystemNotifier";
import { PortManager } from "../services/PortManager";
import {
  getConfiguredClientKind,
  probeOpenCodeClientsInShell,
  resolveOpenCodeClient,
} from "../services/OpenCodeClientResolver";
import {
  TerminalBackendRegistry,
} from "../services/terminalBackends";
import {
  registerCommands as registerAllCommands,
  type RegisterCommandDependencies,
} from "./commands";
import type { PreStartSyncResult } from "../types";

/**
 * SecretStorage key used as a cross-window update signal bus:
 * SecretStorage.onDidChange fires in every window of the same profile,
 * and storing the identical value twice fires nothing, so the payload
 * carries a timestamp.
 */
const UPDATE_SYNC_SECRET_KEY = "opencode-cli-sidebar.updateSync";

/**
 * Grace period before the startup sync pass decides nothing is starting
 * OpenCode. A restored window reveals its sidebar a moment after activation,
 * so the pass must not run before that decision is meaningful.
 */
const SYNC_STARTUP_SETTLE_MS = 5_000;
/** Upper bound on the startup sync wait so a broken CLI cannot stall sync. */
const SYNC_STARTUP_WAIT_MS = 60_000;
/**
 * How long a window waits before showing the in-sidebar startup indicator.
 * The common case is a service that is already warm, so showing it
 * immediately would only flicker.
 */
const STARTUP_PROGRESS_DELAY_MS = 1_500;

/**
 * Manages extension activation, service initialization, and cleanup.
 */
export class ExtensionLifecycle {
  private terminalManager: TerminalManager | undefined;
  private tuiProvider: TerminalProvider | undefined;
  private captureManager: OutputCaptureManager | undefined;
  private contextSharingService: ContextSharingService | undefined;
  private outputChannelService: OutputChannelService | undefined;
  private contextManager: ContextManager | undefined;
  private instanceDiscoveryService: InstanceDiscoveryService | undefined;
  private codeActionProvider: OpenCodeCodeActionProvider | undefined;
  private instanceStore: InstanceStore | undefined;
  private instanceRegistry: InstanceRegistry | undefined;
  private instanceQuickPick: InstanceQuickPick | undefined;
  private portManager: PortManager | undefined;
  private backendRegistry: TerminalBackendRegistry | undefined;
  private ideContextServer: IdeContextServer | undefined;
  private opencodeUpdateService: OpenCodeUpdateService | undefined;
  private notificationService: NotificationService | undefined;
  private configSyncService: ConfigSyncService | undefined;
  private openCodeReadiness: OpenCodeReadiness | undefined;
  private startupCoordinator: StartupCoordinator | undefined;
  private preStartSyncGate: PreStartSyncGate | undefined;
  /** Parks each launch until the local magpie service answers. */
  private magpieGate: MagpieReadinessGate | undefined;
  /** Status-bar entry shown while the pre-launch sync holds the start. */
  private preStartSyncStatusItem: vscode.StatusBarItem | undefined;
  /** Startup indicator state posted to the webview, plus its delayed timer. */
  private startupPhase: "starting" | "waitingForMagpie" | "idle" = "idle";
  private startupPhaseVisible = false;
  private startupPhaseTimer: NodeJS.Timeout | undefined;
  private activated = false;
  private tuiProviderRegistration: vscode.Disposable | undefined;
  private context?: vscode.ExtensionContext;

  // Current default terminal ID. SessionRuntime.LEGACY_TERMINAL_ID keeps the
  // pre-rename value ("ai-sidebar-terminal-main") for legacy lookups only;
  // the two constants are intentionally no longer the same.
  private static readonly TERMINAL_ID = "opencode-cli-sidebar-main";

  /** Returns the terminal ID for the active instance, falling back to the static default. */
  private getActiveTerminalId(): string {
    try {
      const active = this.instanceStore?.getActive();
      if (active?.runtime.terminalKey) {
        this.outputChannelService?.info(
          `[DIAG:getActiveTerminalId] resolved terminalKey="${active.runtime.terminalKey}" for instance="${active.config.id}"`,
        );
        return active.runtime.terminalKey;
      }
      if (active) {
        this.outputChannelService?.warn(
          `[DIAG:getActiveTerminalId] NO terminalKey for instance="${active.config.id}", falling back to config.id="${active.config.id}"`,
        );
        return active.config.id;
      }
      this.outputChannelService?.warn(
        `[DIAG:getActiveTerminalId] NO active instance, falling back to TERMINAL_ID="${ExtensionLifecycle.TERMINAL_ID}"`,
      );
      return ExtensionLifecycle.TERMINAL_ID;
    } catch (err) {
      this.outputChannelService?.error(
        `[DIAG:getActiveTerminalId] ERROR: ${err instanceof Error ? err.message : String(err)}`,
      );
      return ExtensionLifecycle.TERMINAL_ID;
    }
  }

  async activate(context: vscode.ExtensionContext): Promise<void> {
    this.context = context;
    const logger = OutputChannelService.getInstance();
    if (this.activated) {
      logger.warn(
        "[ExtensionLifecycle] activate() called while already active - skipping to prevent double provider registration",
      );
      return;
    }
    this.activated = true;
    logger.info("Initializing OpenCode CLI Sidebar...");

    // One-time silent migration of legacy ai-sidebar-terminal settings to
    // the current prefix. Runs before anything reads configuration so
    // freshly migrated values are honored immediately. Failures never
    // block activation.
    try {
      await new SettingsMigrationService(context.globalState, {
        logger,
      }).migrate();
    } catch (error) {
      logger.warn(
        `[ExtensionLifecycle] Legacy settings migration failed and was skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    setOpenCodeCliCompatDiagnostics((level, message) => {
      if (level === "warn") {
        logger.warn(message);
      } else {
        logger.info(message);
      }
    });

    // One-time setup on fresh install: auto-enable sendKeybindingsToShell
    // so Ctrl+P / Ctrl+other keys go to the sidebar opencode terminal immediately.
    await this.ensureSendKeybindingsToShellDefault();

    try {
      this.terminalManager = new TerminalManager();

      this.captureManager = new OutputCaptureManager();
      this.contextSharingService = new ContextSharingService();
      this.outputChannelService = logger;
      this.contextManager = new ContextManager(this.outputChannelService);
      this.instanceDiscoveryService = new InstanceDiscoveryService();

      this.instanceStore = new InstanceStore();
      this.portManager = PortManager.getInstance(this.instanceStore);

      this.backendRegistry = new TerminalBackendRegistry();
      const nativeTerminalManager = new NativeTerminalManager(logger);
      const ideContextServer = new IdeContextServer(logger, {
        serverName: "opencode-cli-sidebar",
        serverVersion: context.extension.packageJSON?.version ?? "0.0.0",
      });
      this.ideContextServer = ideContextServer;
      // Wire editor events -> IDE context WS so OpenCode TUI sees live
      // selection/tab changes in its prompt input area.
      this.contextManager.setIdeContextServer(ideContextServer);
      this.instanceRegistry = new InstanceRegistry(context);
      this.instanceRegistry.hydrate(this.instanceStore);

      this.opencodeUpdateService = new OpenCodeUpdateService(
        context.globalState,
        { logger },
      );
      context.subscriptions.push(this.opencodeUpdateService);
      // Cross-window sync, write side: this window's update flow
      // succeeded, so announce the fresh version to every window of this
      // profile via SecretStorage. The timestamp defeats SecretStorage's
      // identical-value dedupe so each success re-fires onDidChange.
      context.subscriptions.push(
        this.opencodeUpdateService.onDidChangeStatus((event) => {
          if (event.state !== "updateSucceeded" || !event.installedVersion) {
            return;
          }
          void context.secrets
            .store(
              UPDATE_SYNC_SECRET_KEY,
              JSON.stringify({
                version: event.installedVersion,
                at: Date.now(),
              }),
            )
            .then(undefined, (error) => {
              logger.debug(
                `[ExtensionLifecycle] failed to publish the OpenCode version sync signal: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
        }),
      );
      // Cross-window sync, read side: another window announced a fresh
      // version. The provider may not exist yet during activation; the
      // optional chain makes that a no-op, and the provider's own state
      // guard no-ops the originating window's echo of its own signal.
      context.subscriptions.push(
        context.secrets.onDidChange(async (event) => {
          if (event.key !== UPDATE_SYNC_SECRET_KEY) {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(
              (await context.secrets.get(UPDATE_SYNC_SECRET_KEY)) ?? "",
            );
          } catch {
            parsed = undefined;
          }
          // Valid JSON is not necessarily a payload object: "null",
          // numbers, and arrays must all be ignored, not thrown on.
          if (parsed === null || typeof parsed !== "object") {
            logger.debug(
              "[ExtensionLifecycle] ignored a malformed OpenCode version sync signal",
            );
            return;
          }
          const { version, at: rawAt } = parsed as {
            version?: unknown;
            at?: unknown;
          };
          // Validate before advancing the dedupe watermark: a signal
          // without a usable version must not swallow a later valid one.
          if (typeof version !== "string" || !version) {
            return;
          }
          const at = typeof rawAt === "number" ? rawAt : 0;
          if (at <= this.lastSyncSignalAt) {
            return;
          }
          this.lastSyncSignalAt = at;
          void this.tuiProvider?.syncOpenCodeVersionFromOtherWindow(version);
        }),
      );
      const openCodeChangelogService = new OpenCodeChangelogService(
        context.globalState,
        { logger },
      );
      const changelogTranslationService = new ChangelogTranslationService(
        context.globalState,
        () => this.tuiProvider?.getGenerateConnection(),
        logger,
      );

      context.subscriptions.push(this.contextManager);
      context.subscriptions.push(this.instanceDiscoveryService);
      this.instanceQuickPick = new InstanceQuickPick(
        this.instanceStore,
        this.instanceDiscoveryService,
      );

      // `InstanceController` and `ConnectionResolver` stay dormant: nothing
      // in the current tree calls them, and constructing them only held
      // references to the terminal manager and port manager that were never
      // released. Wire them here if instance management is reintroduced.

      context.subscriptions.push(
        vscode.window.onDidCloseTerminal((terminal) => {
          this.captureManager?.cleanup(terminal);
        }),
      );

      // Several windows restore at once and each one would spawn its own
      // contender for the same background service port. One window warms the
      // service through an on-disk lease; the rest attach once it answers.
      const readStartupCli = () => resolveOpenCodeClient().binary;
      this.openCodeReadiness = new OpenCodeReadiness({
        logger,
        command: readStartupCli,
      });
      this.startupCoordinator = new StartupCoordinator({
        storageDir: path.join(context.globalStorageUri.fsPath, "startup"),
        readiness: this.openCodeReadiness,
        logger,
        launchCommand: () => {
          const config = vscode.workspace.getConfiguration(
            "opencode-cli-sidebar",
          );
          const args = config.get<string[]>("opencode.args", []);
          return [resolveOpenCodeClient(config).binary, ...args].join(" ");
        },
        isEnabled: () =>
          vscode.workspace
            .getConfiguration("opencode-cli-sidebar")
            .get<boolean>("startup.coordinate", true),
        // A slow first start would otherwise leave the sidebar blank with no
        // hint that the shared service is still starting.
        onPhase: (phase) => {
          if (phase === "starting") {
            this.showStartupProgress(phase);
          } else {
            this.hideStartupProgress();
          }
        },
      });
      context.subscriptions.push(
        this.startupCoordinator,
        this.openCodeReadiness,
      );

      this.preStartSyncGate = new PreStartSyncGate({
        // TerminalProvider is constructed before ConfigSyncService, so the
        // runner resolves lazily through the registry instead of a captured
        // instance.
        resolveRunner: () => {
          const service = getActiveConfigSyncService();
          return service ? asPreStartSyncRunner(service) : undefined;
        },
        logger,
        globalStoragePath: context.globalStorageUri.fsPath,
        onProgress: (progress) => {
          this.tuiProvider?.postWebviewMessage({
            type: "startupPhase",
            phase: progress === undefined ? "idle" : "preStartSync",
            progress,
          });
        },
        onActiveChange: (active) => {
          if (active) {
            this.showPreStartSyncStatusBar();
          } else {
            this.hidePreStartSyncStatusBar();
          }
        },
        onResult: (outcome) => this.showPreStartSyncResult(outcome),
      });
      context.subscriptions.push(this.preStartSyncGate);
      const magpieGate = new MagpieReadinessGate({
        logger,
        onActiveChange: (active) => {
          if (active) {
            this.showStartupProgress("waitingForMagpie");
          } else {
            this.hideStartupProgress();
          }
        },
      });
      this.magpieGate = magpieGate;
      context.subscriptions.push(magpieGate);
      const startupCoordinator = this.startupCoordinator;
      const preStartSyncGate = this.preStartSyncGate;
      const launchGate: LaunchGate = {
        beforeStart: () => startupCoordinator.beforeStart(),
        beforeOpenCodeStart: async (outcome) => {
          await preStartSyncGate.beforeOpenCodeStart({
            v2ServiceReady: outcome === "ready",
          });
        },
        beforeSpawn: async () => {
          const startedAt = Date.now();
          const outcome = await magpieGate.waitForReady();
          if (outcome === "timeout") {
            this.tuiProvider?.postWebviewMessage({
              type: "magpieWaitTimeout",
              elapsedMs: Date.now() - startedAt,
            });
          }
        },
      };

      const notificationClickPath = "/notify";
      const notificationClickUri = `vscode://${context.extension.id}${notificationClickPath}`;
      const notificationService = new NotificationService({
        logger,
        notifier: new SystemNotifier({ appName: vscode.env.appName }),
        claimEvent: createNotificationClaimStore(
          path.join(os.tmpdir(), "opencode-cli-sidebar-notifications"),
        ).claim,
        clickUri: notificationClickUri,
        getWorkspaceName: () => vscode.workspace.name,
        getWorkspaceDirectories: () =>
          (vscode.workspace.workspaceFolders ?? []).map(
            (folder) => folder.uri.fsPath,
          ),
        windowFocused: vscode.window.state.focused,
      });
      this.notificationService = notificationService;
      context.subscriptions.push(notificationService);
      context.subscriptions.push(
        vscode.window.onDidChangeWindowState((state) => {
          notificationService.setWindowFocused(state.focused);
        }),
        // Toast clicks use protocol activation; this brings the sidebar up.
        vscode.window.registerUriHandler({
          handleUri: (uri) => {
            if (uri.path === notificationClickPath) {
              void vscode.commands.executeCommand("opencode-cli-sidebar.focus");
            }
          },
        }),
      );

      this.tuiProvider = new TerminalProvider(
        context,
        this.terminalManager,
        this.captureManager,
        this.portManager,
        this.instanceStore,
        this.backendRegistry,
        nativeTerminalManager,
        ideContextServer,
        this.opencodeUpdateService,
        openCodeChangelogService,
        changelogTranslationService,
        launchGate,
        notificationService,
      );

      this.tuiProviderRegistration?.dispose();
      this.tuiProviderRegistration = undefined;
      try {
        const providerRegistration = vscode.window.registerWebviewViewProvider(
          TerminalProvider.viewType,
          this.tuiProvider,
          {
            webviewOptions: {
              retainContextWhenHidden: true,
            },
          },
        );
        this.tuiProviderRegistration = providerRegistration;
        context.subscriptions.push(providerRegistration);
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.includes("already registered")
        ) {
          logger.warn(
            `[ExtensionLifecycle] ${TerminalProvider.viewType} provider already registered — prior activation still active. Terminal will attach on next view reveal.`,
          );
        } else {
          throw err;
        }
      }

      // WebDAV config sync: owns its own push channel mirroring the
      // openCodeUpdateStatus pattern — status deltas flow through
      // onDidChange, full replies go straight through postWebviewMessage.
      // TerminalProvider is not modified this iteration, so visibility is
      // probed through a narrow structural cast.
      this.configSyncService = new ConfigSyncService(context, {
        logger,
        postWebviewMessage: (message) =>
          this.tuiProvider?.postWebviewMessage(message),
        isWebviewVisible: () => {
          const provider = this.tuiProvider as unknown as {
            isWebviewVisible?: () => boolean;
          } | undefined;
          return provider?.isWebviewVisible?.() ?? true;
        },
        // OpenCode rewrites its own config directory while it boots, so the
        // startup sync pass waits for the background service to settle first.
        waitForOpenCodeReady: async () => {
          await this.openCodeReadiness?.waitUntilReady({
            settleMs: SYNC_STARTUP_SETTLE_MS,
            timeoutMs: SYNC_STARTUP_WAIT_MS,
            stopWhenIdle: true,
            isStartInFlight: () =>
              this.startupCoordinator?.isWarmupInFlight() ?? false,
          });
        },
      });
      context.subscriptions.push(this.configSyncService);
      setActiveConfigSyncService(this.configSyncService);
      context.subscriptions.push(
        this.configSyncService.onDidChange((delta) => {
          this.tuiProvider?.postWebviewMessage({
            type: "webdavSyncStatus",
            delta,
          });
        }),
      );
      this.configSyncService.initialize();

      this.registerCommands(context);

      // Local fast fill: a pure-local version probe puts the version on the
      // pill immediately, before the scheduled network check resolves.
      if (getConfiguredClientKind() !== "rust") {
        void this.tuiProvider?.refreshOpenCodeLocalVersion();
      }

      // Fire-and-forget: offer the Rust Native client once when it exists.
      void this.promptSwitchToRustNativeOnce();

      // Fire-and-forget: offer to install the OpenCode CLI when it is
      // missing entirely. Never awaited so activation stays fast.
      void this.promptInstallIfCliMissing();

      this.scheduleOpenCodeUpdateChecks();

      this.codeActionProvider = new OpenCodeCodeActionProvider(
        this.contextManager,
        (prompt) => this.sendPromptToOpenCode(prompt),
      );

      const codeActionRegistration =
        vscode.languages.registerCodeActionsProvider(
          "*",
          this.codeActionProvider,
          {
            providedCodeActionKinds:
              OpenCodeCodeActionProvider.providedCodeActionKinds,
          },
        );
      const explainAndFixCommand = this.codeActionProvider.registerCommand();
      context.subscriptions.push(codeActionRegistration, explainAndFixCommand);

      // Expose that the extension is fully active so editor/title buttons
      // only appear after commands are registered. This prevents
      // "command not found" errors.
      await vscode.commands.executeCommand("setContext", "opencode-cli-sidebar.active", true);

      logger.info("OpenCode CLI Sidebar activated successfully");
    } catch (error) {
      logger.error(
        `Failed to activate OpenCode CLI Sidebar: ${error instanceof Error ? error.message : String(error)}`,
      );
      vscode.window.showErrorMessage(
        l10n.t("Failed to activate OpenCode CLI Sidebar: {error}", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  private getCommandDependencies(): RegisterCommandDependencies {
    const self = this;
    return {
      get provider() {
        return self.tuiProvider;
      },
      get terminalManager() {
        return self.terminalManager;
      },
      get contextSharingService() {
        return self.contextSharingService;
      },
      get contextManager() {
        return self.contextManager;
      },
      get outputChannel() {
        return self.outputChannelService;
      },
      get opencodeUpdateService() {
        return self.opencodeUpdateService;
      },
      get configSyncService() {
        return self.configSyncService;
      },
      skipPreStartSync: () => this.preStartSyncGate?.skip() ?? false,
      skipMagpieWait: () => this.magpieGate?.cancel() ?? false,
      getActiveTerminalId: () => this.getActiveTerminalId(),
      sendTerminalCwd: () => this.sendTerminalCwd(),
      sendPrompt: (prompt: string) =>
        this.tuiProvider?.sendPrompt(prompt) ?? Promise.resolve(),
      sendFileMentions: (payloads) => {
        const server = this.ideContextServer;
        if (
          !server ||
          !server.isRunning() ||
          server.getConnectedClientCount() === 0
        ) {
          return false;
        }
        for (const payload of payloads) {
          server.notifyAtMentioned(payload);
        }
        return true;
      },
    };
  }

  private registerCommands(context: vscode.ExtensionContext): void {
    registerAllCommands(context, this.getCommandDependencies());
  }

  // ── OpenCode update auto-check scheduling ──

  private updateCheckTimer: NodeJS.Timeout | undefined;

  // ── Cross-window OpenCode update sync ──

  /** Newest cross-window update sync signal timestamp already applied. */
  private lastSyncSignalAt = 0;

  // ── Missing-CLI install prompt ──

  /** True while an install or update flow owns the service state. */
  private isUpdateRunning(service: OpenCodeUpdateService): boolean {
    return service.status === "updating";
  }

  /**
   * Detects a missing OpenCode CLI after activation and surfaces the
   * install flow in the webview: the service enters the installable
   * state (arming the in-webview confirmation dialog), then the
   * sidebar view is revealed so the webview loads and receives the
   * state through the status handshake. Fire-and-forget: the probe
   * never delays activation, and the flow stays silent when the CLI
   * exists or an update flow is already running.
   */
  /**
   * One-shot offer to switch from TypeScript to the Rust Native client when
   * the binary exists on the terminal's PATH. The marker file is claimed with
   * `wx` before showing the message so concurrent windows and dismissed
   * notifications both count as "already asked".
   */
  private async promptSwitchToRustNativeOnce(): Promise<void> {
    const context = this.context;
    if (!context) {
      return;
    }
    const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
    if (config.inspect("opencode.client")?.globalValue !== undefined) {
      return;
    }
    if (getConfiguredClientKind(config) === "rust") {
      return;
    }

    let probes: Awaited<ReturnType<typeof probeOpenCodeClientsInShell>>;
    try {
      probes = await probeOpenCodeClientsInShell(config);
    } catch (error) {
      this.outputChannelService?.debug(
        `[ExtensionLifecycle] Rust Native probe failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    if (!probes.rust.detected) {
      return;
    }

    const markerDir = path.join(context.globalStorageUri.fsPath, "client");
    const marker = path.join(markerDir, "native-client-prompt");
    try {
      fs.mkdirSync(markerDir, { recursive: true });
      fs.writeFileSync(marker, "1", { flag: "wx" });
    } catch {
      return;
    }

    const switchLabel = l10n.t("Switch to OpenCode Native");
    const laterLabel = l10n.t("Not now");
    const choice = await vscode.window.showInformationMessage(
      l10n.t(
        "OpenCode Native (opencode-native) is installed. Switch to it? You can also change this later from the dropdown at the left of the toolbar or in the extension settings.",
      ),
      switchLabel,
      laterLabel,
    );
    if (choice !== switchLabel) {
      return;
    }

    if (this.tuiProvider) {
      await this.tuiProvider.selectOpenCodeClient("rust");
    } else {
      await config.update(
        "opencode.client",
        "rust",
        vscode.ConfigurationTarget.Global,
      );
    }
  }

  private async promptInstallIfCliMissing(): Promise<void> {
    if (getConfiguredClientKind() === "rust") {
      return;
    }
    const service = this.opencodeUpdateService;
    const context = this.context;
    if (!service || !context) {
      return;
    }
    if (this.isUpdateRunning(service)) {
      return;
    }

    let cliAvailable: boolean;
    try {
      cliAvailable = await service.probeCliAvailable();
    } catch (error) {
      this.outputChannelService?.warn(
        `[ExtensionLifecycle] OpenCode CLI availability probe failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    if (cliAvailable) {
      return;
    }
    // The probe took time; an install or update flow may have started
    // meanwhile and owns the state. A racing silent check ("checking" or
    // its "disabled" verdict) does not block: markCliMissing outranks it.
    if (this.isUpdateRunning(service)) {
      return;
    }

    // The pill needs the installable state; the confirmation dialog is
    // armed on every activation while the CLI is missing.
    service.markCliMissing(true);
    await this.tuiProvider?.revealSidebarView();
  }

  /**
   * Schedules silent update checks: an immediate activation check, then
   * self-rescheduling ticks spaced by
   * `update.checkIntervalHours`. Settings are re-read before each tick, so
   * disabling `update.autoCheck` stops the chain on the next boundary.
   */
  private scheduleOpenCodeUpdateChecks(): void {
    const config = getOpenCodeUpdateConfig();
    if (!config.autoCheck) {
      this.outputChannelService?.debug(
        "[ExtensionLifecycle] OpenCode update auto-check disabled by settings",
      );
      return;
    }
    this.scheduleNextOpenCodeUpdateCheck(0, true);
  }

  private scheduleNextOpenCodeUpdateCheck(
    delayMs: number,
    isActivationCheck: boolean,
  ): void {
    this.updateCheckTimer = setTimeout(() => {
      this.updateCheckTimer = undefined;
      void this.runSilentOpenCodeUpdateCheck(isActivationCheck).finally(() => {
        // A check in flight at deactivate() must not resurrect the chain.
        if (!this.activated) {
          return;
        }
        const config = getOpenCodeUpdateConfig();
        if (config.autoCheck) {
          this.scheduleNextOpenCodeUpdateCheck(
            Math.max(1, config.checkIntervalHours) * 3_600_000,
            false,
          );
        }
      });
    }, delayMs);
  }

  /**
   * Silent check for the scheduler: no notifications. The activation check
   * always runs; periodic ticks are skipped when a check ran recently
   * (across window reloads). Both are skipped while a flow is already
   * checking or updating.
   */
  private async runSilentOpenCodeUpdateCheck(
    isActivationCheck: boolean,
  ): Promise<void> {
    const service = this.opencodeUpdateService;
    if (!service) {
      return;
    }
    if (service.status === "checking" || service.status === "updating") {
      return;
    }
    // The interval-based skip applies to periodic ticks only; the
    // activation check always runs so a reload always refreshes the state.
    if (!isActivationCheck) {
      const intervalMs =
        Math.max(1, getOpenCodeUpdateConfig().checkIntervalHours) * 3_600_000;
      const lastCheckAt = service.getLastCheckAt();
      if (lastCheckAt !== undefined && Date.now() - lastCheckAt < intervalMs) {
        return;
      }
    }
    const result = await service.checkForUpdates({ manual: false });
    if (!result.ok && this.outputChannelService) {
      this.outputChannelService.debug(
        `[ExtensionLifecycle] silent OpenCode update check failed: ${
          result.error ?? "(unknown)"
        }`,
      );
    }
  }

  private async sendPromptToOpenCode(prompt: string): Promise<void> {
    if (!this.tuiProvider || !this.terminalManager) {
      throw new Error("OpenCode provider is not initialized");
    }

    if (!this.terminalManager.getTerminal(this.getActiveTerminalId())) {
      const sentByDiscovery =
        await this.trySendPromptViaDiscoveredInstance(prompt);
      if (sentByDiscovery) {
        return;
      }

      await this.tuiProvider.startOpenCode();
    }

    const apiClient = this.tuiProvider.getApiClient();
    if (apiClient && this.tuiProvider.isHttpAvailable()) {
      try {
        await apiClient.appendPrompt(prompt);
      } catch (error) {
        this.outputChannelService?.warn(
          `Failed to send prompt via HTTP API, falling back to terminal input: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.terminalManager.writeToTerminal(
          this.getActiveTerminalId(),
          `${prompt}\n`,
        );
      }
    } else {
      this.terminalManager.writeToTerminal(
        this.getActiveTerminalId(),
        `${prompt}\n`,
      );
    }

    const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
    if (config.get<boolean>("autoFocusOnSend", true)) {
      vscode.commands.executeCommand("opencode-cli-sidebar.focus");
      setTimeout(() => {
        if (typeof this.tuiProvider?.focus === "function") {
          this.tuiProvider.focus();
        }
      }, 100);
    }
  }

  private async trySendPromptViaDiscoveredInstance(
    prompt: string,
  ): Promise<boolean> {
    if (!this.instanceDiscoveryService) {
      return false;
    }

    try {
      const discovered =
        await this.instanceDiscoveryService.discoverInstances();
      const primary = discovered[0];
      if (!primary) {
        return false;
      }

      const client = new OpenCodeApiClient(
        primary.port,
        3,
        200,
        3000,
        // OpenCode >=1.x requires x-opencode-directory on instance-scoped
        // routes like /tui/append-prompt. Fall back to workspace folder, or
        // omit (server uses its own cwd) when no folder is open.
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      );
      await client.appendPrompt(prompt);
      this.outputChannelService?.info(
        `Sent prompt via discovered OpenCode instance on port ${primary.port}`,
      );
      return true;
    } catch (error) {
      this.outputChannelService?.warn(
        `Failed to send prompt via discovered instance: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private sendTerminalCwd(): void {
    const activeTerminal = vscode.window.activeTerminal;
    if (!activeTerminal) {
      vscode.window.showWarningMessage(l10n.t("No active terminal"));
      return;
    }

    const cwd = activeTerminal.shellIntegration?.cwd?.fsPath;
    if (!cwd) {
      vscode.window.showWarningMessage(
        l10n.t(
          "Could not determine terminal working directory. Make sure shell integration is enabled.",
        ),
      );
      return;
    }

    const workspaceFolders = vscode.workspace.workspaceFolders;
    const reference =
      workspaceFolders && workspaceFolders.length > 0
        ? `@${vscode.workspace.asRelativePath(cwd, false)}`
        : `@${cwd}`;

    this.terminalManager?.writeToTerminal(
      this.getActiveTerminalId(),
      reference + " ",
    );

    const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
    if (config.get<boolean>("autoFocusOnSend", true)) {
      vscode.commands.executeCommand("opencode-cli-sidebar.focus");
      setTimeout(() => {
        if (typeof this.tuiProvider?.focus === "function") {
          this.tuiProvider.focus();
        }
      }, 100);
    }
  }

  /**
   * Posts the startup phase to the sidebar after a short delay.
   *
   * The gate blocks before the terminal exists, so without this the sidebar
   * looks idle while another window warms the shared background service. The
   * delay keeps a fast start from flashing the indicator.
   */
  private showStartupProgress(phase: "starting" | "waitingForMagpie"): void {
    this.startupPhase = phase;
    if (this.startupPhaseVisible) {
      this.tuiProvider?.postWebviewMessage({ type: "startupPhase", phase });
      return;
    }
    if (this.startupPhaseTimer) {
      return;
    }
    this.startupPhaseTimer = setTimeout(() => {
      this.startupPhaseTimer = undefined;
      if (this.startupPhase === "idle") {
        return;
      }
      this.startupPhaseVisible = true;
      this.tuiProvider?.postWebviewMessage({
        type: "startupPhase",
        phase: this.startupPhase,
      });
    }, STARTUP_PROGRESS_DELAY_MS);
    this.startupPhaseTimer.unref?.();
  }

  private hideStartupProgress(): void {
    if (this.startupPhaseTimer) {
      clearTimeout(this.startupPhaseTimer);
      this.startupPhaseTimer = undefined;
    }
    const wasVisible = this.startupPhaseVisible;
    this.startupPhase = "idle";
    this.startupPhaseVisible = false;
    // The launch gate hands the indicator to the pre-start sync right after
    // this phase settles; clearing it here would blank the overlay and drop
    // the skip button mid-sync.
    if (wasVisible && !this.preStartSyncGate?.isRunning()) {
      this.tuiProvider?.postWebviewMessage({ type: "startupPhase", phase: "idle" });
    }
  }

  /** Status-bar entry so the skip action is reachable while the sidebar is hidden. */
  private showPreStartSyncStatusBar(): void {
    if (!this.preStartSyncStatusItem) {
      this.preStartSyncStatusItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        90,
      );
      this.preStartSyncStatusItem.command = "opencode-cli-sidebar.skipPreStartSync";
      this.preStartSyncStatusItem.text = `$(sync~spin) ${l10n.t("Syncing OpenCode configuration")}`;
      this.preStartSyncStatusItem.tooltip = l10n.t(
        "Click to skip this sync and start OpenCode",
      );
    }
    this.preStartSyncStatusItem.show();
  }

  private hidePreStartSyncStatusBar(): void {
    this.preStartSyncStatusItem?.hide();
  }

  /**
   * Hand the settled verdict to the webview, which renders it inside the
   * sidebar itself.
   *
   * No native VS Code surface is involved: a notification toast would follow
   * the user out of the sidebar and linger in the notification centre, and
   * the status bar is reserved for the skip action while a pass runs. The
   * launch is never delayed — the message is queued and the terminal spawns
   * immediately after.
   */
  private showPreStartSyncResult(outcome: PreStartSyncOutcome): void {
    const result = toPreStartSyncResult(outcome);
    if (!result) {
      return;
    }
    this.tuiProvider?.postWebviewMessage({
      type: "preStartSyncResult",
      result,
    });
  }

  async deactivate(): Promise<void> {
    this.outputChannelService?.info("Deactivating OpenCode CLI Sidebar...");
    this.activated = false;

    if (this.updateCheckTimer) {
      clearTimeout(this.updateCheckTimer);
      this.updateCheckTimer = undefined;
    }

    if (this.tuiProviderRegistration) {
      this.tuiProviderRegistration.dispose();
      this.tuiProviderRegistration = undefined;
    }

    if (this.tuiProvider) {
      const provider = this.tuiProvider;
      this.tuiProvider = undefined;
      await provider.dispose();
    }

    if (this.notificationService) {
      this.notificationService.dispose();
      this.notificationService = undefined;
    }

    if (this.terminalManager) {
      this.terminalManager.dispose();
      this.terminalManager = undefined;
    }

    // Fall back to direct cleanup if there was no provider or the server is still running.
    if (this.ideContextServer) {
      try {
        if (this.ideContextServer.isRunning()) {
          await this.ideContextServer.stop();
        }
      } catch (error) {
        this.outputChannelService?.warn(
          `Failed to stop IDE context server: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.ideContextServer = undefined;
    }

    const logger = this.outputChannelService;

    if (this.outputChannelService) {
      setOpenCodeCliCompatDiagnostics(undefined);
      this.outputChannelService.dispose();
      this.outputChannelService = undefined;
      OutputChannelService.resetInstance();
    }

    if (this.contextManager) {
      this.contextManager.dispose();
      this.contextManager = undefined;
    }

    if (this.instanceDiscoveryService) {
      this.instanceDiscoveryService.dispose();
      this.instanceDiscoveryService = undefined;
    }

    if (this.instanceRegistry) {
      this.instanceRegistry.dispose();
      this.instanceRegistry = undefined;
    }

    if (this.instanceStore) {
      this.instanceStore = undefined;
    }

    this.opencodeUpdateService = undefined;

    // Disposal itself is owned by context.subscriptions (same as
    // opencodeUpdateService); deactivate only clears the registry entry
    // and the reference so commands stop resolving the torn-down service.
    if (this.configSyncService) {
      setActiveConfigSyncService(undefined);
      this.configSyncService = undefined;
    }

    this.startupCoordinator = undefined;
    this.openCodeReadiness = undefined;
    this.hideStartupProgress();

    this.preStartSyncGate = undefined;
    this.magpieGate = undefined;
    this.preStartSyncStatusItem?.dispose();
    this.preStartSyncStatusItem = undefined;

    this.codeActionProvider = undefined;

    this.captureManager = undefined;
    this.contextSharingService = undefined;

    // Clear the context key so editor/title buttons disappear cleanly
    try {
      await vscode.commands.executeCommand("setContext", "opencode-cli-sidebar.active", false);
    } catch {
      // intentionally empty: setContext during deactivation is best-effort
    }

    logger?.info("OpenCode CLI Sidebar deactivated");
  }

  /**
   * On first installation / activation, automatically enable
   * `sendKeybindingsToShell` so that Ctrl+P and other TUI shortcuts
   * work immediately in the sidebar terminal without the user having
   * to manually edit settings.
   */
  private async ensureSendKeybindingsToShellDefault(): Promise<void> {
    if (!this.context) return;

    const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
    const inspect = config.inspect<boolean>("sendKeybindingsToShell");

    const userHasExplicitValue =
      inspect?.globalValue !== undefined ||
      inspect?.workspaceValue !== undefined ||
      inspect?.workspaceFolderValue !== undefined;

    if (userHasExplicitValue) {
      return;
    }

    const alreadyAutoEnabled = this.context.globalState.get<boolean>(
      "opencode-cli-sidebar.hasAutoEnabledKeybindings",
      false,
    );

    if (alreadyAutoEnabled) {
      return;
    }

    try {
      await config.update(
        "sendKeybindingsToShell",
        true,
        vscode.ConfigurationTarget.Global,
      );
      await this.context.globalState.update(
        "opencode-cli-sidebar.hasAutoEnabledKeybindings",
        true,
      );

      this.outputChannelService?.info(
        "[ExtensionLifecycle] Automatically enabled 'sendKeybindingsToShell: true' on first install so Ctrl+P / TUI keys work in the sidebar terminal out of the box.",
      );
    } catch (err) {
      this.outputChannelService?.warn(
        `[ExtensionLifecycle] Failed to auto-enable sendKeybindingsToShell: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Narrow the gate's outcome to what the overlay can render. `disabled` never
 * showed the overlay, `busy-waited` already means a sibling's pass covered
 * this launch, and `skipped` is the user's own decision, so none of them
 * deserve a verdict.
 */
function toPreStartSyncResult(
  outcome: PreStartSyncOutcome,
): PreStartSyncResult | undefined {
  switch (outcome) {
    case "synced":
      return "synced";
    case "cooldown":
    case "busy-waited":
      return "cooldown";
    case "timeout":
      return "timeout";
    case "failed":
      return "failed";
    default:
      return undefined;
  }
}
