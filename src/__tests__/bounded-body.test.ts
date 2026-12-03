/**
 * The bounded body reader: a reply is read chunk by chunk and the read stops, cancelling the stream, as soon as
 * it passes the limit, so a server streaming an endless body cannot fill the wallet's memory.
 */
import { describe, expect, it } from 'vitest'
import { BodyTooLargeError, readBoundedText } from '../clients/bounded-body.js'
import { endlessStream } from './helpers/endless-stream.js'

describe('readBoundedText', () => {
  it('reads a body under the limit whole, as UTF-8', async () => {
    const body = new Response('{"name":"Zé 🚀"}').body
    expect(await readBoundedText(body, 1024)).toBe('{"name":"Zé 🚀"}')
  })

  it('a reply with no body is the empty string', async () => {
    expect(await readBoundedText(null, 1024)).toBe('')
    expect(await readBoundedText(new Response(null, { status: 204 }).body, 1024)).toBe('')
  })

  it('a body of exactly the limit is read; one byte more is refused', async () => {
    expect(await readBoundedText(new Response('x'.repeat(100)).body, 100)).toHaveLength(100)
    await expect(readBoundedText(new Response('x'.repeat(101)).body, 100)).rejects.toBeInstanceOf(BodyTooLargeError)
  })

  it('counts bytes, not characters: multi-byte text past the limit in bytes is refused', async () => {
    // 60 characters, 120 bytes in UTF-8.
    await expect(readBoundedText(new Response('é'.repeat(60)).body, 100)).rejects.toBeInstanceOf(BodyTooLargeError)
  })

  it('stops an endless stream just past the limit and cancels it', async () => {
    const { stream, state } = endlessStream(64 * 1024)
    await expect(readBoundedText(stream, 256 * 1024)).rejects.toBeInstanceOf(BodyTooLargeError)
    // 256 KiB is four 64 KiB chunks: the fifth passes the limit. The stream may have queued one more ahead of the reader.
    expect(state.pulled).toBeLessThanOrEqual(6)
    expect(state.cancelled).toBe(true)
  })
})
