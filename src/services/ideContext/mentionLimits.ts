import * as fs from "fs";
import * as path from "path";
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
 * Bounds for the directory listing caps that OpenCode inlines as one text
 * attachment. 8 KiB is roughly 2-3k tokens and 256 entries covers ordinary
 * project folders; larger listings fall back to typed `@path` text so the
 * model can page through the folder with tools. The check stops enumerating
 * as soon as either cap is crossed, so huge directories are never scanned in
 * full.
 */
export const DEFAULT_DIRECTORY_LISTING_MAX_ENTRIES = 256;
export const MIN_DIRECTORY_LISTING_MAX_ENTRIES = 1;
export const MAX_DIRECTORY_LISTING_MAX_ENTRIES = 1024;
export const DEFAULT_DIRECTORY_LISTING_MAX_KIB = 8;
export const MIN_DIRECTORY_LISTING_MAX_KIB = 1;
export const MAX_DIRECTORY_LISTING_MAX_KIB = 64;

function readNumericSetting(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const configured = vscode.workspace
    .getConfiguration("opencode-cli-sidebar")
    .get<number>(key, fallback);
  const value =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.round(configured)
      : fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolves `fileAttachmentMaxKiB` to bytes, clamping values hand-edited in
 * settings.json into the supported 1-64 KiB range.
 */
export function getMaxInlineAttachmentBytes(): number {
  return (
    readNumericSetting(
      "fileAttachmentMaxKiB",
      DEFAULT_MAX_INLINE_ATTACHMENT_KIB,
      MIN_INLINE_ATTACHMENT_KIB,
      MAX_INLINE_ATTACHMENT_KIB,
    ) * 1024
  );
}

/** Resolves `fileAttachmentDirectoryMaxEntries` into its supported range. */
export function getDirectoryListingMaxEntries(): number {
  return readNumericSetting(
    "fileAttachmentDirectoryMaxEntries",
    DEFAULT_DIRECTORY_LISTING_MAX_ENTRIES,
    MIN_DIRECTORY_LISTING_MAX_ENTRIES,
    MAX_DIRECTORY_LISTING_MAX_ENTRIES,
  );
}

/** Resolves `fileAttachmentDirectoryMaxKiB` to bytes. */
export function getDirectoryListingMaxBytes(): number {
  return (
    readNumericSetting(
      "fileAttachmentDirectoryMaxKiB",
      DEFAULT_DIRECTORY_LISTING_MAX_KIB,
      MIN_DIRECTORY_LISTING_MAX_KIB,
      MAX_DIRECTORY_LISTING_MAX_KIB,
    ) * 1024
  );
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
 * True when the directory's inline listing would exceed the entry or byte
 * cap. Enumerates lazily and stops at the first cap, ignoring entries OpenCode
 * omits (anything that is neither a file nor a directory).
 */
function isDirectoryListingOversize(fsPath: string): boolean {
  let dir: fs.Dir | undefined;
  try {
    const maxEntries = getDirectoryListingMaxEntries();
    const maxBytes = getDirectoryListingMaxBytes();
    dir = fs.opendirSync(fsPath);
    let count = 0;
    let bytes = 0;
    while (true) {
      const entry = dir.readSync();
      if (entry === null) return false;
      const isDirectory = entry.isDirectory();
      if (!isDirectory && !entry.isFile()) continue;
      count += 1;
      if (count > maxEntries) return true;
      if (count > 1) bytes += 1; // newline between listing entries
      bytes +=
        Buffer.byteLength(entry.name, "utf8") +
        (isDirectory ? path.sep.length : 0);
      if (bytes > maxBytes) return true;
    }
  } catch {
    return false;
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // Closing the directory probe is best-effort.
    }
  }
}

/**
 * Human-readable limit label for diagnostics: byte limits for files and the
 * entry/byte caps for directories.
 */
export function describeAttachmentLimit(
  fsPath: string,
  maxInlineBytes: number = getMaxInlineAttachmentBytes(),
): string {
  try {
    if (fs.statSync(fsPath).isDirectory()) {
      return `directory(${getDirectoryListingMaxEntries()} entries/${getDirectoryListingMaxBytes()} bytes)`;
    }
  } catch {
    // Fall through to file limits.
  }
  return String(getAttachmentLimitBytes(fsPath, maxInlineBytes));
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
 * limit that applies to it (see {@link getAttachmentLimitBytes}), or to a
 * directory whose listing exceeds the entry/byte caps above.
 *
 * Paths that cannot be stat'ed or enumerated are treated as allowed so remote
 * or transient entries keep the previous mention behaviour; the server
 * remains the final authority in that case.
 */
export function isAttachmentOversize(
  fsPath: string,
  maxBytes: number = getMaxInlineAttachmentBytes(),
): boolean {
  try {
    const stat = fs.statSync(fsPath);
    if (stat.isDirectory()) return isDirectoryListingOversize(fsPath);
    return stat.size > getAttachmentLimitBytes(fsPath, maxBytes);
  } catch {
    return false;
  }
}
