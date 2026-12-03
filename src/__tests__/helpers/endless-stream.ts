/** A stream that never ends on its own: `pulled` counts the chunks handed out, `cancelled` whether the reader gave up on it. */
export function endlessStream(chunkBytes = 64 * 1024) {
  const state = { pulled: 0, cancelled: false }
  const chunk = new Uint8Array(chunkBytes).fill(0x78)
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled++
      controller.enqueue(chunk)
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { stream, state }
}
