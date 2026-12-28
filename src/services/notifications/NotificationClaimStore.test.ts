import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createNotificationClaimStore } from "./NotificationClaimStore";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-notify-claim-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

describe("createNotificationClaimStore", () => {
  it("lets only the first claim for an event succeed", async () => {
    const dir = await makeTempDir();
    const store = createNotificationClaimStore(dir);

    await expect(store.claim("evt_abc123")).resolves.toBe(true);
    await expect(store.claim("evt_abc123")).resolves.toBe(false);
    await expect(store.claim("evt_other")).resolves.toBe(true);

    const files = await fs.readdir(dir);
    expect(files.sort()).toEqual(["evt_abc123", "evt_other"]);
  });

  it("hashes event ids that are not safe file names", async () => {
    const dir = await makeTempDir();
    const store = createNotificationClaimStore(dir);

    await expect(store.claim("evt/../weird id")).resolves.toBe(true);
    await expect(store.claim("evt/../weird id")).resolves.toBe(false);
    const files = await fs.readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{40}$/);
  });

  it("treats an empty event id as claimable", async () => {
    const dir = await makeTempDir();
    const store = createNotificationClaimStore(dir);
    await expect(store.claim("   ")).resolves.toBe(true);
    await expect(fs.readdir(dir)).resolves.toEqual([]);
  });

  it("fails open when the claim directory cannot be used", async () => {
    const dir = await makeTempDir();
    const blocked = path.join(dir, "blocked");
    await fs.writeFile(blocked, "not a directory");
    const store = createNotificationClaimStore(blocked);

    await expect(store.claim("evt_1")).resolves.toBe(true);
  });

  it("prunes claims older than one hour", async () => {
    const dir = await makeTempDir();
    const stale = path.join(dir, "evt_stale");
    await fs.writeFile(stale, "0");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(stale, old, old);

    const store = createNotificationClaimStore(dir);
    await expect(store.claim("evt_fresh")).resolves.toBe(true);

    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      const entries = await fs.readdir(dir);
      if (!entries.includes("evt_stale")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await fs.readdir(dir)).toEqual(["evt_fresh"]);
  });
});
