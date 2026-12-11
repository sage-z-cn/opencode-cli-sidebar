import { describe, expect, it } from "vitest";
import {
  encodeNativeClientInput,
  encodeNativeInputText,
} from "./nativeInput";

describe("encodeNativeInputText", () => {
  it("keeps ASCII untouched", () => {
    expect(encodeNativeInputText("abc 123 !?")).toBe("abc 123 !?");
  });

  it("keeps CJK text and CJK punctuation raw", () => {
    expect(encodeNativeInputText("中文字、。「」【】：；？！～")).toBe(
      "中文字、。「」【】：；？！～",
    );
  });

  it("encodes the typographic quotes that the native client drops", () => {
    expect(encodeNativeInputText("A“B”C—D…E")).toBe(
      "A\x1b[8220uB\x1b[8221uC\x1b[8212uD\x1b[8230uE",
    );
  });

  it("encodes symbols and emoji as one sequence per codepoint", () => {
    expect(encodeNativeInputText("★€")).toBe("\x1b[9733u\x1b[8364u");
    expect(encodeNativeInputText("😀")).toBe("\x1b[128512u");
  });

  it("keeps zero-width joiners and variation selectors raw", () => {
    expect(encodeNativeInputText("❤\uFE0F")).toBe("\x1b[10084u\uFE0F");
    expect(encodeNativeInputText("👩\u200D👩")).toBe(
      "\x1b[128105u\u200D\x1b[128105u",
    );
  });
});

describe("encodeNativeClientInput", () => {
  it("encodes typed text", () => {
    expect(encodeNativeClientInput("“")).toBe("\x1b[8220u");
  });

  it("leaves bracketed paste payloads untouched", () => {
    const payload = "\x1b[200~A“B\x1b[201~";
    expect(encodeNativeClientInput(payload)).toBe(payload);
  });

  it("encodes around a bracketed paste", () => {
    expect(encodeNativeClientInput("“\x1b[200~“中\x1b[201~“")).toBe(
      "\x1b[8220u\x1b[200~“中\x1b[201~\x1b[8220u",
    );
  });

  it("passes an unterminated paste through unchanged", () => {
    const payload = "\x1b[200~A“B";
    expect(encodeNativeClientInput(payload)).toBe(payload);
  });

  it("keeps arrow keys and other escape sequences intact", () => {
    expect(encodeNativeClientInput("\x1b[D\x1b[A")).toBe("\x1b[D\x1b[A");
  });
});