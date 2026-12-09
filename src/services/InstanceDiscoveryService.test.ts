import { beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceDiscoveryService } from "./InstanceDiscoveryService";
import { OpenCodeApiClient } from "./OpenCodeApiClient";
import { resolveOpenCodeV2Service } from "./OpenCodeCliCompat";
import { InstanceStore } from "./InstanceStore";

vi.mock("./OpenCodeCliCompat", async () => {
  const actual = await vi.importActual<typeof import("./OpenCodeCliCompat")>(
    "./OpenCodeCliCompat",
  );
  return { ...actual, resolveOpenCodeV2Service: vi.fn() };
});

describe("InstanceDiscoveryService (v2-only)", () => {
  beforeEach(() => {
    vi.mocked(resolveOpenCodeV2Service).mockResolvedValue(undefined);
  });

  it("returns the running v2 service", async () => {
    vi.mocked(resolveOpenCodeV2Service).mockResolvedValue({
      url: "http://127.0.0.1:4096",
      port: 4096,
      auth: "opencode:secret",
      pid: 42,
      version: "2.0.0",
    });
    vi.spyOn(OpenCodeApiClient.prototype, "healthCheck").mockResolvedValue(true);
    const service = new InstanceDiscoveryService(new InstanceStore());
    (service as unknown as { getWorkspacePath: () => Promise<string> }).getWorkspacePath =
      vi.fn().mockResolvedValue("/workspace");
    const instances = await service.discoverInstances();

    expect(instances).toEqual([
      { pid: 42, port: 4096, workspacePath: "/workspace" },
    ]);
  });

  it("returns an empty list when no v2 service is running", async () => {
    const service = new InstanceDiscoveryService(new InstanceStore());

    await expect(service.discoverInstances()).resolves.toEqual([]);
  });
});