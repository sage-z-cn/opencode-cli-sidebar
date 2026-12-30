import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscodeApi from "vscode";
import type * as nodePtyTypes from "../test/mocks/node-pty";
import type * as vscodeTypes from "../test/mocks/vscode";
import { OutputCaptureManager } from "../services/OutputCaptureManager";
import { InstanceStore } from "../services/InstanceStore";
import { OutputChannelService } from "../services/OutputChannelService";
import { PortManager } from "../services/PortManager";
import { ExtensionSettingError } from "../services/ExtensionSettingsService";
import type {
  OpenCodeUpdateService,
  OpenCodeUpdateStatus as UpdateServiceStatus,
} from "../services/OpenCodeUpdateService";
import { TerminalManager } from "../terminals/TerminalManager";
import { SessionRuntime } from "./SessionRuntime";
import { TerminalProvider } from "./TerminalProvider";

vi.mock("fs", () => ({
  default: {
    readFileSync: vi.fn(() => "<html><body>{{CSP_SOURCE}}</body></html>"),
    existsSync: vi.fn(() => false),
    promises: {
      writeFile: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    },
  },
  readFileSync: vi.fn(() => "<html><body>{{CSP_SOURCE}}</body></html>"),
  existsSync: vi.fn(() => false),
  promises: {
    writeFile: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
  },
}));

const vscode = await vi.importActual<typeof vscodeTypes>(
  "../test/mocks/vscode",
);
await vi.importActual<typeof nodePtyTypes>("../test/mocks/node-pty");

vi.mock("vscode", async () => {
  const actual = await vi.importActual("../test/mocks/vscode");
  return actual;
});

vi.mock("node-pty", async () => {
  const actual = await vi.importActual("../test/mocks/node-pty");
  return actual;
});

describe("TerminalProvider", () => {
  let terminalManager: TerminalManager;
  let captureManager: OutputCaptureManager;
  let provider: TerminalProvider;
  let providerContext: vscode.ExtensionContext;

  beforeEach(() => {
    vi.clearAllMocks();
    OutputChannelService.resetInstance();
    PortManager.resetInstance();
    terminalManager = new TerminalManager();
    captureManager = new OutputCaptureManager();
    vscode.workspace.workspaceFolders = undefined;
  });

  afterEach(async () => {
    await provider?.dispose();
    terminalManager.dispose();
    OutputChannelService.resetInstance();
    PortManager.resetInstance();
  });

  function mockConfiguration(options?: {
    focusIndicatorMode?: string;
    focusIndicatorBorderWidth?: number;
  }) {
    const {
      focusIndicatorMode = "bottomBorder",
      focusIndicatorBorderWidth,
    } = options ?? {};

    const configuration = {
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === "httpTimeout") {
          return 5000;
        }
        if (key === "logLevel") {
          return "error";
        }
        if (key === "focusIndicatorMode") {
          return focusIndicatorMode;
        }
        if (key === "focusIndicatorBorderWidth") {
          return focusIndicatorBorderWidth ?? defaultValue;
        }
        return defaultValue;
      }),
      inspect: vi.fn(() => undefined),
      update: vi.fn(),
    };

    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(
      configuration as any,
    );

    return configuration;
  }

  function createProvider(options?: {
    instanceStore?: InstanceStore;
    updateService?: OpenCodeUpdateService;
    changelogService?: unknown;
    notificationService?: unknown;
  }): TerminalProvider {
    const context = new vscode.ExtensionContext();
    providerContext = context;
    const portManager = PortManager.getInstance(options?.instanceStore);
    return new TerminalProvider(
      context as any,
      terminalManager,
      captureManager,
      portManager,
      options?.instanceStore,
      undefined,
      undefined,
      undefined,
      options?.updateService,
      options?.changelogService as any,
      undefined,
      undefined,
      options?.notificationService as any,
    );
  }

  function resolveProvider(target: TerminalProvider) {
    const view = vscode.WebviewView() as any;
    target.resolveWebviewView(view, {} as any, {} as any);
    const messageHandler = vi.mocked(view.webview.onDidReceiveMessage).mock
      .calls[0]?.[0] as (message: any) => void;

    return { view, messageHandler };
  }

  async function flushAsyncStartup(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  function getTerminalConfigMessages(view: { webview: any }): any[] {
    return vi.mocked(view.webview.postMessage).mock.calls
      .filter((c: unknown[]) => c[0] && (c[0] as any).type === "terminalConfig")
      .map((c: unknown[]) => c[0] as any);
  }

  function getConfigurationChangeListener(): (event: {
    affectsConfiguration: (section: string) => boolean;
  }) => void {
    const listener = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock
      .calls[0]?.[0];
    expect(listener).toBeTypeOf("function");
    return listener as (event: {
      affectsConfiguration: (section: string) => boolean;
    }) => void;
  }

  it("constructs without instance store and resolves a webview view", () => {
    mockConfiguration();
    provider = createProvider();

    const { view } = resolveProvider(provider);

    expect(view.webview.html).toBeDefined();
    expect(view.webview.onDidReceiveMessage).toBeDefined();
  });

  it("writes the React shell html to the resolved webview", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    // The terminal container is rendered client-side by React, so the host
    // HTML only carries the mount point, the bundle, and the terminal config
    // attributes.
    expect(view.webview.html).toContain('id="root"');
    expect(view.webview.html).toContain("webview.js");
    expect(view.webview.html).toContain("data-font-size");
    expect(view.webview.html).toContain('data-is-editor-tab="false"');
  });

  it("includes the editor location in the initial panel HTML", async () => {
    mockConfiguration();
    provider = createProvider();

    await provider.openInEditorTab();

    const panel = vscode.window.createWebviewPanel.mock.results[0]?.value;
    expect(panel?.webview.html).toContain('data-is-editor-tab="true"');
  });

  it("restores a restorable disconnected process on webview view resolve", async () => {
    mockConfiguration();
    const instanceStore = new InstanceStore();
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    provider = createProvider({ instanceStore });
    const restoreSpy = vi
      .spyOn(provider as any, "promptNativeRestore")
      .mockResolvedValue(true);
    resolveProvider(provider);
    await flushAsyncStartup();

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect((provider as any).isStarted()).toBe(false);
  });

  it("posts platformInfo with native backend type to the webview", () => {
    mockConfiguration();
    provider = createProvider();
    const { view, messageHandler } = resolveProvider(provider);

    messageHandler({ type: "ready", cols: 80, rows: 24 });

    const call = vi.mocked(view.webview.postMessage).mock.calls.find(
      (c: unknown[]) => c[0] && (c[0] as any).type === "platformInfo",
    );
    const message = call?.[0] as any;

    expect(message).toBeDefined();
    expect(message.activeBackend).toBe("native");
    expect(message.platform).toBeDefined();
  });

  it("routes restart messages through provider restart path", () => {
    mockConfiguration();
    provider = createProvider();
    const { messageHandler } = resolveProvider(provider);
    const restartSpy = vi.fn();
    (provider as any).restart = restartSpy;

    messageHandler({ type: "requestRestart" });

    expect(restartSpy).toHaveBeenCalledTimes(1);
  });

  it("routes openSettings messages to open the settings", () => {
    mockConfiguration();
    provider = createProvider();
    const { messageHandler } = resolveProvider(provider);

    messageHandler({ type: "openSettings" });

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "workbench.action.openSettings",
      "opencode-cli-sidebar.",
    );
  });

  it("routes openKeyboardShortcuts messages", () => {
    mockConfiguration();
    provider = createProvider();
    const { messageHandler } = resolveProvider(provider);

    messageHandler({ type: "openKeyboardShortcuts" });

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "workbench.action.openGlobalKeybindings",
      "@ext:sagez.opencode-cli-sidebar",
    );
  });

  it("posts default activeSession state with native backend", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    const messages = vi.mocked(view.webview.postMessage).mock.calls
      .filter((c: unknown[]) => c[0] && (c[0] as any).type === "activeSession")
      .map((c: unknown[]) => c[0] as any);

    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[0].backend).toBe("native");
  });

  it("disposes cleanly and resets started state", async () => {
    mockConfiguration();
    provider = createProvider();
    resolveProvider(provider);

    await provider.dispose();

    expect((provider as any).isStarted()).toBe(false);
  });

  it("ignores unknown message types without side effects", () => {
    mockConfiguration();
    provider = createProvider();
    const { view, messageHandler } = resolveProvider(provider);
    const previousMessages = vi.mocked(view.webview.postMessage).mock.calls.length;

    messageHandler({ type: "unknown-message-type" });

    expect(vi.mocked(view.webview.postMessage).mock.calls.length).toBe(previousMessages);
  });

  it("posts terminalConfig with default focus indicator settings", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    const messages = getTerminalConfigMessages(view);

    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[messages.length - 1].focusIndicatorMode).toBe(
      "bottomBorder",
    );
    expect(messages[messages.length - 1].focusIndicatorBorderWidth).toBe(2);
  });

  it("posts terminalConfig with custom focus indicator settings", () => {
    mockConfiguration({
      focusIndicatorMode: "fullBorder",
      focusIndicatorBorderWidth: 5,
    });
    provider = createProvider();
    const { view } = resolveProvider(provider);

    const messages = getTerminalConfigMessages(view);

    expect(messages[messages.length - 1].focusIndicatorMode).toBe("fullBorder");
    expect(messages[messages.length - 1].focusIndicatorBorderWidth).toBe(5);
  });

  it("clamps focus indicator border width to the minimum of 1", () => {
    mockConfiguration({ focusIndicatorBorderWidth: 0 });
    provider = createProvider();
    const { view } = resolveProvider(provider);

    const messages = getTerminalConfigMessages(view);

    expect(messages[messages.length - 1].focusIndicatorBorderWidth).toBe(1);
  });

  it("clamps focus indicator border width to the maximum of 8", () => {
    mockConfiguration({ focusIndicatorBorderWidth: 99 });
    provider = createProvider();
    const { view } = resolveProvider(provider);

    const messages = getTerminalConfigMessages(view);

    expect(messages[messages.length - 1].focusIndicatorBorderWidth).toBe(8);
  });

  it("registers a single configuration change listener", () => {
    mockConfiguration();
    provider = createProvider();
    resolveProvider(provider);
    resolveProvider(provider);

    const listenerCount = vi.mocked(
      vscode.workspace.onDidChangeConfiguration,
    ).mock.calls.length;

    expect(listenerCount).toBe(1);
  });

  it("reposts terminal config when focus indicator settings change", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);
    const previousCount = getTerminalConfigMessages(view).length;
    const listener = getConfigurationChangeListener();

    listener({
      affectsConfiguration: (section: string) =>
        section === "opencode-cli-sidebar.focusIndicatorMode",
    });

    expect(getTerminalConfigMessages(view).length).toBe(previousCount + 1);
  });

  it("reposts terminal config when focus indicator border width changes", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);
    const previousCount = getTerminalConfigMessages(view).length;
    const listener = getConfigurationChangeListener();

    listener({
      affectsConfiguration: (section: string) =>
        section === "opencode-cli-sidebar.focusIndicatorBorderWidth",
    });

    expect(getTerminalConfigMessages(view).length).toBe(previousCount + 1);
  });

  it("ignores configuration changes for unrelated settings", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);
    const previousCount = getTerminalConfigMessages(view).length;
    const listener = getConfigurationChangeListener();

    listener({
      affectsConfiguration: (section: string) =>
        section === "opencode-cli-sidebar.fontSize",
    });

    expect(getTerminalConfigMessages(view).length).toBe(previousCount);
  });

  it("reposts terminal config when the font family changes", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);
    const previousCount = getTerminalConfigMessages(view).length;
    const listener = getConfigurationChangeListener();

    listener({
      affectsConfiguration: (section: string) =>
        section === "opencode-cli-sidebar.fontFamily",
    });

    expect(getTerminalConfigMessages(view).length).toBe(previousCount + 1);
  });

  it("reposts terminal config when sendKeybindingsToShell changes", () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);
    const previousCount = getTerminalConfigMessages(view).length;
    const listener = getConfigurationChangeListener();

    listener({
      affectsConfiguration: (section: string) =>
        section === "opencode-cli-sidebar.sendKeybindingsToShell",
    });

    expect(getTerminalConfigMessages(view).length).toBe(previousCount + 1);
  });

  it("posts the extension settings snapshot on request", async () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.requestExtensionSettingsData();

    const message = vi
      .mocked(view.webview.postMessage)
      .mock.calls.map((call: unknown[]) => call[0] as any)
      .find((entry: any) => entry?.type === "extensionSettingsData");

    expect(message).toBeDefined();
    expect(message.settings.hasWorkspace).toBe(false);
    expect(message.settings.defaults.focusIndicatorMode).toBe("bottomBorder");
    expect(message.settings.defaults.autoShareContext).toBe(true);
    expect(message.settings.defaults.fileSendMode).toBe("attachment");
    expect(message.settings.defaults["notify.enabled"]).toBe(true);
    expect(message.settings.defaults["notify.skipWhenFocused"]).toBe(true);
    expect(message.settings.defaults["notify.focusRule"]).toBe("unfocused");
    expect(message.settings.defaults["notify.duration"]).toBe("auto");
    expect(message.settings.defaults["notify.longAfterSeconds"]).toBe(300);
  });

  it("forwards sidebar focus reports to the notification service", () => {
    mockConfiguration();
    const notificationService = {
      setSidebarFocused: vi.fn(),
      setConnection: vi.fn(),
      sendTestNotification: vi.fn(async () => true),
    };
    provider = createProvider({ notificationService });
    resolveProvider(provider);

    provider.setWebviewFocused(true);
    provider.setWebviewFocused(false);

    expect(notificationService.setSidebarFocused).toHaveBeenNthCalledWith(1, true);
    expect(notificationService.setSidebarFocused).toHaveBeenNthCalledWith(2, false);
  });

  it("posts the test notification result", async () => {
    mockConfiguration();
    const notificationService = {
      setSidebarFocused: vi.fn(),
      setConnection: vi.fn(),
      sendTestNotification: vi.fn(async () => true),
    };
    provider = createProvider({ notificationService });
    const { view } = resolveProvider(provider);

    await provider.testNotification();

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "notificationTestResult",
      ok: true,
    });

    notificationService.sendTestNotification.mockResolvedValueOnce(false);
    await provider.testNotification();
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "notificationTestResult",
      ok: false,
      error: "Could not show the system notification.",
    });
  });

  it("reports a failed test notification when no notification service is wired", async () => {
    mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.testNotification();

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "notificationTestResult",
      ok: false,
      error: "Could not show the system notification.",
    });
  });

  it("persists an extension setting and pushes a success receipt with a fresh snapshot", async () => {
    const configuration = mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.updateExtensionSetting("fontFamily", "Fira Code", "user");

    expect(configuration.update).toHaveBeenCalledWith(
      "fontFamily",
      "Fira Code",
      vscode.ConfigurationTarget.Global,
    );
    const messages = vi
      .mocked(view.webview.postMessage)
      .mock.calls.map((call: unknown[]) => call[0] as any);
    expect(messages).toContainEqual({
      type: "extensionSettingsSaveResult",
      ok: true,
      key: "fontFamily",
    });
    expect(
      messages.some((entry: any) => entry?.type === "extensionSettingsData"),
    ).toBe(true);
  });

  it("resets an extension setting layer and reports success", async () => {
    const configuration = mockConfiguration();
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.resetExtensionSetting("httpTimeout", "user");

    expect(configuration.update).toHaveBeenCalledWith(
      "httpTimeout",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    const messages = vi
      .mocked(view.webview.postMessage)
      .mock.calls.map((call: unknown[]) => call[0] as any);
    expect(messages).toContainEqual({
      type: "extensionSettingsSaveResult",
      ok: true,
      key: "httpTimeout",
    });
  });

  it("reports a failed extension setting write without refreshing the snapshot", async () => {
    const configuration = mockConfiguration();
    configuration.update.mockRejectedValueOnce(
      new ExtensionSettingError("This value cannot be saved."),
    );
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.updateExtensionSetting("httpTimeout", 5000, "user");

    const messages = vi
      .mocked(view.webview.postMessage)
      .mock.calls.map((call: unknown[]) => call[0] as any);
    expect(messages).toContainEqual({
      type: "extensionSettingsSaveResult",
      ok: false,
      key: "httpTimeout",
      error: "This value cannot be saved.",
    });
    expect(
      messages.some((entry: any) => entry?.type === "extensionSettingsData"),
    ).toBe(false);
  });

  it("replaces an unexpected write failure with a localized message", async () => {
    const configuration = mockConfiguration();
    configuration.update.mockRejectedValueOnce(
      new Error("cannot write to remote settings"),
    );
    provider = createProvider();
    const { view } = resolveProvider(provider);

    await provider.updateExtensionSetting("httpTimeout", 5000, "user");

    const messages = vi
      .mocked(view.webview.postMessage)
      .mock.calls.map((call: unknown[]) => call[0] as any);
    expect(messages).toContainEqual({
      type: "extensionSettingsSaveResult",
      ok: false,
      key: "httpTimeout",
      error: "This setting could not be saved.",
    });
  });

  describe("OpenCode self-update UI bridge", () => {
    function createUpdateServiceFake() {
      const emitter = new vscode.EventEmitter<UpdateServiceStatus>();
      const outputEmitter = new vscode.EventEmitter<string>();
      const service = {
        onDidChangeStatus: emitter.event,
        onDidOutputLine: outputEmitter.event,
        probeLocalVersion: vi.fn(async () => undefined),
        recheckCliAvailable: vi.fn(async () => false),
        checkForUpdates: vi.fn(async () => ({
          ok: true,
          state: "upToDate" as const,
        })),
        startUpdate: vi.fn(async () => ({ ok: true })),
        startInstall: vi.fn(async () => ({ ok: true })),
        status: "idle",
        abandonUpdate: vi.fn(),
        clearInstallPrompt: vi.fn(),
        getUpgradeMethodDetails: vi.fn(async () => ({
          methods: ["curl", "npm"],
          defaultMethod: "npm",
          detectedMethod: "npm",
          lastUsedMethod: "curl",
        })),
        dispose: vi.fn(),
      };
      return {
        service: service as unknown as OpenCodeUpdateService,
        emitter,
        outputEmitter,
      };
    }

    function getUpdateStatusPushes(view: { webview: any }): any[] {
      return vi.mocked(view.webview.postMessage).mock.calls
        .filter(
          (c: unknown[]) => c[0] && (c[0] as any).type === "openCodeUpdateStatus",
        )
        .map((c: unknown[]) => (c[0] as any).status);
    }

    function setup() {
      const fake = createUpdateServiceFake();
      provider = createProvider({ updateService: fake.service });
      const resolved = resolveProvider(provider);
      return { ...resolved, ...fake };
    }

    it("pushes available status with versions and enriched methods", async () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });

      let pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "available",
        step: "",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });

      await flushAsyncStartup();

      pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "available",
        methods: ["curl", "npm"],
        defaultMethod: "npm",
        detectedMethod: "npm",
        lastUsedMethod: "curl",
      });
    });

    it("pushes the locally probed version while still idle", async () => {
      mockConfiguration();
      const { view, service } = setup();
      (service.probeLocalVersion as any) = vi.fn(async () => "2.0.9");

      await provider.refreshOpenCodeLocalVersion();

      expect(service.probeLocalVersion).toHaveBeenCalledTimes(1);
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.9",
        currentVersion: "2.0.9",
      });
    });

    it("keeps the available state untouched by the local probe", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      (service.probeLocalVersion as any) = vi.fn(async () => "2.0.9");

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      await flushAsyncStartup();
      const pushesBefore = getUpdateStatusPushes(view).length;

      await provider.refreshOpenCodeLocalVersion();

      expect(getUpdateStatusPushes(view).length).toBe(pushesBefore);
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "available",
        currentVersion: "2.0.6",
      });
    });

    it("opens the method popover only for manual available events", async () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
        manual: true,
      });

      expect(getUpdateStatusPushes(view).at(-1).openUpdateDialog).toBe("notes");

      await flushAsyncStartup();

      // The enrichment follow-up must not carry the transient signal:
      // it would re-open an already-dismissed popover.
      const pushes = getUpdateStatusPushes(view);
      expect(pushes.length).toBeGreaterThan(1);
      expect(pushes.at(-1).openUpdateDialog).toBeUndefined();
    });

    it("does not open the method popover for automatic available events", async () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });

      expect(getUpdateStatusPushes(view).at(-1).openUpdateDialog).toBeUndefined();

      await flushAsyncStartup();

      expect(getUpdateStatusPushes(view).at(-1).openUpdateDialog).toBeUndefined();
    });

    it("accumulates step history and keeps remediation inside updating", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({ state: "updating", step: "prepare-target" });
      emitter.fire({
        state: "updating",
        step: "prepare-local",
        targetVersion: "2.0.7",
      });
      emitter.fire({
        state: "updating",
        step: "execute",
        targetVersion: "2.0.7",
      });
      emitter.fire({ state: "updating", step: "remediate-trust" });

      let pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "updating",
        step: "remediate-trust",
        targetVersion: "2.0.7",
      });
      expect(pushes.at(-1).history).toEqual([
        { step: "prepare-target", ok: true, label: "" },
        { step: "prepare-local", ok: true, label: "" },
        { step: "execute", ok: true, label: "" },
      ]);

      emitter.fire({
        state: "failed",
        detail: "nvm trust failed: denied",
        targetVersion: "2.0.7",
        remediationCommands: [
          "nvm firewall trust module opencode",
          "nvm reshim",
        ],
      });

      pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "failed",
        step: "",
        detail: "nvm trust failed: denied",
        remediationCommands: [
          "nvm firewall trust module opencode",
          "nvm reshim",
        ],
        manualCommands: [
          "nvm firewall trust module opencode",
          "nvm reshim",
        ],
      });
      expect(pushes.at(-1).history).toEqual([
        { step: "prepare-target", ok: true, label: "" },
        { step: "prepare-local", ok: true, label: "" },
        { step: "execute", ok: true, label: "" },
        { step: "remediate-trust", ok: false, label: "" },
      ]);
    });

    it("pushes success with the installed and running versions", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      emitter.fire({ state: "updating", step: "prepare-target" });
      emitter.fire({
        state: "updating",
        step: "prepare-local",
        targetVersion: "2.0.7",
      });
      emitter.fire({ state: "updating", step: "execute", targetVersion: "2.0.7" });
      emitter.fire({ state: "updating", step: "verify" });
      emitter.fire({
        state: "updateSucceeded",
        installedVersion: "2.0.7",
        targetVersion: "2.0.7",
      });

      const pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "success",
        step: "",
        installedVersion: "2.0.7",
        runningVersion: "2.0.6",
      });
      expect(pushes.at(-1).history).toEqual([
        { step: "prepare-target", ok: true, label: "" },
        { step: "prepare-local", ok: true, label: "" },
        { step: "execute", ok: true, label: "" },
        { step: "verify", ok: true, label: "" },
      ]);
    });

    it("hides the UI for disabled and shows an up-to-date notice only on manual checks", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({ state: "disabled" });
      expect(getUpdateStatusPushes(view).at(-1)).toEqual({
        state: "idle",
        step: "",
        history: [],
        installPromptPending: false,
      });

      emitter.fire({
        state: "upToDate",
        currentVersion: "2.0.6",
        latestVersion: "2.0.6",
        manual: true,
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.6",
        latestVersion: "2.0.6",
        notice: "Already up to date: 2.0.6",
      });

      // Automatic checks stay silent: versions only, no notice card.
      emitter.fire({
        state: "upToDate",
        currentVersion: "2.0.6",
        latestVersion: "2.0.6",
        manual: false,
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.6",
        latestVersion: "2.0.6",
        notice: undefined,
      });
    });

    it("keeps the current UI on idle and checking events", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({ state: "available", currentVersion: "2.0.6", latestVersion: "2.0.7" });
      const before = getUpdateStatusPushes(view).length;

      emitter.fire({ state: "checking" });
      emitter.fire({ state: "idle" });

      expect(getUpdateStatusPushes(view).length).toBe(before);
    });

    it("does not repeat the up-to-date notice on later pushes", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "upToDate",
        currentVersion: "2.0.6",
        latestVersion: "2.0.6",
        manual: true,
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        notice: "Already up to date: 2.0.6",
      });

      // A later transition must not re-pop the hint card.
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "available",
        notice: undefined,
      });
    });

    it("preserves manual commands when a restore event lacks them", () => {
      mockConfiguration();
      const { view, emitter } = setup();
      const commands = [
        "nvm firewall trust module opencode",
        "nvm reshim",
      ];

      emitter.fire({
        state: "failed",
        detail: "nvm trust failed: denied",
        targetVersion: "2.0.7",
        remediationCommands: commands,
      });
      emitter.fire({ state: "failed" });

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "failed",
        detail: "nvm trust failed: denied",
        manualCommands: commands,
        remediationCommands: commands,
      });
    });

    it("replies to requestOpenCodeUpdateStatus with the snapshot", async () => {
      mockConfiguration();
      const { view, emitter, messageHandler } = setup();
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      await flushAsyncStartup();
      const before = getUpdateStatusPushes(view).length;

      await messageHandler({ type: "requestOpenCodeUpdateStatus" });

      const pushes = getUpdateStatusPushes(view);
      expect(pushes.length).toBe(before + 1);
      expect(pushes.at(-1)).toMatchObject({
        state: "available",
        currentVersion: "2.0.6",
      });
    });

    it("routes start, check, and abandon messages to the service", async () => {
      mockConfiguration();
      const { service, messageHandler } = setup();

      await messageHandler({ type: "startOpenCodeUpdate", method: "npm" });
      await flushAsyncStartup();
      await messageHandler({ type: "checkOpenCodeUpdates" });
      await flushAsyncStartup();
      messageHandler({ type: "abandonOpenCodeUpdate" });
      await flushAsyncStartup();

      expect(service.startUpdate).toHaveBeenCalledWith("npm");
      expect(service.checkForUpdates).toHaveBeenCalledWith({ manual: true });
      expect(service.abandonUpdate).toHaveBeenCalledTimes(1);
    });

    it("routes startOpenCodeUpdate to startInstall while the UI is installable", async () => {
      mockConfiguration();
      const { service, emitter, messageHandler } = setup();
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      // The service-side status may lag during the checking window;
      // routing follows the UI truth, not the service status.
      (service as { status?: string }).status = "checking";

      await messageHandler({ type: "startOpenCodeUpdate", method: "pnpm" });
      await flushAsyncStartup();

      expect(service.startInstall).toHaveBeenCalledWith("pnpm");
      expect(service.startUpdate).not.toHaveBeenCalled();
    });

    it("routes startOpenCodeUpdate to startUpdate once the UI leaves installable", async () => {
      mockConfiguration();
      const { service, emitter, messageHandler } = setup();
      (service as { status?: string }).status = "installable";
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });

      await messageHandler({ type: "startOpenCodeUpdate", method: "curl" });
      await flushAsyncStartup();

      expect(service.startUpdate).toHaveBeenCalledWith("curl");
      expect(service.startInstall).not.toHaveBeenCalled();
    });

    it("pushes the installable state with the fixed method list", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "installable",
        methods: ["npm", "pnpm", "brew", "scoop", "choco", "curl"],
        defaultMethod: "npm",
      });

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
        step: "",
        methods: ["npm", "pnpm", "brew", "scoop", "choco", "curl"],
        defaultMethod: "npm",
      });
    });

    it("passes the install prompt flag through only in the installable state", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "installable",
        methods: ["npm"],
        defaultMethod: "npm",
        installPromptPending: true,
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
        installPromptPending: true,
      });

      // A later installable push without the flag clears it.
      emitter.fire({
        state: "installable",
        methods: ["npm"],
        defaultMethod: "npm",
      });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
        installPromptPending: false,
      });

      // Non-installable states never carry a stale pending flag.
      emitter.fire({ state: "available", currentVersion: "2.0.6" });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "available",
        installPromptPending: false,
      });
    });

    it("clears the install prompt for every answer without persisting state", async () => {
      mockConfiguration();
      const { service } = setup();

      await provider.answerCliInstallPrompt("install");
      expect(service.clearInstallPrompt).toHaveBeenCalledTimes(1);
      expect(providerContext.globalState.update).not.toHaveBeenCalled();

      await provider.answerCliInstallPrompt("notNow");
      expect(service.clearInstallPrompt).toHaveBeenCalledTimes(2);
      expect(providerContext.globalState.update).not.toHaveBeenCalled();
    });

    it("starts the session after a successful install with no active session", async () => {
      mockConfiguration();
      const { view, emitter } = setup();
      const startSpy = vi
        .spyOn(provider, "startOpenCode")
        .mockResolvedValue(undefined);

      emitter.fire({
        state: "installable",
        methods: ["npm"],
        defaultMethod: "npm",
      });
      emitter.fire({ state: "updating", step: "installing" });
      emitter.fire({ state: "updating", step: "verify" });
      emitter.fire({ state: "updateSucceeded", installedVersion: "2.1.0" });
      await flushAsyncStartup();

      expect(startSpy).toHaveBeenCalledTimes(1);
      // The success push tells the webview the restart actions are
      // obsolete: the session is already running.
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "success",
        sessionAutoStarted: true,
      });
    });

    it("does not start the session after a regular update", async () => {
      mockConfiguration();
      const { view, emitter } = setup();
      const startSpy = vi
        .spyOn(provider, "startOpenCode")
        .mockResolvedValue(undefined);

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      emitter.fire({ state: "updating", step: "prepare-target" });
      emitter.fire({ state: "updating", step: "execute" });
      emitter.fire({ state: "updateSucceeded", installedVersion: "2.0.7" });
      await flushAsyncStartup();

      expect(startSpy).not.toHaveBeenCalled();
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "success",
        sessionAutoStarted: undefined,
      });
    });

    it("clears the UI on disabled after a failed install and restores it on the next installable event", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      emitter.fire({ state: "updating", step: "installing" });
      emitter.fire({
        state: "failed",
        detail: "install command failed via npm: ENOENT",
        remediationCommands: ["npm install -g @opencode/cli"],
      });
      // No host-side fabrication: the disabled event hides the feature.
      emitter.fire({ state: "disabled" });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
      });

      // The service-side re-check (high-1 loop closure) re-announces the
      // install entry, which the provider translates as-is.
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
        step: "",
        remediationCommands: [],
      });
    });

    it("surfaces a guard rejection as a transient notice", async () => {
      mockConfiguration();
      const { view, emitter, service, messageHandler } = setup();
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      (service as { startInstall?: unknown }).startInstall = vi.fn(async () => ({
        ok: false,
        state: "installable",
        error: "updates disabled for this CLI",
      }));

      await messageHandler({ type: "startOpenCodeUpdate", method: "npm" });
      await flushAsyncStartup();

      // No flow started and no failure card exists: the click must not be
      // silently dropped.
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
        notice: "Could not start the OpenCode install. Try again.",
      });
    });

    it("dispatches retryCliProbe through the message router", async () => {
      mockConfiguration();
      const { service, messageHandler } = setup();

      await messageHandler({ type: "retryCliProbe" });
      await flushAsyncStartup();

      expect(service.recheckCliAvailable).toHaveBeenCalledTimes(1);
    });

    it("refreshes the local version and starts the session after a successful re-detect", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      const startSpy = vi
        .spyOn(provider, "startOpenCode")
        .mockResolvedValue(undefined);
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      // Mirror the real service: the re-detect reports "checking", then
      // settles idle with the CLI present. The installable-to-idle
      // transition is the sole session-start trigger; no tail call
      // follows the awaited re-detect.
      vi.mocked(service.recheckCliAvailable).mockImplementation(async () => {
        emitter.fire({ state: "checking" });
        emitter.fire({ state: "idle" });
        return true;
      });
      vi.mocked(service.probeLocalVersion).mockResolvedValue("2.1.0");

      await provider.retryCliProbe();
      await flushAsyncStartup();

      // The UI settles idle with the freshly probed version so the pill
      // recovers its version display, and the session auto-starts
      // exactly once via the transition.
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.1.0",
        currentVersion: "2.1.0",
      });
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it("starts the session when a periodic check finds the CLI after another window installed it", async () => {
      mockConfiguration();
      const { view, emitter } = setup();
      const startSpy = vi
        .spyOn(provider, "startOpenCode")
        .mockResolvedValue(undefined);

      // The install prompt is up (installable UI); the periodic check
      // runs and settles on up-to-date with the CLI now present.
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      emitter.fire({ state: "checking" });
      emitter.fire({ state: "upToDate", currentVersion: "2.1.0", latestVersion: "2.1.0" });
      await flushAsyncStartup();

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
      });
    });

    it("restarts the error shell instead of skipping when a session was started while the CLI was missing", async () => {
      mockConfiguration();
      const { emitter } = setup();
      vi.spyOn(SessionRuntime.prototype, "isStartedFlag").mockReturnValue(true);
      // Zombie evidence: the major never resolved (the CLI was missing
      // when the shell started) and no launch is in flight.
      vi.spyOn(SessionRuntime.prototype, "getCliMajorVersion").mockReturnValue(undefined);
      vi.spyOn(SessionRuntime.prototype, "isStartingSession").mockReturnValue(false);
      const restartSpy = vi
        .spyOn(provider, "restart")
        .mockImplementation(() => undefined);

      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      emitter.fire({ state: "checking" });
      emitter.fire({ state: "upToDate", currentVersion: "2.1.0", latestVersion: "2.1.0" });
      await flushAsyncStartup();

      // The launcher shell idling after a command-not-found error must be
      // restarted onto the real CLI, not treated as a running session.
      expect(restartSpy).toHaveBeenCalledWith("always");
    });

    it("keeps a real session running instead of restarting the shell", async () => {
      mockConfiguration();
      const { view, emitter } = setup();
      vi.spyOn(SessionRuntime.prototype, "isStartedFlag").mockReturnValue(true);
      // A resolved major means OpenCode actually runs, e.g. a probe
      // false negative or a manual start: never restart it.
      vi.spyOn(SessionRuntime.prototype, "getCliMajorVersion").mockReturnValue(2);
      const restartSpy = vi
        .spyOn(provider, "restart")
        .mockImplementation(() => undefined);
      const startSpy = vi
        .spyOn(provider, "startOpenCode")
        .mockResolvedValue(undefined);

      // Install flow reaching success: the started-session branch must
      // report "not auto-started" so the restart actions stay available.
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      emitter.fire({ state: "updating", step: "installing" });
      emitter.fire({ state: "updating", step: "verify" });
      emitter.fire({ state: "updateSucceeded", installedVersion: "2.1.0" });
      await flushAsyncStartup();

      expect(restartSpy).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "success",
        sessionAutoStarted: undefined,
      });
    });

    it("does not interrupt a launch that is still starting", async () => {
      mockConfiguration();
      const { emitter } = setup();
      vi.spyOn(SessionRuntime.prototype, "isStartedFlag").mockReturnValue(true);
      vi.spyOn(SessionRuntime.prototype, "getCliMajorVersion").mockReturnValue(undefined);
      vi.spyOn(SessionRuntime.prototype, "isStartingSession").mockReturnValue(true);
      const restartSpy = vi
        .spyOn(provider, "restart")
        .mockImplementation(() => undefined);

      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      emitter.fire({ state: "checking" });
      emitter.fire({ state: "upToDate", currentVersion: "2.1.0", latestVersion: "2.1.0" });
      await flushAsyncStartup();

      // The in-flight launch may still resolve the major on its own;
      // the post-install start must not race it.
      expect(restartSpy).not.toHaveBeenCalled();
    });

    it("keeps installable after a failed re-detect without extra pushes", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      const pushesBefore = getUpdateStatusPushes(view).length;
      vi.mocked(service.recheckCliAvailable).mockResolvedValue(false);

      await provider.retryCliProbe();
      await flushAsyncStartup();

      // The service's own installable event drives the push; the
      // provider adds nothing and never probes a version.
      expect(getUpdateStatusPushes(view).length).toBe(pushesBefore);
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "installable",
      });
      expect(service.probeLocalVersion).not.toHaveBeenCalled();
    });

    it("keeps the current state when the manual check fails", async () => {
      mockConfiguration();
      const { view, emitter, service, messageHandler } = setup();
      (service.checkForUpdates as any) = vi.fn(async () => ({
        ok: false,
        state: "idle",
        error: "github releases returned 404",
      }));

      emitter.fire({
        state: "failed",
        detail: "upgrade command failed",
        targetVersion: "2.0.7",
      });
      await messageHandler({ type: "checkOpenCodeUpdates" });
      await flushAsyncStartup();

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "failed",
        step: "",
        detail: "upgrade command failed",
        notice:
          "Could not check for updates. Check your network connection and try again.",
      });
    });

    it("clears stale detail and manual commands on available and success", () => {
      mockConfiguration();
      const { view, emitter } = setup();

      emitter.fire({
        state: "failed",
        detail: "nvm trust failed",
        remediationCommands: ["nvm reshim"],
      });

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      let pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "available",
        detail: "",
        manualCommands: [],
        remediationCommands: [],
      });

      emitter.fire({
        state: "updating",
        step: "execute",
        detail: "opencode upgrade --method npm",
        targetVersion: "2.0.7",
      });
      emitter.fire({
        state: "updateSucceeded",
        installedVersion: "2.0.7",
        targetVersion: "2.0.7",
      });
      pushes = getUpdateStatusPushes(view);
      expect(pushes.at(-1)).toMatchObject({
        state: "success",
        detail: "",
        manualCommands: [],
        remediationCommands: [],
      });
    });

    it("enriches missing method metadata on the cold-start snapshot", async () => {
      mockConfiguration();
      const { view, emitter, messageHandler } = setup();

      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      await flushAsyncStartup();
      // Simulate a late webview whose snapshot lost the method metadata.
      (provider as any).updateUi.methods = undefined;

      await messageHandler({ type: "requestOpenCodeUpdateStatus" });
      await flushAsyncStartup();

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "available",
        methods: ["curl", "npm"],
        defaultMethod: "npm",
      });
    });

    it("restarts and dismisses back to idle with the installed version", async () => {
      mockConfiguration();
      const { view, emitter, messageHandler } = setup();
      const restartSpy = vi.spyOn(provider, "restart").mockImplementation(() => undefined);
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      emitter.fire({ state: "updating", step: "prepare-target" });
      emitter.fire({ state: "updating", step: "execute", targetVersion: "2.0.7" });
      emitter.fire({ state: "updating", step: "verify" });
      emitter.fire({
        state: "updateSucceeded",
        installedVersion: "2.0.7",
        targetVersion: "2.0.7",
      });

      await messageHandler({ type: "restartAfterUpdate" });
      await flushAsyncStartup();

      // 重启意愿已由 webview 确认，宿主不再弹原生模态
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(restartSpy).toHaveBeenCalledTimes(1);
      expect(restartSpy).toHaveBeenCalledWith("always");
      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.7",
        notice: undefined,
      });

      await messageHandler({ type: "dismissOpenCodeUpdate" });
      await flushAsyncStartup();

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.7",
      });
    });

    it("syncs a version from another window and settles idle when current", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.39",
      });
      await flushAsyncStartup();
      vi.mocked(service.probeLocalVersion).mockResolvedValue("2.0.39");

      await provider.syncOpenCodeVersionFromOtherWindow("2.0.39");

      // Silent sync: no notice, no check outcome, no popover signal.
      const push = getUpdateStatusPushes(view).at(-1);
      expect(push).toMatchObject({
        state: "idle",
        step: "",
        installedVersion: "2.0.39",
        currentVersion: "2.0.39",
        latestVersion: "2.0.39",
      });
      expect(push.notice).toBeUndefined();
      expect(push.checkOutcome).toBeUndefined();
      expect(push.openUpdateDialog).toBeUndefined();
    });

    it("keeps the available badge when the synced version is still outdated", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.40",
      });
      await flushAsyncStartup();
      vi.mocked(service.probeLocalVersion).mockResolvedValue("2.0.39");

      await provider.syncOpenCodeVersionFromOtherWindow("2.0.39");

      expect(getUpdateStatusPushes(view).at(-1)).toMatchObject({
        state: "available",
        installedVersion: "2.0.39",
        currentVersion: "2.0.39",
        latestVersion: "2.0.40",
      });
    });

    it("skips the sync while an update flow owns the UI", async () => {
      mockConfiguration();
      const { emitter, service } = setup();
      emitter.fire({ state: "updating", step: "prepare-target" });

      await provider.syncOpenCodeVersionFromOtherWindow("2.0.39");

      expect(service.probeLocalVersion).not.toHaveBeenCalled();
    });

    it("skips the sync while this window's success card owns the UI", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      emitter.fire({ state: "updateSucceeded", installedVersion: "2.0.7" });
      const pushesBefore = getUpdateStatusPushes(view).length;

      await provider.syncOpenCodeVersionFromOtherWindow("2.0.39");

      expect(getUpdateStatusPushes(view).length).toBe(pushesBefore);
      expect(service.probeLocalVersion).not.toHaveBeenCalled();
    });

    it("delegates to the CLI re-detect when another window installed the CLI", async () => {
      mockConfiguration();
      const { view, emitter, service } = setup();
      emitter.fire({ state: "installable", methods: ["npm"], defaultMethod: "npm" });
      await flushAsyncStartup();
      const pushesBefore = getUpdateStatusPushes(view).length;

      await provider.syncOpenCodeVersionFromOtherWindow("2.1.0");

      expect(service.recheckCliAvailable).toHaveBeenCalledTimes(1);
      expect(service.probeLocalVersion).not.toHaveBeenCalled();
      // No direct pill push: the re-detect path drives the UI itself.
      expect(getUpdateStatusPushes(view).length).toBe(pushesBefore);
    });

    it("probes the disk version fresh during a cross-window sync", async () => {
      mockConfiguration();
      const { service } = setup();
      vi.mocked(service.probeLocalVersion).mockResolvedValue("2.0.39");

      await provider.syncOpenCodeVersionFromOtherWindow("2.0.39");

      expect(service.probeLocalVersion).toHaveBeenCalledWith(true);
    });

    it("prefetches the release notes when an update is detected", async () => {
      mockConfiguration();
      const fetchChangelog = vi.fn(async (version: string) => ({
        ok: true,
        version,
        html: "<p>notes</p>",
      }));
      const fake = createUpdateServiceFake();
      provider = createProvider({
        updateService: fake.service,
        changelogService: { fetchChangelog },
      });
      resolveProvider(provider);

      fake.emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      await flushAsyncStartup();

      expect(fetchChangelog).toHaveBeenCalledWith("2.0.7");
    });

    it("resolves upcoming release notes and echoes the request mode", async () => {
      mockConfiguration();
      const fetchChangelog = vi.fn(async (version: string) => ({
        ok: true,
        version,
        html: "<p>notes</p>",
      }));
      const fake = createUpdateServiceFake();
      provider = createProvider({
        updateService: fake.service,
        changelogService: { fetchChangelog },
      });
      const { view } = resolveProvider(provider);
      fake.emitter.fire({
        state: "available",
        currentVersion: "2.0.6",
        latestVersion: "2.0.7",
      });
      await flushAsyncStartup();
      vi.mocked(view.webview.postMessage).mockClear();

      await provider.requestOpenCodeChangelog(undefined, "upcoming");

      expect(fetchChangelog).toHaveBeenCalledWith("2.0.7");
      const changelogPush = vi
        .mocked(view.webview.postMessage)
        .mock.calls.map((call) => call[0] as any)
        .find((message) => message?.type === "openCodeChangelog");
      expect(changelogPush?.payload).toMatchObject({
        version: "2.0.7",
        ok: true,
        mode: "upcoming",
      });
    });

    it("batches streamed upgrade output into one webview push", async () => {
      mockConfiguration();
      const { view, outputEmitter } = setup();

      outputEmitter.fire("line one");
      outputEmitter.fire("line two");
      await new Promise((resolve) => setTimeout(resolve, 150));

      const pushes = vi
        .mocked(view.webview.postMessage)
        .mock.calls.map((call) => call[0] as any)
        .filter((message) => message?.type === "openCodeUpdateOutput");
      expect(pushes).toHaveLength(1);
      expect(pushes[0].lines).toEqual(["line one", "line two"]);
    });

    it("forwards explicit release-note requests through the message bridge", async () => {
      mockConfiguration();
      const fetchChangelog = vi.fn(async (version: string) => ({
        ok: true,
        version,
        html: "<p>notes</p>",
      }));
      const fake = createUpdateServiceFake();
      provider = createProvider({
        updateService: fake.service,
        changelogService: { fetchChangelog },
      });
      const { view, messageHandler } = resolveProvider(provider);

      messageHandler({
        type: "requestOpenCodeChangelog",
        version: "2.0.7",
        mode: "upcoming",
      });
      await flushAsyncStartup();

      expect(fetchChangelog).toHaveBeenCalledWith("2.0.7");
      const push = vi
        .mocked(view.webview.postMessage)
        .mock.calls.map((call) => call[0] as any)
        .find((message) => message?.type === "openCodeChangelog");
      expect(push?.payload).toMatchObject({
        version: "2.0.7",
        mode: "upcoming",
        ok: true,
      });
    });
  });

});
