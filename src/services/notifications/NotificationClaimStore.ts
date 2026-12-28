/**
 * Machine-wide claim that keeps sibling windows from notifying the same
 * OpenCode event.
 *
 * The v2 event feed is shared by every window of the profile, so without a
 * claim each eligible window would show its own toast for one event. A claim
 * is an exclusive file create under a machine-wide temporary directory shared
 * by every profile and VS Code build; only the window that creates it
 * notifies, and stale claims are pruned after an hour.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const CLAIM_TTL_MS = 60 * 60 * 1000;

export interface NotificationClaimStore {
  /** True when this caller may notify for `eventId`. */
  claim(eventId: string): Promise<boolean>;
}

export function createNotificationClaimStore(
  directory: string,
): NotificationClaimStore {
  return {
    async claim(eventId: string): Promise<boolean> {
      const name = fileNameForEvent(eventId);
      if (!name) {
        return true;
      }
      try {
        await fs.mkdir(directory, { recursive: true });
      } catch {
        // Fail open: a local storage problem must not silence notifications.
        return true;
      }
      try {
        await fs.writeFile(path.join(directory, name), String(Date.now()), {
          flag: "wx",
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return false;
        }
        // Fail open: a local storage problem must not silence notifications.
        return true;
      }
      void prune(directory);
      return true;
    },
  };
}

function fileNameForEvent(eventId: string): string | undefined {
  const trimmed = eventId.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^[A-Za-z0-9_-]{1,80}$/.test(trimmed)) {
    return trimmed;
  }
  return createHash("sha1").update(trimmed).digest("hex");
}

async function prune(directory: string): Promise<void> {
  try {
    const entries = await fs.readdir(directory);
    const cutoff = Date.now() - CLAIM_TTL_MS;
    for (const entry of entries) {
      const file = path.join(directory, entry);
      try {
        const stats = await fs.stat(file);
        if (stats.mtimeMs < cutoff) {
          await fs.unlink(file);
        }
      } catch {
        // Gone already, or still in use by another window.
      }
    }
  } catch {
    // Best effort only.
  }
}
