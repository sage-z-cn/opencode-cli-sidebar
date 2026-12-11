/**
 * Input encoding for the OpenCode Native (Rust) TUI.
 *
 * `opencode-native` reads its stdin as a byte stream whenever it runs behind a
 * pty (every VS Code terminal, including this extension's ConPTY), and its
 * text decoder silently drops a large set of non-ASCII codepoints — the
 * Chinese IME's `“ ” ‘ ’`, `—`, `…`, `« »`, most symbols (`×`, `★`, `→`, `€`)
 * and every emoji. The same characters survive when they arrive as key codes,
 * so the client accepts the kitty keyboard protocol form, `CSI <codepoint> u`,
 * for the same codepoints (verified against `opencode-native` 0.1.0-preview.4
 * and .5, and against the JS client for reference).
 *
 * Upstream: https://github.com/anomalyco/opencode/issues/69860
 */

/**
 * How terminal input is written to the child process. `raw` passes bytes
 * through; `csiu` re-encodes what the native client cannot decode.
 */
export type TerminalInputEncoding = "raw" | "csiu";

/**
 * Scripts that the native client already accepts as raw UTF-8. Keeping them
 * raw avoids inflating large CJK payloads into escape sequences.
 */
const UTF8_SAFE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3000, 0x303f], // CJK symbols and punctuation: 、。「」【】
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xff01, 0xff5e], // fullwidth forms: ：；？！＂＃～
  [0xffe0, 0xffe6], // fullwidth signs
  [0x20000, 0x2fa1f], // CJK unified ideographs extension B and later
];

/** Zero-width joiners and variation selectors stay raw so emoji clusters survive. */
const UTF8_SAFE_CODEPOINTS = new Set([0x200d, 0xfe0e, 0xfe0f]);

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function toKeySequence(codePoint: number): string {
  return `\x1b[${codePoint}u`;
}

function isUtf8Safe(codePoint: number): boolean {
  if (codePoint < 0x80) {
    return true;
  }
  if (UTF8_SAFE_CODEPOINTS.has(codePoint)) {
    return true;
  }
  return UTF8_SAFE_RANGES.some(
    ([start, end]) => codePoint >= start && codePoint <= end,
  );
}

/**
 * Rewrites text into the key-code form the native client parses reliably.
 * Per-codepoint, so surrogate pairs (emoji) are handled correctly.
 */
export function encodeNativeInputText(text: string): string {
  let encoded = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || isUtf8Safe(codePoint)) {
      encoded += character;
      continue;
    }
    encoded += toKeySequence(codePoint);
  }
  return encoded;
}

/**
 * Encodes terminal input for the native client while leaving bracketed paste
 * payloads untouched: a paste body is inserted as literal text, so key-code
 * sequences inside one are consumed without inserting anything.
 */
export function encodeNativeClientInput(data: string): string {
  let encoded = "";
  let index = 0;

  while (index < data.length) {
    const pasteStart = data.indexOf(PASTE_START, index);
    if (pasteStart === -1) {
      encoded += encodeNativeInputText(data.slice(index));
      break;
    }

    encoded += encodeNativeInputText(data.slice(index, pasteStart));

    const bodyStart = pasteStart + PASTE_START.length;
    const pasteEnd = data.indexOf(PASTE_END, bodyStart);
    if (pasteEnd === -1) {
      // Unterminated paste: pass the remainder through unchanged.
      encoded += data.slice(pasteStart);
      break;
    }

    encoded += data.slice(pasteStart, pasteEnd + PASTE_END.length);
    index = pasteEnd + PASTE_END.length;
  }

  return encoded;
}