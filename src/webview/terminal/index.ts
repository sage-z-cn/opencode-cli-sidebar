import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { readTerminalConfig } from "./config";
import { createKeyboardHandler } from "./keyboard";
import { copySelectionToClipboard } from "../clipboard";
import {
  setupResizeHandling,
  setupVisibilityHandling,
  performInitialFit,
} from "./resize";
import { createLinkProvider } from "../links";
import { handleDrop } from "../dragdrop";
import { postMessage } from "../shared/vscode-api";
import { createBackgroundSync } from "./background-sync";

export interface TerminalInstance {
  terminal: Terminal;
  fitAddon: FitAddon;
  dispose: () => void;
}

const isWindowsPlatform = (): boolean =>
  typeof navigator !== "undefined" &&
  /Windows|Win32|Win64/i.test(navigator.userAgent ?? "");

/**
 * Gate for the WebGL renderer: the addon assigns canvas font strings in the
 * shape `${style} ${weight} ${size}px ${family}`, which for non-italic text
 * starts with a leading space (` normal 14px ...`). Chromium builds with a
 * broken canvas font-shorthand parser reject exactly that shape and silently
 * keep the previous font, corrupting every glyph and cell metric the renderer
 * measures. Probe with the user's real font settings in the identical shape
 * and compare against a control assignment; when the probe is rejected, skip
 * the WebGL addon so xterm stays on its DOM renderer, which routes fonts
 * through CSS and is unaffected.
 */
function canvasFontParserBroken(fontFamily: string, fontSize: number): boolean {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) {
    return false;
  }
  // Control first: no leading space, parses on every engine. Italic also
  // makes collisions impossible — the non-italic probe can never serialize
  // back to an italic string when it is accepted, so equality means the
  // assignment was rejected and the old value was kept.
  ctx.font = "italic 12px serif";
  const control = ctx.font;
  ctx.font = ` normal ${fontSize}px ${fontFamily}`;
  return ctx.font === control;
}

export interface WheelHandlerOptions {
  isWindows: () => boolean;
  getMouseTrackingMode: () => string;
  scrollLines: (count: number) => void;
}

export function createWheelHandler(options: WheelHandlerOptions) {
  return (event: WheelEvent): void => {
    if (!options.isWindows() || event.ctrlKey || event.deltaY === 0) {
      return;
    }

    // When a TUI enables mouse tracking (e.g. \x1b[?1002h),
    // let xterm.js handle the wheel event so it sends the
    // escape sequence to the PTY for the application to process.
    if (options.getMouseTrackingMode() !== "none") {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    options.scrollLines(event.deltaY > 0 ? 3 : -3);
  };
}

export function initTerminal(
  container: HTMLElement,
  options: {
    onData: (data: string) => void;
    onResize: (cols: number, rows: number) => void;
  },
): TerminalInstance | null {
  const config = readTerminalConfig(container);

  const requestPaste = () => postMessage({ type: "triggerPaste" });

  document.documentElement.style.setProperty("--terminal-background", "#0a0a0a");
  document.documentElement.style.setProperty("--terminal-foreground", "#cccccc");

  const terminal = new Terminal({
    cursorBlink: config.cursorBlink,
    cursorStyle: config.cursorStyle,
    fontSize: config.fontSize,
    fontFamily: config.fontFamily,
    theme: {
      background: "#0a0a0a",
      foreground: "#cccccc",
    },
    scrollback: config.scrollback,
  });

  const keyboardHandler = createKeyboardHandler({
    sendInput: (data) => options.onData(data),
    requestPaste,
    hasSelection: () => terminal.hasSelection(),
    copySelection: () => {
      const selection = terminal.getSelection();
      if (selection) {
        copySelectionToClipboard(selection);
        terminal.clearSelection();
      }
    },
    sendKeybindingsToShell: config.sendKeybindingsToShell,
  });
  terminal.attachCustomKeyEventHandler(keyboardHandler.handler);

  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  terminal.open(container);
  terminal.focus();

  try {
    if (canvasFontParserBroken(config.fontFamily, config.fontSize)) {
      console.warn(
        "WebGL renderer skipped: this browser build rejects canvas font strings with a leading space; falling back to the DOM renderer.",
      );
    } else {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon.dispose();
      });
      terminal.loadAddon(webglAddon);
    }
  } catch (error) {
    console.warn(
      "WebGL renderer not available, falling back to canvas:",
      error,
    );
  }

  // Register link provider after renderer is initialized so the link
  // underline layer is properly set up before any links are provided. This is
  // the only provider: file paths and http(s) URLs are both recognized here
  // (URLs post openUrl) so CJK prose glued to a URL cannot extend the link.
  terminal.registerLinkProvider(createLinkProvider(terminal));

  const refreshTerminal = () => terminal.refresh(0, terminal.rows - 1);
  container.addEventListener("focusin", refreshTerminal);
  container.addEventListener("click", refreshTerminal);

  // Sidebar focus is reported to the host so extension notifications know
  // whether the user is already looking at the terminal. `document.hasFocus()`
  // is false while the webview is hidden or another view has keyboard focus.
  const reportWebviewFocus = (): void => {
    postMessage({ type: "webviewFocus", focused: document.hasFocus() });
  };
  window.addEventListener("focus", reportWebviewFocus);
  window.addEventListener("blur", reportWebviewFocus);
  document.addEventListener("visibilitychange", reportWebviewFocus);
  reportWebviewFocus();

  // Suppress the browser/webview native context menu on right-click.
  // We intentionally do NOT call triggerPaste or show any custom menu
  // here: OpenCode and other TUIs own the right-click behavior (they
  // receive the mousedown via mouse tracking and handle it themselves).
  const contextMenuSuppressor = (event: MouseEvent): void => {
    event.preventDefault();
  };
  container.addEventListener("contextmenu", contextMenuSuppressor);

  const wheelHandler = createWheelHandler({
    isWindows: isWindowsPlatform,
    getMouseTrackingMode: () => terminal.modes.mouseTrackingMode,
    scrollLines: (count) => terminal.scrollLines(count),
  });
  container.addEventListener("wheel", wheelHandler, {
    capture: true,
    passive: false,
  });

  const cleanupVisibility = setupVisibilityHandling(
    terminal,
    fitAddon,
    container,
  );
  performInitialFit(terminal, fitAddon);
  const cleanupResize = setupResizeHandling(terminal, fitAddon, container);
  const backgroundSync = createBackgroundSync(terminal, container);

  terminal.onData((data) => {
    if (data) {
      options.onData(data);
    }
  });

  terminal.onResize(({ cols, rows }) => {
    options.onResize(cols, rows);
  });

  const dragOverHandler = (e: DragEvent) => {
    if (!e.dataTransfer) return;
    const hasFiles = e.dataTransfer.types.some(
      (t) =>
        t === "Files" ||
        t === "text/uri-list" ||
        t.startsWith("application/vnd.code."),
    );
    if (!hasFiles) return;
    e.preventDefault();
    e.stopPropagation();
    container.style.opacity = "0.7";
  };

  const dragLeaveHandler = (e: DragEvent) => {
    if (!e.relatedTarget) {
      container.style.opacity = "1";
    }
  };

  const dropHandler = async (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    container.style.opacity = "1";

    await handleDrop(e, {
      getTerminalCols: () => terminal.cols,
      getTerminalRows: () => terminal.rows,
      getScreenElement: () =>
        terminal.element?.querySelector(".xterm-screen") ?? null,
    });
  };

  // Attach at window level so Finder/OS drags are caught even when
  // xterm's WebGL canvas layers are under the cursor.
  window.addEventListener("dragover", dragOverHandler);
  window.addEventListener("dragleave", dragLeaveHandler);
  window.addEventListener("drop", dropHandler);

  const dispose = () => {
    backgroundSync.dispose();
    cleanupResize();
    cleanupVisibility();
    window.removeEventListener("focus", reportWebviewFocus);
    window.removeEventListener("blur", reportWebviewFocus);
    document.removeEventListener("visibilitychange", reportWebviewFocus);
    container.removeEventListener("contextmenu", contextMenuSuppressor);
    container.removeEventListener("focusin", refreshTerminal);
    container.removeEventListener("click", refreshTerminal);
    container.removeEventListener("wheel", wheelHandler, true);
    window.removeEventListener("dragover", dragOverHandler);
    window.removeEventListener("dragleave", dragLeaveHandler);
    window.removeEventListener("drop", dropHandler);
    terminal.dispose();
  };

  return {
    terminal,
    fitAddon,
    dispose,
  };
}

