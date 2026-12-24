const detectMacPlatform = (): boolean =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent ?? "");

const isLetterOrDigitCode = (code: string): boolean =>
  /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code);

export interface KeyboardHandlerOptions {
  /** Whether the platform is macOS (auto-detected if omitted). */
  isMac?: boolean;
  /**
   * Callback to send input data through the PTY/host path.
   * When provided, Shift+Enter sends `\n` (multiline newline) via this
   * callback instead of through xterm's default key processing.
   * When omitted, Shift+Enter is not intercepted.
   */
  sendInput?: (data: string) => void;
  requestPaste?: () => void;
  hasSelection?: () => boolean;
  copySelection?: () => void;
  /**
   * When true, send workbench primary modifier chords (Ctrl/Cmd + letter/digit)
   * to the sidebar terminal's PTY instead of suppressing them for the IDE.
   * This allows TUI shortcuts (e.g. Ctrl+P in opencode) to work.
   * Shell control keys (Ctrl+C, Ctrl+D, etc.) are always routed to the terminal.
   */
  sendKeybindingsToShell?: boolean;
}

/**
 * Live state read by every keyboard handler. The handler closes over this
 * binding, so `setSendKeybindingsToShell` updates behavior without rebuilding
 * the handler or reattaching it to xterm.
 */
let sendKeybindingsToShell = false;

/**
 * Enable or disable passing workbench primary modifier chords to the
 * terminal at runtime, e.g. after the `terminalConfig` host message.
 */
export function setSendKeybindingsToShell(enabled: boolean): void {
  sendKeybindingsToShell = enabled;
}

export function createKeyboardHandler(options: KeyboardHandlerOptions = {}) {
  const isMac = options.isMac ?? detectMacPlatform();
  // The webview owns a single xterm instance, so the handler created here
  // adopts the configured state as the shared baseline.
  sendKeybindingsToShell = options.sendKeybindingsToShell === true;

  const isWorkbenchPrimaryModifier = (event: KeyboardEvent): boolean =>
    isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;

  const isPasteShortcut = (event: KeyboardEvent): boolean =>
    event.code === "KeyV" && !event.altKey && isWorkbenchPrimaryModifier(event);

  const isCopyShortcut = (event: KeyboardEvent): boolean =>
    event.code === "KeyC" && !event.altKey && isWorkbenchPrimaryModifier(event);

  const isLetterOrDigitChord = (event: KeyboardEvent): boolean =>
    !event.altKey &&
    (event.ctrlKey || event.metaKey) &&
    isLetterOrDigitCode(event.code);

  /** Control chords that shells/TUIs always expect (never suppress for IDE). */
  const ALWAYS_TERMINAL_CONTROL = new Set([
    "KeyC",
    "KeyD",
    "KeyZ",
    "KeyL",
    "KeyU",
    "KeyK",
    "KeyA",
    "KeyE",
    "KeyR",
    "KeyW",
    "KeyV", // allow Ctrl+V fallthrough path too
  ]);

  /** Detect bare Shift+Enter without Ctrl/Meta/Alt modifiers. */
  const isShiftEnter = (event: KeyboardEvent): boolean =>
    event.key === "Enter" &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey;

  const handler = (event: KeyboardEvent): boolean => {
    if (isShiftEnter(event) && event.type === "keydown" && options.sendInput) {
      event.preventDefault();
      event.stopPropagation();
      options.sendInput("\n");
      return false;
    }

    if (!isLetterOrDigitChord(event)) {
      return true;
    }

    // Ctrl+Shift+letter/digit chords always pass through to VS Code so users
    // can trigger IDE commands (e.g. Ctrl+Shift+P command palette) regardless
    // of the sendKeybindingsToShell setting.
    if (event.shiftKey) {
      return false;
    }

    if (isPasteShortcut(event) && event.type === "keydown") {
      event.preventDefault();
      event.stopPropagation();
      options.requestPaste?.();
      return false;
    }

    if (
      isCopyShortcut(event) &&
      event.type === "keydown" &&
      options.hasSelection?.()
    ) {
      event.preventDefault();
      event.stopPropagation();
      options.copySelection?.();
      return false;
    }

    if (isWorkbenchPrimaryModifier(event)) {
      if (
        sendKeybindingsToShell ||
        ALWAYS_TERMINAL_CONTROL.has(event.code)
      ) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    }

    event.preventDefault();
    event.stopPropagation();
    return true;
  };

  return {
    handler,
  };
}
