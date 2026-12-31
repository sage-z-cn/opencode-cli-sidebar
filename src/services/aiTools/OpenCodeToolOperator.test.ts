import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import {
  getFileReferenceTextFormat,
  OpenCodeToolOperator,
  resolveFileReferenceTextFormat,
} from "./OpenCodeToolOperator";

describe("OpenCodeToolOperator", () => {
  const operator = new OpenCodeToolOperator();

  it("resolves launch commands from the command path and args", () => {
    expect(operator.getLaunchCommand({ commandPath: "opencode", args: [] })).toBe(
      "opencode",
    );
    expect(
      operator.getLaunchCommand({ commandPath: "opencode", args: ["-c"] }),
    ).toBe("opencode -c");
    expect(
      operator.getLaunchCommand({
        commandPath: "/opt/bin/opencode",
        args: ["--headless", "--json"],
      }),
    ).toBe("/opt/bin/opencode --headless --json");
  });

  it("appends the continue flag when continueLastSession is true", () => {
    expect(
      operator.getLaunchCommand({
        commandPath: "opencode",
        args: [],
        continueLastSession: true,
      }),
    ).toBe("opencode -c");
    expect(
      operator.getLaunchCommand({
        commandPath: "/opt/bin/opencode",
        args: ["--headless"],
        continueLastSession: true,
      }),
    ).toBe("/opt/bin/opencode --headless -c");
  });

  it("omits the continue flag when continueLastSession is false or unset", () => {
    expect(
      operator.getLaunchCommand({
        commandPath: "opencode",
        args: ["--headless"],
        continueLastSession: false,
      }),
    ).toBe("opencode --headless");
    expect(
      operator.getLaunchCommand({ commandPath: "opencode", args: [] }),
    ).toBe("opencode");
  });

  it("returns an empty string for an empty or blank command path", () => {
    expect(
      operator.getLaunchCommand({ commandPath: "", args: ["--headless"] }),
    ).toBe("");
    expect(operator.getLaunchCommand({ commandPath: "   ", args: [] })).toBe(
      "",
    );
    expect(
      operator.getLaunchCommand({
        commandPath: "",
        args: [],
        continueLastSession: true,
      }),
    ).toBe("");
  });

  it("trims the assembled command", () => {
    expect(
      operator.getLaunchCommand({ commandPath: "  opencode  ", args: [] }),
    ).toBe("opencode");
  });

  it("reports HTTP API and auto-context support", () => {
    expect(operator.supportsHttpApi()).toBe(true);
    expect(operator.supportsAutoContext()).toBe(true);
  });

  it("emits --port=N for a confirmed v1 and omits it for v2/unknown", () => {
    // OpenCode v1 reads the port from --port. OpenCode v2 rejects --port on
    // the TUI and attaches to the background service instead. An unknown
    // version must also omit the flag: passing it to a v2 TUI is fatal,
    // while a v1 TUI merely runs without the HTTP API.
    expect(operator.buildPortArg(59867, { cliMajorVersion: 1 })).toBe(
      "--port=59867",
    );
    expect(operator.buildPortArg(59867)).toBeUndefined();
    expect(operator.buildPortArg(59867, { cliMajorVersion: 2 })).toBeUndefined();
    expect(operator.buildPortArg(1, { cliMajorVersion: 2 })).toBeUndefined();
  });

  it("formats file references with the default legacy mention style", () => {
    expect(operator.formatFileReference({ path: "src/file.ts" })).toBe(
      "@src/file.ts",
    );
    expect(
      operator.formatFileReference({
        path: "src/file.ts",
        selectionStart: 8,
        selectionEnd: 8,
      }),
    ).toBe("@src/file.ts#8");
    expect(
      operator.formatFileReference({
        path: "src/file.ts",
        selectionStart: 8,
      }),
    ).toBe("@src/file.ts#8");
    expect(
      operator.formatFileReference({
        path: "src/file.ts",
        selectionStart: 8,
        selectionEnd: 12,
      }),
    ).toBe("@src/file.ts#8-12");
  });

  it("formats file references with the inline-code style", () => {
    expect(operator.formatFileReference({ path: "src/file.ts" }, "code")).toBe(
      "`src/file.ts`",
    );
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8, selectionEnd: 8 },
        "code",
      ),
    ).toBe("`src/file.ts` (line 8)");
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8 },
        "code",
      ),
    ).toBe("`src/file.ts` (line 8)");
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8, selectionEnd: 12 },
        "code",
      ),
    ).toBe("`src/file.ts` (lines 8-12)");
  });

  it("formats file references with the compact style", () => {
    expect(operator.formatFileReference({ path: "src/file.ts" }, "compact")).toBe(
      "[src/file.ts]",
    );
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8 },
        "compact",
      ),
    ).toBe("[src/file.ts:8]");
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8, selectionEnd: 12 },
        "compact",
      ),
    ).toBe("[src/file.ts:8-12]");
  });

  it("formats file references with the xml style and escapes attributes", () => {
    expect(operator.formatFileReference({ path: "src/file.ts" }, "xml")).toBe(
      '<file_ref path="src/file.ts" loaded="false" />',
    );
    expect(
      operator.formatFileReference(
        { path: "src/file.ts", selectionStart: 8, selectionEnd: 12 },
        "xml",
      ),
    ).toBe('<file_ref path="src/file.ts" lines="8-12" loaded="false" />');
    expect(
      operator.formatFileReference({ path: 'src/a&b"c<d>.ts' }, "xml"),
    ).toBe('<file_ref path="src/a&amp;b&quot;c&lt;d&gt;.ts" loaded="false" />');
  });

  it("widens inline-code fences when the path contains backticks", () => {
    expect(
      operator.formatFileReference({ path: "src/a`b.ts" }, "code"),
    ).toBe("``src/a`b.ts``");
    expect(operator.formatFileReference({ path: "src/`edge`.ts" }, "code")).toBe(
      "``src/`edge`.ts``",
    );
  });

  it("formats dropped files with and without reference syntax", () => {
    const files = ["src/a.ts", "src/b.ts"];

    expect(
      operator.formatDroppedFiles(files, {
        useAtSyntax: true,
        format: "mention",
      }),
    ).toBe("@src/a.ts @src/b.ts");
    expect(
      operator.formatDroppedFiles(files, { useAtSyntax: true, format: "code" }),
    ).toBe("`src/a.ts` `src/b.ts`");
    expect(operator.formatDroppedFiles(files, { useAtSyntax: false })).toBe(
      "src/a.ts src/b.ts",
    );
  });

  it("resolves reference formats from settings with a safe fallback", () => {
    expect(resolveFileReferenceTextFormat("xml")).toBe("xml");
    expect(resolveFileReferenceTextFormat("unknown")).toBe("mention");
    expect(resolveFileReferenceTextFormat(42)).toBe("mention");

    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key === "fileReferenceTextFormat" ? "compact" : defaultValue,
      ),
    } as never);
    expect(getFileReferenceTextFormat()).toBe("compact");

    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: vi.fn((_key: string, defaultValue?: unknown) => defaultValue),
    } as never);
    expect(getFileReferenceTextFormat()).toBe("mention");
  });

  it("passes pasted image paths through unchanged", () => {
    expect(operator.formatPastedImage("/tmp/pasted.png")).toBe(
      "/tmp/pasted.png",
    );
  });
});
