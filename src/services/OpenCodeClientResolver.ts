import { execFile } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import type { OpenCodeClientKind } from "../types";

const SECTION = "opencode-cli-sidebar";
const PROBE_TIMEOUT_MS = 5_000;
const POSITIVE_CACHE_TTL_MS = 5 * 60_000;

export interface ResolvedOpenCodeClient {
  kind: OpenCodeClientKind;
  binary: string;
}

export interface OpenCodeClientProbe {
  detected: boolean;
  version?: string;
  /** Last probe failure, for diagnostics only. */
  error?: string;
}

type ShellFlavor = "cmd" | "powershell" | "posix";

interface ShellTarget {
  shell: string;
  flavor: ShellFlavor;
}

const positiveCache = new Map<string, { value: OpenCodeClientProbe; at: number }>();

/** Reads the configured client. Never probes; safe during activation. */
export function resolveOpenCodeClient(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration(
    SECTION,
  ),
): ResolvedOpenCodeClient {
  const kind: OpenCodeClientKind =
    config.get<string>("opencode.client", "typescript") === "rust"
      ? "rust"
      : "typescript";
  const binary =
    kind === "rust"
      ? config.get<string>("opencode.nativeCommandPath", "opencode-native")
      : config.get<string>("opencode.commandPath", "opencode");
  return { kind, binary: binary.trim() || (kind === "rust" ? "opencode-native" : "opencode") };
}

export function getConfiguredClientKind(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration(
    SECTION,
  ),
): OpenCodeClientKind {
  return resolveOpenCodeClient(config).kind;
}

/**
 * Probes both configured clients inside the same shell the terminal uses.
 * Results are advisory: callers must not use `detected` to block selection,
 * saving or launch attempts.
 */
export async function probeOpenCodeClientsInShell(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration(
    SECTION,
  ),
): Promise<Record<OpenCodeClientKind, OpenCodeClientProbe>> {
  const target = resolveShellTarget(config);
  const [typescript, rust] = await Promise.all([
    probeBinary(
      target,
      config.get<string>("opencode.commandPath", "opencode"),
    ),
    probeBinary(
      target,
      config.get<string>("opencode.nativeCommandPath", "opencode-native"),
    ),
  ]);
  return { typescript, rust };
}

export function __resetOpenCodeClientProbeCacheForTests(): void {
  positiveCache.clear();
}

function resolveShellTarget(
  config: vscode.WorkspaceConfiguration,
): ShellTarget {
  const override = config.get<string>("shellPath")?.trim();
  const shell =
    override ||
    vscode.env.shell ||
    (process.platform === "win32"
      ? process.env.COMSPEC || "cmd.exe"
      : process.env.SHELL || "/bin/bash");

  const name = path.win32.basename(shell).toLowerCase();
  const winLike =
    process.platform === "win32" || shell.includes("\\") || shell.includes(":\\");

  if (winLike) {
    if (name.includes("powershell") || name.includes("pwsh")) {
      return { shell, flavor: "powershell" };
    }
    return { shell, flavor: "cmd" };
  }
  return { shell, flavor: "posix" };
}

async function probeBinary(
  target: ShellTarget,
  rawBinary: string,
): Promise<OpenCodeClientProbe> {
  const binary = rawBinary.trim();
  if (!binary) {
    return { detected: false };
  }

  const cacheKey = `${target.shell}\u0000${target.flavor}\u0000${binary}`;
  const cached = positiveCache.get(cacheKey);
  if (cached && Date.now() - cached.at < POSITIVE_CACHE_TTL_MS) {
    return cached.value;
  }

  const attempts = buildProbeCommands(target, binary);
  let output: string | undefined;
  let error: string | undefined;
  for (const attempt of attempts) {
    const result = await execProbe(attempt.file, attempt.args);
    output = result.output;
    error = result.error;
    if (output !== undefined) {
      break;
    }
  }
  if (output === undefined) {
    return { detected: false, error };
  }

  const version = parseVersion(output);
  const value: OpenCodeClientProbe = { detected: true, version };
  positiveCache.set(cacheKey, { value, at: Date.now() });
  return value;
}

function buildProbeCommands(
  target: ShellTarget,
  binary: string,
): Array<{ file: string; args: string[] }> {
  if (target.flavor === "cmd") {
    const command = `${quoteCmd(binary)} --version`;
    return [
      { file: target.shell, args: ["/d", "/s", "/c", command] },
      { file: binary, args: ["--version"] },
    ];
  }
  if (target.flavor === "powershell") {
    const command = `& ${quotePowerShell(binary)} --version`;
    // NoProfile first: a throwing or slow profile must not hide a binary
    // that is already on the registry PATH. Profiles that add PATH entries
    // are covered by the second attempt.
    return [
      { file: target.shell, args: ["-NoProfile", "-Command", command] },
      { file: target.shell, args: ["-Command", command] },
      { file: binary, args: ["--version"] },
    ];
  }
  const command = `${quotePosix(binary)} --version`;
  // Login profile first; interactive profile as a fallback for shells whose
  // PATH additions live in .bashrc/.zshrc rather than the login files.
  return [
    { file: target.shell, args: ["-lc", command] },
    { file: target.shell, args: ["-ic", command] },
    // Host PATH fallback: the binary may still be executable directly even
    // when the configured shell profile fails or is unavailable.
    { file: binary, args: ["--version"] },
  ];
}

function execProbe(
  file: string,
  args: string[],
): Promise<{ output?: string; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ error: error.message });
          return;
        }
        const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
        resolve({ output: output || undefined });
      },
    );
  });
}

function parseVersion(output: string): string | undefined {
  const match = output.match(
    /(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/,
  );
  return match?.[1];
}

function quoteCmd(value: string): string {
  return /[\s&()^%|<>"!=;,]/.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}