/**
 * Test helper. The error a promise rejects with, typed as the caller expects. `.catch((e) => e as E)`
 * types the result as `E | <success type>`, so reading the error's fields does not compile — and if the
 * promise resolves, the test reads fields off the success value instead. This fails outright on a resolve.
 */
export async function rejectionOf<E = Error>(promise: Promise<unknown>): Promise<E> {
  try {
    await promise
  } catch (err) {
    return err as E
  }
  throw new Error('expected the promise to reject, but it resolved')
}
