/**
 * A real `Response` from the hand-written `{ ok, status, headers, text }`
 * fixtures these suites grew up with.
 *
 * The client reads bodies through mcp-utils' `fetchBounded`, which streams
 * `res.body` (so a stalled body is bounded by the timer) rather than calling
 * `res.text()` — a plain object with only a `text()` method has no body to
 * stream. The fixture's `text()` is still what supplies the bytes, so a test
 * that makes it reject still exercises a body read that fails.
 */
export function fakeResponse(o: {
  ok?: boolean;
  status: number;
  statusText?: string;
  headers?: HeadersInit;
  text: () => Promise<string>;
}): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(new TextEncoder().encode(await o.text()));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return new Response(body, {
    status: o.status,
    ...(o.statusText !== undefined ? { statusText: o.statusText } : {}),
    ...(o.headers !== undefined ? { headers: o.headers } : {}),
  });
}
