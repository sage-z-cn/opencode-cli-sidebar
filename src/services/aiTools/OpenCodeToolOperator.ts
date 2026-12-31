import * as vscode from "vscode";
import { buildOpenCodeHttpPortArg } from "../OpenCodeCliCompat";

/** File reference payload rendered into prompt text. */
export interface OpenCodeFileReference {
  path: string;
  selectionStart?: number;
  selectionEnd?: number;
}

/** Text styles for file references written into the OpenCode prompt. */
export const FILE_REFERENCE_TEXT_FORMATS = [
  "mention",
  "code",
  "compact",
  "xml",
] as const;

export type FileReferenceTextFormat =
  (typeof FILE_REFERENCE_TEXT_FORMATS)[number];

export const DEFAULT_FILE_REFERENCE_TEXT_FORMAT: FileReferenceTextFormat =
  "mention";

/** Unknown or malformed setting values fall back to the default preset. */
export function resolveFileReferenceTextFormat(
  value: unknown,
): FileReferenceTextFormat {
  return typeof value === "string" &&
    (FILE_REFERENCE_TEXT_FORMATS as readonly string[]).includes(value)
    ? (value as FileReferenceTextFormat)
    : DEFAULT_FILE_REFERENCE_TEXT_FORMAT;
}

/** Reads `opencode-cli-sidebar.fileReferenceTextFormat`. */
export function getFileReferenceTextFormat(): FileReferenceTextFormat {
  const configured = vscode.workspace
    .getConfiguration("opencode-cli-sidebar")
    .get<string>(
      "fileReferenceTextFormat",
      DEFAULT_FILE_REFERENCE_TEXT_FORMAT,
    );
  return resolveFileReferenceTextFormat(configured);
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Wraps text in a Markdown code span, widening the fence if it contains backticks. */
function markdownCodeSpan(text: string): string {
  const longestRun = (text.match(/`+/g) ?? []).reduce(
    (longest, run) => Math.max(longest, run.length),
    0,
  );
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Launch command shape resolved from the `opencode.commandPath` and
 * `opencode.args` settings.
 */
export interface OpenCodeLaunchCommand {
  commandPath: string;
  args: string[];
  /** Appends OpenCode's continue-last-session flag (`-c`) after `args`. */
  continueLastSession?: boolean;
}

/**
 * OpenCode-specific behavior for the sidebar terminal session: launch
 * command assembly, HTTP API port argument, and file-reference /
 * dropped-file / pasted-image formatting.
 *
 * Stateless; process lifecycle is owned by `SessionRuntime` +
 * `TerminalManager`.
 */
export class OpenCodeToolOperator {
  /**
   * Builds the shell command from the configured command path and args:
   * `commandPath + args + ("-c" when continueLastSession)`. An empty or
   * whitespace-only command path yields an empty string so callers can
   * reject the launch; the joined result is trimmed overall.
   */
  public getLaunchCommand(launch: OpenCodeLaunchCommand): string {
    const commandPath = launch.commandPath.trim();
    if (!commandPath) {
      return "";
    }
    const parts = [commandPath, ...launch.args];
    if (launch.continueLastSession) {
      parts.push("-c");
    }
    return parts.join(" ").trim();
  }

  public supportsHttpApi(): boolean {
    return true;
  }

  public supportsAutoContext(): boolean {
    return true;
  }

  /**
   * Emits `--port=N` for OpenCode v1 so the TUI binds its HTTP API server.
   *
   * OpenCode v1 reads the port exclusively from `--port` (default 0 = no HTTP
   * server). OpenCode v2 rejects `--port` on the TUI and instead attaches to
   * the background service (`opencode service`), so v2 returns `undefined`.
   */
  public buildPortArg(
    port: number,
    options?: { cliMajorVersion?: number },
  ): string | undefined {
    return buildOpenCodeHttpPortArg(options?.cliMajorVersion, port);
  }

  /**
   * Formats a file reference using the chosen text preset:
   *
   * - `mention`: `@path` / `@path#20-45` (default, OpenCode TUI syntax)
   * - `code`: `` `path` `` / `` `path` (lines 20-45) ``
   * - `compact`: `[path]` / `[path:20-45]`
   * - `xml`: `<file_ref path="path" lines="20-45" loaded="false" />`
   *
   * Directory paths are passed through unchanged, so a caller-supplied
   * trailing `/` (e.g. `` `src/` ``) is preserved.
   */
  public formatFileReference(
    reference: OpenCodeFileReference,
    format: FileReferenceTextFormat = DEFAULT_FILE_REFERENCE_TEXT_FORMAT,
  ): string {
    const start = reference.selectionStart;
    const end = reference.selectionEnd;
    const hasRange = start !== undefined && end !== undefined && end !== start;
    const range = start === undefined ? undefined : hasRange ? `${start}-${end}` : `${start}`;
    const prose =
      start === undefined
        ? undefined
        : hasRange
          ? `lines ${start}-${end}`
          : `line ${start}`;

    switch (format) {
      case "mention": {
        return range === undefined
          ? `@${reference.path}`
          : `@${reference.path}#${range}`;
      }
      case "compact": {
        return `[${range === undefined ? reference.path : `${reference.path}:${range}`}]`;
      }
      case "xml": {
        const attributes = [`path="${escapeXmlAttribute(reference.path)}"`];
        if (range !== undefined) {
          attributes.push(`lines="${range}"`);
        }
        attributes.push(`loaded="false"`);
        return `<file_ref ${attributes.join(" ")} />`;
      }
      case "code":
      default: {
        const quoted = markdownCodeSpan(reference.path);
        return prose === undefined ? quoted : `${quoted} (${prose})`;
      }
    }
  }

  public formatDroppedFiles(
    paths: string[],
    options: { useAtSyntax: boolean; format?: FileReferenceTextFormat },
  ): string {
    if (options.useAtSyntax) {
      const format = options.format ?? DEFAULT_FILE_REFERENCE_TEXT_FORMAT;
      return paths
        .map((file) => this.formatFileReference({ path: file }, format))
        .join(" ");
    }

    return paths.join(" ");
  }

  public formatPastedImage(tempPath: string): string | undefined {
    return tempPath;
  }
}
