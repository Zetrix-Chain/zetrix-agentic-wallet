/**
 * Test helper. Many results are unions whose variants carry different fields — `error` on a
 * failure, `paymentReceipt` on a pending settlement, and so on. `expectVariant` asserts which variant a
 * test got and narrows the result's type to it, so the test's field reads are checked against that
 * variant: reading a field the variant does not declare is a compile error, not a silent `undefined`.
 *
 * Pick the variant by a field only it declares (`expectVariant(out, 'error')`), or by a discriminant
 * value (`expectVariant(out, 'status', 'receipt_void')`). A literal-typed discriminant wins over a
 * `string`-typed one, so `'receipt_void'` selects that variant rather than every variant whose status
 * is any string. Throws, failing the test, when the result is not that variant.
 */
type KeysOfUnion<U> = U extends unknown ? keyof U : never
type Declaring<U, K extends PropertyKey> = U extends unknown ? (K extends keyof U ? U : never) : never
type LiteralMatch<U, K extends PropertyKey, V> = U extends unknown
  ? K extends keyof U
    ? string extends U[K]
      ? never
      : V extends U[K]
        ? U
        : never
    : never
  : never
type AnyMatch<U, K extends PropertyKey, V> = U extends unknown ? (K extends keyof U ? (V extends U[K] ? U : never) : never) : never
export type VariantWith<U, K extends PropertyKey, V> = [LiteralMatch<U, K, V>] extends [never] ? AnyMatch<U, K, V> : LiteralMatch<U, K, V>

export function expectVariant<U, K extends KeysOfUnion<U>>(result: U, key: K): Declaring<U, K>
export function expectVariant<U, K extends KeysOfUnion<U>, const V>(result: U, key: K, value: V): VariantWith<U, K, V>
export function expectVariant(result: unknown, key: PropertyKey, ...value: unknown[]): unknown {
  const record = result as Record<PropertyKey, unknown> | null | undefined
  const hasKey = typeof record === 'object' && record !== null && key in record
  if (!hasKey || (value.length > 0 && record[key] !== value[0])) {
    const wanted = value.length > 0 ? `${String(key)} = ${JSON.stringify(value[0])}` : `a ${String(key)} field`
    throw new Error(`expected the variant with ${wanted}, got: ${JSON.stringify(result)?.slice(0, 500)}`)
  }
  return result
}
