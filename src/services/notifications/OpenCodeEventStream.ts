/**
 * SSE client for the OpenCode v2 event feed.
 *
 * OpenCode v2 exposes a server-sent event stream at `GET /api/event`, guarded
 * by HTTP Basic auth (user `opencode`) and filtered with repeated `types`
 * query parameters. Frames are plain `data: <json>` events with `: heartbeat`
 * comments; the stream is volatile, so a dropped connection reconnects with
 * backoff while the caller keeps the subscription alive.
 */
import { buildOpenCodeV2AuthHeader } from "../OpenCodeCliCompat";
import type { ILogger } from "../ILogger";

export interface OpenCodeEventConnection {
  baseUrl: string;
  password?: string;
  /** Workspace directory this window is attached to. */
  directory?: string;
}

export interface OpenCodeEvent {
  id?: string;
  type: string;
  /** Server-side event creation time in epoch milliseconds. */
  created?: number;
  data?: Record<string, unknown>;
}

export interface OpenCodeEventStreamOptions {
  connection: OpenCodeEventConnection;
  /** Event types to subscribe to. Empty subscribes to every event. */
  types: readonly string[];
  onEvent: (event: OpenCodeEvent) => void;
  logger?: ILogger;
  fetchImpl?: typeof fetch;
  /** Delay before the first reconnect; doubles on each failure. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

/** Builds `GET {baseUrl}/api/event?types=...&types=...`; the server rejects comma lists. */
export function buildEventStreamUrl(
  connection: OpenCodeEventConnection,
  types: readonly string[],
): string {
  const base = connection.baseUrl.replace(/\/+$/, "");
  const query = new URLSearchParams();
  for (const type of types) {
    query.append("types", type);
  }
  const queryString = query.toString();
  return queryString ? `${base}/api/event?${queryString}` : `${base}/api/event`;
}

export class OpenCodeEventStream {
  private stopped = true;
  private generation = 0;
  private abortController?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryWake?: () => void;
  private loop?: Promise<void>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenCodeEventStreamOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    const generation = ++this.generation;
    this.loop = this.run(generation);
  }

  public stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.generation += 1;
    this.abortController?.abort();
    this.abortController = undefined;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.retryWake?.();
    this.retryWake = undefined;
  }

  /** Resolves once the stream loop has ended, e.g. after `stop()`. */
  public get idle(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  public get running(): boolean {
    return !this.stopped;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
    };
    if (this.options.connection.password) {
      headers.Authorization = buildOpenCodeV2AuthHeader(
        this.options.connection.password,
      );
    }
    return headers;
  }

  private active(generation: number): boolean {
    return !this.stopped && this.generation === generation;
  }

  private async run(generation: number): Promise<void> {
    const initialDelay =
      this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay =
      this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    let delay = initialDelay;

    while (this.active(generation)) {
      const controller = new AbortController();
      this.abortController = controller;
      try {
        const response = await this.fetchImpl(
          buildEventStreamUrl(this.options.connection, this.options.types),
          {
            method: "GET",
            headers: this.headers(),
            signal: controller.signal,
          },
        );
        if (!response.ok || !response.body) {
          throw new Error(
            `event stream request failed with HTTP ${response.status}`,
          );
        }
        delay = initialDelay;
        await this.readFrames(response.body, generation);
      } catch (error) {
        if (this.active(generation) && !isAbortError(error)) {
          this.options.logger?.debug(
            `[OpenCodeEventStream] stream ended: ${describeError(error)}`,
          );
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = undefined;
        }
      }
      if (!this.active(generation)) {
        break;
      }
      await this.wait(delay);
      delay = Math.min(maxDelay, delay * 2);
    }
  }

  private async readFrames(
    body: ReadableStream<Uint8Array>,
    generation: number,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    const flush = (): void => {
      if (dataLines.length === 0) {
        return;
      }
      const raw = dataLines.join("\n");
      dataLines = [];
      if (!this.active(generation)) {
        return;
      }
      this.dispatch(raw);
    };
    try {
      while (this.active(generation)) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith("\r")) {
            line = line.slice(0, -1);
          }
          if (line === "") {
            flush();
          } else if (line.startsWith(":")) {
            // Heartbeat or comment line.
          } else if (line.startsWith("data:")) {
            let payload = line.slice(5);
            if (payload.startsWith(" ")) {
              payload = payload.slice(1);
            }
            dataLines.push(payload);
          }
          newline = buffer.indexOf("\n");
        }
      }
      flush();
    } finally {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed by an abort.
      }
    }
  }

  private dispatch(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      this.options.logger?.debug(
        `[OpenCodeEventStream] ignored malformed frame: ${describeError(error)}`,
      );
      return;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as { type?: unknown }).type !== "string"
    ) {
      return;
    }
    try {
      this.options.onEvent(parsed as OpenCodeEvent);
    } catch (error) {
      this.options.logger?.debug(
        `[OpenCodeEventStream] event handler failed: ${describeError(error)}`,
      );
    }
  }

  private wait(ms: number): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.retryWake = resolve;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.retryWake = undefined;
        resolve();
      }, ms);
    });
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
