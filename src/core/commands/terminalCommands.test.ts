import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import type * as vscodeTypes from "../../test/mocks/vscode";
import { registerTerminalCommands } from "./terminalCommands";
import type { TerminalCommandDependencies } from "./terminalCommands";
import type { TerminalProvider } from "../../providers/TerminalProvider";
import type { OpenCodeUpdateService } from "../../services/OpenCodeUpdateService";
import type { OutputChannelService } from "../../services/OutputChannelService";
import type { OpenCodeFileReference } from "../../services/aiTools/OpenCodeToolOperator";
import {
  DEFAULT_DIRECTORY_LISTING_MAX_ENTRIES,
  DEFAULT_MAX_INLINE_ATTACHMENT_KIB,
  MAX_ATTACHMENT_BYTES,
} from "../../services/ideContext/mentionLimits";

const DEFAULT_MAX_INLINE_ATTACHMENT_BYTES =
  DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024;

const vscode = await vi.importActual<typeof vscodeTypes>(
  "../../test/mocks/vscode",
);

vi.mock("vscode", async () => {
  const actual = await vi.importActual("../../test/mocks/vscode");
  return actual;
});

vi.mock("fs", () => ({
  statSync: vi.fn(),
  readFileSync: vi.fn(),
  openSync: vi.fn(),
  readSync: vi.fn(),
  closeSync: vi.fn(),
  opendirSync: vi.fn(),
}));

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function mockFileHeader(bytes: Buffer): void {
  vi.mocked(fs.openSync).mockReturnValue(3);
  vi.mocked(fs.readSync).mockImplementation(((
    _fd: number,
    buffer: Buffer,
  ): number => {
    const length = Math.min(bytes.length, buffer.length);
    bytes.copy(buffer, 0, 0, length);
    return length;
  }) as never);
  vi.mocked(fs.closeSync).mockReturnValue(undefined);
}

function mockDirectoryEntries(names: string[]): void {
  let index = 0;
  vi.mocked(fs.opendirSync).mockReturnValue({
    readSync: () => {
      const name = names[index++];
      return name === undefined
        ? null
        : {
            name,
            isDirectory: () => false,
            isFile: () => true,
          };
    },
    closeSync: vi.fn(),
  } as never);
}

type CommandCallback = (...args: unknown[]) => unknown;

type ProviderMock = Pick<
  TerminalProvider,
  | "startOpenCode"
  | "focus"
  | "formatEditorReference"
  | "formatUriReference"
  | "formatFileReference"
  | "requestPaste"
  | "pasteText"
>;

type OutputChannelMock = Pick<OutputChannelService, "info" | "warn" | "error">;

function createProviderMock(): ProviderMock {
  return {
    startOpenCode: vi.fn(),
    focus: vi.fn(),
    formatEditorReference: vi.fn(),
    formatUriReference: vi.fn((uri) => `@${uri.fsPath}`),
    formatFileReference: vi.fn(
      (reference: OpenCodeFileReference) => `@${reference.path}`,
    ),
    requestPaste: vi.fn(),
    pasteText: vi.fn(),
  };
}

function createOutputChannelMock(): OutputChannelMock {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function mockSettings(
  overrides: {
    autoFocusOnSend?: boolean;
    fileSendMode?: string;
    fileAttachmentMaxKiB?: number;
    fileAttachmentDirectoryMaxEntries?: number;
    fileAttachmentDirectoryMaxKiB?: number;
  } = {},
): void {
  const configuration = {
    get: vi.fn((key: string, defaultValue?: unknown) => {
      if (key in overrides) {
        return (overrides as Record<string, unknown>)[key];
      }
      return defaultValue;
    }),
    inspect: vi.fn(() => undefined),
    update: vi.fn(),
  };

  vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(configuration);
}

function mockAutoFocusOnSend(enabled: boolean): void {
  mockSettings({ autoFocusOnSend: enabled });
}

function createDependencies(
  overrides: Partial<TerminalCommandDependencies> = {},
): TerminalCommandDependencies {
  const provider = createProviderMock();
  const outputChannel = createOutputChannelMock();

  return {
    provider: provider as unknown as TerminalProvider,
    terminalManager: undefined,
    contextSharingService:
      {} as TerminalCommandDependencies["contextSharingService"],
    outputChannel: outputChannel as unknown as OutputChannelService,
    opencodeUpdateService: undefined,
    getActiveTerminalId: vi.fn(() => "terminal-1"),
    sendTerminalCwd: vi.fn(),
    sendPrompt: vi.fn(async () => undefined),
    ...overrides,
  };
}

function registerAndGetCommands(
  deps: TerminalCommandDependencies,
): Map<string, CommandCallback> {
  registerTerminalCommands(deps);

  return new Map(
    vi
      .mocked(vscode.commands.registerCommand)
      .mock.calls.map(([id, callback]) => [id, callback as CommandCallback]),
  );
}

function getCommand(
  commands: Map<string, CommandCallback>,
  id: string,
): CommandCallback {
  const command = commands.get(id);

  if (!command) {
    throw new Error(`Missing registered command: ${id}`);
  }

  return command;
}

describe("registerTerminalCommands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockAutoFocusOnSend(true);
    vscode.window.activeTextEditor = undefined;
    vscode.window.tabGroups.all = [];
    // toAbsoluteReference stats real paths; force ENOENT so every reference
    // is treated as a plain file regardless of the host filesystem.
    vi.mocked(fs.statSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    mockFileHeader(Buffer.from("plain text\n"));
    mockDirectoryEntries(["file.ts"]);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("registers all 9 terminal commands", () => {
    const commands = registerAndGetCommands(createDependencies());

    expect(Array.from(commands.keys())).toEqual(
      expect.arrayContaining([
        "opencode-cli-sidebar.start",
        "opencode-cli-sidebar.sendToTerminal",
        "opencode-cli-sidebar.sendAtMention",
        "opencode-cli-sidebar.sendAllOpenFiles",
        "opencode-cli-sidebar.sendToOpencode",
        "opencode-cli-sidebar.sendAbsoluteToOpencode",
        "opencode-cli-sidebar.paste",
        "opencode-cli-sidebar.focus",
        "opencode-cli-sidebar.checkOpenCodeUpdates",
        "opencode-cli-sidebar.skipMagpieWait",
      ]),
    );
    expect(commands.size).toBe(18);
  });

  it("forwards the magpie skip to the injected gate and returns its result", () => {
    const skipMagpieWait = vi.fn(() => true);
    const commands = registerAndGetCommands(
      createDependencies({ skipMagpieWait }),
    );

    const result = getCommand(commands, "opencode-cli-sidebar.skipMagpieWait")();

    expect(skipMagpieWait).toHaveBeenCalledTimes(1);
    expect(result).toBe(true);
  });

  it("registers legacy ai-sidebar-terminal aliases for all old command IDs", () => {
    const commands = registerAndGetCommands(createDependencies());

    expect(Array.from(commands.keys())).toEqual(
      expect.arrayContaining([
        "ai-sidebar-terminal.start",
        "ai-sidebar-terminal.focus",
        "ai-sidebar-terminal.sendToTerminal",
        "ai-sidebar-terminal.sendAtMention",
        "ai-sidebar-terminal.sendAllOpenFiles",
        "ai-sidebar-terminal.sendToAiTerminal",
        "ai-sidebar-terminal.paste",
        "ai-sidebar-terminal.checkOpenCodeUpdates",
      ]),
    );
    expect(
      commands.has("ai-sidebar-terminal.sendAbsoluteToAiTerminal"),
    ).toBe(false);
  });

  it("forwards legacy alias invocations to the current command", () => {
    const deps = createDependencies();
    const commands = registerAndGetCommands(deps);
    vi.mocked(vscode.commands.executeCommand).mockClear();

    getCommand(commands, "ai-sidebar-terminal.sendAtMention")();

    expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "opencode-cli-sidebar.sendAtMention",
    );

    getCommand(commands, "ai-sidebar-terminal.sendToAiTerminal")(
      "uri-or-context-arg",
    );

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "opencode-cli-sidebar.sendToOpencode",
      "uri-or-context-arg",
    );
  });

  it("starts OpenCode from the start command", () => {
    const deps = createDependencies();
    const commands = registerAndGetCommands(deps);

    getCommand(commands, "opencode-cli-sidebar.start")();

    expect(deps.provider?.startOpenCode).toHaveBeenCalledTimes(1);
  });

  it("sends selected editor text to the terminal and focuses when enabled", () => {
    const deps = createDependencies();
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "selected text",
    );
    const selection = new vscode.Selection(0, 0, 0, 4);
    const editor = new vscode.TextEditor(document, selection);
    vscode.window.activeTextEditor = editor;

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendToTerminal")();

    expect(document.getText).toHaveBeenCalledWith(selection);
    expect(deps.getActiveTerminalId).toHaveBeenCalledTimes(1);
    expect(deps.outputChannel?.info).toHaveBeenCalledWith(
      '[DIAG:sendToTerminal] terminalId="terminal-1" textLength=13',
    );
    expect(deps.sendPrompt).toHaveBeenCalledWith("selected text\n");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "opencode-cli-sidebar.focus",
    );

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("does not send selected text when there is no editor or selection", () => {
    const noEditorDeps = createDependencies();
    const noEditorCommands = registerAndGetCommands(noEditorDeps);

    getCommand(noEditorCommands, "opencode-cli-sidebar.sendToTerminal")();

    expect(noEditorDeps.sendPrompt).not.toHaveBeenCalled();
    expect(noEditorDeps.outputChannel?.info).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const emptySelectionDeps = createDependencies();
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "ignored",
    );
    const emptySelection = new vscode.Selection(0, 0, 0, 0);
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      emptySelection,
    );

    const emptySelectionCommands = registerAndGetCommands(emptySelectionDeps);
    getCommand(emptySelectionCommands, "opencode-cli-sidebar.sendToTerminal")();

    expect(emptySelectionDeps.sendPrompt).not.toHaveBeenCalled();
    expect(emptySelectionDeps.outputChannel?.info).not.toHaveBeenCalled();
  });

  it("skips focus after sending selected text when autoFocusOnSend is disabled", () => {
    mockAutoFocusOnSend(false);

    const deps = createDependencies();
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "text",
    );
    const selection = new vscode.Selection(0, 0, 0, 2);
    vscode.window.activeTextEditor = new vscode.TextEditor(document, selection);

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendToTerminal")();

    expect(deps.sendPrompt).toHaveBeenCalledWith("text\n");
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
      "opencode-cli-sidebar.focus",
    );

    vi.runAllTimers();

    expect(deps.provider?.focus).not.toHaveBeenCalled();
  });

  it("sends editor references and falls back to cwd when @mention cannot be created", () => {
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "content",
    );
    const selection = new vscode.Selection(0, 0, 0, 1);
    const editor = new vscode.TextEditor(document, selection);

    const successDeps = createDependencies();
    vi.mocked(successDeps.provider!.formatEditorReference).mockReturnValue(
      "@src/file.ts#L1",
    );
    vscode.window.activeTextEditor = editor;

    const successCommands = registerAndGetCommands(successDeps);
    getCommand(successCommands, "opencode-cli-sidebar.sendAtMention")();

    expect(successDeps.outputChannel?.info).toHaveBeenCalledWith(
      '[DIAG:sendAtMention] terminalId="terminal-1" fileRef="@src/file.ts#L1"',
    );
    expect(successDeps.sendPrompt).toHaveBeenCalledWith("@src/file.ts#L1 ");

    vi.advanceTimersByTime(100);

    expect(successDeps.provider?.focus).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const noProviderDeps = createDependencies({ provider: undefined });
    vscode.window.activeTextEditor = editor;
    const noProviderCommands = registerAndGetCommands(noProviderDeps);

    getCommand(noProviderCommands, "opencode-cli-sidebar.sendAtMention")();

    expect(noProviderDeps.outputChannel?.warn).toHaveBeenCalledWith(
      "[DIAG:sendAtMention] skipped — provider=false",
    );
    expect(noProviderDeps.sendTerminalCwd).toHaveBeenCalledTimes(1);
    expect(noProviderDeps.sendPrompt).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const noEditorDeps = createDependencies();
    vscode.window.activeTextEditor = undefined;
    const noEditorCommands = registerAndGetCommands(noEditorDeps);

    getCommand(noEditorCommands, "opencode-cli-sidebar.sendAtMention")();

    expect(noEditorDeps.outputChannel?.warn).toHaveBeenCalledWith(
      "[DIAG:sendAtMention] skipped — editor missing",
    );
    expect(noEditorDeps.sendTerminalCwd).toHaveBeenCalledTimes(1);
    expect(noEditorDeps.sendPrompt).not.toHaveBeenCalled();
  });

  it("sends editor selections as line-ranged mentions when the channel is connected", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "content",
    );
    const selection = new vscode.Selection(1, 0, 3, 5);
    vscode.window.activeTextEditor = new vscode.TextEditor(document, selection);

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/file.ts", lineStart: 2, lineEnd: 4 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("sends the whole editor file as a mention when nothing is selected", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "content",
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 0, 0),
    );

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/file.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("sends all open file references while filtering unsupported tabs", () => {
    const deps = createDependencies();
    const fileUri = vscode.Uri.parse("file:///workspace/a.ts");
    const untitledUri = vscode.Uri.parse("untitled:///scratch.ts");
    const secondFileUri = vscode.Uri.parse("file:///workspace/b.ts");

    vi.mocked(deps.provider!.formatUriReference)
      .mockReturnValueOnce("@workspace/a.ts")
      .mockReturnValueOnce("@workspace/b.ts");

    vscode.window.tabGroups.all = [
      {
        tabs: [
          { input: new vscode.TabInputText(fileUri) },
          { input: new vscode.TabInputText(untitledUri) },
          { input: { uri: secondFileUri } },
        ],
      },
      {
        tabs: [{ input: new vscode.TabInputText(secondFileUri) }],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(2);
    expect(deps.outputChannel?.info).toHaveBeenCalledWith(
      '[DIAG:sendAllOpenFiles] terminalId="terminal-1" fileCount=2 refs="@workspace/a.ts @workspace/b.ts"',
    );
    expect(deps.sendPrompt).toHaveBeenCalledWith(
      "@workspace/a.ts @workspace/b.ts ",
    );

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("sends all open files as mentions when the channel is connected", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(fs.statSync).mockImplementation(
      () =>
        ({
          size: 100,
          isDirectory: () => false,
        }) as never,
    );

    vscode.window.tabGroups.all = [
      {
        tabs: [
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("file:///workspace/a.ts"),
            ),
          },
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("untitled:///scratch.ts"),
            ),
          },
        ],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/a.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("falls back to text when the mention channel rejects open-file payloads", () => {
    const sendFileMentions = vi.fn(() => false);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockReturnValueOnce(
      "@workspace/a.ts",
    );

    vscode.window.tabGroups.all = [
      {
        tabs: [
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("file:///workspace/a.ts"),
            ),
          },
        ],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(sendFileMentions).toHaveBeenCalledTimes(1);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@workspace/a.ts ");
  });

  it("does not send all open files when no supported file refs exist", () => {
    const deps = createDependencies();
    vscode.window.tabGroups.all = [
      {
        tabs: [
          { input: new vscode.TabInputText(vscode.Uri.parse("untitled:///scratch.ts")) },
          { input: { uri: vscode.Uri.file("/workspace/not-tab-input.ts") } },
        ],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(deps.sendPrompt).not.toHaveBeenCalled();
    expect(deps.getActiveTerminalId).not.toHaveBeenCalled();
  });

  it("deduplicates queued file references and debounces prompt sending", () => {
    const deps = createDependencies();
    const firstUri = vscode.Uri.file("/workspace/a.ts");
    const duplicateUri = vscode.Uri.file("/workspace/a.ts");
    const secondUri = vscode.Uri.file("/workspace/b.ts");

    vi.mocked(deps.provider!.formatUriReference)
      .mockReturnValueOnce("@workspace/a.ts")
      .mockReturnValueOnce("@workspace/b.ts");

    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [firstUri]);
    sendToOpencode("ignored", [duplicateUri, secondUri]);

    expect(deps.sendPrompt).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);

    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(2);
    expect(deps.outputChannel?.info).toHaveBeenCalledWith(
      '[DIAG:sendToOpencode] terminalId="terminal-1" fileCount=2 refs="@workspace/a.ts @workspace/b.ts"',
    );
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    expect(deps.sendPrompt).toHaveBeenCalledWith(
      "@workspace/a.ts @workspace/b.ts ",
    );

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("ignores file sends without context sharing or usable uri arguments", () => {
    const noContextDeps = createDependencies({ contextSharingService: undefined });
    const noContextCommands = registerAndGetCommands(noContextDeps);
    getCommand(noContextCommands, "opencode-cli-sidebar.sendToOpencode")(
      vscode.Uri.file("/workspace/a.ts"),
    );
    vi.advanceTimersByTime(100);

    expect(noContextDeps.sendPrompt).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const invalidArgsDeps = createDependencies();
    const invalidArgsCommands = registerAndGetCommands(invalidArgsDeps);
    getCommand(invalidArgsCommands, "opencode-cli-sidebar.sendToOpencode")("ignored");
    getCommand(invalidArgsCommands, "opencode-cli-sidebar.sendToOpencode")();
    vi.advanceTimersByTime(100);

    expect(invalidArgsDeps.sendPrompt).not.toHaveBeenCalled();
  });

  it("accepts a direct uri argument for file sends", () => {
    const deps = createDependencies();
    vi.mocked(deps.provider!.formatUriReference).mockReturnValueOnce(
      "@workspace/direct.ts",
    );
    const commands = registerAndGetCommands(deps);

    getCommand(commands, "opencode-cli-sidebar.sendToOpencode")(
      vscode.Uri.file("/workspace/direct.ts"),
    );
    vi.advanceTimersByTime(100);

    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(1);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@workspace/direct.ts ");
  });

  it("ignores empty file send batches after the debounce fires", () => {
    const deps = createDependencies();
    const commands = registerAndGetCommands(deps);

    getCommand(commands, "opencode-cli-sidebar.sendToOpencode")([]);
    vi.advanceTimersByTime(100);

    expect(deps.provider?.formatUriReference).not.toHaveBeenCalled();
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("falls back to the active editor uri for editor/title/context tab args", () => {
    const deps = createDependencies();
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/from-tab.ts"),
      "",
    );
    const editor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 0, 0),
    );
    vscode.window.activeTextEditor = editor;
    vi.mocked(deps.provider!.formatUriReference).mockReturnValueOnce(
      "@workspace/from-tab.ts",
    );

    const commands = registerAndGetCommands(deps);
    // VS Code passes an IEditorCommandsContext ({ groupId, editorIndex })
    // when the command is invoked from editor/title/context.
    getCommand(commands, "opencode-cli-sidebar.sendToOpencode")({
      groupId: 3,
      editorIndex: 1,
    });
    vi.advanceTimersByTime(100);

    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(1);
    expect(deps.provider?.formatUriReference).toHaveBeenCalledWith(
      vscode.Uri.file("/workspace/from-tab.ts"),
      "relative",
    );
    expect(deps.sendPrompt).toHaveBeenCalledWith("@workspace/from-tab.ts ");
  });

  it("skips editor/title/context sends when no active editor is available", () => {
    const deps = createDependencies();
    vscode.window.activeTextEditor = undefined;
    const commands = registerAndGetCommands(deps);

    getCommand(commands, "opencode-cli-sidebar.sendToOpencode")({
      groupId: 1,
      editorIndex: 0,
    });
    vi.advanceTimersByTime(100);

    expect(deps.provider?.formatUriReference).not.toHaveBeenCalled();
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("drops queued file references when provider is unavailable", () => {
    const deps = createDependencies({ provider: undefined });
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/a.ts")]);
    vi.advanceTimersByTime(100);

    expect(deps.sendPrompt).not.toHaveBeenCalled();

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/b.ts")]);
    vi.advanceTimersByTime(100);

    expect(deps.sendPrompt).not.toHaveBeenCalled();
    expect(deps.outputChannel?.info).not.toHaveBeenCalled();
  });

  it("sends explorer file references as editor mentions when the channel is connected", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/b.ts"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledTimes(1);
    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/a.ts", lineStart: 0, lineEnd: 0 },
      { filePath: "/workspace/b.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("falls back to terminal text when the mention channel is unavailable", () => {
    const sendFileMentions = vi.fn(() => false);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockReturnValueOnce(
      "@workspace/a.ts",
    );
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/a.ts")]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledTimes(1);
    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(1);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@workspace/a.ts ");
  });

  it("sends directories through the mention channel with the no-range sentinel", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(fs.statSync).mockImplementation(((p: unknown) => ({
      size: 100,
      isDirectory: () => String(p).endsWith("components"),
    })) as never);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/components"),
      vscode.Uri.file("/workspace/a.ts"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/components/", lineStart: 0, lineEnd: 0 },
      { filePath: "/workspace/a.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("honours fileAttachmentDirectoryMaxEntries when deciding directory fallback", () => {
    mockSettings({
      autoFocusOnSend: true,
      fileAttachmentDirectoryMaxEntries: 2,
    });
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: 0,
      isDirectory: () => true,
    } as never);
    mockDirectoryEntries(["a.ts", "b.ts", "c.ts"]);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/components")]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/components ");
  });

  it("falls back to terminal text for directories with a huge listing", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: 0,
      isDirectory: () => true,
    } as never);
    mockDirectoryEntries(
      Array.from(
        { length: DEFAULT_DIRECTORY_LISTING_MAX_ENTRIES + 1 },
        (_, index) => `entry-${index}.ts`,
      ),
    );
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/huge-dir")]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/huge-dir ");
  });

  it("falls back to terminal text only for files above the attachment limit", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockImplementation(((p: unknown) => {
      if (String(p) === "/workspace/huge.log") {
        return {
          size: DEFAULT_MAX_INLINE_ATTACHMENT_BYTES + 1,
          isDirectory: () => false,
        };
      }
      throw new Error("ENOENT");
    }) as never);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/huge.log"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledTimes(1);
    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/a.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/huge.log ");
  });

  it("honours the fileAttachmentMaxKiB setting when deciding attachment fallback", () => {
    mockSettings({ autoFocusOnSend: true, fileAttachmentMaxKiB: 16 });
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockImplementation(((p: unknown) => {
      if (String(p) === "/workspace/medium.har") {
        return {
          size: 20 * 1024,
          isDirectory: () => false,
        };
      }
      if (String(p) === "/workspace/small.ts") {
        return {
          size: 8 * 1024,
          isDirectory: () => false,
        };
      }
      throw new Error("ENOENT");
    }) as never);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/medium.har"),
      vscode.Uri.file("/workspace/small.ts"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/small.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/medium.har ");
  });

  it("keeps image files on the attachment channel regardless of the size cutoff", () => {
    mockSettings({ autoFocusOnSend: true, fileAttachmentMaxKiB: 16 });
    mockFileHeader(PNG_HEADER);
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: 2 * 1024 * 1024,
      isDirectory: () => false,
    } as never);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [vscode.Uri.file("/workspace/screenshot.png")]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/screenshot.png", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("measures a selection mention by its selected lines instead of whole-file size", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(fs.statSync).mockReturnValue({
      size: 100 * 1024,
      isDirectory: () => false,
    } as never);
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/big.ts"),
      "line one\nline two\nline three",
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 1, 8),
    );
    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/big.ts", lineStart: 1, lineEnd: 2 },
    ]);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  it("falls back for a selection whose lines exceed the configured cutoff", () => {
    mockSettings({ autoFocusOnSend: true, fileAttachmentMaxKiB: 16 });
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatEditorReference).mockReturnValue(
      "@src/big.ts#L1-2",
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: 100 * 1024,
      isDirectory: () => false,
    } as never);
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/big.ts"),
      "a".repeat(20 * 1024) + "\n" + "b".repeat(20 * 1024),
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 1, 1),
    );
    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@src/big.ts#L1-2 ");
  });

  it("falls back for any selection when the whole file exceeds the server ceiling", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatEditorReference).mockReturnValue(
      "@src/huge.ts#L1-2",
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: MAX_ATTACHMENT_BYTES + 1,
      isDirectory: () => false,
    } as never);
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/huge.ts"),
      "line one\nline two",
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 1, 8),
    );
    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@src/huge.ts#L1-2 ");
  });

  it("sends every file as terminal text when all exceed the attachment limit", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockReturnValue({
      size: DEFAULT_MAX_INLINE_ATTACHMENT_BYTES + 1,
      isDirectory: () => false,
    } as never);
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/huge-a.log"),
      vscode.Uri.file("/workspace/huge-b.log"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith(
      "@/workspace/huge-a.log @/workspace/huge-b.log ",
    );
  });

  it("falls back to the editor reference when the active file exceeds the attachment limit", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(fs.statSync).mockReturnValue({
      size: DEFAULT_MAX_INLINE_ATTACHMENT_BYTES + 1,
      isDirectory: () => false,
    } as never);
    vi.mocked(deps.provider!.formatEditorReference).mockReturnValue(
      "@src/huge.log",
    );
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/huge.log"),
      "",
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(0, 0, 0, 0),
    );

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@src/huge.log ");
  });

  it("keeps allowed open files as mentions and falls back for oversized ones", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vi.mocked(fs.statSync).mockImplementation(((p: unknown) => ({
      size:
        String(p) === "/workspace/huge.log"
          ? DEFAULT_MAX_INLINE_ATTACHMENT_BYTES + 1
          : 100,
      isDirectory: () => false,
    })) as never);

    vscode.window.tabGroups.all = [
      {
        tabs: [
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("file:///workspace/a.ts"),
            ),
          },
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("file:///workspace/huge.log"),
            ),
          },
        ],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(sendFileMentions).toHaveBeenCalledWith([
      { filePath: "/workspace/a.ts", lineStart: 0, lineEnd: 0 },
    ]);
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/huge.log ");

    vi.advanceTimersByTime(100);

    expect(deps.provider?.focus).toHaveBeenCalledTimes(1);
  });

  it("sends file references as path text when fileSendMode is path", () => {
    mockSettings({ autoFocusOnSend: true, fileSendMode: "path" });

    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    const commands = registerAndGetCommands(deps);
    const sendToOpencode = getCommand(
      commands,
      "opencode-cli-sidebar.sendToOpencode",
    );

    sendToOpencode("ignored", [
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/b.ts"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.outputChannel?.info).toHaveBeenCalledWith(
      "[DIAG:sendToOpencode] path text fileCount=2 pathStyle=relative",
    );
    expect(deps.sendPrompt).toHaveBeenCalledWith(
      "@/workspace/a.ts @/workspace/b.ts ",
    );
  });

  it("sends absolute path references from explorer selections", () => {
    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri, pathStyle) => `@${pathStyle}:${uri.fsPath}`,
    );
    const commands = registerAndGetCommands(deps);
    const sendAbsolute = getCommand(
      commands,
      "opencode-cli-sidebar.sendAbsoluteToOpencode",
    );

    sendAbsolute("ignored", [
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/a.ts"),
      vscode.Uri.file("/workspace/b.ts"),
    ]);
    vi.advanceTimersByTime(100);

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.provider?.formatUriReference).toHaveBeenCalledTimes(2);
    expect(deps.provider?.formatUriReference).toHaveBeenCalledWith(
      expect.anything(),
      "absolute",
    );
    expect(deps.outputChannel?.info).toHaveBeenCalledWith(
      "[DIAG:sendAbsoluteToOpencode] path text fileCount=2 pathStyle=absolute",
    );
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    expect(deps.sendPrompt).toHaveBeenCalledWith(
      "@absolute:/workspace/a.ts @absolute:/workspace/b.ts ",
    );
  });

  it("keeps absolute sends independent from relative file send batches", () => {
    mockSettings({ autoFocusOnSend: true, fileSendMode: "path" });

    const deps = createDependencies();
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri, pathStyle) => `@${pathStyle}:${uri.fsPath}`,
    );
    const commands = registerAndGetCommands(deps);

    getCommand(commands, "opencode-cli-sidebar.sendToOpencode")("ignored", [
      vscode.Uri.file("/workspace/rel.ts"),
    ]);
    getCommand(commands, "opencode-cli-sidebar.sendAbsoluteToOpencode")(
      "ignored",
      [vscode.Uri.file("/workspace/abs.ts")],
    );
    vi.advanceTimersByTime(100);

    expect(deps.sendPrompt).toHaveBeenCalledTimes(2);
    expect(deps.sendPrompt).toHaveBeenNthCalledWith(
      1,
      "@relative:/workspace/rel.ts ",
    );
    expect(deps.sendPrompt).toHaveBeenNthCalledWith(
      2,
      "@absolute:/workspace/abs.ts ",
    );
  });

  it("sends the editor reference as path text when fileSendMode is path", () => {
    mockSettings({ autoFocusOnSend: true, fileSendMode: "path" });

    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatEditorReference).mockReturnValue(
      "@src/file.ts#2-4",
    );
    const document = new vscode.TextDocument(
      vscode.Uri.file("/workspace/file.ts"),
      "",
    );
    vscode.window.activeTextEditor = new vscode.TextEditor(
      document,
      new vscode.Selection(1, 0, 3, 5),
    );

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAtMention")();

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@src/file.ts#2-4 ");
  });

  it("sends all open files as path text when fileSendMode is path", () => {
    mockSettings({ autoFocusOnSend: true, fileSendMode: "path" });

    const sendFileMentions = vi.fn(() => true);
    const deps = createDependencies({ sendFileMentions });
    vi.mocked(deps.provider!.formatUriReference).mockImplementation(
      (uri) => `@${uri.fsPath}`,
    );
    vscode.window.tabGroups.all = [
      {
        tabs: [
          {
            input: new vscode.TabInputText(
              vscode.Uri.parse("file:///workspace/a.ts"),
            ),
          },
        ],
      },
    ];

    const commands = registerAndGetCommands(deps);
    getCommand(commands, "opencode-cli-sidebar.sendAllOpenFiles")();

    expect(sendFileMentions).not.toHaveBeenCalled();
    expect(deps.sendPrompt).toHaveBeenCalledWith("@/workspace/a.ts ");
  });

  it("requests webview paste handling and reports provider failures", async () => {
    const successDeps = createDependencies();

    const successCommands = registerAndGetCommands(successDeps);
    await getCommand(successCommands, "opencode-cli-sidebar.paste")();

    expect(successDeps.provider?.requestPaste).toHaveBeenCalledTimes(1);
    expect(successDeps.outputChannel?.error).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const errorDeps = createDependencies();
    vi.mocked(errorDeps.provider!.requestPaste).mockImplementationOnce(() => {
      throw new Error("webview unavailable");
    });

    const errorCommands = registerAndGetCommands(errorDeps);
    await getCommand(errorCommands, "opencode-cli-sidebar.paste")();

    expect(errorDeps.outputChannel?.error).toHaveBeenCalledWith(
      "[TerminalProvider] Failed to paste: webview unavailable",
    );
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "Failed to paste from clipboard",
    );

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const noProviderDeps = createDependencies({ provider: undefined });
    const noProviderCommands = registerAndGetCommands(noProviderDeps);
    await getCommand(noProviderCommands, "opencode-cli-sidebar.paste")();

    expect(noProviderDeps.outputChannel?.error).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAutoFocusOnSend(true);

    const stringErrorDeps = createDependencies();
    vi.mocked(stringErrorDeps.provider!.requestPaste).mockImplementationOnce(
      () => {
        throw "paste failed";
      },
    );

    const stringErrorCommands = registerAndGetCommands(stringErrorDeps);
    await getCommand(stringErrorCommands, "opencode-cli-sidebar.paste")();

    expect(stringErrorDeps.outputChannel?.error).toHaveBeenCalledWith(
      "[TerminalProvider] Failed to paste: paste failed",
    );
  });

  it("returns the executeCommand promise from opencode-cli-sidebar.focus", () => {
    const deps = createDependencies();
    const commands = registerAndGetCommands(deps);
    const focusCommand = getCommand(commands, "opencode-cli-sidebar.focus");

    vi.mocked(vscode.commands.executeCommand).mockResolvedValueOnce(true);

    const result = focusCommand();

    expect(result).toBeDefined();
    expect(result).toBe(vi.mocked(vscode.commands.executeCommand).mock.results[0]?.value);
    expect(result).toHaveProperty("then");
  });

  describe("checkOpenCodeUpdates command", () => {
    function createUpdateServiceMock(
      checkResult: unknown,
    ): OpenCodeUpdateService {
      return {
        checkForUpdates: vi.fn().mockResolvedValue(checkResult),
      } as unknown as OpenCodeUpdateService;
    }

    it("announces an available update with current and latest versions", async () => {
      const deps = createDependencies({
        opencodeUpdateService: createUpdateServiceMock({
          ok: true,
          state: "available",
          current: "2.0.6",
          latest: "2.0.7",
        }),
      });
      const commands = registerAndGetCommands(deps);

      await getCommand(commands, "opencode-cli-sidebar.checkOpenCodeUpdates")();

      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "New OpenCode version 2.0.7 is available (current 2.0.6)",
      );
    });

    it("announces up-to-date and disabled states as info", async () => {
      const upToDateDeps = createDependencies({
        opencodeUpdateService: createUpdateServiceMock({
          ok: true,
          state: "upToDate",
          current: "2.0.6",
          latest: "2.0.6",
        }),
      });
      await getCommand(
        registerAndGetCommands(upToDateDeps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "Already up to date: 2.0.6",
      );

      vi.clearAllMocks();
      mockAutoFocusOnSend(true);

      const disabledDeps = createDependencies({
        opencodeUpdateService: createUpdateServiceMock({
          ok: true,
          state: "disabled",
        }),
      });
      await getCommand(
        registerAndGetCommands(disabledDeps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "Updates require OpenCode v2",
      );
    });

    it("warns generically when the check fails or throws", async () => {
      const failedDeps = createDependencies({
        opencodeUpdateService: createUpdateServiceMock({
          ok: false,
          state: "idle",
          error: "github releases returned 404",
        }),
      });
      await getCommand(
        registerAndGetCommands(failedDeps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        "Could not check for updates. Check your network connection and try again.",
      );

      vi.clearAllMocks();
      mockAutoFocusOnSend(true);

      const throwingService = {
        checkForUpdates: vi.fn().mockRejectedValue(new Error("boom")),
      } as unknown as OpenCodeUpdateService;
      const throwingDeps = createDependencies({
        opencodeUpdateService: throwingService,
        outputChannel: createOutputChannelMock() as unknown as OutputChannelService,
      });
      await getCommand(
        registerAndGetCommands(throwingDeps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();
      expect(throwingDeps.outputChannel?.error).toHaveBeenCalledWith(
        "[OpenCodeUpdateService] check command failed: boom",
      );
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        "Could not check for updates. Check your network connection and try again.",
      );
    });

    it("shows an info message when an install is already in progress", async () => {
      const deps = createDependencies({
        opencodeUpdateService: createUpdateServiceMock({
          ok: false,
          state: "updating",
          error: "update in progress",
        }),
      });
      await getCommand(
        registerAndGetCommands(deps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();

      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "An OpenCode install is already in progress.",
      );
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it("is a no-op without the update service", async () => {
      const deps = createDependencies({ opencodeUpdateService: undefined });
      await getCommand(
        registerAndGetCommands(deps),
        "opencode-cli-sidebar.checkOpenCodeUpdates",
      )();

      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
  });
});

