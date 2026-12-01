/**
 * sync.handler.ts — IPC Handlers for Cloud Synchronization & Queue Management
 */

import { ipcMain, app, dialog } from 'electron'
import * as fs from 'fs'
import {
  syncWithCloud,
  checkCloudHealth,
  getSyncQueueStatus,
  getSyncQueueErrors,
  retrySyncErrors,
  quarantineAndUnblockQueue,
  getIsSyncing,
  getReconciliationItems,
  reconcileAttachStudent,
  reconcileCreateMissingStudent,
  reconcileConvertToGeneralCash,
  reconcileDiscardOrphan,
  runDeepConvergence
} from '../services/sync.service'
import { scanStationInconsistencies, applyRemediation } from '../services/remediation.service'
import { getCurrentUser } from '../auth/auth.service'
import { TelemetryService } from '../services/telemetry.service'
import {
  runForensicAudit,
  fetchCloudForensicAudits,
  renderForensicReportHtml,
  type ForensicAuditReport
} from '../services/forensic-audit.service'

export function registerSyncHandlers(): void {
  // --------------------------------------------
  // App version (Dynamic)
  // --------------------------------------------
  ipcMain.handle('app:getVersion', () => {
    return app.getVersion() || '1.2.1'
  })

  ipcMain.handle('app:isPackaged', () => {
    return app.isPackaged
  })

  // --------------------------------------------
  // SYNC STATUS
  // --------------------------------------------
  ipcMain.handle('sync:getStatus', async () => {
    try {
      const queueStatus = getSyncQueueStatus()
      const health = await checkCloudHealth()

      return {
        success: true,
        isSyncing: getIsSyncing(),
        isOnline: health.ok,
        latencyMs: health.latencyMs,
        healthError: health.error,
        ...queueStatus
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        success: false,
        isSyncing: false,
        isOnline: false,
        pendingCount: 0,
        errorCount: 0,
        lastSyncTime: null,
        error: message
      }
    }
  })

  // --------------------------------------------
  // TRIGGER SYNC
  // --------------------------------------------
  ipcMain.handle('sync:start', async (_, forceFullSync: boolean = false) => {
    try {
      const result = await syncWithCloud(forceFullSync)
      // Automatically flush pending offline error logs ("mouchard")
      TelemetryService.flushPendingLogs().catch((e) =>
        console.warn('Telemetry flush after sync error:', e)
      )
      return result
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message }
    }
  })

  // --------------------------------------------
  // GET QUEUE ERRORS / ANOMALIES
  // --------------------------------------------
  ipcMain.handle('sync:getErrors', async () => {
    try {
      const errors = getSyncQueueErrors()
      return { success: true, errors }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message, errors: [] }
    }
  })

  // --------------------------------------------
  // RETRY FAILED ITEMS
  // --------------------------------------------
  ipcMain.handle('sync:retryErrors', async () => {
    try {
      const result = retrySyncErrors()
      // Immediately start sync to re-attempt pushing the cleared queue
      syncWithCloud().catch((e) => console.error('Background retry sync error:', e))
      return { success: true, count: result.changes }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message }
    }
  })

  // --------------------------------------------
  // QUARANTINE BLOCKING ITEMS & UNBLOCK QUEUE
  // --------------------------------------------
  ipcMain.handle('sync:quarantineAndUnblock', async () => {
    return quarantineAndUnblockQueue()
  })

  // --------------------------------------------
  // FETCH REMOTE TELEMETRY LOGS (SUPERADMIN MONITOR)
  // --------------------------------------------
  ipcMain.handle('telemetry:fetchStationErrors', async (_, limit = 50) => {
    return TelemetryService.fetchWorkstationTelemetry(limit)
  })

  // --------------------------------------------
  // CLEAR REMOTE TELEMETRY LOGS (SUPERADMIN PURGE)
  // --------------------------------------------
  ipcMain.handle('telemetry:clearStationErrors', async () => {
    return TelemetryService.clearCloudTelemetry()
  })

  // --------------------------------------------
  // REPORT MANUAL ERROR / TEST PROBE
  // --------------------------------------------
  ipcMain.handle('telemetry:reportError', async (_, context: string, message: string, details?: any) => {
    return TelemetryService.reportError(context, message, details)
  })

  // --------------------------------------------
  // CROSS-STATION HEARTBEATS & CONVERGENCE
  // --------------------------------------------
  ipcMain.handle('telemetry:fetchWorkstationHeartbeats', async () => {
    return TelemetryService.fetchWorkstationHeartbeats()
  })

  // --------------------------------------------
  // BROADCAST REMOTE COMMAND TO ALL WORKSTATIONS
  // --------------------------------------------
  ipcMain.handle('telemetry:broadcastRemoteCommand', async (_, command: string, params?: any) => {
    return TelemetryService.broadcastRemoteCommand(command, params)
  })

  // --------------------------------------------
  // FORENSIC AUDIT (POSTE vs SUPABASE + PASCOMA)
  // --------------------------------------------
  ipcMain.handle('telemetry:runForensicAudit', async () => {
    try {
      return await runForensicAudit({ uploadToCloud: true })
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('telemetry:fetchForensicAudits', async () => {
    try {
      return await fetchCloudForensicAudits()
    } catch (err: unknown) {
      return { success: false, audits: [], error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(
    'telemetry:exportForensicAudit',
    async (_, payload: { format: 'html' | 'json'; audits: ForensicAuditReport[] }) => {
      try {
        const format = payload?.format === 'json' ? 'json' : 'html'
        const audits = Array.isArray(payload?.audits) ? payload.audits : []
        const stamp = new Date().toISOString().slice(0, 10)
        const res = await dialog.showSaveDialog({
          title: 'Exporter le rapport forensique multi-postes',
          defaultPath: `audit-forensique-lms-${stamp}.${format}`,
          filters: [
            format === 'html'
              ? { name: 'Rapport HTML', extensions: ['html'] }
              : { name: 'Données JSON', extensions: ['json'] }
          ]
        })
        if (res.canceled || !res.filePath) return { success: false, canceled: true }
        const content =
          format === 'json' ? JSON.stringify(audits, null, 2) : renderForensicReportHtml(audits)
        fs.writeFileSync(res.filePath, content, 'utf-8')
        return { success: true, filePath: res.filePath }
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // --------------------------------------------
  // RUN DEEP CONVERGENCE (SNAPSHOT RECONCILIATION)
  // --------------------------------------------
  ipcMain.handle('sync:runDeepConvergence', async () => {
    return runDeepConvergence()
  })

  // --------------------------------------------
  // RECONCILIATION ASSISTANT (ORPHAN/FAILED RECORDS)
  // --------------------------------------------
  ipcMain.handle('sync:getReconciliationItems', async () => {
    const items = getReconciliationItems()
    return { success: true, items }
  })

  ipcMain.handle('sync:reconcileAttachStudent', async (_, queueId: number, targetStudentId: string) => {
    return reconcileAttachStudent(queueId, targetStudentId)
  })

  ipcMain.handle('sync:reconcileCreateMissingStudent', async (_, queueId: number, studentData: any) => {
    return reconcileCreateMissingStudent(queueId, studentData)
  })

  ipcMain.handle('sync:reconcileConvertToGeneralCash', async (_, queueId: number) => {
    return reconcileConvertToGeneralCash(queueId)
  })

  ipcMain.handle('sync:reconcileDiscardOrphan', async (_, queueId: number, reason: string) => {
    return reconcileDiscardOrphan(queueId, reason)
  })

  // --------------------------------------------
  // ASSISTANT DE REMÉDIATION INTERACTIF (SCAN + APPLICATION CONTRÔLÉE)
  // --------------------------------------------
  ipcMain.handle('sync:scanInconsistencies', async () => {
    const role = getCurrentUser()?.role
    if (role !== 'admin' && role !== 'direction') {
      return { success: false, error: 'Accès refusé : scan réservé à la Direction / Admin.' }
    }
    try {
      return await scanStationInconsistencies()
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return { success: false, error: msg }
    }
  })

  ipcMain.handle('sync:applyRemediation', async (_, action: string, params: Record<string, unknown>) => {
    const role = getCurrentUser()?.role
    if (role !== 'admin' && role !== 'direction') {
      return { success: false, error: 'Accès refusé : remédiation réservée à la Direction / Admin.' }
    }
    return applyRemediation(action, params || {})
  })
}
