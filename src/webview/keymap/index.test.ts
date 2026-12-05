// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeymapItem } from "../../types";
import { sharedChordsByDefault } from "../../services/openCodeKeymapState";
import * as keymap from "./index";
import { renderKeymapModals } from "./markup";

/**
 * Regression coverage for the L2 save path.
 *
 * Two behaviours matter here and both broke at least once:
 *
 * 1. Saving posts `saveKeybind` — a refactor briefly left the plain "Save"
 *    button as a no-op that only validated conflicts.
 * 2. Conflict checks ignore chords the catalog already shares by default.
 *    OpenCode dispatches keys per UI context, so `return` belongs to several
 *    commands at once; prompting for it blocked routine edits such as
 *    "delete Ctrl+Enter from Send".
 */

const postMessage = vi.fn();

const ITEMS: KeymapItem[] = [
  {
    id: "app.clear",
    group: "general",
    title: "Clear screen",
    desc: "Clear the screen in mini",
    def: "ctrl+l",
  },
  {
    id: "app.exit",
    group: "general",
    title: "Exit application",
    desc: "Exit OpenCode",
    def: "ctrl+c",
  },
  {
    id: "input.submit",
    group: "input",
    title: "Send",
    desc: "Submit the input",
    def: "return",
  },
  {
    // Shares `return` with input.submit on purpose: OpenCode dispatches keys
    // per UI context, so that overlap is part of the catalog.
    id: "dialog.select.submit",
    group: "dialog",
    title: "Submit selection",
    desc: "Confirm the selected item",
    def: "return",
  },
];

/**
 * The dialog shell is mounted once: `initKeymapUi` binds listeners to the
 * rendered elements, so re-creating the markup per test would silently detach
 * them. Re-importing the module is also avoided — it recompiles the icon set.
 */
beforeAll(() => {
  (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({
    postMessage,
    getState: () => undefined,
    setState: () => undefined,
  });
  document.body.innerHTML = `${renderKeymapModals()}<button id="btn-keymap"></button>`;
  keymap.initKeymapUi();
});

beforeEach(() => {
  // Close whatever the previous test left open, then clear recorded writes.
  keymap.closeKeymapModal();
  postMessage.mockClear();
});

/** Seed keymap state (defaults + user overrides) and open the L1 modal. */
function mount(overrides: Record<string, string> = {}): void {
  keymap.applyKeymapData({
    type: "keymapData",
    items: ITEMS,
    overrides,
    configPath: "/tmp/cli.json",
  });
  keymap.openKeymapModal();
}

/** Open the L2 editor for a command without entering key recording. */
function openEditor(id: string): void {
  const row = document.querySelector<HTMLElement>(`.kb-row[data-id="${id}"]`);
  if (!row) throw new Error(`row not rendered: ${id}`);
  row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
}

function click(selector: string): void {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`element not found: ${selector}`);
  el.click();
}

function isConflictShown(): boolean {
  return Boolean(
    document.getElementById("km-l2-msg")?.classList.contains("is-conflict"),
  );
}

function isEditorOpen(): boolean {
  return !document
    .getElementById("km-l2-overlay")
    ?.classList.contains("hidden");
}

describe("L2 save", () => {
  it("writes the draft to cli.json when there is no conflict", () => {
    mount();
    openEditor("app.clear");
    click("#km-l2-save");

    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "app.clear",
      chords: ["ctrl+l"],
    });
    expect(isEditorOpen()).toBe(false);
  });

  it("keeps the editor open and lists the conflict instead of saving", () => {
    // app.clear starts on f2; restoring its default introduces ctrl+l, which
    // app.exit already owns — that is a genuinely new chord for this edit.
    mount({ "app.clear": "f2", "app.exit": "ctrl+l" });
    openEditor("app.clear");
    click("#km-l2-reset");
    click("#km-l2-save");

    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "saveKeybind" }),
    );
    expect(isConflictShown()).toBe(true);
    // The list names the command that currently owns the chord.
    expect(document.getElementById("km-l2-msg")?.textContent).toContain(
      "Exit application",
    );
    expect(isEditorOpen()).toBe(true);
  });

  it("saves once the user chooses Keep", () => {
    mount({ "app.clear": "f2", "app.exit": "ctrl+l" });
    openEditor("app.clear");
    click("#km-l2-reset");
    click("#km-l2-save");
    click("#km-l2-conflict-keep");

    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "app.clear",
      chords: ["ctrl+l"],
    });
  });

  it("unbinds the other command once the user chooses Overwrite", () => {
    mount({ "app.clear": "f2", "app.exit": "ctrl+l" });
    openEditor("app.clear");
    click("#km-l2-reset");
    click("#km-l2-save");
    click("#km-l2-conflict-overwrite");

    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "app.exit",
      chords: [],
    });
    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "app.clear",
      chords: ["ctrl+l"],
    });
  });

  it("saves a deletion even though `return` is shared with another command", () => {
    // Mirrors the reported flow: `return` is a pre-existing duplicate between
    // Send and Submit selection; deleting Ctrl+Enter must save without a prompt.
    mount({ "input.submit": "return,ctrl+return,kpenter" });
    openEditor("input.submit");
    click('[data-l2="delete"][data-index="1"]');
    click("#km-l2-save");

    expect(isConflictShown()).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "input.submit",
      chords: ["return", "kpenter"],
    });
    expect(isEditorOpen()).toBe(false);
  });

  it("does not prompt again when an untouched pre-existing chord is kept", () => {
    mount({ "input.submit": "return,ctrl+return" });
    openEditor("input.submit");
    click('[data-l2="delete"][data-index="1"]');
    click("#km-l2-save");

    expect(isConflictShown()).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "input.submit",
      chords: ["return"],
    });
  });

  it("does not prompt when the chord is shared by default in the catalog", () => {
    // `return` is a catalog default for both commands, so binding it to either
    // one is the intended design rather than a conflict to resolve.
    mount();
    openEditor("dialog.select.submit");
    click("#km-l2-save");

    expect(isConflictShown()).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({
      type: "saveKeybind",
      id: "dialog.select.submit",
      chords: ["return"],
    });
  });

  it("still treats a chord owned by a single command as a conflict", () => {
    // ctrl+l belongs only to app.clear, so it is not part of the shared set and
    // stays eligible for the conflict prompt.
    const shared = sharedChordsByDefault([
      { def: "return" },
      { def: "return" },
      { def: "ctrl+l" },
    ]);
    expect(shared).toEqual(new Set(["return"]));
  });
});
