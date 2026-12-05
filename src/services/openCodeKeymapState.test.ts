import { describe, expect, it } from "vitest";
import {
  chordsIntroducedBy,
  chordsOf,
  effectiveBinding,
  findChordConflicts,
  getDisplayState,
  hasUserOverride,
  isNoneValue,
  normalizeBinding,
  sharedChordsByDefault,
  toPersistedValue,
  uniqueChords,
} from "./openCodeKeymapState";

describe("isNoneValue", () => {
  it("treats none/false/empty as unbound", () => {
    expect(isNoneValue(undefined)).toBe(true);
    expect(isNoneValue(null)).toBe(true);
    expect(isNoneValue(false)).toBe(true);
    expect(isNoneValue("")).toBe(true);
    expect(isNoneValue("none")).toBe(true);
    expect(isNoneValue([])).toBe(true);
    expect(isNoneValue({ key: "none" })).toBe(true);
  });

  it("treats real keys as bound", () => {
    expect(isNoneValue("ctrl+p")).toBe(false);
    expect(isNoneValue("a,b")).toBe(false);
    expect(isNoneValue(["ctrl+p"])).toBe(false);
    expect(isNoneValue({ key: "ctrl+v", preventDefault: false })).toBe(false);
  });
});

describe("chordsOf", () => {
  it("splits comma strings and arrays", () => {
    expect(chordsOf("a,b")).toEqual(["a", "b"]);
    expect(chordsOf(["a", "b"])).toEqual(["a", "b"]);
    expect(chordsOf({ key: "ctrl+v" })).toEqual(["ctrl+v"]);
    expect(chordsOf("none")).toEqual([]);
  });
});

describe("normalizeBinding", () => {
  it("compares chord sets order-independently with aliases", () => {
    expect(normalizeBinding("b,a")).toBe(normalizeBinding("a,b"));
    expect(normalizeBinding("enter")).toBe(normalizeBinding("return"));
    expect(normalizeBinding("none")).toBe("none");
  });
});

describe("hasUserOverride / getDisplayState", () => {
  it("redundant override is not a user change", () => {
    expect(hasUserOverride("ctrl+p", "ctrl+p")).toBe(false);
    expect(getDisplayState("ctrl+p", "ctrl+p")).toBe("bound");
    expect(getDisplayState(undefined, "ctrl+p")).toBe("bound");
  });

  it("classifies modified / bound / unbound", () => {
    expect(getDisplayState("F1", "ctrl+p")).toBe("modified");
    expect(getDisplayState("none", "ctrl+p")).toBe("unbound");
    expect(getDisplayState(undefined, "none")).toBe("unbound");
    expect(getDisplayState("none", "none")).toBe("unbound");
    expect(getDisplayState("alt+d", "none")).toBe("modified");
  });

  it("effective prefers real overrides", () => {
    expect(effectiveBinding("F1", "ctrl+p")).toBe("F1");
    expect(effectiveBinding("ctrl+p", "ctrl+p")).toBe("ctrl+p");
  });
});

describe("toPersistedValue", () => {
  it("empty → none, same as default → undefined, else comma join", () => {
    expect(toPersistedValue([], "ctrl+p")).toBe("none");
    expect(toPersistedValue(["ctrl+p"], "ctrl+p")).toBeUndefined();
    expect(toPersistedValue(["a", "b"], "c")).toBe("a,b");
  });

  it("uniqueChords drops duplicates", () => {
    expect(uniqueChords(["a", "A", "b"])).toEqual(["a", "b"]);
  });
});

describe("sharedChordsByDefault", () => {
  it("collects chords assigned to more than one command by default", () => {
    const shared = sharedChordsByDefault([
      { def: "return" },
      { def: "return,ctrl+return" },
      { def: "ctrl+l" },
    ]);
    expect(shared).toEqual(new Set(["return"]));
  });

  it("counts a chord once per command even if it repeats in its list", () => {
    expect(sharedChordsByDefault([{ def: "a,a" }, { def: "b" }])).toEqual(
      new Set(),
    );
  });

  it("compares through aliases and case, and ignores none", () => {
    const shared = sharedChordsByDefault([
      { def: "ENTER" },
      { def: "return" },
      { def: "none" },
      { def: "none" },
    ]);
    expect(shared).toEqual(new Set(["return"]));
  });
});

describe("chordsIntroducedBy", () => {
  it("returns only chords absent from the snapshot", () => {
    expect(chordsIntroducedBy(["return", "kpenter"], ["return"])).toEqual([
      "kpenter",
    ]);
  });

  it("ignores removals and order changes", () => {
    expect(chordsIntroducedBy(["return"], ["return", "ctrl+return"])).toEqual(
      [],
    );
    expect(chordsIntroducedBy(["a", "b"], ["b", "a"])).toEqual([]);
  });

  it("compares through aliases and case", () => {
    expect(chordsIntroducedBy(["ENTER"], ["return"])).toEqual([]);
  });
});

describe("findChordConflicts", () => {
  const bindings = [
    { id: "app.exit", chords: ["ctrl+q"] },
    { id: "app.help", chords: ["ctrl+q", "f1"] },
    { id: "app.quit", chords: ["ctrl+q"] },
  ];

  it("groups every owner of the same chord into one entry", () => {
    const result = findChordConflicts("app.target", ["ctrl+q"], bindings);
    expect(result).toHaveLength(1);
    expect(result[0].chord).toBe("ctrl+q");
    expect(result[0].items.map((i) => i.id)).toEqual([
      "app.exit",
      "app.help",
      "app.quit",
    ]);
  });

  it("returns one entry per conflicting chord, in input order", () => {
    const result = findChordConflicts(
      "app.target",
      ["f1", "ctrl+q"],
      bindings,
    );
    expect(result.map((entry) => entry.chord)).toEqual(["f1", "ctrl+q"]);
  });

  it("ignores the command being edited and non-conflicting chords", () => {
    expect(findChordConflicts("app.help", ["f1"], bindings)).toEqual([]);
    expect(findChordConflicts("app.target", ["ctrl+alt+z"], bindings)).toEqual(
      [],
    );
  });

  it("matches chords through aliases and case", () => {
    const result = findChordConflicts("app.target", ["ENTER"], [
      { id: "app.submit", chords: ["return"] },
    ]);
    expect(result).toHaveLength(1);
  });
});
