// Typed panel <-> worker contract shared by src/panel.tsx and src/worker.ts.
import type {
  AbstractTier,
  DashboardSnapshot,
  RoutingLogSource,
  RoutingProfile,
  StatsPeriod
} from './types.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    'router.getState': {
      output: DashboardSnapshot
    }
    'router.refresh': {
      input?: { probeModels?: boolean; probeQuotas?: boolean }
      output: DashboardSnapshot
    }
    'router.setProfile': {
      input: { profile: RoutingProfile }
      output: DashboardSnapshot
    }
    'router.setOverride': {
      input: {
        tier: AbstractTier
        preferredModelKey?: string | null
        toggleExcludeModelKey?: string
      }
      output: DashboardSnapshot
    }
    'router.clearOverrides': {
      input?: { tier?: AbstractTier }
      output: DashboardSnapshot
    }
    'router.clearCooldown': {
      input: { poolId: string }
      output: DashboardSnapshot
    }
    'router.focusWorker': {
      input: { terminalId?: string | null; workspaceId?: string | null }
      output: { focused: boolean; message?: string }
    }
    'router.workerAction': {
      input: { dispatchId: string; action: 'keep-open' | 'stop' }
      output: { ok: boolean; message: string }
    }
    'router.exportLogs': {
      input: { format: 'json' | 'markdown'; period?: StatsPeriod }
      output: { filename: string; mimeType: string; content: string }
    }
    'router.syncSkill': {
      output: { ok: boolean; skillPath: string; message: string }
    }
    'router.clearLogs': {
      input?: { source?: RoutingLogSource | 'all' }
      output: DashboardSnapshot
    }
  }

  interface PluginPanelEvents {
    'router.stateChanged': DashboardSnapshot
  }
}
