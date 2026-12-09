import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionResolver } from "./ConnectionResolver";
import { InstanceStore } from "./InstanceStore";
import { OpenCodeApiClient } from "./OpenCodeApiClient";
import { resolveOpenCodeV2Service } from "./OpenCodeCliCompat";

vi.mock("./OpenCodeCliCompat", async () => {
  const actual = await vi.importActual<typeof import("./OpenCodeCliCompat")>(
    "./OpenCodeCliCompat",
  );
  return { ...actual, resolveOpenCodeV2Service: vi.fn() };
});

describe("ConnectionResolver (v2-only)", () => {
  beforeEach(() => {
    vi.mocked(resolveOpenCodeV2Service).mockResolvedValue(undefined);
  });

  it("resolves the healthy v2 service port", async () => {
    vi.mocked(resolveOpenCodeV2Service).mockResolvedValue({
      url: "http://127.0.0.1:4096",
      port: 4096,
      auth: "opencode:secret",
    });
    vi.spyOn(OpenCodeApiClient.prototype, "healthCheck").mockResolvedValue(true);

    const store = new InstanceStore();
    const resolver = new ConnectionResolver(store);

    await expect(resolver.resolve("default")).resolves.toBe(4096);
  });

  it("returns undefined when no service is running", async () => {
    const resolver = new ConnectionResolver(new InstanceStore());

    await expect(resolver.resolve("default")).resolves.toBeUndefined();
  });

  it("returns undefined when the service is unhealthy", async () => {
    vi.mocked(resolveOpenCodeV2Service).mockResolvedValue({
      url: "http://127.0.0.1:4096",
      port: 4096,
      auth: "opencode:secret",
    });
    vi.spyOn(OpenCodeApiClient.prototype, "healthCheck").mockResolvedValue(false);

    const resolver = new ConnectionResolver(new InstanceStore());

    await expect(resolver.resolve("default")).resolves.toBeUndefined();
  });
});