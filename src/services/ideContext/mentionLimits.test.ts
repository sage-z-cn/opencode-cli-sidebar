import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as vscode from "vscode";
import {
  DEFAULT_MAX_INLINE_ATTACHMENT_KIB,
  getAttachmentLimitBytes,
  getMaxInlineAttachmentBytes,
  isAttachmentOversize,
  isAttachmentOverServerLimit,
  MAX_ATTACHMENT_BYTES,
  MAX_INLINE_ATTACHMENT_KIB,
  MIN_INLINE_ATTACHMENT_KIB,
} from "./mentionLimits";

vi.mock("fs", () => ({
  statSync: vi.fn(),
  openSync: vi.fn(),
  readSync: vi.fn(),
  closeSync: vi.fn(),
}));

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PLAIN_TEXT = Buffer.from("plain text\n");

function mockStat(size: number, isDirectory = false): void {
  vi.mocked(fs.statSync).mockReturnValue({
    size,
    isDirectory: () => isDirectory,
  } as never);
}

function mockSetting(value?: unknown): void {
  vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
    get: vi.fn((key: string, defaultValue?: unknown) =>
      key === "fileAttachmentMaxKiB" && value !== undefined
        ? value
        : defaultValue,
    ),
    inspect: vi.fn(),
    update: vi.fn(),
  } as never);
}

function mockHeader(bytes: Buffer): void {
  vi.mocked(fs.openSync).mockReturnValue(3);
  vi.mocked(fs.readSync).mockImplementation(((
    _fd: number,
    buffer: Buffer,
  ): number => {
    const length = Math.min(bytes.length, buffer.length);
    bytes.copy(buffer, 0, 0, length);
    return length;
  }) as never);
  vi.mocked(fs.closeSync).mockReturnValue(undefined);
}

describe("mentionLimits", () => {
  beforeEach(() => {
    mockSetting();
    mockHeader(PLAIN_TEXT);
  });

  afterEach(() => {
    vi.mocked(fs.statSync).mockReset();
  });

  it("keeps OpenCode's 20 MiB server attachment ceiling documented", () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
  });

  it("defaults the inline attachment cutoff to 32 KiB, capped at 64 KiB", () => {
    expect(DEFAULT_MAX_INLINE_ATTACHMENT_KIB).toBe(32);
    expect(MIN_INLINE_ATTACHMENT_KIB).toBe(1);
    expect(MAX_INLINE_ATTACHMENT_KIB).toBe(64);
    expect(getMaxInlineAttachmentBytes()).toBe(32 * 1024);
  });

  it("uses the configured fileAttachmentMaxKiB value", () => {
    mockSetting(16);

    expect(getMaxInlineAttachmentBytes()).toBe(16 * 1024);
  });

  it("clamps out-of-range and invalid values into 1-64 KiB", () => {
    mockSetting(128);
    expect(getMaxInlineAttachmentBytes()).toBe(64 * 1024);

    mockSetting(0);
    expect(getMaxInlineAttachmentBytes()).toBe(1024);

    mockSetting(Number.NaN);
    expect(getMaxInlineAttachmentBytes()).toBe(32 * 1024);

    mockSetting("24");
    expect(getMaxInlineAttachmentBytes()).toBe(32 * 1024);
  });

  it("rejects files above the configured inline attachment cutoff", () => {
    mockStat(DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024 + 1);

    expect(isAttachmentOversize("/workspace/big.har")).toBe(true);
  });

  it("honours a lower configured cutoff", () => {
    mockSetting(16);
    mockStat(16 * 1024 + 1);

    expect(isAttachmentOversize("/workspace/small-ish.har")).toBe(true);
  });

  it("exempts image files from the configured cutoff up to the server ceiling", () => {
    mockSetting(16);
    mockHeader(PNG_HEADER);
    mockStat(2 * 1024 * 1024);

    expect(isAttachmentOversize("/workspace/screenshot.PNG")).toBe(false);

    mockHeader(JPEG_HEADER);
    expect(isAttachmentOversize("/workspace/photo.jpeg")).toBe(false);
  });

  it("detects images by content even without an image extension", () => {
    mockSetting(16);
    mockHeader(PNG_HEADER);
    mockStat(2 * 1024 * 1024);

    expect(isAttachmentOversize("/workspace/capture.bin")).toBe(false);
    expect(getAttachmentLimitBytes("/workspace/capture.bin")).toBe(
      MAX_ATTACHMENT_BYTES,
    );
  });

  it("keeps text renamed to an image extension under the cutoff", () => {
    mockStat(DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024 + 1);

    expect(isAttachmentOversize("/workspace/fake.png")).toBe(true);
    expect(getAttachmentLimitBytes("/workspace/fake.png")).toBe(32 * 1024);
  });

  it("still rejects image files above the 20 MiB server ceiling", () => {
    mockHeader(PNG_HEADER);
    mockStat(MAX_ATTACHMENT_BYTES + 1);

    expect(isAttachmentOversize("/workspace/huge.png")).toBe(true);
  });

  it("keeps SVG files under the configured text cutoff", () => {
    mockStat(DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024 + 1);

    expect(isAttachmentOversize("/workspace/icon.svg")).toBe(true);
  });

  it("accepts files at exactly the inline cutoff", () => {
    mockStat(DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024);

    expect(isAttachmentOversize("/workspace/exact.ts")).toBe(false);
  });

  it("reports files above the server ceiling regardless of type", () => {
    mockStat(DEFAULT_MAX_INLINE_ATTACHMENT_KIB * 1024 + 1);
    expect(isAttachmentOverServerLimit("/workspace/big.har")).toBe(false);

    mockStat(MAX_ATTACHMENT_BYTES + 1);
    expect(isAttachmentOverServerLimit("/workspace/huge.bin")).toBe(true);

    mockStat(MAX_ATTACHMENT_BYTES * 2, true);
    expect(isAttachmentOverServerLimit("/workspace/components")).toBe(false);
  });

  it("accepts directories regardless of their reported size", () => {
    mockStat(MAX_INLINE_ATTACHMENT_KIB * 1024 * 2, true);

    expect(isAttachmentOversize("/workspace/components")).toBe(false);
  });

  it("fails open when the path cannot be stat'ed", () => {
    vi.mocked(fs.statSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    expect(isAttachmentOversize("/workspace/missing.log")).toBe(false);
    expect(isAttachmentOverServerLimit("/workspace/missing.log")).toBe(false);
  });
});
