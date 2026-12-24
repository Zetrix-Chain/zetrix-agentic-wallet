/**
 * A DNS lookup for payer tests that answers every host name with one public address, so the destination check
 * (fetch-guard.ts) passes without the test reaching a real resolver.
 */
export const publicLookup = async (): Promise<Array<{ address: string; family: number }>> => [{ address: '93.184.216.34', family: 4 }]
