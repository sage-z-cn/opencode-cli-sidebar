import * as vscode from "vscode";
import { l10n } from "../../i18n";
import type { TerminalProvider } from "../../providers/TerminalProvider";
import {
  toAbsoluteReference,
  type ReferencePathStyle,
} from "../../providers/relativeReference";
import {
  isAttachmentOversize,
  MAX_ATTACHMENT_BYTES,
} from "../../services/ideContext/mentionLimits";
import type { EditorMentionPayload } from "../../services/ideContext/protocol";
import type { ContextSharingService } from "../../services/ContextSharingService";
import type { OpenCodeUpdateService } from "../../services/OpenCodeUpdateService";
import type { OutputChannelService } from "../../services/OutputChannelService";
import type { TerminalManager } from "../../terminals/TerminalManager";

/**
 * Argument shape VS Code passes to commands contributed to
 * `editor/title/context` (the editor tab right-click menu). Only `groupId`
 * is guaranteed; the rest is best-effort. VS Code's internal editor group
 * IDs are not exposed via the extension API, so we fall back to the active
 * text editor's document when we cannot resolve the exact tab.
 */
interface EditorCommandsContext {
  readonly groupId?: unknown;
  readonly editorIndex?: unknown;
}

function isEditorCommandsContext(value: unknown): value is EditorCommandsContext {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as EditorCommandsContext).groupId === "number"
  );
}

/**
 * Accepts a real `vscode.Uri` or a plain, deserialized object shaped like one.
 *
 * Menu-invoked commands receive live `vscode.Uri` instances, but commands can
 * also be invoked with structured-clone objects (tree-view menus, remoted or
 * serialized `executeCommand` calls) where `instanceof vscode.Uri` fails even
 * though the value carries `scheme`/`path`. Duck-typing + `Uri.from` revives
 * those; anything else returns undefined.
 */
function asUri(value: unknown): vscode.Uri | undefined {
  if (value instanceof vscode.Uri) {
    return value;
  }
  if (
    !!value &&
    typeof value === "object" &&
    typeof (value as vscode.Uri).scheme === "string" &&
    typeof (value as vscode.Uri).path === "string"
  ) {
    return vscode.Uri.from(value as vscode.Uri);
  }
  return undefined;
}

/**
 * Resolves file URIs from the heterogeneous argument shapes VS Code passes
 * to `opencode-cli-sidebar.sendToOpencode` and
 * `opencode-cli-sidebar.sendAbsoluteToOpencode` across their menu
 * locations:
 *
 * - `explorer/context`: `("ignored", [uri1, uri2])` — selected resources.
 * - Command palette / API: `(uri)` — a single URI passed directly.
 * - `editor/title/context`: `({ groupId, editorIndex })` — tab context. The
 *   internal groupId cannot be mapped to a `vscode.window.tabGroups` entry,
 *   so we resolve the active text editor's document as the best available
 *   target.
 *
 * The `editor/context` menu does not use this command (it invokes
 * `sendAtMention`, which carries selection line numbers); keybinding and
 * palette invocations carry no recognisable args at all, so this returns an
 * empty array and the caller falls back to
 * {@link resolveUrisWithoutArgs} asynchronously.
 *
 * Returns an empty array when no URI can be derived, which lets the caller
 * short-circuit cleanly.
 */
function extractUrisFromSendArgs(args: unknown[]): vscode.Uri[] {
  if (args.length > 0 && Array.isArray(args[args.length - 1])) {
    const last = args[args.length - 1] as unknown[];
    if (last.length > 0) {
      const uris = last.map(asUri);
      if (uris.every((uri): uri is vscode.Uri => uri !== undefined)) {
        return uris;
      }
    }
  }

  const directUri = asUri(args[0]);
  if (directUri) {
    return [directUri];
  }

  if (args.length > 0 && isEditorCommandsContext(args[0])) {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    return activeUri ? [activeUri] : [];
  }

  return [];
}

/**
 * Sentinel written before the selection probe: `copyFilePath` leaves the
 * clipboard untouched when it has no selection to copy, so an unchanged
 * sentinel means "nothing focused" instead of "copied this literal text".
 */
const SELECTION_PROBE_SENTINEL = "__opencode-cli-sidebar.selection-probe__";

/**
 * Absolute filesystem paths only (POSIX root, Windows drive, UNC). VS Code
 * writes real paths for `file:` resources but full URI strings for other
 * schemes, which must not be revived as file paths.
 */
const ABSOLUTE_FS_PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/**
 * Reads the focused Explorer / Open Editors selection through the built-in
 * `copyFilePath` command — the only public way to obtain it from a
 * keybinding that passes no arguments. When no list is focused the command
 * copies the active editor's path instead, which is an equally sensible
 * send target; when neither exists it copies nothing.
 *
 * The previous clipboard text is saved and restored (best-effort: a
 * clipboard holding non-text content cannot be restored, and a failed
 * previous read skips the restore rather than clearing the clipboard).
 */
async function probeFocusedSelectionUris(
  outputChannel: OutputChannelService | undefined,
): Promise<vscode.Uri[]> {
  let previousText: string | undefined;
  let restoreClipboard = false;
  try {
    previousText = await vscode.env.clipboard.readText();
    restoreClipboard = typeof previousText === "string";
  } catch {
    // Keep whatever the clipboard holds rather than clearing it on restore.
  }

  try {
    await vscode.env.clipboard.writeText(SELECTION_PROBE_SENTINEL);
    await vscode.commands.executeCommand("copyFilePath");
    const copied = await vscode.env.clipboard.readText();

    const uris =
      typeof copied === "string" && copied !== SELECTION_PROBE_SENTINEL
        ? copied
            .split(/\r\n|\r|\n/)
            .map((line) => line.trim())
            .filter((line) => ABSOLUTE_FS_PATH_PATTERN.test(line))
            .map((line) => vscode.Uri.file(line))
        : [];

    outputChannel?.info(
      `[DIAG:sendToOpencode] selection probe fileCount=${uris.length}`,
    );
    return uris;
  } finally {
    if (restoreClipboard) {
      try {
        await vscode.env.clipboard.writeText(previousText ?? "");
      } catch {
        // Best-effort restore only.
      }
    }
  }
}

/**
 * Target resolution for keybinding / palette invocations that carry no URI
 * arguments: the focused Explorer selection when one is readable, otherwise
 * the active editor's document.
 */
async function resolveUrisWithoutArgs(
  deps: TerminalCommandDependencies,
): Promise<vscode.Uri[]> {
  const selection = await probeFocusedSelectionUris(deps.outputChannel);
  if (selection.length > 0) {
    return selection;
  }

  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    deps.outputChannel?.info(
      "[DIAG:sendToOpencode] selection empty; using active editor file",
    );
    return [activeUri];
  }

  deps.outputChannel?.warn(
    "[DIAG:sendToOpencode] skipped — no uri args, no focused selection, no active editor",
  );
  return [];
}

export interface TerminalCommandDependencies {
  provider: TerminalProvider | undefined;
  terminalManager: TerminalManager | undefined;
  contextSharingService: ContextSharingService | undefined;
  outputChannel: OutputChannelService | undefined;
  opencodeUpdateService: OpenCodeUpdateService | undefined;
  getActiveTerminalId: () => string;
  sendTerminalCwd: () => void;
  sendPrompt: (prompt: string) => Promise<void>;
  /**
   * Pushes `at_mentioned` payloads to connected OpenCode TUIs over the
   * editor-context WebSocket so the files land in the TUI composer as real
   * attachments instead of typed `@path` text. Delivers all payloads or
   * none; `false` means the channel is unavailable (server not running, no
   * connected TUI, or another extension owns the channel) and callers must
   * fall back to the terminal text path.
   */
  sendFileMentions?: (payloads: EditorMentionPayload[]) => boolean;
  /** Aborts the wait for the local magpie service; true when one was running. */
  skipMagpieWait?: () => boolean;
}

function focusSidebarIfConfigured(
  provider: TerminalProvider | undefined,
): void {
  const config = vscode.workspace.getConfiguration("opencode-cli-sidebar");
  if (config.get<boolean>("autoFocusOnSend", true)) {
    vscode.commands.executeCommand("opencode-cli-sidebar.focus");
    setTimeout(() => {
      provider?.focus();
    }, 100);
  }
}

type FileSendMode = "attachment" | "path";

/**
 * Reads `opencode-cli-sidebar.fileSendMode`.
 *
 * `path` keeps every reference off the attachment channel. `attachment` is the
 * default and still degrades to path text on its own when the channel is
 * unavailable or a file exceeds OpenCode's attachment size ceiling. Unknown
 * values fall back to `attachment`.
 */
function getFileSendMode(): FileSendMode {
  const configured = vscode.workspace
    .getConfiguration("opencode-cli-sidebar")
    .get<string>("fileSendMode", "attachment");
  return configured === "path" ? "path" : "attachment";
}

type FileSendScheduler = (
  deps: TerminalCommandDependencies,
  uris: vscode.Uri[],
) => void;

/**
 * Creates a scheduler that batches file-reference sends: URIs from a
 * multi-select invocation are accumulated and deduplicated by fsPath, then
 * flushed through `flush` after a 100ms debounce. Each scheduler keeps its
 * own accumulator so commands with different flush behaviour never mix
 * batches.
 */
function createFileSendScheduler(
  flush: (deps: TerminalCommandDependencies, uris: vscode.Uri[]) => void,
): FileSendScheduler {
  let accumulator: vscode.Uri[] = [];
  let timeout: NodeJS.Timeout | undefined;

  return (deps, uris) => {
    accumulator.push(...uris);

    if (timeout) {
      clearTimeout(timeout);
    }

    timeout = setTimeout(() => {
      if (accumulator.length === 0) {
        return;
      }

      flush(deps, accumulator);
      accumulator = [];
    }, 100);
  };
}

/**
 * Whole-file / directory mention payload.
 *
 * `(0, 0)` is a "no line range" sentinel: the TUI renders a cosmetic `#0`
 * suffix, and the server's `positiveInt` validation drops `?start=0` from
 * the attachment URI, so the attachment is always the complete file (or,
 * for directories, the server-generated sorted listing).
 */
function wholeFileMention(uri: vscode.Uri): EditorMentionPayload {
  return { filePath: toAbsoluteReference(uri), lineStart: 0, lineEnd: 0 };
}

/**
 * Splits URIs by whether OpenCode can accept them as attachments.
 *
 * The mention channel hands the TUI a file URI that the OpenCode server reads
 * and rejects when it exceeds `MAX_ATTACHMENT_BYTES`; oversized files must
 * therefore stay on the typed `@path` text path. Directories and non-local
 * URIs are never classified as oversize.
 */
function partitionByAttachmentLimit(uris: vscode.Uri[]): {
  mentionable: vscode.Uri[];
  oversize: vscode.Uri[];
} {
  const mentionable: vscode.Uri[] = [];
  const oversize: vscode.Uri[] = [];

  for (const uri of uris) {
    if (uri.scheme === "file" && isAttachmentOversize(uri.fsPath)) {
      oversize.push(uri);
    } else {
      mentionable.push(uri);
    }
  }

  return { mentionable, oversize };
}

interface SendUrisOptions {
  /** Skips the attachment channel and always sends typed `@path` text. */
  textOnly?: boolean;
  /** Path style used for typed `@path` references. Defaults to relative. */
  pathStyle?: ReferencePathStyle;
  /** DIAG log prefix, so each send command stays identifiable in output. */
  logTag?: string;
}

/**
 * Delivers file references to the OpenCode TUI composer as `at_mentioned`
 * attachments, falling back to typed `@path` text over the terminal
 * whenever the mention channel is unavailable or a file exceeds OpenCode's
 * attachment size ceiling. Files and directories ride the same channel;
 * whole-file and directory payloads carry the `(0, 0)` no-range sentinel.
 *
 * `options.textOnly` bypasses the attachment channel entirely, which the
 * absolute-path command uses.
 */
function sendUrisToOpencode(
  deps: TerminalCommandDependencies,
  uris: vscode.Uri[],
  options: SendUrisOptions = {},
): void {
  const provider = deps.provider;
  if (!provider) {
    return;
  }

  const {
    textOnly = false,
    pathStyle = "relative",
    logTag = "sendToOpencode",
  } = options;
  const formatReference = (uri: vscode.Uri): string =>
    provider.formatUriReference(uri, pathStyle);

  const uniqueUris = [
    ...new Map(uris.map((u: vscode.Uri) => [u.fsPath, u])).values(),
  ];

  const textRefs: string[] = [];
  if (textOnly || getFileSendMode() === "path") {
    deps.outputChannel?.info(
      `[DIAG:${logTag}] path text fileCount=${uniqueUris.length} pathStyle=${pathStyle}`,
    );
    textRefs.push(...uniqueUris.map(formatReference));
  } else {
    const { mentionable, oversize } = partitionByAttachmentLimit(uniqueUris);
    let mentionsDelivered = false;
    if (mentionable.length > 0 && deps.sendFileMentions) {
      const payloads = mentionable.map((u) => wholeFileMention(u));
      mentionsDelivered = deps.sendFileMentions(payloads);
      if (mentionsDelivered) {
        deps.outputChannel?.info(
          `[DIAG:${logTag}] mention fileCount=${payloads.length} ranges="${payloads
            .map((p) => `${p.filePath}#${p.lineStart}-${p.lineEnd}`)
            .join(" ")}"`,
        );
      } else {
        deps.outputChannel?.info(
          `[DIAG:${logTag}] mention channel unavailable, falling back to terminal text`,
        );
      }
    }

    if (!mentionsDelivered) {
      textRefs.push(...mentionable.map(formatReference));
    }

    if (oversize.length > 0) {
      const oversizeRefs = oversize.map(formatReference);
      deps.outputChannel?.info(
        `[DIAG:${logTag}] attachment limit exceeded, falling back to terminal text fileCount=${oversize.length} limitBytes=${MAX_ATTACHMENT_BYTES} refs="${oversizeRefs.join(" ")}"`,
      );
      textRefs.push(...oversizeRefs);
    }
  }

  if (textRefs.length > 0) {
    const allRefs = textRefs.join(" ");
    const terminalId = deps.getActiveTerminalId();
    deps.outputChannel?.info(
      `[DIAG:${logTag}] terminalId="${terminalId}" fileCount=${textRefs.length} refs="${allRefs}"`,
    );
    void deps.sendPrompt(allRefs + " ");
  }

  focusSidebarIfConfigured(provider);
}

const scheduleRelativeReferenceSend = createFileSendScheduler(
  sendUrisToOpencode,
);

/**
 * Absolute-path companion to `scheduleRelativeReferenceSend`. Always sends
 * typed text so the reference does not depend on OpenCode's working
 * directory, and keeps its own accumulator so it never merges with a
 * relative batch.
 */
const scheduleAbsoluteReferenceSend = createFileSendScheduler((deps, uris) =>
  sendUrisToOpencode(deps, uris, {
    textOnly: true,
    pathStyle: "absolute",
    logTag: "sendAbsoluteToOpencode",
  }),
);

/**
 * Command IDs of the pre-rebrand `ai-sidebar-terminal` extension, mapped to
 * their current equivalents. VS Code persists customized user keybindings by
 * literal command ID, so entries pointing at the old IDs survive uninstalling
 * the old extension and then surface as "command 'ai-sidebar-terminal.x' not
 * found" while shadowing the new default keybindings. Registering the legacy
 * IDs as aliases keeps those stale keybindings functional; because the IDs
 * are not declared in `contributes.commands`, they never appear in the
 * Command Palette.
 */
const LEGACY_COMMAND_ALIASES: Readonly<Record<string, string>> = {
  "ai-sidebar-terminal.start": "opencode-cli-sidebar.start",
  "ai-sidebar-terminal.focus": "opencode-cli-sidebar.focus",
  "ai-sidebar-terminal.sendToTerminal": "opencode-cli-sidebar.sendToTerminal",
  "ai-sidebar-terminal.sendAtMention": "opencode-cli-sidebar.sendAtMention",
  "ai-sidebar-terminal.sendAllOpenFiles":
    "opencode-cli-sidebar.sendAllOpenFiles",
  "ai-sidebar-terminal.sendToAiTerminal": "opencode-cli-sidebar.sendToOpencode",
  "ai-sidebar-terminal.paste": "opencode-cli-sidebar.paste",
  "ai-sidebar-terminal.checkOpenCodeUpdates":
    "opencode-cli-sidebar.checkOpenCodeUpdates",
};

export function registerTerminalCommands(
  deps: TerminalCommandDependencies,
): vscode.Disposable[] {
  const startCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.start",
    () => {
      deps.provider?.startOpenCode();
    },
  );

  const sendToTerminalCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.sendToTerminal",
    () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        return;
      }

      const selectedText = editor.document.getText(editor.selection);
      const terminalId = deps.getActiveTerminalId();
      deps.outputChannel?.info(
        `[DIAG:sendToTerminal] terminalId="${terminalId}" textLength=${selectedText.length}`,
      );
      void deps.sendPrompt(selectedText + "\n");
      focusSidebarIfConfigured(deps.provider);
    },
  );

  const sendAtMentionCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.sendAtMention",
    () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        deps.outputChannel?.warn("[DIAG:sendAtMention] skipped — editor missing");
        deps.sendTerminalCwd();
        return;
      }

      // Selection ranges ride the mention channel as exact line ranges.
      // A single-line selection collapses to an open range (line N through
      // EOF) in the TUI — the protocol's native behavior.
      const selection = editor.selection;
      const payload = selection.isEmpty
        ? wholeFileMention(editor.document.uri)
        : {
            filePath: toAbsoluteReference(editor.document.uri),
            lineStart: selection.start.line + 1,
            lineEnd: selection.end.line + 1,
          };

      // The server reads the whole file before applying the line range, so an
      // oversized file must fall back even when only a few lines are selected.
      const attachmentMode = getFileSendMode() === "attachment";
      const oversize =
        attachmentMode &&
        editor.document.uri.scheme === "file" &&
        isAttachmentOversize(editor.document.uri.fsPath);

      if (attachmentMode && !oversize && deps.sendFileMentions?.([payload])) {
        deps.outputChannel?.info(
          `[DIAG:sendAtMention] mention file="${payload.filePath}#${payload.lineStart}-${payload.lineEnd}"`,
        );
        focusSidebarIfConfigured(deps.provider);
        return;
      }

      if (oversize) {
        deps.outputChannel?.info(
          `[DIAG:sendAtMention] attachment limit exceeded, falling back to terminal text limitBytes=${MAX_ATTACHMENT_BYTES}`,
        );
      }

      const fileRef = deps.provider?.formatEditorReference(editor);
      if (!fileRef) {
        deps.outputChannel?.warn(
          `[DIAG:sendAtMention] skipped — provider=${!!deps.provider}`,
        );
        deps.sendTerminalCwd();
        return;
      }

      const terminalId = deps.getActiveTerminalId();
      deps.outputChannel?.info(
        `[DIAG:sendAtMention] terminalId="${terminalId}" fileRef="${fileRef}"`,
      );
      void deps.sendPrompt(fileRef + " ");
      focusSidebarIfConfigured(deps.provider);
    },
  );

  const sendAllOpenFilesCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.sendAllOpenFiles",
    () => {
      const provider = deps.provider;
      if (!provider) {
        return;
      }

      const openUris: vscode.Uri[] = [];
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          if (
            tab.input instanceof vscode.TabInputText &&
            !tab.input.uri.scheme.startsWith("untitled")
          ) {
            openUris.push(tab.input.uri);
          }
        }
      }
      if (openUris.length === 0) {
        return;
      }

      const attachmentMode = getFileSendMode() === "attachment";
      const { mentionable, oversize } = attachmentMode
        ? partitionByAttachmentLimit(openUris)
        : { mentionable: [] as vscode.Uri[], oversize: [] as vscode.Uri[] };
      const mentionsDelivered =
        mentionable.length > 0 &&
        (deps.sendFileMentions?.(
          mentionable.map((uri) => wholeFileMention(uri)),
        ) ??
          false);

      if (mentionsDelivered) {
        deps.outputChannel?.info(
          `[DIAG:sendAllOpenFiles] mention fileCount=${mentionable.length}`,
        );
        if (oversize.length === 0) {
          focusSidebarIfConfigured(provider);
          return;
        }
        deps.outputChannel?.info(
          `[DIAG:sendAllOpenFiles] attachment limit exceeded, falling back to terminal text fileCount=${oversize.length} limitBytes=${MAX_ATTACHMENT_BYTES}`,
        );
      }

      const textUris = mentionsDelivered ? oversize : openUris;
      const openFiles = textUris
        .map((uri) => provider.formatUriReference(uri))
        .join(" ");
      const terminalId = deps.getActiveTerminalId();
      deps.outputChannel?.info(
        `[DIAG:sendAllOpenFiles] terminalId="${terminalId}" fileCount=${textUris.length} refs="${openFiles}"`,
      );
      void deps.sendPrompt(openFiles + " ");
      focusSidebarIfConfigured(provider);
    },
  );

  const sendToOpencodeCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.sendToOpencode",
    (...args: unknown[]) => {
      if (!deps.contextSharingService) {
        return;
      }

      const uris = extractUrisFromSendArgs(args);
      if (uris.length > 0) {
        scheduleRelativeReferenceSend(deps, uris);
        return;
      }

      // Keybinding / palette invocations carry no arguments, so the target
      // is resolved asynchronously (clipboard probe + active editor).
      return resolveUrisWithoutArgs(deps).then((resolved) => {
        if (resolved.length > 0) {
          scheduleRelativeReferenceSend(deps, resolved);
        }
      });
    },
  );

  // Explorer companion to `sendToOpencode` that always sends absolute-path
  // text references, so the result does not depend on OpenCode's working
  // directory. Shares argument extraction and the 100ms multi-select batch.
  const sendAbsoluteToOpencodeCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.sendAbsoluteToOpencode",
    (...args: unknown[]) => {
      if (!deps.contextSharingService) {
        return;
      }

      const uris = extractUrisFromSendArgs(args);
      if (uris.length > 0) {
        scheduleAbsoluteReferenceSend(deps, uris);
        return;
      }

      // Keybinding / palette invocations carry no arguments, so the target
      // is resolved asynchronously (clipboard probe + active editor).
      return resolveUrisWithoutArgs(deps).then((resolved) => {
        if (resolved.length > 0) {
          scheduleAbsoluteReferenceSend(deps, resolved);
        }
      });
    },
  );

  const pasteCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.paste",
    async () => {
      try {
        if (deps.provider) {
          deps.provider.requestPaste();
        }
      } catch (error) {
        deps.outputChannel?.error(
          `[TerminalProvider] Failed to paste: ${error instanceof Error ? error.message : String(error)}`,
        );
        vscode.window.showErrorMessage(l10n.t("Failed to paste from clipboard"));
      }
    },
  );

  const focusCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.focus",
    () => {
      const promise = vscode.commands.executeCommand(
        "workbench.view.extension.opencode-cli-sidebarContainer",
      );
      setTimeout(() => {
        deps.provider?.focus();
      }, 100);
      return promise;
    },
  );

  const focusEditorCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.focusEditor",
    () => {
      return vscode.commands.executeCommand(
        "workbench.action.focusActiveEditorGroup",
      );
    },
  );

  /** Tracks which side last received focus so the toggle can flip it. */
  let toggleFocusTerminal = false;

  const toggleFocusCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.toggleFocus",
    () => {
      if (toggleFocusTerminal) {
        toggleFocusTerminal = false;
        return vscode.commands.executeCommand(
          "workbench.action.focusActiveEditorGroup",
        );
      }
      toggleFocusTerminal = true;
      const promise = vscode.commands.executeCommand(
        "workbench.view.extension.opencode-cli-sidebarContainer",
      );
      setTimeout(() => {
        deps.provider?.focus();
      }, 100);
      return promise;
    },
  );

  const checkOpenCodeUpdatesCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.checkOpenCodeUpdates",
    async () => {
      const updateService = deps.opencodeUpdateService;
      if (!updateService) {
        return;
      }
      try {
        const result = await updateService.checkForUpdates({ manual: true });
        if (!result.ok) {
          if (result.error?.includes("in progress")) {
            vscode.window.showInformationMessage(
              l10n.t('An OpenCode install is already in progress.'),
            );
          } else {
            vscode.window.showWarningMessage(
              l10n.t('Could not check for updates. Check your network connection and try again.'),
            );
          }
          return;
        }
        if (result.state === "available") {
          vscode.window.showInformationMessage(
            l10n.t('New OpenCode version {latest} is available (current {current})', {
              latest: result.latest ?? "",
              current: result.current ?? "",
            }),
          );
          return;
        }
        if (result.state === "upToDate") {
          vscode.window.showInformationMessage(
            l10n.t('Already up to date: {0}', result.latest ?? ""),
          );
          return;
        }
        if (result.state === "disabled") {
          vscode.window.showInformationMessage(
            l10n.t('Updates require OpenCode v2'),
          );
        }
      } catch (error) {
        deps.outputChannel?.error(
          `[OpenCodeUpdateService] check command failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        vscode.window.showWarningMessage(
          l10n.t('Could not check for updates. Check your network connection and try again.'),
        );
      }
    },
  );

  const skipMagpieWaitCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.skipMagpieWait",
    () => deps.skipMagpieWait?.() ?? false,
  );

  const openOpenCodeCliSettingsCommand = vscode.commands.registerCommand(
    "opencode-cli-sidebar.openOpenCodeCliSettings",
    () => deps.provider?.openOpenCodeCliSettings(),
  );

  const legacyAliasCommands = Object.entries(LEGACY_COMMAND_ALIASES).map(
    ([legacyId, currentId]) =>
      vscode.commands.registerCommand(legacyId, (...args: unknown[]) =>
        vscode.commands.executeCommand(currentId, ...args),
      ),
  );

  return [
    startCommand,
    sendToTerminalCommand,
    sendAtMentionCommand,
    sendAllOpenFilesCommand,
    sendToOpencodeCommand,
    sendAbsoluteToOpencodeCommand,
    pasteCommand,
    focusCommand,
    focusEditorCommand,
    toggleFocusCommand,
    checkOpenCodeUpdatesCommand,
    skipMagpieWaitCommand,
    openOpenCodeCliSettingsCommand,
    ...legacyAliasCommands,
  ];
}

