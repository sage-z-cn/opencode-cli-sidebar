import { postMessage } from "../shared/vscode-api";
import { ICONS, icon } from "../shared/icons";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { scheduleRefresh } from "../shared/utils";
import { fitFullWidth } from "../terminal/fit";
import { notifyOpenCodeUpdateCheckRequested } from "../update";
import { openExtensionSettingsDialog } from "../extension-settings";
import { has, t as translate } from "../shared/i18n/core";
import type { OpenCodeClientKind, OpenCodeClientState } from "../../types";

/** Matches package.json `opencode-cli-sidebar.fontSize` bounds/default. */
const MIN_FONT_SIZE = 6;
const MAX_FONT_SIZE = 25;
const DEFAULT_FONT_SIZE = 12;

// ── Toolbar buttons ──

export function setupReloadButton(): void {
  document.getElementById("btn-restart")?.addEventListener("click", () => {
    postMessage({ type: "requestRestart" });
  });
}

export function applyFontSize(
  next: number,
  getTerminal: () => Terminal | null,
  getFitAddon: () => FitAddon | null,
): boolean {
  const terminal = getTerminal();
  if (!terminal) {
    return false;
  }

  const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, next));
  const current = terminal.options.fontSize ?? DEFAULT_FONT_SIZE;
  if (clamped === current) {
    return false;
  }

  terminal.options.fontSize = clamped;
  const fitAddon = getFitAddon();
  if (fitAddon) {
    fitFullWidth(terminal, fitAddon);
  }
  scheduleRefresh(() => terminal.refresh(0, terminal.rows - 1));
  postMessage({ type: "updateFontSize", fontSize: clamped });
  renderFontSizeCurrent(getTerminal);
  return true;
}

function formatFontSizeLabel(size: number): string {
  if (size === DEFAULT_FONT_SIZE) {
    // "default" is itself a bundle key, so it is both label and lookup key.
    const defaultLabel = has("default") ? translate("default") : "default";
    return `${size}px (${defaultLabel})`;
  }
  return `${size}px`;
}

function renderFontSizeCurrent(getTerminal: () => Terminal | null): void {
  const label = document.getElementById("font-size-current");
  if (!label) {
    return;
  }
  const size = getTerminal()?.options.fontSize ?? DEFAULT_FONT_SIZE;
  label.textContent = formatFontSizeLabel(size);
}

export function setupFontSizeMenu(
  getTerminal: () => Terminal | null,
  getFitAddon: () => FitAddon | null,
): void {
  const btn = document.getElementById("btn-font-size");
  const dropdown = document.getElementById("dropdown-font-size");
  if (!btn || !dropdown) {
    return;
  }

  const setOpen = (open: boolean): void => {
    dropdown.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", String(open));
    if (open) {
      closeSettingsDropdown?.();
      renderFontSizeCurrent(getTerminal);
    }
  };
  const close = (): void => setOpen(false);

  registerDropdownClose("fontSize", close);

  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    setOpen(dropdown.classList.contains("hidden"));
  });
  // The menu stays open across item clicks so sizes can be stepped repeatedly.
  dropdown.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  const applyDelta = (delta: number): void => {
    const terminal = getTerminal();
    if (!terminal) {
      return;
    }
    const current = terminal.options.fontSize ?? DEFAULT_FONT_SIZE;
    applyFontSize(current + delta, getTerminal, getFitAddon);
    renderFontSizeCurrent(getTerminal);
  };

  const reset = (): void => {
    const terminal = getTerminal();
    if (!terminal) {
      return;
    }
    if ((terminal.options.fontSize ?? DEFAULT_FONT_SIZE) !== DEFAULT_FONT_SIZE) {
      applyFontSize(DEFAULT_FONT_SIZE, getTerminal, getFitAddon);
    } else {
      postMessage({ type: "updateFontSize", fontSize: DEFAULT_FONT_SIZE });
    }
    renderFontSizeCurrent(getTerminal);
  };

  dropdown.querySelectorAll<HTMLElement>(".settings-option").forEach((item) => {
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = item.dataset.action;
      if (action === "increaseFontSize") {
        applyDelta(1);
      } else if (action === "decreaseFontSize") {
        applyDelta(-1);
      } else if (action === "resetFontSize") {
        reset();
      }
    });
  });

  renderFontSizeCurrent(getTerminal);
}

export function updateEditorAttachmentIcon(isEditorTab?: boolean): void {
  const root = document.getElementById("root");
  if (root && isEditorTab !== undefined) {
    // Keep config pushes that arrive before the toolbar mounts.
    root.dataset.isEditorTab = String(isEditorTab);
  }
  const inEditor = isEditorTab ?? (root?.dataset.isEditorTab === "true");
  const iconEl = document.getElementById("settings-toggle-editor-icon");
  const label = document.getElementById("settings-toggle-editor-label");
  if (iconEl) {
    iconEl.innerHTML = inEditor
      ? icon(ICONS.arrowUpRight)
      : icon(ICONS.arrowUpLeft);
  }
  if (label) {
    label.textContent = inEditor
      ? translate("Switch to Secondary Side Bar")
      : translate("Switch to Editor");
  }
}

// ── Settings button (dropdown menu) ──

/** Delay in ms before auto-closing settings dropdown on mouse leave. */
const SETTINGS_CLOSE_DELAY_MS = 200;

// Document-level listeners close open toolbar dropdowns when a click lands
// anywhere outside them (their own buttons and items stop propagation).
let closeSettingsDropdown: (() => void) | null = null;
let closeFontSizeDropdown: (() => void) | null = null;
let closeClientDropdown: (() => void) | null = null;
let dropdownCloseListenersAttached = false;

function registerDropdownClose(
  target: "settings" | "fontSize" | "client",
  close: () => void,
): void {
  if (target === "settings") {
    closeSettingsDropdown = close;
  } else if (target === "fontSize") {
    closeFontSizeDropdown = close;
  } else {
    closeClientDropdown = close;
  }
  if (dropdownCloseListenersAttached) return;
  dropdownCloseListenersAttached = true;
  document.addEventListener("click", () => {
    closeSettingsDropdown?.();
    closeFontSizeDropdown?.();
    closeClientDropdown?.();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeSettingsDropdown?.();
      closeFontSizeDropdown?.();
      closeClientDropdown?.();
    }
  });
}

let currentClientState: OpenCodeClientState | undefined;

/** Renders the client dropdown from the host's state push. */
export function renderClientState(state: OpenCodeClientState): void {
  currentClientState = state;
  const label = document.getElementById("pill-ai-tool-label");
  const button = document.getElementById("btn-pill-ai-tool");
  const dropdown = document.getElementById("dropdown-ai-tool");
  if (!label) {
    return;
  }

  const running = state.effective === "rust" ? "OpenCode Native" : "OpenCode";
  const selected = state.selected === "rust" ? "OpenCode Native" : "OpenCode";
  label.textContent = running;
  if (button) {
    const versions = [state.versions?.client, state.versions?.server]
      .filter(Boolean)
      .join(" / ");
    const detail =
      state.restartRequired && selected !== running
        ? `${translate("Restart required to apply the selected client")}: ${selected}`
        : translate("OpenCode client");
    button.title = `${running} · ${detail}${versions ? ` · ${versions}` : ""}`;
  }

  dropdown
    ?.querySelectorAll<HTMLElement>("[data-client]")
    .forEach((option) => {
      const client = option.dataset.client as OpenCodeClientKind | undefined;
      if (client !== "typescript" && client !== "rust") {
        return;
      }
      const selected = client === state.selected;
      option.setAttribute("aria-checked", String(selected));
      const check = option.querySelector<HTMLElement>(".client-check");
      if (check) {
        check.textContent = selected ? "✓" : "";
      }
      let note = option.querySelector<HTMLElement>(".client-option-note");
      const text =
        state.detected[client] === false && !selected
          ? translate("Not detected")
          : "";
      if (text) {
        if (!note) {
          note = document.createElement("span");
          note.className = "client-option-note";
          option.appendChild(note);
        }
        note.textContent = text;
      } else {
        note?.remove();
      }
      option.toggleAttribute("aria-disabled", false);
    });
}

/** Wires the toolbar client dropdown. */
export function setupClientMenu(): void {
  const btn = document.getElementById("btn-pill-ai-tool");
  const dropdown = document.getElementById("dropdown-ai-tool");
  if (!btn || !dropdown) {
    return;
  }

  const setOpen = (open: boolean): void => {
    dropdown.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", String(open));
  };
  const close = (): void => setOpen(false);
  registerDropdownClose("client", close);

  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    setOpen(dropdown.classList.contains("hidden"));
  });
  dropdown.addEventListener("click", (event) => {
    event.stopPropagation();
    const option = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-client]",
    );
    const client = option?.dataset.client;
    if (client !== "typescript" && client !== "rust") {
      return;
    }
    if (currentClientState) {
      renderClientState({ ...currentClientState, selected: client });
    }
    postMessage({ type: "selectOpenCodeClient", client });
    close();
  });

  postMessage({ type: "requestOpenCodeClientState" });
}

export function setupSettingsButton(): void {
  const btn = document.getElementById("btn-settings");
  const dropdown = document.getElementById("dropdown-settings");
  const host = document.querySelector(".settings-host");

  if (!btn || !dropdown) return;

  updateEditorAttachmentIcon();

  let leaveTimer: ReturnType<typeof setTimeout> | null = null;

  function closeDropdown(): void {
    dropdown!.classList.add("hidden");
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  }

  function scheduleClose(): void {
    if (leaveTimer !== null) clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => closeDropdown(), SETTINGS_CLOSE_DELAY_MS);
  }

  registerDropdownClose("settings", () => closeDropdown());

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!dropdown.classList.contains("hidden")) {
      closeDropdown();
    } else {
      closeFontSizeDropdown?.();
      dropdown.classList.remove("hidden");
    }
  });

  host?.addEventListener("pointerleave", () => {
    if (!dropdown.classList.contains("hidden")) scheduleClose();
  });

  host?.addEventListener("pointerenter", () => {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  });

  dropdown.querySelectorAll(".settings-option").forEach((item) => {
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = (item as HTMLElement).dataset.action;
      if (action === "toggleEditor") {
        postMessage({ type: "toggleEditorAttachment" });
      } else if (action === "checkOpenCodeUpdate") {
        const item = document.getElementById("menu-oc-update-check");
        // Update in flight: the check cannot run until it finishes.
        if (!item?.classList.contains("is-disabled")) {
          notifyOpenCodeUpdateCheckRequested();
          postMessage({ type: "checkOpenCodeUpdates" });
        }
      } else if (action === "keyboardShortcuts") {
        postMessage({ type: "openKeyboardShortcuts" });
      } else if (action === "settings") {
        openExtensionSettingsDialog();
      } else {
        postMessage({ type: "openSettings" });
      }
      closeDropdown();
    });
  });
}
