import type { Context, MiddlewareHandler, Next } from "hono";
import { ApiError } from "../errors";

/** Bound JSON before parsing it. CSV imports allow 2M characters, including UTF-8 text. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_PUBLIC_JSON_BYTES = 64 * 1024;

const tooLarge = () => new ApiError(413, "body_too_large", "The request body is too large");

export const requestBodyLimit: MiddlewareHandler = async (c, next) => {
  if (
    c.req.method === "POST" &&
    // Multipart routes stream to storage, which enforces the configured upload budget.
    (/^\/v1\/workspaces\/[^/]+\/attachments$/.test(c.req.path) ||
      /^\/v1\/(?:workspaces\/[^/]+\/service-desk\/tickets\/[^/]+|public\/service-desk\/[^/]+\/[^/]+)\/replies\/with-files$/.test(
        c.req.path,
      ) ||
      // The relay applies its larger, attachment-aware limit after verifying the credential.
      /^\/v1\/public\/intake\/[^/]+\/[^/]+\/email$/.test(c.req.path))
  )
    return next();
  const maxBytes =
    c.req.path.startsWith("/api/auth/") ||
    c.req.path.startsWith("/v1/public/") ||
    /^\/v1\/workspaces\/[^/]+\/intake(?:\/|$)/.test(c.req.path)
      ? MAX_PUBLIC_JSON_BYTES
      : MAX_JSON_BYTES;
  return limitRequestBody(c, next, maxBytes);
};

export async function limitRequestBody(c: Context, next: Next, maxBytes: number) {
  const request = c.req.raw;
  if (!request.body) return next();
  // Content-Length can reject early, but never substitutes for counting the actual stream.
  if (Number(request.headers.get("content-length")) > maxBytes) {
    void request.body.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } catch (error) {
    // Stop the source too; a rejected client must not keep feeding the proxy/API indefinitely.
    // Cancellation can be asynchronous, so do not delay the 413 waiting for it to finish.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  c.req.raw = new Request(request, {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  return next();
}
