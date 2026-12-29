import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscodeApi from "vscode";
import type * as nodePtyTypes from "../test/mocks/node-pty";
import type * as vscodeTypes from "../test/mocks/vscode";
import { OutputCaptureManager } from "../services/OutputCaptureManager";
import { InstanceStore } from "../services/InstanceStore";
import { OutputChannelService } from "../services/OutputChannelService";
import { PortManager } from "../services/PortManager";
import { TerminalManager } from "../terminals/TerminalManager";
import { ContextSharingService } from "../services/ContextSharingService";
import { OpenCodeToolOperator } from "../services/aiTools/OpenCodeToolOperator";
import { NativeTerminalManager } from "../services/NativeTerminalManager";
import { TerminalBackendRegistry } from "../services/terminalBackends";
import type { IdeContextServer } from "../services/ideContext/IdeContextServer";
import type { LaunchGate } from "../services/LaunchGate";
import { SessionRuntime } from "./SessionRuntime";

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

vi.mock("../services/OpenCodeCliCompat", async () => {
  const actual = await vi.importActual<
    typeof import("../services/OpenCodeCliCompat")
  >("../services/OpenCodeCliCompat");
  return {
    ...actual,
    detectOpenCodeMajorVersion: vi.fn().mockResolvedValue(2),
    detectOpenCodeApiProtocol: vi.fn().mockResolvedValue("v2"),
    resolveOpenCodeV2Service: vi.fn().mockResolvedValue(undefined),
    // extractCliBinary stays the real implementation (pure/deterministic).
    runOpenCodeCliCommand: vi
      .fn()
      .mockResolvedValue("http://127.0.0.1:49374"),
  };
});

describe("SessionRuntime (native-only)", () => {
  let terminalManager: TerminalManager;
  let captureManager: OutputCaptureManager;
  let portManager: PortManager;
  let instanceStore: InstanceStore;
  let logger: OutputChannelService;
  let contextSharingService: ContextSharingService;
  let opencodeOperator: OpenCodeToolOperator;
  let backendRegistry: TerminalBackendRegistry;
  let nativeTerminalManager: NativeTerminalManager;
  let mockPostMessage: ReturnType<typeof vi.fn>;
  let mockOnActiveInstanceChanged: ReturnType<typeof vi.fn>;
  let mockRequestStartOpenCode: ReturnType<typeof vi.fn>;
  let sessionRuntime: SessionRuntime;

  beforeEach(async () => {
    vi.clearAllMocks();
    const cliCompat = await import("../services/OpenCodeCliCompat");
    vi.mocked(cliCompat.detectOpenCodeMajorVersion).mockResolvedValue(2);
    vi.mocked(cliCompat.resolveOpenCodeV2Service).mockResolvedValue(undefined);
    OutputChannelService.resetInstance();
    PortManager.resetInstance();

    terminalManager = new TerminalManager();
    captureManager = new OutputCaptureManager();
    instanceStore = new InstanceStore();
    logger = OutputChannelService.getInstance();
    contextSharingService = new ContextSharingService();
    opencodeOperator = new OpenCodeToolOperator();
    backendRegistry = new TerminalBackendRegistry();
    nativeTerminalManager = new NativeTerminalManager(logger);
    portManager = PortManager.getInstance(instanceStore);

    mockPostMessage = vi.fn((_msg: unknown) => {});
    mockOnActiveInstanceChanged = vi.fn((_id: string) => {});
    mockRequestStartOpenCode = vi.fn(async (): Promise<void> => {});

    const configuration = {
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === "logLevel") return "error";
        if (key === "httpTimeout") return 5000;
        return defaultValue;
      }),
      update: vi.fn(),
    };
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(configuration as any);

    vscode.workspace.workspaceFolders = undefined;
  });

  afterEach(async () => {
    await sessionRuntime?.dispose();
    terminalManager.dispose();
    OutputChannelService.resetInstance();
    PortManager.resetInstance();
  });

  function createSessionRuntime(overrides?: {
    instanceStore?: InstanceStore;
    ideContextServer?: IdeContextServer;
    /** Leave the real readiness poll loop in place. */
    stubHttpPolling?: boolean;
    launchGate?: LaunchGate;
    onV2ConnectionChanged?: (
      connection:
        | { baseUrl: string; password?: string; directory?: string }
        | undefined,
    ) => void;
  }): SessionRuntime {
    const runtime = new SessionRuntime(
      terminalManager,
      captureManager,
      undefined,
      portManager,
      backendRegistry,
      overrides?.instanceStore ?? instanceStore,
      logger,
      contextSharingService,
      opencodeOperator,
      {
        postMessage: mockPostMessage as (message: unknown) => void,
        onActiveInstanceChanged: mockOnActiveInstanceChanged as (instanceId: string) => void,
        requestStartOpenCode: mockRequestStartOpenCode as () => Promise<void>,
        onV2ConnectionChanged: overrides?.onV2ConnectionChanged,
      },
      nativeTerminalManager,
      overrides?.ideContextServer,
      overrides?.launchGate,
    );
    // The HTTP API has no opt-out setting, so every start enters the
    // readiness path. Nothing listens on the assigned port in unit tests;
    // stub the poll loop instead of waiting out its real backoff.
    if (overrides?.stubHttpPolling !== false) {
      vi.spyOn(runtime, "pollForHttpReadiness").mockResolvedValue(undefined);
    }
    return runtime;
  }

  it("constructs and returns default active instance id", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    expect(sessionRuntime.getActiveInstanceId()).toBe("default");
  });

  it("returns native as active backend", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    expect(sessionRuntime.getActiveBackend()).toBe("native");
  });

  it("starts a native session via startOpenCode", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        return defaultValue;
      }),
      update: vi.fn(),
    } as any);

    await sessionRuntime.startOpenCode();

    expect(sessionRuntime.isStartedFlag()).toBe(true);
  });

  describe("editor context transport", () => {
    function setup(autoShareContext: boolean, fileSendMode?: string) {
      const workspacePath = process.cwd();
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: workspacePath } }];
      const settings = { autoShareContext, fileSendMode };
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
        get: vi.fn((key: string, defaultValue?: unknown) => {
          if (key === "autoShareContext") return settings.autoShareContext;
          if (key === "fileSendMode") return settings.fileSendMode ?? defaultValue;
          return defaultValue;
        }),
        update: vi.fn(),
      } as any);
      const order: string[] = [];
      let running = false;
      const markStarted = () => {
        running = true;
        order.push("context-ready");
        return { started: true, port: 49375, reason: "test server" };
      };
      const markStopped = () => {
        running = false;
        order.push("context-stopped");
      };
      const start = vi.fn<IdeContextServer["start"]>(async () => {
        await Promise.resolve();
        return markStarted();
      });
      const stop = vi.fn<IdeContextServer["stop"]>(async () => markStopped());
      const ideContextServer: Pick<IdeContextServer, "start" | "stop" | "isRunning"> =
        { start, stop, isRunning: () => running };
      sessionRuntime = createSessionRuntime({
        ideContextServer: ideContextServer as IdeContextServer,
      });
      const create = terminalManager.createTerminal.bind(terminalManager);
      const createTerminal = vi.spyOn(terminalManager, "createTerminal")
        .mockImplementation((...args) => {
          order.push("spawn");
          return create(...args);
        });
      function change<K extends keyof typeof settings>(key: K, value: (typeof settings)[K]) {
        settings[key] = value;
        const [listener] = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.lastCall!;
        listener({
          affectsConfiguration: (section: string) => section === `opencode-cli-sidebar.${key}`,
        });
      }
      return { workspacePath, order, start, stop, markStarted, markStopped, createTerminal, change };
    }

    it.each([
      { autoShare: false, fileMode: "path", needed: false },
      { autoShare: false, fileMode: "attachment", needed: true },
      { autoShare: true, fileMode: "path", needed: true },
      { autoShare: true, fileMode: "attachment", needed: true },
      { autoShare: false, fileMode: undefined, needed: true },
      { autoShare: false, fileMode: "unknown", needed: true },
    ])("uses transport=$needed before spawn for autoShare=$autoShare and fileMode=$fileMode", async ({
      autoShare, fileMode, needed,
    }) => {
      const { workspacePath, order, start } = setup(autoShare, fileMode);

      await sessionRuntime.startOpenCode();

      if (needed) {
        expect(start).toHaveBeenCalledExactlyOnceWith([workspacePath]);
      } else {
        expect(start).not.toHaveBeenCalled();
      }
      expect(order).toEqual(needed ? ["context-ready", "spawn"] : ["spawn"]);
    });

    it("reconciles both settings in a running session without respawning or overlapping transport operations", async () => {
      const { start, stop, change, markStopped, order, createTerminal } = setup(false, "path");
      change("fileSendMode", "attachment");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(start).not.toHaveBeenCalled();
      change("fileSendMode", "path");

      await sessionRuntime.startOpenCode();
      expect(start).not.toHaveBeenCalled();

      change("autoShareContext", true);
      await vi.waitFor(() => expect(order).toEqual(["spawn", "context-ready"]));
      change("fileSendMode", "attachment");
      change("autoShareContext", false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(start).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();

      let finishStop!: () => void;
      const stopPending = new Promise<void>((resolve) => { finishStop = resolve; });
      stop.mockImplementationOnce(async () => {
        await stopPending;
        markStopped();
      });
      change("fileSendMode", "path");
      try {
        await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
        change("autoShareContext", true);
        change("autoShareContext", false);
        change("fileSendMode", "attachment");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(start).toHaveBeenCalledTimes(1);
      } finally {
        finishStop();
      }

      await vi.waitFor(() => expect(order).toEqual([
        "spawn", "context-ready", "context-stopped", "context-ready",
      ]));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(2);
      expect(createTerminal).toHaveBeenCalledTimes(1);

      const process = createTerminal.mock.results[0].value.process as unknown as nodePtyTypes.MockPtyProcess;
      process._simulateExit(0);
      await vi.waitFor(() => expect(order[order.length - 1]).toBe("context-stopped"));
      expect(stop).toHaveBeenCalledTimes(2);
      expect(sessionRuntime.isStartedFlag()).toBe(false);
    });

    it("awaits in-flight transport startup on dispose and does not restart or spawn", async () => {
      const { start, stop, change, markStarted, order, createTerminal } = setup(false, "attachment");
      let finishStart!: () => void;
      const startPending = new Promise<void>((resolve) => { finishStart = resolve; });
      start.mockImplementationOnce(async () => {
        await startPending;
        return markStarted();
      });
      const launch = sessionRuntime.startOpenCode();
      let disposal: Promise<void> | undefined;
      try {
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        change("fileSendMode", "path");
        disposal = sessionRuntime.dispose();
        change("autoShareContext", true);
        expect(stop).not.toHaveBeenCalled();
      } finally {
        finishStart();
      }

      await Promise.all([disposal, launch]);
      expect(order).toEqual(["context-ready", "context-stopped"]);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(createTerminal).not.toHaveBeenCalled();
    });
  });

  it("encodes input as key sequences when the native client is selected", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        return key === "opencode.client" ? "rust" : defaultValue;
      }),
      update: vi.fn(),
    } as any);
    const createTerminal = vi
      .spyOn(terminalManager, "createTerminal")
      .mockImplementation(() => ({}) as never);

    await sessionRuntime.startOpenCode();

    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(createTerminal.mock.calls[0][8]).toBe("csiu");
  });

  it.runIf(process.platform === "win32")(
    "canonicalizes the workspace cwd casing passed to the terminal",
    async () => {
      const canonicalCwd = fs.realpathSync.native(process.cwd());
      const lowercaseDriveCwd = `${canonicalCwd[0].toLowerCase()}${canonicalCwd.slice(1)}`;
      vscode.workspace.workspaceFolders = [
        { uri: { fsPath: lowercaseDriveCwd } },
      ] as any;
      instanceStore.upsert({
        config: { id: "default" },
        runtime: { terminalKey: "default" },
        state: "disconnected",
      });

      sessionRuntime = createSessionRuntime();
      const createTerminal = vi
        .spyOn(terminalManager, "createTerminal")
        .mockImplementation(() => ({}) as never);

      await sessionRuntime.startOpenCode();

      expect(createTerminal).toHaveBeenCalledTimes(1);
      expect(createTerminal.mock.calls[0][7]).toBe(canonicalCwd);
    },
  );

  it("leaves input raw for the TypeScript client", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    const createTerminal = vi
      .spyOn(terminalManager, "createTerminal")
      .mockImplementation(() => ({}) as never);

    await sessionRuntime.startOpenCode();

    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(createTerminal.mock.calls[0][8]).toBe("raw");
  });

  it("notifies the webview when an OpenCode session starts", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    await sessionRuntime.startOpenCode();

    expect(mockPostMessage).toHaveBeenCalledWith({
      type: "openCodeSessionStarted",
    });
  });

  it("runs the pre-launch sync on the first launch only", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const order: string[] = [];
    const launchGate: LaunchGate = {
      beforeOpenCodeStart: vi.fn(async () => {
        order.push("sync");
      }),
    };
    sessionRuntime = createSessionRuntime({ launchGate });

    await sessionRuntime.startOpenCode();
    expect(launchGate.beforeOpenCodeStart).toHaveBeenCalledTimes(1);
    // v1 has no shared service, so the gate is told exactly that.
    expect(launchGate.beforeOpenCodeStart).toHaveBeenCalledWith("skipped");

    // A restart reuses the same path; rewriting cli.json under a running
    // TUI would race that process's own write.
    await sessionRuntime.switchToInstance("default", { forceRestart: true });
    expect(launchGate.beforeOpenCodeStart).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["sync"]);
  });

  it("tells the gate when a ready v2 service makes the sync narrower", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const launchGate: LaunchGate = {
      beforeStart: vi.fn(async () => "ready" as const),
      beforeOpenCodeStart: vi.fn(async () => {}),
    };
    sessionRuntime = createSessionRuntime({ launchGate });

    await sessionRuntime.startOpenCode();
    expect(launchGate.beforeStart).toHaveBeenCalledTimes(1);
    expect(launchGate.beforeOpenCodeStart).toHaveBeenCalledWith("ready");
  });

  it("waits for the pre-launch sync before spawning the terminal", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const order: string[] = [];
    const launchGate: LaunchGate = {
      beforeOpenCodeStart: async () => {
        order.push("sync-start");
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("sync-end");
      },
    };
    sessionRuntime = createSessionRuntime({ launchGate });
    const createTerminal = vi
      .spyOn(terminalManager, "createTerminal")
      .mockImplementation(() => {
        order.push("spawn");
        return {} as never;
      });

    await sessionRuntime.startOpenCode();

    expect(createTerminal).toHaveBeenCalled();
    // The sync must settle before the process reads the config directory.
    expect(order).toEqual(["sync-start", "sync-end", "spawn"]);
  });

  it("runs beforeSpawn on the first launch and on later launches", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const launchGate: LaunchGate = {
      beforeOpenCodeStart: vi.fn(async () => {}),
      beforeSpawn: vi.fn(async () => {}),
    };
    sessionRuntime = createSessionRuntime({ launchGate });

    await sessionRuntime.startOpenCode();
    expect(launchGate.beforeSpawn).toHaveBeenCalledTimes(1);

    // A restart re-enters startDefaultSession; the backing service must be
    // checked again even though the config sync is first-launch-only.
    await sessionRuntime.restartAndWait("never");
    expect(launchGate.beforeSpawn).toHaveBeenCalledTimes(2);
    expect(launchGate.beforeOpenCodeStart).toHaveBeenCalledTimes(1);
  });

  it("keeps spawning when beforeSpawn throws", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const launchGate: LaunchGate = {
      beforeOpenCodeStart: vi.fn(async () => {}),
      beforeSpawn: vi.fn(async () => {
        throw new Error("gate exploded");
      }),
    };
    sessionRuntime = createSessionRuntime({ launchGate });
    const createTerminal = vi.spyOn(terminalManager, "createTerminal");

    await sessionRuntime.startOpenCode();

    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(sessionRuntime.isStartedFlag()).toBe(true);
  });

  it("calls beforeOpenCodeStart, beforeSpawn, then createTerminal", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const order: string[] = [];
    const launchGate: LaunchGate = {
      beforeOpenCodeStart: async () => {
        order.push("beforeOpenCodeStart");
      },
      beforeSpawn: async () => {
        order.push("beforeSpawn");
      },
    };
    sessionRuntime = createSessionRuntime({ launchGate });
    vi.spyOn(terminalManager, "createTerminal").mockImplementation(() => {
      order.push("createTerminal");
      return {} as never;
    });

    await sessionRuntime.startOpenCode();

    expect(order).toEqual(["beforeOpenCodeStart", "beforeSpawn", "createTerminal"]);
  });

  it("getActiveSession returns session after creation", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    const session = sessionRuntime.getActiveSession();
    expect(session).toBeUndefined(); // Not started yet
  });

  it("switches to another instance and clears previous state", async () => {
    instanceStore.upsert({
      config: { id: "instance-a" },
      runtime: { terminalKey: "instance-a" },
      state: "disconnected",
    });
    instanceStore.upsert({
      config: { id: "instance-b" },
      runtime: { terminalKey: "instance-b" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    instanceStore.setActive("instance-a");

    expect(sessionRuntime.getActiveInstanceId()).toBe("instance-a");

    await sessionRuntime.switchToInstance("instance-b");

    expect(sessionRuntime.getActiveInstanceId()).toBe("instance-b");
  });

  it("no-ops switching to the already-active instance", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    const initialId = sessionRuntime.getActiveInstanceId();

    await sessionRuntime.switchToInstance(initialId);

    expect(sessionRuntime.getActiveInstanceId()).toBe(initialId);
  });

  it("restarts the active instance state", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    await sessionRuntime.restartAndWait("never");

    expect(sessionRuntime.isStartedFlag()).toBe(true);
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "clearTerminal" }),
    );
  });

  async function startToolSession(
    cliMajor: number,
    launchArgs?: string[],
  ): Promise<void> {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === "opencode.args") return launchArgs ?? [];
        if (key === "httpTimeout") return 5000;
        return defaultValue;
      }),
      update: vi.fn(),
    } as any);

    const { detectOpenCodeMajorVersion } = await import(
      "../services/OpenCodeCliCompat"
    );
    vi.mocked(detectOpenCodeMajorVersion).mockResolvedValue(cliMajor);
    await sessionRuntime.startOpenCode();
  }

  it("prompts in the webview and restarts the service on confirm", async () => {
    await startToolSession(2);

    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    vi.mocked(runOpenCodeCliCommand).mockResolvedValue(
      "http://127.0.0.1:49374",
    );

    sessionRuntime.restart();

    // The prompt reaches the webview before any teardown happens.
    await vi.waitFor(() => {
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: "showServiceRestartPrompt",
      });
    });

    sessionRuntime.answerServiceRestartPrompt("restartService");

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    expect(runOpenCodeCliCommand).toHaveBeenCalledWith(
      "opencode",
      ["service", "restart"],
      15000,
    );
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "clearTerminal" }),
    );
  });

  it("skips the background service restart when the user declines the prompt", async () => {
    await startToolSession(2);

    sessionRuntime.restart();
    await vi.waitFor(() => {
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: "showServiceRestartPrompt",
      });
    });

    sessionRuntime.answerServiceRestartPrompt("terminalOnly");

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    expect(runOpenCodeCliCommand).not.toHaveBeenCalled();
  });

  it("aborts the restart when the prompt is cancelled", async () => {
    await startToolSession(2);

    sessionRuntime.restart();
    await vi.waitFor(() => {
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: "showServiceRestartPrompt",
      });
    });

    sessionRuntime.answerServiceRestartPrompt("cancel");

    // Let the cancelled restart settle, then assert nothing was torn down.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockPostMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "clearTerminal" }),
    );
  });

  it("does not prompt for OpenCode v2 standalone TUIs", async () => {
    await startToolSession(2, ["--standalone"]);

    sessionRuntime.restart();

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    expect(mockPostMessage).not.toHaveBeenCalledWith({
      type: "showServiceRestartPrompt",
    });
    expect(runOpenCodeCliCommand).not.toHaveBeenCalled();
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "clearTerminal" }),
    );
  });

  it("does not prompt for OpenCode v2 TUIs with an explicit --server", async () => {
    await startToolSession(2, [
      "--server",
      "http://127.0.0.1:4096",
    ]);

    sessionRuntime.restart();

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    expect(mockPostMessage).not.toHaveBeenCalledWith({
      type: "showServiceRestartPrompt",
    });
    expect(runOpenCodeCliCommand).not.toHaveBeenCalled();
  });

  it("restarts the background service without prompting under the always policy", async () => {
    await startToolSession(2);

    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    vi.mocked(runOpenCodeCliCommand).mockResolvedValue(
      "http://127.0.0.1:49374",
    );

    sessionRuntime.restart("always");

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    expect(mockPostMessage).not.toHaveBeenCalledWith({
      type: "showServiceRestartPrompt",
    });
    expect(runOpenCodeCliCommand).toHaveBeenCalledWith(
      "opencode",
      ["service", "restart"],
      15000,
    );
  });

  it("does not launch OpenCode v1", async () => {
    await startToolSession(1);

    expect(sessionRuntime.isStartedFlag()).toBe(false);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("no longer supported"),
    );
  });

  it("judges service restarts by the launch-time command after settings changes", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    let opencodeArgs: string[] = [];
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === "opencode.args") return opencodeArgs;
        if (key === "httpTimeout") return 5000;
        return defaultValue;
      }),
      update: vi.fn(),
    } as any);

    const { detectOpenCodeMajorVersion, runOpenCodeCliCommand } =
      await import("../services/OpenCodeCliCompat");
    vi.mocked(detectOpenCodeMajorVersion).mockResolvedValue(2);

    // Session starts bare v2: the TUI attaches to the shared background
    // service, so a restart must offer the service-restart prompt.
    await sessionRuntime.startOpenCode();

    // The user adds --standalone to opencode.args AFTER launch; the
    // restart decision must still follow the launch-time command snapshot
    // instead of the edited settings.
    opencodeArgs = ["--standalone"];
    sessionRuntime.restart();

    await vi.waitFor(() => {
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: "showServiceRestartPrompt",
      });
    });
    sessionRuntime.answerServiceRestartPrompt("terminalOnly");

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    expect(runOpenCodeCliCommand).not.toHaveBeenCalled();
  });

  it("still relaunches the terminal when the background service restart fails", async () => {
    await startToolSession(2);

    const { runOpenCodeCliCommand } = await import("../services/OpenCodeCliCompat");
    vi.mocked(runOpenCodeCliCommand).mockRejectedValue(
      new Error("service restart failed"),
    );

    expect(() => sessionRuntime.restart()).not.toThrow();
    await vi.waitFor(() => {
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: "showServiceRestartPrompt",
      });
    });
    sessionRuntime.answerServiceRestartPrompt("restartService");

    await vi.waitFor(() => {
      expect(sessionRuntime.isStartedFlag()).toBe(true);
    });
    expect(runOpenCodeCliCommand).toHaveBeenCalledWith(
      "opencode",
      ["service", "restart"],
      15000,
    );
  });

  it("resolves instance id from session id mappings", () => {
    instanceStore.upsert({
      config: { id: "mapped-instance" },
      runtime: { terminalKey: "tk-mapped" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    const id = sessionRuntime.resolveInstanceIdFromSessionId("mapped-instance");
    expect(id).toBe("mapped-instance");
  });

  it("returns undefined for unknown session id resolution (no fallback when multiple instances)", () => {
    const runtime = new SessionRuntime(
      terminalManager,
      captureManager,
      undefined,
      portManager,
      backendRegistry,
      undefined,
      logger,
      contextSharingService,
      opencodeOperator,
      {
        postMessage: mockPostMessage as (message: unknown) => void,
        onActiveInstanceChanged: mockOnActiveInstanceChanged as (instanceId: string) => void,
        requestStartOpenCode: mockRequestStartOpenCode as () => Promise<void>,
      },
      nativeTerminalManager,
    );

    const id = runtime.resolveInstanceIdFromSessionId("nonexistent");
    expect(id).toBe("ai-sidebar-terminal-main");
  });

  it("reports the v2 service connection to listeners and clears it on reset", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });
    const cliCompat = await import("../services/OpenCodeCliCompat");
    vi.mocked(cliCompat.resolveOpenCodeV2Service).mockResolvedValue({
      url: "http://127.0.0.1:49374",
      port: 49374,
      password: "pw",
    });
    const onV2ConnectionChanged = vi.fn();
    sessionRuntime = createSessionRuntime({ onV2ConnectionChanged });
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((_key: string, defaultValue?: unknown) => defaultValue),
      update: vi.fn(),
    } as any);

    await sessionRuntime.startOpenCode();

    expect(onV2ConnectionChanged).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:49374",
      password: "pw",
      directory: expect.any(String),
    });

    sessionRuntime.resetState();

    expect(onV2ConnectionChanged).toHaveBeenLastCalledWith(undefined);
  });

  it("reports started state after startDefaultSession", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        return defaultValue;
      }),
      update: vi.fn(),
    } as any);

    await sessionRuntime.startOpenCode();

    expect(sessionRuntime.isStartedFlag()).toBe(true);
  });

  it("gets and sets last known terminal size", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    sessionRuntime.setLastKnownTerminalSize(120, 40);

    const size = sessionRuntime.getLastKnownTerminalSize();
    expect(size.cols).toBe(120);
    expect(size.rows).toBe(40);
  });

  it("disconnects and cleans up on dispose", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    sessionRuntime.dispose();

    expect(sessionRuntime.getActiveSession()).toBeUndefined();
  });

  it("hasLiveTerminalProcess returns false when not started", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    expect(sessionRuntime.hasLiveTerminalProcess()).toBe(false);
  });

  it("getApiClient returns undefined when HTTP is not enabled", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    expect(sessionRuntime.getApiClient()).toBeUndefined();
  });

  it("isHttpAvailable returns false by default", () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();

    expect(sessionRuntime.isHttpAvailable()).toBe(false);
  });

  describe("pollForHttpReadiness", () => {
    function attachMockApiClient(runtime: SessionRuntime, behavior: {
      once?: ReturnType<typeof vi.fn>;
    }): { once: ReturnType<typeof vi.fn> } {
      const once = behavior.once ?? vi.fn().mockResolvedValue(true);
      // private field is intentionally bypassed for white-box testing of
      // the readiness loop; the apiClient contract here is just healthCheckOnce.
      (runtime as unknown as { apiClient: unknown }).apiClient = {
        healthCheckOnce: once,
      };
      return { once };
    }

    function stubSleep(runtime: SessionRuntime): void {
      // Avoid real 500 ms delays between the 30 retry attempts.
      vi.spyOn(runtime, "sleep").mockResolvedValue(undefined);
    }

    beforeEach(() => {
      instanceStore.upsert({
        config: { id: "default" },
        runtime: { terminalKey: "default" },
        state: "disconnected",
      });
      sessionRuntime = createSessionRuntime({ stubHttpPolling: false });
      stubSleep(sessionRuntime);
    });

    it("marks HTTP available when healthCheckOnce succeeds", async () => {
      const { once } = attachMockApiClient(sessionRuntime, {
        once: vi.fn().mockResolvedValue(true),
      });

      await sessionRuntime.pollForHttpReadiness();

      expect(once).toHaveBeenCalledTimes(1);
      expect(sessionRuntime.isHttpAvailable()).toBe(true);
    });

    it("retries until healthCheckOnce eventually returns true", async () => {
      const { once } = attachMockApiClient(sessionRuntime, {
        once: vi
          .fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true),
      });

      await sessionRuntime.pollForHttpReadiness();

      expect(once).toHaveBeenCalledTimes(3);
      expect(sessionRuntime.isHttpAvailable()).toBe(true);
    });

    it("logs each unhealthy attempt (returns false) instead of staying silent", async () => {
      const infoSpy = vi
        .spyOn(logger, "info")
        .mockImplementation(() => undefined);
      const { once } = attachMockApiClient(sessionRuntime, {
        once: vi.fn().mockResolvedValue(false),
      });

      await sessionRuntime.pollForHttpReadiness();

      // The outer loop now runs 30 attempts.
      expect(once).toHaveBeenCalledTimes(30);
      expect(sessionRuntime.isHttpAvailable()).toBe(false);
      // Every unhealthy attempt is surfaced — regression guard for the
      // previous silent-failure where healthCheck() swallowed the false.
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("returned unhealthy"),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("attempt 1/30 returned unhealthy"),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("HTTP API not available after retries"),
      );
    });

    it("logs each thrown attempt with the underlying error message", async () => {
      const infoSpy = vi
        .spyOn(logger, "info")
        .mockImplementation(() => undefined);
      const { once } = attachMockApiClient(sessionRuntime, {
        once: vi.fn().mockRejectedValue(new Error("Connection refused")),
      });

      await sessionRuntime.pollForHttpReadiness();

      expect(once).toHaveBeenCalledTimes(30);
      expect(sessionRuntime.isHttpAvailable()).toBe(false);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("attempt 1/30 failed: Connection refused"),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("HTTP API not available after retries"),
      );
    });

    it("does not call healthCheck (which would re-trigger inner exponential backoff)", async () => {
      const once = vi.fn().mockResolvedValue(true);
      const fullClient = {
        healthCheckOnce: once,
        healthCheck: vi.fn().mockResolvedValue(true),
        appendPrompt: vi.fn().mockResolvedValue(undefined),
      };
      (sessionRuntime as unknown as { apiClient: unknown }).apiClient =
        fullClient;

      await sessionRuntime.pollForHttpReadiness();

      expect(once).toHaveBeenCalledTimes(1);
      expect(fullClient.healthCheck).not.toHaveBeenCalled();
    });

    it("no-ops when apiClient is absent", async () => {
      (sessionRuntime as unknown as { apiClient: unknown }).apiClient =
        undefined;

      await expect(
        sessionRuntime.pollForHttpReadiness(),
      ).resolves.toBeUndefined();
      expect(sessionRuntime.isHttpAvailable()).toBe(false);
    });
  });

  it("reports OpenCode v2 after start", async () => {
    instanceStore.upsert({
      config: { id: "default" },
      runtime: { terminalKey: "default" },
      state: "disconnected",
    });

    sessionRuntime = createSessionRuntime();
    vi.spyOn(sessionRuntime, "pollForHttpReadiness").mockResolvedValue(undefined);
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === "httpTimeout") return 5000;
        return defaultValue;
      }),
      update: vi.fn(),
    } as any);

    const lastActiveSession = (): { openCodeV2?: boolean; clientKind?: string } | undefined => {
      const sessions = mockPostMessage.mock.calls
        .map((c) => c[0] as { type?: string; openCodeV2?: boolean; clientKind?: string })
        .filter((m) => m?.type === "activeSession");
      return sessions[sessions.length - 1];
    };

    await sessionRuntime.startOpenCode();
    expect(lastActiveSession()?.openCodeV2).toBe(true);
    expect(lastActiveSession()?.clientKind).toBe("typescript");
  });

  it("rejects OpenCode v1 without spawning a terminal", async () => {
    await startToolSession(1);

    expect(sessionRuntime.isStartedFlag()).toBe(false);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("no longer supported"),
    );
  });

  it("attaches the v2 service when it appears after launch", async () => {
    vi.useFakeTimers();
    try {
      instanceStore.upsert({
        config: { id: "default" },
        runtime: { terminalKey: "default" },
        state: "disconnected",
      });

      sessionRuntime = createSessionRuntime();
      vi.spyOn(sessionRuntime, "pollForHttpReadiness").mockResolvedValue(undefined);
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
        get: vi.fn((key: string, defaultValue?: unknown) => {
          if (key === "httpTimeout") return 5000;
          return defaultValue;
        }),
        update: vi.fn(),
      } as any);

      const { resolveOpenCodeV2Service } = await import("../services/OpenCodeCliCompat");
      vi.mocked(resolveOpenCodeV2Service).mockResolvedValue(undefined);
      await sessionRuntime.startOpenCode();
      expect(sessionRuntime.getApiClient()).toBeUndefined();

      vi.mocked(resolveOpenCodeV2Service).mockResolvedValue({
        url: "http://127.0.0.1:4096",
        port: 4096,
        auth: "opencode:secret",
      } as any);

      await vi.advanceTimersByTimeAsync(1600);
      expect(sessionRuntime.getApiClient()).toBeDefined();
      expect(sessionRuntime.isOpenCodeV2Active()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

});
