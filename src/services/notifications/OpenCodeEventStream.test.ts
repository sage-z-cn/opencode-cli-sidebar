import { describe, expect, it, vi } from "vitest";
import {
  OpenCodeEventStream,
  buildEventStreamUrl,
  type OpenCodeEvent,
} from "./OpenCodeEventStream";

function createLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/** Builds a fake `fetch` Response whose body streams the given chunks. */
function sseResponse(
  chunks: string[],
  init?: { signal?: AbortSignal | null; keepOpen?: boolean },
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (!init?.keepOpen) {
        controller.close();
        return;
      }
      const signal = init.signal;
      if (!signal) {
        return;
      }
      if (signal.aborted) {
        controller.error(abortError());
        return;
      }
      signal.addEventListener(
        "abort",
        () => controller.error(abortError()),
        { once: true },
      );
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("buildEventStreamUrl", () => {
  it("repeats the types query parameter and trims trailing slashes", () => {
    expect(
      buildEventStreamUrl(
        { baseUrl: "http://127.0.0.1:4096/" },
        ["permission.asked", "session.execution.succeeded"],
      ),
    ).toBe(
      "http://127.0.0.1:4096/api/event?types=permission.asked&types=session.execution.succeeded",
    );
  });

  it("omits the query string when no types are requested", () => {
    expect(buildEventStreamUrl({ baseUrl: "http://127.0.0.1:4096" }, [])).toBe(
      "http://127.0.0.1:4096/api/event",
    );
  });
});

describe("OpenCodeEventStream", () => {
  it("authenticates and parses frames across chunk boundaries", async () => {
    const events: OpenCodeEvent[] = [];
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let call = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      call += 1;
      if (call === 1) {
        return sseResponse([
          ": heartbeat\n\n",
          'data: {"id":"evt_1","type":"permission.asked","data":{"id":"p1"}}\n\n',
          'data: {"type":"multi",\r\ndata: "data":{"x":1}}\r\n\r\n',
          "data: not-json\n\n",
          'data: {"noType":true}\n\n',
          'data: {"type":"tail"}\n\n',
        ]);
      }
      return sseResponse([], { keepOpen: true, signal: init?.signal });
    }) as unknown as typeof fetch;
    const logger = createLogger();

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096/", password: "secret" },
      types: ["permission.asked", "session.execution.succeeded"],
      onEvent: (event) => events.push(event),
      logger,
      fetchImpl,
      reconnectDelayMs: 5,
    });

    stream.start();
    stream.start(); // idempotent while running
    expect(stream.running).toBe(true);
    await waitFor(() => events.some((event) => event.type === "tail"));
    stream.stop();
    await stream.idle;

    expect(stream.running).toBe(false);
    expect(events).toEqual([
      { id: "evt_1", type: "permission.asked", data: { id: "p1" } },
      { type: "multi", data: { x: 1 } },
      { type: "tail" },
    ]);
    expect(calls[0].url).toBe(
      "http://127.0.0.1:4096/api/event?types=permission.asked&types=session.execution.succeeded",
    );
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Accept).toBe("text/event-stream");
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("opencode:secret", "utf8").toString("base64")}`,
    );
    expect(logger.debug).toHaveBeenCalled();
  });

  it("reconnects after an HTTP error and after the server closes the stream", async () => {
    const events: OpenCodeEvent[] = [];
    let call = 0;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      call += 1;
      if (call === 1) {
        return { ok: false, status: 503, body: null } as unknown as Response;
      }
      if (call === 2) {
        // A complete stream that ends right after one frame.
        return sseResponse(['data: {"type":"first"}\n\n']);
      }
      return sseResponse(['data: {"type":"second"}\n\n'], {
        keepOpen: true,
        signal: init?.signal,
      });
    }) as unknown as typeof fetch;
    const logger = createLogger();

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096" },
      types: [],
      onEvent: (event) => events.push(event),
      logger,
      fetchImpl,
      reconnectDelayMs: 5,
      maxReconnectDelayMs: 10,
    });

    stream.start();
    await waitFor(() => events.some((event) => event.type === "second"));
    stream.stop();
    await stream.idle;

    expect(events.map((event) => event.type)).toEqual(["first", "second"]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const headers = (fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("does not leave the previous loop running after stop and immediate start", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) =>
      sseResponse([], { keepOpen: true, signal: init?.signal }),
    ) as unknown as typeof fetch;

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096" },
      types: [],
      onEvent: () => undefined,
      fetchImpl,
      reconnectDelayMs: 10,
    });

    stream.start();
    await waitFor(() => fetchImpl.mock.calls.length === 1);
    stream.stop();
    stream.start();
    await waitFor(() => fetchImpl.mock.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    stream.stop();
    await stream.idle;
  });

  it("aborts the in-flight request when stopped", async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return sseResponse([], { keepOpen: true, signal: init?.signal });
    }) as unknown as typeof fetch;

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096" },
      types: ["permission.asked"],
      onEvent: () => undefined,
      fetchImpl,
    });

    stream.start();
    await waitFor(() => Boolean(capturedSignal));
    expect(capturedSignal?.aborted).toBe(false);
    stream.stop();
    await stream.idle;
    expect(capturedSignal?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("wakes from the reconnect wait when stopped", async () => {
    const fetchImpl = vi.fn(async () => {
      return { ok: false, status: 500, body: null } as unknown as Response;
    }) as unknown as typeof fetch;

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096" },
      types: [],
      onEvent: () => undefined,
      fetchImpl,
      reconnectDelayMs: 60_000,
    });

    stream.start();
    await waitFor(() => fetchImpl.mock.calls.length > 0);
    stream.stop();
    const timedOut = await Promise.race([
      stream.idle.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 500)),
    ]);
    expect(timedOut).toBe(false);
  });

  it("ignores a throwing event handler", async () => {
    const logger = createLogger();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) =>
      sseResponse(['data: {"type":"boom"}\n\n'], {
        keepOpen: true,
        signal: init?.signal,
      }),
    ) as unknown as typeof fetch;

    const stream = new OpenCodeEventStream({
      connection: { baseUrl: "http://127.0.0.1:4096" },
      types: [],
      onEvent: () => {
        throw new Error("handler failed");
      },
      logger,
      fetchImpl,
    });

    stream.start();
    await waitFor(() => logger.debug.mock.calls.length > 0);
    stream.stop();
    await stream.idle;
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("event handler failed"),
    );
  });
});
