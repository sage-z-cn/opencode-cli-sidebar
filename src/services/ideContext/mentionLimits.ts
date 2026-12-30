import * as fs from "fs";
import * as vscode from "vscode";

/**
 * Per-attachment size ceiling enforced by the OpenCode server when it
 * materializes an `at_mentioned` file URI into a prompt attachment
 * (`MAX_ATTACHMENT_BYTES` in `packages/core/src/session/prompt.ts`).
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/**
 * Bounds for `opencode-cli-sidebar.fileAttachmentMaxKiB`.
 *
 * OpenCode inlines a text attachment in full into the prompt without
 * truncation, while its read tool caps a single read at 50 KiB. Files above
 * the configured cutoff go as typed `@path` text so the model reads them on
 * demand instead of carrying the whole file in context.
 */
export const DEFAULT_MAX_INLINE_ATTACHMENT_KIB = 32;
export const MIN_INLINE_ATTACHMENT_KIB = 1;
export const MAX_INLINE_ATTACHMENT_KIB = 64;

/**
 * Resolves `fileAttachmentMaxKiB` to bytes, clamping values hand-edited in
 * settings.json into the supported 1-64 KiB range.
 */
export function getMaxInlineAttachmentBytes(): number {
  const configured = vscode.workspace
    .getConfiguration("opencode-cli-sidebar")
    .get<number>(
      "fileAttachmentMaxKiB",
      DEFAULT_MAX_INLINE_ATTACHMENT_KIB,
    );
  const kib =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.round(configured)
      : DEFAULT_MAX_INLINE_ATTACHMENT_KIB;
  const clamped = Math.min(
    MAX_INLINE_ATTACHMENT_KIB,
    Math.max(MIN_INLINE_ATTACHMENT_KIB, kib),
  );
  return clamped * 1024;
}

const IMAGE_SNIFF_BYTES = 64;

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/**
 * Image formats OpenCode's content sniffing recognizes as image media.
 *
 * Detection mirrors OpenCode by reading magic bytes rather than trusting the
 * extension: a renamed text file must still hit the inline cutoff, and an
 * image with an unusual extension must still reach OpenCode. SVG is
 * deliberately absent because OpenCode treats it as text and inlines it whole.
 */
function isImageHeader(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true; // PNG
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return true; // JPEG
  const signature = ascii(bytes, 0, 6);
  if (signature === "GIF87a" || signature === "GIF89a") return true; // GIF
  if (startsWith(bytes, [0x42, 0x4d])) return true; // BMP
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    return true; // WebP
  }
  if (ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12).toLowerCase();
    // AVIF / HEIC / HEIF share the ISO-BMFF ftyp box.
    if (
      [
        "avif",
        "avis",
        "heic",
        "heix",
        "hevc",
        "hevx",
        "heim",
        "heis",
        "hevm",
        "hevs",
        "mif1",
        "msf1",
      ].includes(brand)
    ) {
      return true;
    }
  }
  return false;
}

function isImageFile(fsPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fsPath, "r");
    const head = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, head, 0, IMAGE_SNIFF_BYTES, 0);
    return isImageHeader(head.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing a read-only probe handle is best-effort.
      }
    }
  }
}

/**
 * Byte ceiling that applies to an attachment of `fsPath`: image files are
 * exempt from the configured inline text cutoff and only bounded by OpenCode's
 * 20 MiB server ceiling, leaving normalization and provider media limits to
 * OpenCode.
 */
export function getAttachmentLimitBytes(
  fsPath: string,
  maxInlineBytes: number = getMaxInlineAttachmentBytes(),
): number {
  return isImageFile(fsPath) ? MAX_ATTACHMENT_BYTES : maxInlineBytes;
}

/**
 * True when `fsPath` resolves to a non-directory entry above OpenCode's own
 * attachment ceiling. Unlike {@link isAttachmentOversize} this never applies
 * the extension's inline text cutoff, which is useful when only part of the
 * file is attached (selected lines).
 */
export function isAttachmentOverServerLimit(fsPath: string): boolean {
  try {
    const stat = fs.statSync(fsPath);
    return !stat.isDirectory() && stat.size > MAX_ATTACHMENT_BYTES;
  } catch {
    return false;
  }
}

/**
 * True when `fsPath` resolves to a non-directory entry above the attachment
 * limit that applies to it (see {@link getAttachmentLimitBytes}).
 *
 * Directories report their listing instead of their bytes and are always
 * allowed. Paths that cannot be stat'ed are treated as allowed so remote or
 * transient files keep the previous mention behaviour; the server remains the
 * final authority in that case.
 */
export function isAttachmentOversize(
  fsPath: string,
  maxBytes: number = getMaxInlineAttachmentBytes(),
): boolean {
  try {
    const stat = fs.statSync(fsPath);
    if (stat.isDirectory()) return false;
    return stat.size > getAttachmentLimitBytes(fsPath, maxBytes);
  } catch {
    return false;
  }
}
