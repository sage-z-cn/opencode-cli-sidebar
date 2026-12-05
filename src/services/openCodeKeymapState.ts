/**
 * Keymap value helpers — chord lists, normalization, display state.
 * Pure functions; safe for webview and host.
 */

export type KeybindDisplayState = "bound" | "modified" | "unbound";

/** "Empty" binding: none / false / "" / empty array / object without key. */
export function isNoneValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === "") {
    return true;
  }
  if (value === "none" || value === "false") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === "object") {
    return isNoneValue((value as { key?: unknown }).key);
  }
  return false;
}

/** Split a binding value into individual chord strings. */
export function chordsOf(value: unknown): string[] {
  if (isNoneValue(value)) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((v) => chordsOf(v));
  }
  if (typeof value === "object" && value !== null && "key" in (value as object)) {
    return chordsOf((value as { key: unknown }).key);
  }
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Normalize one chord for comparison (aliases + lowercase). */
export function normChord(chord: string): string {
  return String(chord)
    .trim()
    .toLowerCase()
    .replace(/^enter$/, "return")
    .replace(/^esc$/, "escape")
    .replace(/^pgdown$/, "pagedown")
    .replace(/^pgup$/, "pageup");
}

/** Set signature of a binding value (order-independent). */
export function normalizeBinding(value: unknown): string {
  const chords = chordsOf(value)
    .map(normChord)
    .filter((c) => c && c !== "none");
  if (!chords.length) {
    return "none";
  }
  return [...new Set(chords)].sort().join(",");
}

/**
 * Chords in `draft` that were not in `original`.
 *
 * Used to scope conflict checks to the edit itself: a binding that already
 * existed when the editor opened is pre-existing state, so it must not block
 * an unrelated save (deleting one chord while another is shared with a
 * different command is a normal, allowed state in the catalog).
 */
export function chordsIntroducedBy(
  draft: readonly string[],
  original: readonly string[],
): string[] {
  const before = new Set(original.map(normChord));
  return draft.filter((chord) => !before.has(normChord(chord)));
}

/**
 * Chords that the catalog itself assigns to more than one command.
 *
 * OpenCode dispatches keys per UI context, so defaults like `return`, `ctrl+d`
 * or `down` are intentionally shared by several commands (35 of the 241
 * entries). Binding one of those chords is the normal case, not a conflict:
 * prompting for it would block routine edits such as removing one chord from
 * a command that also keeps a shared default.
 *
 * Derived from `def` rather than the effective binding on purpose — using the
 * user's current state would let a user-created duplicate mark its own chord
 * as "allowed" and suppress later prompts for it.
 */
export function sharedChordsByDefault(
  items: ReadonlyArray<{ def: string }>,
): Set<string> {
  const owners = new Map<string, number>();
  for (const item of items) {
    for (const chord of new Set(chordsOf(item.def).map(normChord))) {
      if (chord && chord !== "none") {
        owners.set(chord, (owners.get(chord) ?? 0) + 1);
      }
    }
  }
  return new Set(
    [...owners].filter(([, count]) => count > 1).map(([chord]) => chord),
  );
}

/** Dedupe chords, preserving first-seen order. */
export function uniqueChords(chords: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of chords) {
    const n = normChord(c);
    if (!n || seen.has(n)) {
      continue;
    }
    seen.add(n);
    out.push(c.trim());
  }
  return out;
}

/**
 * True when the user override is present and its chord set differs from default.
 * Redundant overrides (same as default) are NOT user modifications.
 */
export function hasUserOverride(override: unknown, def: unknown): boolean {
  if (override === undefined) {
    return false;
  }
  return normalizeBinding(override) !== normalizeBinding(def);
}

/** Effective binding: override when it is a real change, else default. */
export function effectiveBinding(override: unknown, def: unknown): unknown {
  return hasUserOverride(override, def) ? override : def;
}

/**
 * Display state (已禁用 / 默认关闭 are unified into unbound):
 *   modified — user changed to different keys
 *   bound    — default keys in use
 *   unbound  — currently no keys
 */
export function getDisplayState(override: unknown, def: unknown): KeybindDisplayState {
  const effective = effectiveBinding(override, def);
  if (isNoneValue(effective)) {
    return "unbound";
  }
  return hasUserOverride(override, def) ? "modified" : "bound";
}

/**
 * Persist value for cli.json keybinds[id]:
 *   empty chords        → "none"
 *   same set as default → undefined (caller deletes the key)
 *   otherwise           → comma-joined chords
 */
export function toPersistedValue(
  chords: readonly string[],
  def: unknown,
): string | undefined {
  const unique = uniqueChords(chords);
  if (!unique.length) {
    return "none";
  }
  const joined = unique.join(",");
  if (normalizeBinding(joined) === normalizeBinding(def)) {
    return undefined;
  }
  return joined;
}

/** 一条按键冲突：某个 chord 被哪些命令同时占用。 */
export interface ChordConflict<T> {
  chord: string;
  /** 占用该 chord 的其他命令；同一 chord 可能被多个命令使用。 */
  items: T[];
}

/** 参与冲突检测的最小绑定视图。 */
export interface ChordBinding {
  id: string;
  chords: readonly string[];
}

/**
 * 一次性收集一批 chord 的全部冲突。
 *
 * 逐 chord 扫描所有其他命令，同一 chord 的多个占用方合并为一条记录，
 * 让调用方可以一次列出全部冲突而不是逐个提示。返回顺序与 `chords` 一致。
 */
export function findChordConflicts<T extends ChordBinding>(
  id: string,
  chords: readonly string[],
  bindings: readonly T[],
): Array<ChordConflict<T>> {
  const out: Array<ChordConflict<T>> = [];
  for (const chord of chords) {
    const n = normChord(chord);
    if (!n) {
      continue;
    }
    const items = bindings.filter(
      (binding) =>
        binding.id !== id && binding.chords.some((c) => normChord(c) === n),
    );
    if (items.length) {
      out.push({ chord, items });
    }
  }
  return out;
}
