import type { RoutingLogEntry, SessionCacheUsage } from '../types.ts'

export type SessionCacheLog = Pick<RoutingLogEntry, 'id' | 'agent' | 'dispatchId' | 'sessionId' | 'createdAt' | 'endedAt'>

export function collectSessionCacheUsage(
  rows: SessionCacheLog[],
  options?: { home?: string; dataDirs?: string[] }
): Promise<Record<string, SessionCacheUsage>>
