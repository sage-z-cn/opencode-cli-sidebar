import * as vscode from "vscode";
import { ILogger } from "./ILogger";
import {
  InstanceDiscoveryService,
  OpenCodeInstance,
} from "./InstanceDiscoveryService";
import { InstanceController } from "./InstanceController";
import { InstanceId, InstanceRecord, InstanceStore } from "./InstanceStore";
import { OpenCodeApiClient } from "./OpenCodeApiClient";
import { resolveOpenCodeV2Service } from "./OpenCodeCliCompat";
import { normalizeComparablePath } from "../utils/pathUtils";

export class ConnectionResolver {
  private readonly clientPool: Map<InstanceId, OpenCodeApiClient> = new Map();

  constructor(
    private readonly instanceStore: InstanceStore,
    private readonly discoveryService: InstanceDiscoveryService = new InstanceDiscoveryService(),
    private readonly controller?: InstanceController,
    private readonly logger?: ILogger,
  ) {}

  /** Resolves the v2 background service endpoint for an instance. */
  public async resolve(instanceId: InstanceId): Promise<number | undefined> {
    const service = await resolveOpenCodeV2Service();
    if (!service) {
      this.log("No OpenCode v2 background service is running");
      return undefined;
    }
    try {
      const client = OpenCodeApiClient.fromV2Service(service);
      if (!(await client.healthCheck())) {
        this.log("OpenCode v2 service health check failed");
        return undefined;
      }
      this.clientPool.set(instanceId, client);
      const record = this.instanceStore.get(instanceId);
      this.syncRecordRuntime(instanceId, record, { port: service.port });
      return service.port;
    } catch (error) {
      this.log(
        `OpenCode v2 service health check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  /** Returns true when normalized paths are equal or parent/child related. */
  public pathsMatch(path1: string, path2: string): boolean {
    const normalizedA = this.normalizePath(path1);
    const normalizedB = this.normalizePath(path2);

    if (normalizedA.length === 0 || normalizedB.length === 0) {
      return false;
    }

    if (normalizedA === normalizedB) {
      return true;
    }

    return (
      normalizedA.startsWith(`${normalizedB}/`) ||
      normalizedB.startsWith(`${normalizedA}/`)
    );
  }

  private async resolveFromDiscovery(
    instanceId: InstanceId,
    record: InstanceRecord | undefined,
  ): Promise<number | undefined> {
    try {
      this.log(`Tier 3: scanning running processes for '${instanceId}'`);
      const discovered = await this.discoveryService.discoverInstances();

      if (discovered.length === 0) {
        this.log("Tier 3: no discoverable instances found");
        return undefined;
      }

      const targetWorkspace = this.getTargetWorkspacePath(record);
      const matched = this.selectDiscoveredInstance(
        discovered,
        targetWorkspace,
      );

      if (!matched) {
        this.log("Tier 3: discovered instances do not match workspace");
        return undefined;
      }

      this.log(
        `Tier 3: matched discovered instance on port ${matched.port} (pid ${matched.pid})`,
      );

      if (!(await this.healthCheck(instanceId, matched.port))) {
        this.log(
          `Tier 3: matched discovered port ${matched.port} failed health check`,
        );
        return undefined;
      }

      this.syncRecordRuntime(instanceId, record, {
        pid: matched.pid,
        port: matched.port,
      });
      return matched.port;
    } catch (error) {
      this.log(
        `Tier 3 failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  private async resolveFromSpawn(
    instanceId: InstanceId,
    record: InstanceRecord | undefined,
  ): Promise<number | undefined> {
    if (!this.controller) {
      this.log("Tier 4: InstanceController not provided; skipping auto-spawn");
      return undefined;
    }

    try {
      this.log(`Tier 4: spawning instance '${instanceId}'`);
      await this.controller.spawn(instanceId, {
        preferredPort: record?.config.preferredPort,
      });

      const updated = this.instanceStore.get(instanceId);
      const spawnedPort = this.getStoredPort(updated);
      if (spawnedPort === undefined) {
        this.log("Tier 4: spawn completed but no port was recorded");
        return undefined;
      }

      if (!(await this.healthCheck(instanceId, spawnedPort))) {
        this.log(`Tier 4: spawned port ${spawnedPort} failed health check`);
        return undefined;
      }

      this.log(`Tier 4: spawn succeeded on port ${spawnedPort}`);
      this.syncRecordRuntime(instanceId, updated, { port: spawnedPort });
      return spawnedPort;
    } catch (error) {
      this.log(
        `Tier 4 failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  private async healthCheck(
    instanceId: InstanceId,
    port: number,
  ): Promise<boolean> {
    try {
      this.clientPool.delete(instanceId);

      // Prefer the OpenCode v2 background service when its port matches.
      const v2Service = await resolveOpenCodeV2Service();
      if (v2Service && v2Service.port === port) {
        const client = OpenCodeApiClient.fromV2Service(v2Service);
        this.clientPool.set(instanceId, client);
        return await client.healthCheck();
      }

      const client = new OpenCodeApiClient(port);
      this.clientPool.set(instanceId, client);
      if (await client.healthCheck()) {
        return true;
      }

      // Fall back to the v2 protocol for ports that only serve /api/info.
      if (v2Service) {
        const v2Client = OpenCodeApiClient.fromV2Service(v2Service);
        this.clientPool.set(instanceId, v2Client);
        return await v2Client.healthCheck();
      }

      return false;
    } catch (error) {
      this.log(
        `Health check failed on port ${port}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private getStoredPort(
    record: InstanceRecord | undefined,
  ): number | undefined {
    return record?.runtime.port ?? record?.config.preferredPort;
  }

  private getTargetWorkspacePath(
    record: InstanceRecord | undefined,
  ): string | undefined {
    if (record?.config.workspaceUri) {
      try {
        const uri = vscode.Uri.parse(record.config.workspaceUri);
        return uri.fsPath;
      } catch {
        return record.config.workspaceUri;
      }
    }

    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private selectDiscoveredInstance(
    instances: OpenCodeInstance[],
    targetWorkspace: string | undefined,
  ): OpenCodeInstance | undefined {
    if (!targetWorkspace) {
      return instances[0];
    }

    return instances.find((instance) => {
      if (!instance.workspacePath) {
        return false;
      }

      return this.pathsMatch(instance.workspacePath, targetWorkspace);
    });
  }

  private syncRecordRuntime(
    instanceId: InstanceId,
    current: InstanceRecord | undefined,
    runtimePatch: Partial<InstanceRecord["runtime"]>,
  ): void {
    if (!current) {
      return;
    }

    this.instanceStore.upsert({
      ...current,
      runtime: {
        ...current.runtime,
        ...runtimePatch,
        lastSeenAt: Date.now(),
      },
      error: undefined,
      state: "connected",
      config: {
        ...current.config,
        preferredPort: runtimePatch.port ?? current.config.preferredPort,
      },
    });

    this.log(`Updated runtime info for '${instanceId}'`);
  }

  private normalizePath(pathValue: string): string {
    return normalizeComparablePath(pathValue, {}, process.platform) ?? "";
  }

  private log(message: string): void {
    this.logger?.debug(`[ConnectionResolver] ${message}`);
  }
}
