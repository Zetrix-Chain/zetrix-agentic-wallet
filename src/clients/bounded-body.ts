/**
 * Reads an HTTP reply body with a size limit that holds while it is read.
 *
 * `res.text()` buffers the whole body before anything can look at its size, and a `content-length` check catches only a server
 * that declares one. A server that streams without one could send an endless body and fill the wallet's memory. Here the body is
 * read chunk by chunk, the bytes counted, and the stream cancelled the moment the count passes the limit; only then is it decoded.
 * Callers keep their `content-length` check as a fast path, before any of the body is read.
 */

/** The body passed the limit; the stream was cancelled and nothing of it is returned. */
export class BodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the reply was larger than ${maxBytes} bytes`)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * The body as UTF-8 text, or BodyTooLargeError once more than `maxBytes` bytes have arrived. A reply with no body (`null`, as
 * fetch gives for a 204 or a HEAD) is the empty string. A read that fails part way throws that failure, as `res.text()` would.
 */
export async function readBoundedText(body: ReadableStream<Uint8Array> | null | undefined, maxBytes: number): Promise<string> {
  if (body === null || body === undefined) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        // Cancelling tells fetch to drop the connection, so the server's stream stops here rather than being drained.
        await reader.cancel().catch(() => undefined)
        throw new BodyTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  // Not fatal: invalid sequences become U+FFFD, as res.text() does.
  return new TextDecoder('utf-8').decode(bytes)
}
