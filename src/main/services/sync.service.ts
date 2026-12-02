import { createClient } from '@supabase/supabase-js'
import db from '../database/db'
import dotenv from 'dotenv'
import path from 'path'
import * as fs from 'fs'
import { app, BrowserWindow } from 'electron'
import { v4 as uuidv4 } from 'uuid'
import { LoggerService } from './logger.service'
import { TelemetryService, isNetworkOrOfflineError } from './telemetry.service'
import { computeRowFieldDiffs } from './field-comparator'

const isDev = !app.isPackaged
const candidateEnvPaths = [
  isDev ? path.join(process.cwd(), '.env') : path.join(process.resourcesPath, '.env'),
  path.join(process.cwd(), '.env'),
  path.join(process.resourcesPath || '', '.env'),
  path.join(app.getAppPath ? app.getAppPath() : process.cwd(), '.env')
]

for (const p of candidateEnvPaths) {
  try {
    if (p && fs.existsSync(p)) {
      dotenv.config({ path: p })
      break
    }
  } catch {}
}

// Supabase credentials MUST be provided by the .env file
const supabaseUrl = (process.env.SUPABASE_URL || '').trim()
const supabaseKey = (process.env.SUPABASE_ANON_KEY || '').trim()

let supabaseClient: any = null

if (supabaseUrl && supabaseKey) {
  try {
    supabaseClient = createClient(supabaseUrl, supabaseKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    })
  } catch (e) {
    console.error('Failed to initialize Supabase client:', e)
  }
} else {
  console.warn('Supabase credentials missing. Sync will be disabled.')
}

export const supabase = supabaseClient || {
  from: () => ({
    select: () => ({
      gt: () => ({
        order: () => ({
          range: () => Promise.resolve({ data: [], error: { message: 'Supabase non configuré' } })
        })
      }),
      eq: () => ({
        ilike: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null })
        }),
        maybeSingle: () => Promise.resolve({ data: null, error: null })
      }),
      ilike: () => Promise.resolve({ data: [], error: null }),
      limit: () => Promise.resolve({ data: [], error: { message: 'Supabase non configuré' } })
    }),
    upsert: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }),
    update: () => ({ eq: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }) }),
    delete: () => ({
      neq: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }),
      not: () => Promise.resolve({ error: { message: 'Supabase non configuré' } })
    })
  }),
  storage: {
    getBucket: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }),
    createBucket: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }),
    from: () => ({
      upload: () => Promise.resolve({ error: { message: 'Supabase non configuré' } }),
      getPublicUrl: () => ({ data: { publicUrl: '' } })
    })
  }
}

const SYNCABLE_TABLES = new Set([
  'users',
  'students',
  'student_fees',
  'student_payments',
  'personnel',
  'time_tracking',
  'daily_attendance',
  'personnel_absences',
  'salary_advances',
  'custom_deductions',
  'cash_journal',
  'subjects',
  'grades',
  'class_subjects',
  'parent_events',
  'event_payments',
  'bus_attendance',
  'canteen_attendance',
  'assessments',
  'settings',
  'cash_closures'
])

export const ALWAYS_FULL_PULL_TABLES = new Set([
  'parent_events',
  'subjects',
  'class_subjects',
  'cash_closures',
  'users'
])

export const LOCAL_ONLY_SETTINGS = new Set([
  'pos_station_code',
  'printer_name',
  'printer_copies',
  'email_logs',
  'email_last_sent_date',
  'forensic_audit_last_version',
  'last_executed_remote_command_id',
  'v252_deep_convergence_done'
])


export interface SyncProgress {
  phase: 'idle' | 'checking' | 'pushing' | 'pulling' | 'success' | 'error'
  current: number
  total: number
  percent: number
  message: string
  tableName?: string
  lastSync?: string
  pendingCount?: number
  errorCount?: number
}

let isSyncing = false

export function getIsSyncing(): boolean {
  return isSyncing
}

export function broadcastProgress(progress: SyncProgress): void {
  try {
    const windows = BrowserWindow.getAllWindows()
    windows.forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send('sync:progress', progress)
      }
    })
  } catch {
    // Ignore if window is unavailable
  }
}

/**
 * Health check to Supabase with latency measurement and progressive retry for unstable/slow connections
 */
export async function checkCloudHealth(timeoutMs: number = 15000): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  if (!supabaseUrl || !supabaseKey) {
    return { ok: false, error: 'Identifiants Supabase absents du fichier .env' }
  }

  const performCheck = async (timeout: number) => {
    const start = Date.now()
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeout)

    try {
      const { error } = (await (supabase
        .from('settings')
        .select('key')
        .limit(1) as any)
        .abortSignal(controller.signal)) as any

      clearTimeout(timeoutId)

      if (error) {
        // Direct fetch fallback in case PostgREST abort signal had an edge case
        try {
          const directRes = await fetch(`${supabaseUrl}/rest/v1/settings?select=key&limit=1`, {
            headers: {
              apikey: supabaseKey,
              Authorization: `Bearer ${supabaseKey}`
            },
            signal: AbortSignal.timeout(6000)
          })
          if (directRes.ok) {
            return { ok: true, latencyMs: Date.now() - start }
          }
        } catch {}
        return { ok: false, error: error.message || 'Erreur retournée par Supabase' }
      }

      return { ok: true, latencyMs: Date.now() - start }
    } catch (err: unknown) {
      clearTimeout(timeoutId)
      // Direct fetch fallback on caught error
      try {
        const directRes = await fetch(`${supabaseUrl}/rest/v1/settings?select=key&limit=1`, {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          },
          signal: AbortSignal.timeout(6000)
        })
        if (directRes.ok) {
          return { ok: true, latencyMs: Date.now() - start }
        }
      } catch {}
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, error: msg }
    }
  }

  let result = await performCheck(timeoutMs)
  // If first check failed due to timeout/abort/fetch error on weak connection, try 1 grace retry before declaring offline
  if (
    !result.ok &&
    (result.error?.toLowerCase().includes('abort') ||
      result.error?.toLowerCase().includes('timeout') ||
      result.error?.toLowerCase().includes('fetch'))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 800))
    const retryResult = await performCheck(10000)
    if (retryResult.ok) {
      return retryResult
    }
  }

  return result
}


/**
 * Retrieve queue status
 */
export function getSyncQueueStatus(): {
  pendingCount: number
  errorCount: number
  failedCount: number
  quarantinedCount: number
  lastSyncTime: string | null
} {
  try {
    const counts = db
      .prepare(
        `SELECT 
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
          SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END) as quarantined
         FROM sync_queue`
      )
      .get() as { pending: number | null; errors: number | null; failed: number | null; quarantined: number | null } | undefined

    const settingRow = db
      .prepare("SELECT value FROM settings WHERE key = 'last_sync_time'")
      .get() as { value: string } | undefined

    let lastSyncTime: string | null = null
    if (settingRow && settingRow.value) {
      try {
        lastSyncTime = JSON.parse(settingRow.value)
      } catch {
        lastSyncTime = settingRow.value
      }
    }

    return {
      pendingCount: counts?.pending || 0,
      errorCount: counts?.errors || 0,
      failedCount: counts?.failed || 0,
      quarantinedCount: counts?.quarantined || 0,
      lastSyncTime
    }
  } catch {
    return { pendingCount: 0, errorCount: 0, failedCount: 0, quarantinedCount: 0, lastSyncTime: null }
  }
}

/**
 * Retrieve failed, error or quarantined queue items
 */
export function getSyncQueueErrors(limit = 100) {
  try {
    return db
      .prepare(
        `SELECT id, table_name, record_id, action, status, error_message, created_at, COALESCE(updated_at, created_at) as updated_at
         FROM sync_queue
         WHERE status IN ('error', 'failed', 'skipped', 'quarantined')
         ORDER BY id DESC LIMIT ?`
      )
      .all(limit)
  } catch (err) {
    console.error('getSyncQueueErrors error:', err)
    return []
  }
}

/**
 * Reset all failed, error, and skipped records to pending for safe retry
 */
export function retrySyncErrors(): { changes: number } {
  try {
    const res = db
      .prepare(
        `UPDATE sync_queue
         SET status = 'pending', error_message = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE status IN ('error', 'failed', 'skipped', 'quarantined')`
      )
      .run()
    return { changes: res.changes }
  } catch {
    return { changes: 0 }
  }
}

/**
 * Quarantines all failed/skipped queue items, transmits error telemetry to Supabase,
 * and immediately triggers push for the remaining healthy items.
 */
export async function quarantineAndUnblockQueue(): Promise<{
  success: boolean
  quarantinedCount: number
  remainingPending: number
  message: string
}> {
  try {
    const failedItems = db
      .prepare(
        `SELECT id, table_name, record_id, error_message 
         FROM sync_queue 
         WHERE status IN ('error', 'failed', 'skipped')`
      )
      .all() as { id: number; table_name: string; record_id: string; error_message: string | null }[]

    const currentStatus = getSyncQueueStatus()

    // 1. Report each failed item to Supabase audit_logs via TelemetryService
    for (const item of failedItems) {
      await TelemetryService.reportSyncBlockage(
        item.table_name,
        item.record_id,
        item.error_message || 'Blocage persistant isolé par déblocage forcé',
        currentStatus.pendingCount
      )
    }

    // 2. Mark blocking rows as 'quarantined'
    const res = db
      .prepare(
        `UPDATE sync_queue 
         SET status = 'quarantined', updated_at = CURRENT_TIMESTAMP 
         WHERE status IN ('error', 'failed', 'skipped')`
      )
      .run()

    const remaining = (
      db.prepare(`SELECT COUNT(*) as c FROM sync_queue WHERE status = 'pending'`).get() as { c: number }
    ).c

    // 3. Immediately trigger background sync for the remaining healthy items
    syncWithCloud().catch((e) => console.error('Auto sync after unblock error:', e))

    return {
      success: true,
      quarantinedCount: res.changes,
      remainingPending: remaining,
      message: `${res.changes} élément(s) bloquant(s) mis en quarantaine et signalés au cloud. ${remaining} modification(s) en cours d'envoi.`
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      success: false,
      quarantinedCount: 0,
      remainingPending: 0,
      message: `Erreur lors du déblocage : ${msg}`
    }
  }
}

export interface ReconciliationItem {
  id: number
  table_name: string
  record_id: string
  action: string
  status: string
  error_message: string | null
  receipt_number?: string
  amount?: number
  date?: string
  created_by?: string
  student_id?: string
  student_name?: string
  class_name?: string
  description?: string
  created_at: string
  suggested_student?: {
    id: string
    name: string
    class_name: string
    registration_number?: string
    confidence: 'high' | 'medium'
  }
  duplicate_warning?: {
    existing_receipt?: string
    existing_date?: string
    existing_amount?: number
    existing_id?: string
  }
  is_orphan_unrecoverable?: boolean
}

/**
 * Retrieve all items in error, failed, or quarantined status for visual human reconciliation
 * with integrated Smart Decision Engine (auto-matches by student name & duplicate detection).
 */
export function getReconciliationItems(): ReconciliationItem[] {
  try {
    const rows = db
      .prepare(
        `SELECT id, table_name, record_id, action, status, error_message, data, created_at
         FROM sync_queue
         WHERE status IN ('error', 'failed', 'quarantined')
           AND table_name IN ('student_payments', 'cash_journal', 'event_payments', 'student_fees', 'parent_events', 'students')
         ORDER BY id DESC LIMIT 100`
      )
      .all() as Array<{
        id: number
        table_name: string
        record_id: string
        action: string
        status: string
        error_message: string | null
        data: string
        created_at: string
      }>

    const items: ReconciliationItem[] = []

    // Cache active students for fast name matching and suggestions
    const activeStudents = db
      .prepare('SELECT id, first_name, last_name, class, registration_number FROM students WHERE deleted = 0')
      .all() as Array<{ id: string; first_name: string; last_name: string; class: string; registration_number: string }>

    const normalize = (str: string) =>
      (str || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, ' ')
        .trim()

    for (const r of rows) {
      let parsedData: any = {}
      try {
        parsedData = typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {}
      } catch {
        parsedData = {}
      }

      let receiptNumber = parsedData.receipt_number
      let amount = parsedData.amount
      let date = parsedData.payment_date || parsedData.transaction_date || parsedData.created_at
      let createdBy = parsedData.created_by
      let studentId = parsedData.student_id || parsedData.related_student_id
      let studentName: string | undefined
      let className: string | undefined
      let description = parsedData.description || parsedData.notes

      // If missing from payload, inspect local SQLite table directly
      if (r.table_name === 'student_payments') {
        const localPay = db
          .prepare(
            'SELECT receipt_number, amount, payment_date, created_by, student_id, description FROM student_payments WHERE id = ?'
          )
          .get(r.record_id) as any
        if (localPay) {
          receiptNumber = receiptNumber || localPay.receipt_number
          amount = amount !== undefined ? amount : localPay.amount
          date = date || localPay.payment_date
          createdBy = createdBy || localPay.created_by
          studentId = studentId || localPay.student_id
          description = description || localPay.description
        }
      } else if (r.table_name === 'cash_journal') {
        const localCj = db
          .prepare(
            'SELECT receipt_number, amount, transaction_date, created_by, related_student_id, description FROM cash_journal WHERE id = ?'
          )
          .get(r.record_id) as any
        if (localCj) {
          receiptNumber = receiptNumber || localCj.receipt_number
          amount = amount !== undefined ? amount : localCj.amount
          date = date || localCj.transaction_date
          createdBy = createdBy || localCj.created_by
          studentId = studentId || localCj.related_student_id
          description = description || localCj.description
        }
      } else if (r.table_name === 'event_payments') {
        const localEp = db
          .prepare(
            'SELECT student_id, event_id, amount_due, amount_paid, payment_date FROM event_payments WHERE id = ?'
          )
          .get(r.record_id) as any
        if (localEp) {
          studentId = studentId || localEp.student_id
          amount = amount !== undefined ? amount : localEp.amount_paid
          date = date || localEp.payment_date
          const ev = db.prepare('SELECT name FROM parent_events WHERE id = ?').get(localEp.event_id) as
            | { name?: string }
            | undefined
          description =
            description ||
            `Participation événement${ev?.name ? ` : ${ev.name}` : ''} (dû ${localEp.amount_due}, payé ${localEp.amount_paid})`
        }
      }

      let studentExists = false
      if (studentId) {
        const localStudent = db
          .prepare('SELECT first_name, last_name, class FROM students WHERE id = ?')
          .get(studentId) as any
        if (localStudent) {
          studentExists = true
          studentName = `${localStudent.first_name || ''} ${localStudent.last_name || ''}`.trim()
          className = localStudent.class
        } else {
          studentName = `Élève ID: ${studentId} (Introuvable)`
        }
      }

      // --- SMART DECISION ENGINE ---
      // 1. Suggest matching student by analyzing description text
      let suggestedStudent: ReconciliationItem['suggested_student'] | undefined
      const normDesc = normalize(description || '')
      if (normDesc.length >= 4) {
        for (const st of activeStudents) {
          const normFirst = normalize(st.first_name || '')
          const normLast = normalize(st.last_name || '')
          const firstTokens = normFirst.split(' ').filter((t) => t.length >= 3)
          const lastTokens = normLast.split(' ').filter((t) => t.length >= 3)

          const firstMatch = firstTokens.length > 0 && firstTokens.some((t) => normDesc.includes(t))
          const lastMatch = lastTokens.length > 0 && lastTokens.some((t) => normDesc.includes(t))

          if (firstMatch && lastMatch) {
            suggestedStudent = {
              id: st.id,
              name: `${st.last_name} ${st.first_name}`.trim(),
              class_name: st.class,
              registration_number: st.registration_number,
              confidence: 'high'
            }
            break
          }
        }
      }

      // 2. Duplicate Detection: same student only (un montant/date identique entre
      // deux élèves différents n'est pas un doublon)
      let duplicateWarning: ReconciliationItem['duplicate_warning'] | undefined
      if (r.table_name === 'student_payments' && amount && studentId) {
        try {
          const dup = db
            .prepare(
              `SELECT id, receipt_number, payment_date, amount
               FROM student_payments
               WHERE id != ? AND student_id = ? AND amount = ? AND deleted = 0
                 AND (payment_date = ? OR (month IS NOT NULL AND month = ?))
               LIMIT 1`
            )
            .get(r.record_id, studentId, amount, date, parsedData.month || '') as any
          if (dup) {
            duplicateWarning = {
              existing_receipt: dup.receipt_number,
              existing_date: dup.payment_date,
              existing_amount: dup.amount,
              existing_id: dup.id
            }
          }
        } catch {}
      }

      // 3. Mark unrecoverable orphan if student missing everywhere and no suggestion found
      const isOrphanUnrecoverable = (!studentId || !studentExists) && !suggestedStudent

      items.push({
        id: r.id,
        table_name: r.table_name,
        record_id: r.record_id,
        action: r.action,
        status: r.status,
        error_message: r.error_message,
        receipt_number: receiptNumber,
        amount,
        date,
        created_by: createdBy,
        student_id: studentId,
        student_name: studentName,
        class_name: className,
        description,
        created_at: r.created_at,
        suggested_student: suggestedStudent,
        duplicate_warning: duplicateWarning,
        is_orphan_unrecoverable: isOrphanUnrecoverable
      })
    }

    return items
  } catch (err) {
    console.error('getReconciliationItems error:', err)
    return []
  }
}

/**
 * Re-links an orphan payment or cash_journal entry to an existing student
 */
export function reconcileAttachStudent(
  queueId: number,
  targetStudentId: string
): { success: boolean; message?: string; error?: string } {
  try {
    const queueItem = db
      .prepare('SELECT * FROM sync_queue WHERE id = ?')
      .get(queueId) as any
    if (!queueItem) {
      return { success: false, error: 'Enregistrement de file introuvable' }
    }

    const student = db
      .prepare('SELECT id, first_name, last_name, class FROM students WHERE id = ? AND deleted = 0')
      .get(targetStudentId) as any
    if (!student) {
      return { success: false, error: 'Élève cible introuvable' }
    }

    const nowIso = new Date().toISOString()

    if (queueItem.table_name === 'student_payments') {
      db.prepare(
        "UPDATE student_payments SET student_id = ?, sync_status = 'pending', updated_at = ? WHERE id = ?"
      ).run(targetStudentId, nowIso, queueItem.record_id)

      // Also update linked cash_journal if exists
      db.prepare(
        "UPDATE cash_journal SET related_student_id = ?, sync_status = 'pending', updated_at = ? WHERE related_payment_id = ?"
      ).run(targetStudentId, nowIso, queueItem.record_id)
    } else if (queueItem.table_name === 'cash_journal') {
      db.prepare(
        "UPDATE cash_journal SET related_student_id = ?, sync_status = 'pending', updated_at = ? WHERE id = ?"
      ).run(targetStudentId, nowIso, queueItem.record_id)
    }

    // Update queue item payload
    let parsedData: any = {}
    try {
      parsedData = JSON.parse(queueItem.data || '{}')
    } catch {
      parsedData = {}
    }

    if (queueItem.table_name === 'cash_journal') {
      parsedData.related_student_id = targetStudentId
    } else {
      parsedData.student_id = targetStudentId
    }
    parsedData.updated_at = nowIso

    db.prepare(
      `UPDATE sync_queue
       SET data = ?, status = 'pending', retry_count = 0, error_message = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(JSON.stringify(parsedData), queueId)

    // Ensure the target student is also in sync_queue to prevent foreign key errors on push
    try {
      const studentInQueue = db
        .prepare("SELECT 1 FROM sync_queue WHERE table_name = 'students' AND record_id = ?")
        .get(targetStudentId)
      if (!studentInQueue) {
        const fullStudent = db.prepare('SELECT * FROM students WHERE id = ?').get(targetStudentId) as any
        if (fullStudent) {
          const sPayload = { ...fullStudent }
          delete sPayload.sync_status
          addToSyncQueue('students', targetStudentId, 'create', sPayload)
        }
      }
    } catch {}

    // Audit log in settings_history
    try {
      db.prepare(
        `INSERT INTO settings_history (key, old_value, new_value, changed_by, created_at)
         VALUES (?, ?, ?, 'reconciliation_attach', CURRENT_TIMESTAMP)`
      ).run(
        `reconciliation:${queueItem.table_name}:${queueItem.record_id}`,
        queueItem.data,
        JSON.stringify(parsedData)
      )
    } catch {}

    // Immediately trigger sync
    syncWithCloud().catch((e) => console.error('Auto sync after attach error:', e))

    return { success: true, message: 'Écriture rattachée avec succès à l’élève !' }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg }
  }
}

/**
 * Reconciles an orphan entry by creating the missing student record first
 */
export function reconcileCreateMissingStudent(
  queueId: number,
  studentData: {
    first_name: string
    last_name: string
    class_name: string
    registration_number?: string
  }
): { success: boolean; message?: string; error?: string } {
  try {
    const queueItem = db.prepare('SELECT * FROM sync_queue WHERE id = ?').get(queueId) as any
    if (!queueItem) {
      return { success: false, error: 'Enregistrement de file introuvable' }
    }

    const newStudentId = uuidv4()
    const nowIso = new Date().toISOString()
    const currentYear = new Date().getFullYear().toString()
    const regNum = studentData.registration_number || `${currentYear}-${Math.floor(10000 + Math.random() * 90000)}`
    const studentClass = (studentData.class_name || (studentData as any).class || '').trim()

    // 1. Insert new student locally (Note: table column is 'class', not 'class_name')
    db.prepare(`
      INSERT INTO students (
        id, registration_number, first_name, last_name, class,
        enrollment_date, status, active, deleted, sync_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, date('now'), 'active', 1, 0, 'pending', ?, ?)
    `).run(
      newStudentId,
      regNum,
      studentData.first_name.trim(),
      studentData.last_name.trim(),
      studentClass,
      nowIso,
      nowIso
    )

    // 2. Queue student creation so parent is pushed before child
    addToSyncQueue('students', newStudentId, 'create', {
      id: newStudentId,
      registration_number: regNum,
      first_name: studentData.first_name.trim(),
      last_name: studentData.last_name.trim(),
      class: studentClass,
      enrollment_date: nowIso.split('T')[0],
      status: 'active',
      active: 1,
      deleted: 0,
      updated_at: nowIso
    })

    // 3. Attach orphan payment/cash to this new student
    const attachRes = reconcileAttachStudent(queueId, newStudentId)
    if (attachRes.success) {
      return { success: true, message: 'Fiche élève créée et écriture réconciliée avec succès !' }
    }
    return attachRes
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg }
  }
}

/**
 * Reclassifies an orphan student payment or cash item into a general cash transaction
 */
export function reconcileConvertToGeneralCash(
  queueId: number
): { success: boolean; message?: string; error?: string } {
  try {
    const queueItem = db.prepare('SELECT * FROM sync_queue WHERE id = ?').get(queueId) as any
    if (!queueItem) {
      return { success: false, error: 'Enregistrement introuvable' }
    }

    const nowIso = new Date().toISOString()

    if (queueItem.table_name === 'cash_journal') {
      db.prepare(`
        UPDATE cash_journal 
        SET related_student_id = NULL, department = 'general', sync_status = 'pending', updated_at = ?
        WHERE id = ?
      `).run(nowIso, queueItem.record_id)

      let parsedData: any = {}
      try {
        parsedData = JSON.parse(queueItem.data || '{}')
      } catch {}
      parsedData.related_student_id = null
      parsedData.department = 'general'
      parsedData.updated_at = nowIso

      db.prepare(`
        UPDATE sync_queue
        SET data = ?, status = 'pending', retry_count = 0, error_message = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(JSON.stringify(parsedData), queueId)
    } else if (queueItem.table_name === 'student_payments') {
      const localPay = db.prepare('SELECT * FROM student_payments WHERE id = ?').get(queueItem.record_id) as any
      if (localPay) {
        // Create matching general cash journal entry
        const cashId = uuidv4()
        db.prepare(`
          INSERT INTO cash_journal (
            id, transaction_date, amount, type, category,
            description, created_by, department, receipt_number, sync_status, created_at, updated_at
          ) VALUES (?, ?, ?, 'income', 'divers', ?, ?, 'general', ?, 'pending', ?, ?)
        `).run(
          cashId,
          localPay.payment_date || nowIso.split('T')[0],
          localPay.amount,
          `Recette diverse réconciliée (Reçu: ${localPay.receipt_number || 'N/A'})`,
          localPay.created_by || 'Système',
          localPay.receipt_number || null,
          nowIso,
          nowIso
        )

        addToSyncQueue('cash_journal', cashId, 'create', {
          id: cashId,
          transaction_date: localPay.payment_date || nowIso.split('T')[0],
          amount: localPay.amount,
          type: 'income',
          category: 'divers',
          description: `Recette diverse réconciliée (Reçu: ${localPay.receipt_number || 'N/A'})`,
          created_by: localPay.created_by || 'Système',
          department: 'general',
          receipt_number: localPay.receipt_number || null,
          updated_at: nowIso
        })

        // Soft-delete orphan payment locally and enqueue deletion for Supabase
        db.prepare("UPDATE student_payments SET deleted = 1, sync_status = 'pending', updated_at = ? WHERE id = ?").run(
          nowIso,
          queueItem.record_id
        )
        addToSyncQueue('student_payments', queueItem.record_id, 'delete', {
          id: queueItem.record_id,
          deleted: true,
          updated_at: nowIso
        })
      }

      // Mark queue item completed/synced
      db.prepare("UPDATE sync_queue SET status = 'synced', error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
        queueId
      )
    }

    syncWithCloud().catch((e) => console.error('Auto sync after convert to general cash error:', e))
    return { success: true, message: 'Écriture convertie en opération de caisse générale autonome !' }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg }
  }
}

/**
 * Discards an irrecoverable orphan queue item with full audit traceability
 */
export function reconcileDiscardOrphan(
  queueId: number,
  reason: string
): { success: boolean; message?: string; error?: string } {
  try {
    const queueItem = db.prepare('SELECT * FROM sync_queue WHERE id = ?').get(queueId) as any
    if (!queueItem) {
      return { success: false, error: 'Enregistrement introuvable' }
    }

    const nowIso = new Date().toISOString()

    // Save into settings_history
    try {
      db.prepare(
        `INSERT INTO settings_history (key, old_value, new_value, changed_by, created_at)
         VALUES (?, ?, ?, 'reconciliation_discard', CURRENT_TIMESTAMP)`
      ).run(
        `reconciliation:discarded:${queueItem.table_name}:${queueItem.record_id}`,
        queueItem.data,
        JSON.stringify({ reason, timestamp: nowIso })
      )
    } catch {}

    // Mark deleted in local table and enqueue deletion for Supabase
    try {
      db.prepare(`UPDATE ${queueItem.table_name} SET deleted = 1, sync_status = 'pending', updated_at = ? WHERE id = ?`).run(
        nowIso,
        queueItem.record_id
      )
      addToSyncQueue(queueItem.table_name, queueItem.record_id, 'delete', {
        id: queueItem.record_id,
        deleted: true,
        updated_at: nowIso
      })
    } catch {}

    // Mark completed in sync_queue
    db.prepare("UPDATE sync_queue SET status = 'synced', error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(queueId)

    syncWithCloud().catch((e) => console.error('Auto sync after discard error:', e))
    return { success: true, message: 'Écriture orpheline annulée et archivée avec succès !' }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg }
  }
}

/**
/**
 * Compaction de la file d'attente (Norme industrielle Outbox) :
 * Élimine tous les doublons dans sync_queue en ne conservant que l'entrée la plus récente
 * pour chaque couple (table_name, record_id). Empêche tout gonflement artificiel de la file.
 */
export function compactSyncQueue(): { deletedCount: number } {
  try {
    // 1. Purge all structural tables (class_subjects, subjects) from sync_queue
    db.prepare("DELETE FROM sync_queue WHERE table_name IN ('class_subjects', 'subjects')").run()
    db.prepare("UPDATE class_subjects SET sync_status = 'synced'").run()
    db.prepare("UPDATE subjects SET sync_status = 'synced'").run()

    // 2. Deduplicate active entries per (table_name, record_id) without purging quarantined items (AGENTS.md §4)
    const info = db.prepare(`
      DELETE FROM sync_queue 
      WHERE status IN ('pending', 'error', 'failed', 'quarantined')
        AND id NOT IN (
          SELECT MAX(id) FROM sync_queue 
          WHERE status IN ('pending', 'error', 'failed', 'quarantined')
          GROUP BY table_name, record_id
        )
    `).run()
    if (info.changes > 0) {
      console.log(`[Outbox Compaction] Purged ${info.changes} duplicate queue rows across stations.`)
    }
    return { deletedCount: info.changes }
  } catch (err) {
    console.warn('[Outbox Compaction] Error compacting queue:', err)
    return { deletedCount: 0 }
  }
}

/**
 * Add a record to the local sync queue (Norme ESN Idempotente).
 * S'il existe déjà une écriture non finalisée pour cet enregistrement, elle est mise à jour
 * avec le dernier payload au lieu de créer un doublon dans la file.
 */
export function addToSyncQueue(
  tableName: string,
  recordId: string,
  action: 'create' | 'update' | 'delete',
  data: any
): void {
  if (!SYNCABLE_TABLES.has(tableName)) {
    console.error(`Rejected unauthorized table for sync: ${tableName}`)
    return
  }
  try {
    const existing = db
      .prepare(
        `SELECT id, action FROM sync_queue 
         WHERE table_name = ? AND record_id = ? AND status IN ('pending', 'error', 'failed', 'quarantined')
         ORDER BY id DESC LIMIT 1`
      )
      .get(tableName, recordId) as { id: number; action: string } | undefined

    if (existing) {
      // Conserver l'action 'create' initiale si une mise à jour intervient avant l'envoi cloud
      const effectiveAction = existing.action === 'create' && action === 'update' ? 'create' : action
      db.prepare(
        `UPDATE sync_queue 
         SET action = ?, data = ?, status = 'pending', retry_count = 0, error_message = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(effectiveAction, JSON.stringify(data), existing.id)

      // Purger tout résidu orphelin pour ce record
      db.prepare(
        `DELETE FROM sync_queue 
         WHERE table_name = ? AND record_id = ? AND id != ? AND status IN ('pending', 'error', 'failed', 'quarantined')`
      ).run(tableName, recordId, existing.id)
    } else {
      db.prepare(
        `INSERT INTO sync_queue (table_name, record_id, action, data, status)
         VALUES (?, ?, ?, ?, 'pending')`
      ).run(tableName, recordId, action, JSON.stringify(data))
    }

    // Broadcast updated pending count to UI
    const status = getSyncQueueStatus()
    broadcastProgress({
      phase: isSyncing ? 'pushing' : 'idle',
      current: 0,
      total: status.pendingCount,
      percent: 0,
      message: `${status.pendingCount} modification(s) en attente`,
      pendingCount: status.pendingCount,
      errorCount: status.errorCount
    })
  } catch (error) {
    console.error('Error adding to sync queue:', error)
  }
}

/**
 * Fusion sécurisée de deux UUIDs d'un même élève (CAS A), commune au pull et à la convergence.
 * À appeler DANS une db.transaction(). Garanties :
 * - aucune violation UNIQUE (fees, grades, attendance) : déduplication déterministe ;
 * - les paiements identiques déjà présents sur la cible sont tombstonés avec leur miroir
 *   cash_journal (pas de double comptage), les autres sont réattribués et propagés ;
 * - event_payments réattribués (montants cumulés si collision sur le même événement) ;
 * - l'élève source est tombstoné et mis en file, jamais supprimé physiquement en local.
 */
export function mergeStudentRecordsSafe(
  oldId: string,
  newId: string,
  opts: { tombstoneSource?: boolean } = {}
): void {
  const nowIso = new Date().toISOString()
  const tombstone = (table: string, id: string): void => {
    db.prepare(
      `UPDATE ${table} SET deleted = 1, updated_at = ?, sync_status = 'pending' WHERE id = ?`
    ).run(nowIso, id)
    addToSyncQueue(table, id, 'delete', { id, deleted: true, updated_at: nowIso })
  }
  const moveRow = (table: string, row: any, fkCol: string): void => {
    db.prepare(
      `UPDATE ${table} SET ${fkCol} = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`
    ).run(newId, nowIso, row.id)
    addToSyncQueue(table, row.id, 'update', { ...row, [fkCol]: newId, updated_at: nowIso })
  }

  // 1. Paiements + miroirs cash_journal
  const oldPayments = db
    .prepare('SELECT * FROM student_payments WHERE student_id = ? AND deleted = 0')
    .all(oldId) as any[]
  for (const p of oldPayments) {
    // Compare aussi la description/libellé pour éviter de fusionner 2 articles d'uniforme distincts au même prix le même jour
    const twin = db
      .prepare(
        `SELECT id FROM student_payments
         WHERE student_id = ? AND deleted = 0 AND payment_type = ? AND amount = ?
           AND payment_date = ? AND COALESCE(month, '') = COALESCE(?, '')
           AND COALESCE(LOWER(TRIM(description)), '') = COALESCE(LOWER(TRIM(?)), '')
           AND id != ?`
      )
      .get(newId, p.payment_type, p.amount, p.payment_date, p.month, p.description || '', p.id) as any
    const mirrors = db
      .prepare('SELECT * FROM cash_journal WHERE related_payment_id = ? AND deleted = 0')
      .all(p.id) as any[]
    if (twin) {
      tombstone('student_payments', p.id)
      for (const m of mirrors) tombstone('cash_journal', m.id)
    } else {
      moveRow('student_payments', p, 'student_id')
      for (const m of mirrors) moveRow('cash_journal', m, 'related_student_id')
    }
  }
  const oldCash = db
    .prepare(
      `SELECT * FROM cash_journal WHERE related_student_id = ? AND deleted = 0
       AND (related_payment_id IS NULL OR related_payment_id = '')`
    )
    .all(oldId) as any[]
  for (const m of oldCash) moveRow('cash_journal', m, 'related_student_id')

  // 2. Fiches de frais : UNIQUE(student_id, school_year) — la cible conserve sa fiche
  const oldFees = db
    .prepare('SELECT * FROM student_fees WHERE student_id = ? AND deleted = 0')
    .all(oldId) as any[]
  for (const f of oldFees) {
    const target = db
      .prepare(
        'SELECT id FROM student_fees WHERE student_id = ? AND school_year = ? AND deleted = 0 AND id != ?'
      )
      .get(newId, f.school_year, f.id) as any
    if (target) tombstone('student_fees', f.id)
    else moveRow('student_fees', f, 'student_id')
  }

  // 3. Notes : UNIQUE(student_id, subject_id, school_year, term) — LWW, perdant tombstoné
  const oldGrades = db
    .prepare('SELECT * FROM grades WHERE student_id = ? AND deleted = 0')
    .all(oldId) as any[]
  for (const g of oldGrades) {
    const target = db
      .prepare(
        'SELECT id, updated_at FROM grades WHERE student_id = ? AND subject_id = ? AND school_year = ? AND term = ? AND deleted = 0 AND id != ?'
      )
      .get(newId, g.subject_id, g.school_year, g.term, g.id) as any
    if (target) {
      if (new Date(g.updated_at || 0).getTime() > new Date(target.updated_at || 0).getTime()) {
        tombstone('grades', target.id)
        moveRow('grades', g, 'student_id')
      } else {
        tombstone('grades', g.id)
      }
    } else {
      moveRow('grades', g, 'student_id')
    }
  }

  // 4. Présences bus/cantine : UNIQUE(student_id, attendance_date) — pas de colonne deleted,
  // la valeur la plus récente est conservée sur la ligne cible, le doublon est retiré et propagé.
  for (const tbl of ['bus_attendance', 'canteen_attendance']) {
    const rows = db
      .prepare(`SELECT * FROM ${tbl} WHERE student_id = ?`)
      .all(oldId) as any[]
    for (const a of rows) {
      const target = db
        .prepare(
          `SELECT id, updated_at, present FROM ${tbl} WHERE student_id = ? AND attendance_date = ? AND id != ?`
        )
        .get(newId, a.attendance_date, a.id) as any
      if (target) {
        if (new Date(a.updated_at || 0).getTime() > new Date(target.updated_at || 0).getTime()) {
          db.prepare(
            `UPDATE ${tbl} SET present = ?, updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ?`
          ).run(a.present, target.id)
          addToSyncQueue(tbl, target.id, 'update', {
            ...target,
            present: a.present,
            updated_at: nowIso
          })
        }
        db.prepare(`DELETE FROM ${tbl} WHERE id = ?`).run(a.id)
        addToSyncQueue(tbl, a.id, 'delete', { id: a.id })
      } else {
        moveRow(tbl, a, 'student_id')
      }
    }
  }

  // 5. event_payments : réattribution, cumul des montants si collision sur le même événement
  const oldEp = db
    .prepare('SELECT * FROM event_payments WHERE student_id = ?')
    .all(oldId) as any[]
  for (const ep of oldEp) {
    const target = db
      .prepare('SELECT * FROM event_payments WHERE student_id = ? AND event_id = ? AND id != ?')
      .get(newId, ep.event_id, ep.id) as any
    if (target) {
      const paidSum = Number(target.amount_paid || 0) + Number(ep.amount_paid || 0)
      const dueMax = Math.max(Number(target.amount_due || 0), Number(ep.amount_due || 0))
      const paidFlag = paidSum >= dueMax ? 1 : 0
      db.prepare(
        `UPDATE event_payments SET amount_paid = ?, amount_due = ?, paid = ?, updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ?`
      ).run(paidSum, dueMax, paidFlag, target.id)
      addToSyncQueue('event_payments', target.id, 'update', {
        ...target,
        amount_paid: paidSum,
        amount_due: dueMax,
        paid: paidFlag,
        updated_at: nowIso
      })
      db.prepare('DELETE FROM event_payments WHERE id = ?').run(ep.id)
      addToSyncQueue('event_payments', ep.id, 'delete', { id: ep.id })
    } else {
      moveRow('event_payments', ep, 'student_id')
    }
  }

  // 6. Élève source : tombstone propagée (jamais de DELETE physique local).
  // tombstoneSource=false : la fiche source a déjà été renommée vers newId (adoption push),
  // il ne reste plus de ligne oldId à tombstoner ni de file à purger.
  if (opts.tombstoneSource !== false) {
    db.prepare(
      `UPDATE students SET deleted = 1, updated_at = ?, sync_status = 'pending' WHERE id = ?`
    ).run(nowIso, oldId)
    addToSyncQueue('students', oldId, 'delete', { id: oldId, deleted: true, updated_at: nowIso })
    db.prepare(
      `DELETE FROM sync_queue WHERE table_name = 'students' AND record_id = ? AND action != 'delete' AND status IN ('pending', 'error')`
    ).run(oldId)
  }
}

/**
 * Auto-Heal Outbox: Scans local tables for records marked sync_status = 'pending'
 * that do not have an active entry in sync_queue. This self-healing routine ensures
 * that any record modified offline, in older versions, or during unqueued transactions
 * (like user account modifications or migrated payments) is automatically enqueued and pushed.
 */
export function reconcilePendingOutbox(): number {
  let enqueuedCount = 0

  // 1. Compacter d'abord la file d'attente pour éliminer les doublons accumulés
  compactSyncQueue()

  // 2. Réévaluer les éléments passés en 'failed' pour leur donner une chance d'auto-guérison
  try {
    const failedRows = db
      .prepare("SELECT count(*) as count FROM sync_queue WHERE status = 'failed'")
      .get() as { count: number }
    if (failedRows && failedRows.count > 0) {
      db.prepare(`
        UPDATE sync_queue 
        SET status = 'pending', retry_count = 0, error_message = NULL, updated_at = CURRENT_TIMESTAMP 
        WHERE status = 'failed'
      `).run()
      console.log(`[Auto-Heal Outbox] Reset ${failedRows.count} failed queue items to pending for auto-healing retry.`)
    }
  } catch (resetErr) {
    console.warn('[Auto-Heal Outbox] Could not reset failed queue items:', resetErr)
  }

  const tables = Array.from(SYNCABLE_TABLES).filter((t) => t !== 'settings')

  for (const table of tables) {
    try {
      const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all() as any[]
      const hasSyncStatus = tableInfo.some((col) => col.name === 'sync_status')
      if (!hasSyncStatus) continue

      // Discover genuine unqueued pending modifications without cosmetic 'synced' forcing
      const pendingRows = db
        .prepare(
          `SELECT * FROM ${table} 
           WHERE sync_status = 'pending' 
             AND id NOT IN (
               SELECT record_id FROM sync_queue 
               WHERE table_name = ? AND status IN ('pending', 'error', 'quarantined', 'failed')
             )
           LIMIT 100`
        )
        .all(table) as any[]

      for (const row of pendingRows) {
        const action = row.deleted ? 'delete' : 'update'
        const payload = { ...row }
        delete payload.sync_status
        addToSyncQueue(table, row.id, action, payload)
        enqueuedCount++
      }
    } catch (err) {
      console.warn(`[Auto-Heal Outbox] Could not reconcile pending rows for table ${table}:`, err)
    }
  }

  if (enqueuedCount > 0) {
    console.log(`[Auto-Heal Outbox] Discovered and enqueued ${enqueuedCount} genuine pending record(s) for cloud synchronization.`)
  }
  return enqueuedCount
}

/**
 * Deep Convergence Engine (Norme ESN Snapshot Parity) :
 * Scanne l'état exact de Supabase et aligne la base locale SQLite :
 * 1. Tombstone alignment : Aligne tous les enregistrements marqués deleted=true dans Supabase sur SQLite
 * 2. Active record fill : Télécharge tout élève actif dans Supabase absent de SQLite
 * 3. Compacte et dédoublonne la file d'attente locale sync_queue
 * 4. Met à jour le heartbeat poste immédiatement
 */
export async function runDeepConvergence(): Promise<{
  success: boolean
  aligned: {
    studentsDeleted: number
    paymentsDeleted: number
    cashDeleted: number
    feesDeleted: number
    feesImported: number
    eventsDeleted: number
    eventsImported: number
    personnelDeleted: number
    personnelImported: number
    closuresImported: number
    usersDeleted: number
    studentsCreated: number
    subjectsAligned: number
    queueCompacted: number
    paymentsImported: number
    cashImported: number
    captivePaymentsEnqueued: number
    captiveCashEnqueued: number
    captiveFeesEnqueued: number
  }
  error?: string
}> {
  const result = {
    studentsDeleted: 0,
    paymentsDeleted: 0,
    cashDeleted: 0,
    feesDeleted: 0,
    feesImported: 0,
    eventsDeleted: 0,
    eventsImported: 0,
    personnelDeleted: 0,
    personnelImported: 0,
    closuresImported: 0,
    usersDeleted: 0,
    studentsCreated: 0,
    subjectsAligned: 0,
    queueCompacted: 0,
    paymentsImported: 0,
    cashImported: 0,
    captivePaymentsEnqueued: 0,
    captiveCashEnqueued: 0,
    captiveFeesEnqueued: 0
  }

  if (!supabaseUrl || !supabaseKey) {
    return { success: false, aligned: result, error: 'Supabase non configuré' }
  }

  const fetchAllDeletedIds = async (tableName: string): Promise<Array<{ id: string; updated_at?: string }>> => {
    const rows: Array<{ id: string; updated_at?: string }> = []
    let page = 0
    while (true) {
      const from = page * 1000
      const { data, error } = await supabase
        .from(tableName)
        .select('id, updated_at')
        .eq('deleted', true)
        .order('id', { ascending: true })
        .range(from, from + 999)
      if (error || !data || data.length === 0) break
      rows.push(...data)
      if (data.length < 1000) break
      page++
    }
    return rows
  }

  const fetchAllRemoteRows = async (
    tableName: string,
    selectCols: string,
    filterActive: boolean
  ): Promise<any[]> => {
    const rows: any[] = []
    let page = 0
    while (true) {
      const from = page * 1000
      let q = supabase.from(tableName).select(selectCols)
      if (filterActive) q = q.eq('deleted', false)
      const { data, error } = await q.order('id', { ascending: true }).range(from, from + 999)
      if (error || !data || data.length === 0) break
      rows.push(...data)
      if (data.length < 1000) break
      page++
    }
    return rows
  }

  const insertMissingRowsFromCloud = (
    tableName: string,
    remoteRows: any[],
    hasDeletedCol: boolean = true
  ): number => {
    if (!remoteRows.length) return 0
    const colNames = new Set(
      (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((c) => c.name)
    )
    let imported = 0
    const tx = db.transaction((list: any[]) => {
      for (const row of list) {
        const local = db.prepare(`SELECT id FROM ${tableName} WHERE id = ?`).get(row.id)
        if (!local) {
          const toSave: any = { ...row, sync_status: 'synced' }
          if (hasDeletedCol) toSave.deleted = 0
          for (const k of Object.keys(toSave)) {
            if (!colNames.has(k)) {
              delete toSave[k]
              continue
            }
            const v = toSave[k]
            if (typeof v === 'boolean') toSave[k] = v ? 1 : 0
            else if (typeof v === 'object' && v !== null) toSave[k] = JSON.stringify(v)
          }
          const cols = Object.keys(toSave)
          const placeholders = cols.map(() => '?').join(', ')
          const info = db
            .prepare(`INSERT OR IGNORE INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders})`)
            .run(...cols.map((k) => toSave[k]))
          imported += info.changes
        }
      }
    })
    tx(remoteRows)
    return imported
  }

  try {
    // 0. Compact local outbox queue first (sans purger les quarantaines)
    const compRes = compactSyncQueue()
    result.queueCompacted = compRes.deletedCount

    // 1. Align deleted tombstones from Supabase (paginé > 1000 lignes)
    const [delStudents, delPayments, delCash, delFees, delEventPayments, delPersonnel, delSubs, delUsers] =
      await Promise.all([
        fetchAllDeletedIds('students'),
        fetchAllDeletedIds('student_payments'),
        fetchAllDeletedIds('cash_journal'),
        fetchAllDeletedIds('student_fees'),
        fetchAllDeletedIds('event_payments'),
        fetchAllDeletedIds('personnel'),
        fetchAllDeletedIds('subjects'),
        fetchAllDeletedIds('users')
      ])

    const applyTombstones = db.transaction(() => {
      const hasUnresolved = (tbl: string, id: string) =>
        Boolean(
          db
            .prepare(
              `SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('pending','error','quarantined','failed') AND action != 'delete'`
            )
            .get(tbl, id)
        )

      for (const s of delStudents) {
        if (hasUnresolved('students', s.id)) continue
        const activeChildren = db
          .prepare('SELECT COUNT(*) as c FROM student_payments WHERE student_id = ? AND deleted = 0')
          .get(s.id) as { c: number }
        if (activeChildren.c > 0) continue
        const info = db
          .prepare("UPDATE students SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(s.updated_at || new Date().toISOString(), s.id)
        result.studentsDeleted += info.changes
      }
      for (const p of delPayments) {
        if (hasUnresolved('student_payments', p.id)) continue
        const info = db
          .prepare("UPDATE student_payments SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(p.updated_at || new Date().toISOString(), p.id)
        result.paymentsDeleted += info.changes
      }
      for (const cj of delCash) {
        if (hasUnresolved('cash_journal', cj.id)) continue
        const info = db
          .prepare("UPDATE cash_journal SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(cj.updated_at || new Date().toISOString(), cj.id)
        result.cashDeleted += info.changes
      }
      for (const f of delFees) {
        if (hasUnresolved('student_fees', f.id)) continue
        const info = db
          .prepare("UPDATE student_fees SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(f.updated_at || new Date().toISOString(), f.id)
        result.feesDeleted += info.changes
      }
      for (const ep of delEventPayments) {
        if (hasUnresolved('event_payments', ep.id)) continue
        const info = db
          .prepare("UPDATE event_payments SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(ep.updated_at || new Date().toISOString(), ep.id)
        result.eventsDeleted += info.changes
      }
      for (const pe of delPersonnel) {
        if (hasUnresolved('personnel', pe.id)) continue
        const info = db
          .prepare("UPDATE personnel SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(pe.updated_at || new Date().toISOString(), pe.id)
        result.personnelDeleted += info.changes
      }
      for (const sub of delSubs) {
        const info = db
          .prepare("UPDATE subjects SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(sub.updated_at || new Date().toISOString(), sub.id)
        result.subjectsAligned += info.changes
      }
      for (const u of delUsers) {
        const info = db
          .prepare("UPDATE users SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0")
          .run(u.updated_at || new Date().toISOString(), u.id)
        result.usersDeleted += info.changes
      }
    })
    applyTombstones()

    // 2. Fetch missing active students (paginé > 1000)
    const remoteActiveStudents = await fetchAllRemoteRows('students', '*', true)
    if (remoteActiveStudents.length > 0) {
      const insertMissingStudents = db.transaction(() => {
        for (const st of remoteActiveStudents) {
          const local = db.prepare('SELECT id, deleted, updated_at FROM students WHERE id = ?').get(st.id) as any
          if (!local) {
            const { search_text, ...recordToSave } = st
            recordToSave.sync_status = 'synced'
            recordToSave.deleted = 0

            // Anti-collision check for registration_number in Deep Convergence
            if (recordToSave.registration_number) {
              const existingWithReg = db
                .prepare('SELECT id, first_name, last_name, registration_number FROM students WHERE registration_number = ? AND id != ?')
                .get(recordToSave.registration_number, st.id) as any

              if (existingWithReg) {
                const sameName =
                  (existingWithReg.first_name || '').trim().toLowerCase() === (recordToSave.first_name || '').trim().toLowerCase() &&
                  (existingWithReg.last_name || '').trim().toLowerCase() === (recordToSave.last_name || '').trim().toLowerCase()

                if (sameName) {
                  mergeStudentRecordsSafe(existingWithReg.id, st.id)
                } else {
                  const yearPrefix = (recordToSave.registration_number.match(/^(\d{4})/) || [null, new Date().getFullYear().toString()])[1]
                  const maxLocal = db.prepare(`
                    SELECT MAX(CAST(SUBSTR(registration_number, 6) AS INTEGER)) as max_num 
                    FROM students 
                    WHERE registration_number LIKE ?
                  `).get(`${yearPrefix}-%`) as { max_num: number | null } | undefined
                  const nextNum = (maxLocal?.max_num || 0) + 1
                  const newRegNum = `${yearPrefix}-${String(nextNum).padStart(5, '0')}`
                  db.prepare("UPDATE students SET registration_number = ?, sync_status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                    .run(newRegNum, existingWithReg.id)
                  addToSyncQueue('students', existingWithReg.id, 'update', {
                    ...existingWithReg,
                    registration_number: newRegNum,
                    updated_at: new Date().toISOString()
                  })
                }
              }
            }

            const cols = Object.keys(recordToSave)
            const placeholders = cols.map(() => '?').join(', ')
            const values = cols.map((k) => {
              const v = recordToSave[k]
              if (typeof v === 'boolean') return v ? 1 : 0
              if (typeof v === 'object' && v !== null) return JSON.stringify(v)
              return v
            })
            db.prepare(`INSERT OR REPLACE INTO students (${cols.join(', ')}) VALUES (${placeholders})`).run(...values)
            result.studentsCreated++
          } else if (local.deleted === 1) {
            const localTs = new Date(local.updated_at || '2000-01-01').getTime()
            const remoteTs = new Date(st.updated_at || '2000-01-01').getTime()
            if (remoteTs >= localTs) {
              db.prepare("UPDATE students SET deleted = 0, sync_status = 'synced' WHERE id = ?").run(st.id)
              result.studentsCreated++
            }
          }
        }
      })
      insertMissingStudents()
    }

    // 2.5 Align local subjects
    const remoteSubjects = await fetchAllRemoteRows('subjects', 'id, name', true)
    if (remoteSubjects.length > 0) {
      const alignSubjectsTx = db.transaction(() => {
        for (const remSub of remoteSubjects) {
          const localSameName = db
            .prepare('SELECT id, name FROM subjects WHERE lower(trim(name)) = lower(trim(?)) AND id != ?')
            .get(remSub.name, remSub.id) as any
          if (localSameName) {
            const oldId = localSameName.id
            const newId = remSub.id
            db.prepare("UPDATE subjects SET id = ?, sync_status = 'synced' WHERE id = ?").run(newId, oldId)
            db.prepare('UPDATE class_subjects SET subject_id = ? WHERE subject_id = ?').run(newId, oldId)
            db.prepare('UPDATE grades SET subject_id = ? WHERE subject_id = ?').run(newId, oldId)
            db.prepare("DELETE FROM sync_queue WHERE table_name = 'subjects' AND record_id = ?").run(oldId)
            result.subjectsAligned++
          }
        }
      })
      alignSubjectsTx()
    }

    // 2.5b Align local users by username (évite les divergences UUID inter-postes comme dinah-compta)
    const remoteUsers = await fetchAllRemoteRows('users', '*', true)
    if (remoteUsers.length > 0) {
      db.pragma('foreign_keys = OFF')
      try {
        const alignUsersTx = db.transaction(() => {
          for (const remU of remoteUsers) {
            const localSameUser = db
              .prepare('SELECT id, username FROM users WHERE lower(trim(username)) = lower(trim(?)) AND id != ?')
              .get(remU.username, remU.id) as { id: string; username: string } | undefined
            if (localSameUser) {
              const oldId = localSameUser.id
              const newId = remU.id
              const conflictId = db.prepare('SELECT id FROM users WHERE id = ?').get(newId)
              if (!conflictId) {
                try {
                  db.prepare('UPDATE sessions SET user_id = ? WHERE user_id = ?').run(newId, oldId)
                } catch {}
                try {
                  db.prepare('UPDATE audit_logs SET user_id = ? WHERE user_id = ?').run(newId, oldId)
                } catch {}
                db.prepare("UPDATE users SET id = ?, sync_status = 'synced' WHERE id = ?").run(newId, oldId)
                db.prepare("DELETE FROM sync_queue WHERE table_name = 'users' AND record_id = ?").run(oldId)
              }
            }
          }
        })
        alignUsersTx()
      } finally {
        db.pragma('foreign_keys = ON')
      }
      insertMissingRowsFromCloud('users', remoteUsers, true)
    }

    // 2.6 Deep Pull paginé de toutes les tables critiques (sans doublon de code)
    const remoteEvents = await fetchAllRemoteRows('parent_events', '*', true)
    insertMissingRowsFromCloud('parent_events', remoteEvents, true)

    const remotePayments = await fetchAllRemoteRows('student_payments', '*', true)
    result.paymentsImported += insertMissingRowsFromCloud('student_payments', remotePayments, true)

    const remoteCash = await fetchAllRemoteRows('cash_journal', '*', true)
    result.cashImported += insertMissingRowsFromCloud('cash_journal', remoteCash, true)

    // 2.6b Convergence monotone des compteurs d'impression (MAX(local, cloud) sans arbitrage humain)
    const convergePrintTracking = async (tbl: 'student_payments' | 'cash_journal', rRows: any[]) => {
      if (!rRows.length) return
      const localMap = new Map<string, { print_count: number; last_printed_at: string | null; last_printed_by: string | null }>()
      for (const lr of db.prepare(`SELECT id, print_count, last_printed_at, last_printed_by FROM ${tbl} WHERE deleted = 0`).all() as any[]) {
        localMap.set(String(lr.id), {
          print_count: Number(lr.print_count || 0),
          last_printed_at: lr.last_printed_at ? String(lr.last_printed_at) : null,
          last_printed_by: lr.last_printed_by ? String(lr.last_printed_by) : null
        })
      }
      const pullUpdates: Array<{ id: string; pc: number; at: string | null; by: string | null }> = []
      const pushUpdates: Array<{ id: string; pc: number; at: string | null; by: string | null }> = []
      for (const cr of rRows) {
        const loc = localMap.get(String(cr.id))
        if (!loc) continue
        const cPc = Number(cr.print_count || 0)
        const cAt = cr.last_printed_at ? String(cr.last_printed_at) : null
        const cBy = cr.last_printed_by ? String(cr.last_printed_by) : null
        if (cPc > loc.print_count || (cPc === loc.print_count && cPc > 0 && cAt && !loc.last_printed_at)) {
          pullUpdates.push({ id: String(cr.id), pc: Math.max(cPc, loc.print_count), at: cAt || loc.last_printed_at, by: cBy || loc.last_printed_by })
        } else if (loc.print_count > cPc || (loc.print_count === cPc && loc.print_count > 0 && loc.last_printed_at && !cAt)) {
          pushUpdates.push({ id: String(cr.id), pc: loc.print_count, at: loc.last_printed_at || cAt, by: loc.last_printed_by || cBy })
        }
      }
      if (pullUpdates.length > 0) {
        const pullTx = db.transaction(() => {
          const stmt = db.prepare(`UPDATE ${tbl} SET print_count = ?, last_printed_at = ?, last_printed_by = ? WHERE id = ?`)
          for (const u of pullUpdates) stmt.run(u.pc, u.at, u.by, u.id)
        })
        pullTx()
      }
      const nowIsoPrint = new Date().toISOString()
      for (const u of pushUpdates.slice(0, 200)) {
        await supabase
          .from(tbl)
          .update({ print_count: u.pc, last_printed_at: u.at, last_printed_by: u.by, updated_at: nowIsoPrint })
          .eq('id', u.id)
          .eq('deleted', false)
      }
    }
    await convergePrintTracking('student_payments', remotePayments).catch(() => {})
    await convergePrintTracking('cash_journal', remoteCash).catch(() => {})

    const remoteFees = await fetchAllRemoteRows('student_fees', '*', true)
    result.feesImported += insertMissingRowsFromCloud('student_fees', remoteFees, true)

    const remoteEventPayments = await fetchAllRemoteRows('event_payments', '*', true)
    result.eventsImported += insertMissingRowsFromCloud('event_payments', remoteEventPayments, true)

    const remotePersonnel = await fetchAllRemoteRows('personnel', '*', true)
    result.personnelImported += insertMissingRowsFromCloud('personnel', remotePersonnel, true)

    const remoteClosures = await fetchAllRemoteRows('cash_closures', '*', false)
    result.closuresImported += insertMissingRowsFromCloud('cash_closures', remoteClosures, false)

    // 2.8 Captive Outbox Healer (toutes tables financières & fiches) :
    // N'enfile un élément local absent du Cloud QUE s'il n'est ni déjà supprimé côté Cloud,
    // ni en collision sur une contrainte unique existante, ni déjà géré dans la file/quarantaine.
    try {
      const [allCloudStudentIds, allCloudPaymentIds, allCloudCashIds, cloudFeeMeta, cloudEpMeta, cloudClosureIds] =
        await Promise.all([
          fetchAllRemoteRows('students', 'id', false).then((r) => new Set(r.map((x) => x.id))),
          fetchAllRemoteRows('student_payments', 'id', false).then((r) => new Set(r.map((x) => x.id))),
          fetchAllRemoteRows('cash_journal', 'id', false).then((r) => new Set(r.map((x) => x.id))),
          fetchAllRemoteRows('student_fees', 'id, student_id, school_year, deleted', false),
          fetchAllRemoteRows('event_payments', 'id, event_id, student_id, deleted', false),
          fetchAllRemoteRows('cash_closures', 'id', false).then((r) => new Set(r.map((x) => x.id)))
        ])

      const delStudentSet = new Set(delStudents.map((d) => d.id))
      const delPaymentSet = new Set(delPayments.map((d) => d.id))
      const delCashSet = new Set(delCash.map((d) => d.id))
      const cloudFeeIds = new Set(cloudFeeMeta.map((f) => f.id))
      const cloudActiveFeePairs = new Set(
        cloudFeeMeta.filter((f) => !f.deleted).map((f) => `${f.student_id}|${String(f.school_year || '').replace(/['"]/g, '').trim()}`)
      )
      const cloudEpIds = new Set(cloudEpMeta.map((e) => e.id))
      const cloudActiveEpPairs = new Set(
        cloudEpMeta.filter((e) => !e.deleted).map((e) => `${e.event_id}|${e.student_id}`)
      )

      const hasQuarantinedOrFailed = (tbl: string, rid: string) =>
        Boolean(
          db
            .prepare("SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('quarantined','failed','error')")
            .get(tbl, rid)
        )

      for (const s of db.prepare('SELECT * FROM students WHERE deleted = 0').all() as any[]) {
        if (allCloudStudentIds.has(s.id) || delStudentSet.has(s.id) || hasQuarantinedOrFailed('students', s.id)) continue
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'students' AND record_id = ? AND status = 'pending'").get(s.id)
        if (!activePending) {
          const payload = { ...s }
          delete payload.sync_status
          addToSyncQueue('students', s.id, 'create', payload)
          db.prepare("UPDATE students SET sync_status = 'pending' WHERE id = ?").run(s.id)
          result.studentsCreated++
        }
      }

      for (const p of db.prepare('SELECT * FROM student_payments WHERE deleted = 0').all() as any[]) {
        if (allCloudPaymentIds.has(p.id) || delPaymentSet.has(p.id) || hasQuarantinedOrFailed('student_payments', p.id)) continue
        if (p.student_id && !allCloudStudentIds.has(p.student_id)) {
          const localStudent = db.prepare('SELECT * FROM students WHERE id = ? AND deleted = 0').get(p.student_id) as any
          if (localStudent && !db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'students' AND record_id = ? AND status = 'pending'").get(localStudent.id)) {
            const sPayload = { ...localStudent }
            delete sPayload.sync_status
            addToSyncQueue('students', localStudent.id, 'create', sPayload)
            db.prepare("UPDATE students SET sync_status = 'pending' WHERE id = ?").run(localStudent.id)
          }
        }
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'student_payments' AND record_id = ? AND status = 'pending'").get(p.id)
        if (!activePending) {
          const payload = { ...p }
          delete payload.sync_status
          addToSyncQueue('student_payments', p.id, 'create', payload)
          db.prepare("UPDATE student_payments SET sync_status = 'pending' WHERE id = ?").run(p.id)
          result.captivePaymentsEnqueued++
        }
      }

      for (const c of db.prepare('SELECT * FROM cash_journal WHERE deleted = 0').all() as any[]) {
        if (allCloudCashIds.has(c.id) || delCashSet.has(c.id) || hasQuarantinedOrFailed('cash_journal', c.id)) continue
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'cash_journal' AND record_id = ? AND status = 'pending'").get(c.id)
        if (!activePending) {
          const payload = { ...c }
          delete payload.sync_status
          addToSyncQueue('cash_journal', c.id, 'create', payload)
          db.prepare("UPDATE cash_journal SET sync_status = 'pending' WHERE id = ?").run(c.id)
          result.captiveCashEnqueued++
        }
      }

      for (const f of db.prepare('SELECT * FROM student_fees WHERE deleted = 0').all() as any[]) {
        if (cloudFeeIds.has(f.id) || hasQuarantinedOrFailed('student_fees', f.id)) continue
        const pairKey = `${f.student_id}|${String(f.school_year || '').replace(/['"]/g, '').trim()}`
        // Si le Cloud détient déjà une fiche active pour (student_id, school_year), ne pas provoquer 23505 :
        // ce cas relève du rapprochement duplicate_fee dans l'Assistant.
        if (cloudActiveFeePairs.has(pairKey)) continue
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'student_fees' AND record_id = ? AND status = 'pending'").get(f.id)
        if (!activePending) {
          const payload = { ...f }
          delete payload.sync_status
          addToSyncQueue('student_fees', f.id, 'create', payload)
          db.prepare("UPDATE student_fees SET sync_status = 'pending' WHERE id = ?").run(f.id)
          result.captiveFeesEnqueued++
        }
      }

      for (const ep of db.prepare('SELECT * FROM event_payments WHERE deleted = 0').all() as any[]) {
        if (cloudEpIds.has(ep.id) || hasQuarantinedOrFailed('event_payments', ep.id)) continue
        if (cloudActiveEpPairs.has(`${ep.event_id}|${ep.student_id}`)) continue
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'event_payments' AND record_id = ? AND status = 'pending'").get(ep.id)
        if (!activePending) {
          const payload = { ...ep }
          delete payload.sync_status
          addToSyncQueue('event_payments', ep.id, 'create', payload)
          db.prepare("UPDATE event_payments SET sync_status = 'pending' WHERE id = ?").run(ep.id)
        }
      }

      for (const cc of db.prepare('SELECT * FROM cash_closures').all() as any[]) {
        if (cloudClosureIds.has(cc.id) || hasQuarantinedOrFailed('cash_closures', cc.id)) continue
        const activePending = db.prepare("SELECT 1 FROM sync_queue WHERE table_name = 'cash_closures' AND record_id = ? AND status = 'pending'").get(cc.id)
        if (!activePending) {
          const payload = { ...cc }
          delete payload.sync_status
          addToSyncQueue('cash_closures', cc.id, 'create', payload)
          db.prepare("UPDATE cash_closures SET sync_status = 'pending' WHERE id = ?").run(cc.id)
        }
      }
    } catch (captiveErr) {
      console.warn('[Deep Convergence] Notice on captive check:', captiveErr)
    }

    // 3. Pull intégral avec préservation stricte des divergences locales plus récentes
    await pullRemoteChanges(true)

    // 4. Publish heartbeat immediately to reflect clean counts on the matrix dashboard
    await TelemetryService.publishWorkstationHeartbeat().catch(() => {})

    console.log(`[Deep Convergence] Completed successfully:`, result)
    return { success: true, aligned: result }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Deep Convergence] Error:', err)
    return { success: false, aligned: result, error: msg }
  }
}

/**
 * Checks for and executes remote admin commands broadcast from the central dashboard
 */
export async function executeRemoteCommandsIfAny(): Promise<boolean> {
  if (!supabaseUrl || !supabaseKey) return false
  try {
    const { data: cmdLogs } = await supabase
      .from('audit_logs')
      .select('*')
      .eq('action', 'station_command')
      .eq('table_name', 'telemetry')
      .order('id', { ascending: false })
      .limit(1)

    if (!cmdLogs || cmdLogs.length === 0) return false

    const latestCmd = cmdLogs[0]
    const lastExecutedRow = db
      .prepare("SELECT value FROM settings WHERE key = 'last_executed_remote_command_id'")
      .get() as { value?: string } | undefined
    const lastExecutedId = Number(lastExecutedRow?.value || 0)

    if (latestCmd.id > lastExecutedId) {
      let parsed: any = {}
      try {
        parsed = typeof latestCmd.new_value === 'string' ? JSON.parse(latestCmd.new_value) : latestCmd.new_value
      } catch {
        parsed = {}
      }

      console.log(`[Remote Command] Discovered pending command #${latestCmd.id}: ${parsed.command}`)

      if (parsed.command === 'reconcile_all') {
        await runDeepConvergence()
        reconcilePendingOutbox()
      } else if (parsed.command === 'forensic_audit_all') {
        const { runForensicAudit } = await import('./forensic-audit.service')
        await runForensicAudit({ uploadToCloud: true }).catch((e) =>
          console.warn('[Remote Command] forensic_audit_all error:', e)
        )
      }

      // Mark command executed locally
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('last_executed_remote_command_id', ?, CURRENT_TIMESTAMP)"
      ).run(String(latestCmd.id))

      return true
    }
  } catch (cmdErr) {
    console.warn('[Remote Command] Error polling command:', cmdErr)
  }
  return false
}

/**
 * Main sync function (called manually via button or periodically)
 */
export async function syncWithCloud(forceFullSync: boolean = false) {
  if (isSyncing) {
    return { success: false, reason: 'already_syncing' }
  }

  // Poll and execute any remote command from admin
  await executeRemoteCommandsIfAny().catch(() => {})

  if (!supabaseUrl || !supabaseKey) {
    broadcastProgress({
      phase: 'error',
      current: 0,
      total: 0,
      percent: 0,
      message: 'Supabase non configuré (.env manquant)'
    })
    return { success: false, reason: 'config_missing' }
  }

  isSyncing = true

  try {
    const queueStatus = getSyncQueueStatus()
    broadcastProgress({
      phase: 'checking',
      current: 0,
      total: queueStatus.pendingCount,
      percent: 5,
      message: 'Vérification de la connexion au cloud Supabase...',
      pendingCount: queueStatus.pendingCount,
      errorCount: queueStatus.errorCount
    })

    const health = await checkCloudHealth()
    if (!health.ok) {
      broadcastProgress({
        phase: 'error',
        current: 0,
        total: queueStatus.pendingCount,
        percent: 0,
        message: `Connexion impossible : ${health.error}`,
        pendingCount: queueStatus.pendingCount,
        errorCount: queueStatus.errorCount
      })
      isSyncing = false
      return { success: false, error: health.error }
    }

    // 1. PULL FIRST: Get remote changes from cloud first to absorb fresh changes from other workstations
    await pullRemoteChanges(forceFullSync)

    // 2. SAFEGUARD: If full recovery was forced by user, STOP HERE!
    // Full recovery is strictly unidirectional (Cloud -> Local). Never push during a forced full recovery!
    if (forceFullSync) {
      isSyncing = false
      const finalStatus = getSyncQueueStatus()
      broadcastProgress({
        phase: 'success',
        current: 100,
        total: 100,
        percent: 100,
        message: 'Récupération complète terminée avec succès depuis le Cloud',
        lastSync: finalStatus.lastSyncTime || new Date().toISOString(),
        pendingCount: 0,
        errorCount: 0
      })
      return { success: true }
    }

    // 3. Auto-heal Outbox: Scan for genuine unqueued offline modifications AFTER pull has refreshed local DB
    reconcilePendingOutbox()

    // 4. PUSH: Send genuine local changes to cloud with Anti-Regression Guard
    await pushLocalChanges()

    // Flush any pending error/sync telemetry to Supabase audit_logs
    await TelemetryService.flushPendingLogs().catch(() => {})

    // Publish workstation status heartbeat to cloud for real-time multi-station convergence
    await TelemetryService.publishWorkstationHeartbeat().catch(() => {})

    // Auto-collecte forensique lecture seule 1 seule fois par version (ex. v2.5.1) sur chaque poste
    try {
      const appVer = app.getVersion() || '2.5.1'
      const lastVerRow = db
        .prepare("SELECT value FROM settings WHERE key = 'forensic_audit_last_version'")
        .get() as { value?: string } | undefined
      let recordedVer = lastVerRow?.value || ''
      try {
        const p = JSON.parse(recordedVer)
        if (typeof p === 'string') recordedVer = p
      } catch {}
      if (recordedVer !== appVer) {
        setTimeout(() => {
          import('./forensic-audit.service')
            .then(({ runForensicAudit }) => runForensicAudit({ uploadToCloud: true }))
            .then((res) => {
              if (res?.uploaded && res?.report?.cloudAvailable) {
                db.prepare(
                  "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('forensic_audit_last_version', ?, CURRENT_TIMESTAMP)"
                ).run(JSON.stringify(appVer))
              }
            })
            .catch(() => {})
        }, 1500)
      }
    } catch {}

    const finalStatus = getSyncQueueStatus()
    const totalBlocked = finalStatus.errorCount + finalStatus.failedCount + finalStatus.quarantinedCount
    const hasUnsyncedItems = finalStatus.pendingCount > 0 || totalBlocked > 0

    // Notify all open renderer windows that sync completed to trigger instant UI refresh
    try {
      const wins = BrowserWindow.getAllWindows()
      wins.forEach((w) => {
        if (!w.isDestroyed()) {
          w.webContents.send('app:sync-completed')
        }
      })
    } catch {}

    if (hasUnsyncedItems) {
      broadcastProgress({
        phase: totalBlocked > 0 ? 'error' : 'pushing',
        current: 100,
        total: 100,
        percent: 100,
        message: totalBlocked > 0
          ? `Synchro partielle : ${totalBlocked} écriture(s) bloquée(s)`
          : `${finalStatus.pendingCount} modification(s) en attente`,
        lastSync: finalStatus.lastSyncTime || new Date().toISOString(),
        pendingCount: finalStatus.pendingCount,
        errorCount: totalBlocked
      })

      return {
        success: false,
        partial: true,
        pendingCount: finalStatus.pendingCount,
        errorCount: totalBlocked,
        error: `${finalStatus.pendingCount} modification(s) en attente, ${totalBlocked} écriture(s) bloquée(s).`
      }
    }

    broadcastProgress({
      phase: 'success',
      current: 100,
      total: 100,
      percent: 100,
      message: 'Synchronisation terminée avec succès',
      lastSync: finalStatus.lastSyncTime || new Date().toISOString(),
      pendingCount: 0,
      errorCount: 0
    })

    return { success: true }
  } catch (error: any) {
    console.error('Sync error:', error)
    // Flush telemetry on fatal exception as well
    await TelemetryService.flushPendingLogs().catch(() => {})
    const finalStatus = getSyncQueueStatus()
    broadcastProgress({
      phase: 'error',
      current: 0,
      total: 0,
      percent: 0,
      message: `Erreur de synchronisation : ${error.message || 'Erreur inconnue'}`,
      pendingCount: finalStatus.pendingCount,
      errorCount: finalStatus.errorCount
    })
    return { success: false, error: error.message }
  } finally {
    isSyncing = false
  }
}

// Table sync priority: parent tables must be pushed before child tables
const TABLE_DEPENDENCIES: Record<string, string[]> = {
  class_subjects: ['subjects'],
  student_fees: ['students'],
  personnel_absences: ['personnel'],
  salary_advances: ['personnel'],
  custom_deductions: ['personnel'],
  grades: ['students', 'subjects', 'class_subjects'],
  time_tracking: ['personnel'],
  daily_attendance: ['personnel'],
  student_payments: ['students', 'student_fees'],
  cash_journal: ['students', 'student_payments'],
  event_payments: ['students', 'parent_events'],
  bus_attendance: ['students'],
  canteen_attendance: ['students']
}

function getRemoteSyncMetaColumns(tableName: string): string {
  if (tableName === 'student_payments' || tableName === 'cash_journal') {
    return 'id, updated_at, deleted, receipt_number, print_count, last_printed_at, last_printed_by'
  }
  if (tableName === 'cash_closures') {
    return 'id, updated_at'
  }
  return 'id, updated_at, deleted'
}

function sanitizeRowPayload(
  tableName: string,
  action: string,
  rawData: any,
  recordId: string,
  outMeta?: { originalUpdatedAt?: string }
): any {
  let payload = { ...rawData }
  const queuedUpdatedAt = rawData?.updated_at

  if (tableName === 'settings') {
    if (!payload.key && recordId) payload.key = recordId
  } else {
    if (!payload.id && recordId) payload.id = recordId
  }

  // Merge full local row for create/update to prevent missing NOT NULL constraint failures
  try {
    if (tableName === 'settings' && payload.key && action !== 'delete') {
      const localRow = db.prepare(`SELECT * FROM settings WHERE key = ?`).get(payload.key) as any
      if (localRow) payload = { ...payload, ...localRow }
    } else if (payload.id && action !== 'delete') {
      const localRow = db.prepare(`SELECT * FROM ${tableName} WHERE id = ?`).get(payload.id) as any
      if (localRow) payload = { ...payload, ...localRow }
    }
  } catch {
    // Ignore local merge error
  }

  if (outMeta) {
    outMeta.originalUpdatedAt = String(queuedUpdatedAt || payload.updated_at || '')
  }

  // Strip local SQLite-only columns that do not exist on Supabase
  if ('search_text' in payload) delete payload.search_text
  if ('sync_status' in payload) delete payload.sync_status
  if ('last_synced_at' in payload) delete payload.last_synced_at

  // student_payments on Supabase contains print_count, last_printed_at, last_printed_by, created_by, receipt_number
  // Keep all of them in payload for multi-workstation print synchronization

  if (tableName === 'cash_journal') {
    // cash_journal on Supabase tracks related_payment_id, receipt_number, created_by, print_count, last_printed_at, last_printed_by
  }
  // UUID foreign key fields that must be null instead of empty string "" to satisfy Postgres uuid syntax
  // ONLY format if the column exists on the record to prevent injecting alien columns into tables
  const uuidFields = [
    'id',
    'parent_personnel_id',
    'related_student_id',
    'related_personnel_id',
    'related_payment_id',
    'student_id',
    'personnel_id',
    'subject_id',
    'event_id',
    'parent_id',
    'user_id'
  ]
  for (const field of uuidFields) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      if (payload[field] === '' || payload[field] === 'null' || payload[field] === undefined) {
        if (field === 'id') {
          payload.id = recordId || uuidv4()
        } else {
          payload[field] = null
        }
      }
    }
  }

  if (tableName === 'student_fees') {
    delete payload.is_reenrollment
    if (!payload.school_year || typeof payload.school_year !== 'string' || !payload.school_year.trim()) {
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key IN ('school_year', 'current_school_year') ORDER BY CASE WHEN key = 'school_year' THEN 1 ELSE 2 END LIMIT 1").get() as any
        let val = ''
        if (row?.value) {
          try {
            const parsed = JSON.parse(row.value)
            val = typeof parsed === 'string' ? parsed.trim() : String(parsed).trim()
          } catch {
            val = String(row.value).replace(/['"]/g, '').trim()
          }
        }
        if (!val) {
          const now = new Date()
          const month = now.getMonth() + 1
          const year = now.getFullYear()
          val = month >= 8 ? `${year}-${year + 1}` : `${year - 1}-${year}`
        }
        payload.school_year = val
      } catch {
        const now = new Date()
        const month = now.getMonth() + 1
        const year = now.getFullYear()
        payload.school_year = month >= 8 ? `${year}-${year + 1}` : `${year - 1}-${year}`
      }
    }
  }
  const dateFields = [
    'date_of_birth',
    'departure_date',
    'hire_date',
    'payroll_start_date',
    'start_date',
    'end_date',
    'payment_date',
    'attendance_date',
    'advance_date',
    'repayment_date',
    'transaction_date'
  ]
  for (const field of dateFields) {
    if (Object.prototype.hasOwnProperty.call(payload, field) && payload[field] === '') {
      payload[field] = null
    }
  }

  if (tableName === 'students') {
    if (!payload.guardian_contact) payload.guardian_contact = ''
    if (!payload.enrollment_date) payload.enrollment_date = new Date().toISOString().split('T')[0]
    if (payload.parent_personnel_id === '' || payload.parent_personnel_id === 'null') {
      payload.parent_personnel_id = null
    }
  }

  // Remove any undefined keys across all tables to avoid malformed PostgREST payloads
  for (const k of Object.keys(payload)) {
    if (payload[k] === undefined) {
      delete payload[k]
    }
  }

  // Ensure updated_at is always stamped on push for all tables tracking it.
  // This guarantees that other workstations pull the changes immediately via .gt('updated_at', lastSync).
  const nowIso = new Date().toISOString()
  if (
    tableName === 'students' ||
    tableName === 'student_payments' ||
    tableName === 'student_fees' ||
    tableName === 'cash_journal' ||
    tableName === 'personnel' ||
    tableName === 'grades' ||
    tableName === 'parent_events' ||
    tableName === 'event_payments' ||
    tableName === 'time_tracking' ||
    tableName === 'daily_attendance' ||
    tableName === 'users' ||
    tableName === 'cash_closures' ||
    'updated_at' in payload
  ) {
    // Timestampe le payload poussé sans altérer SQLite tant que le Cloud n'a pas confirmé
    payload.updated_at = nowIso
  }

  // Convert boolean fields
  const booleanFields = [
    'deleted',
    'active',
    'bus_subscribed',
    'bus_free',
    'canteen_subscribed',
    'uniform_tshirt_purchased',
    'uniform_apron_purchased',
    'uniform_shorts_purchased',
    'uniform_badge_purchased',
    'fram_paid_by_parent',
    'is_personnel_child',
    'manually_edited',
    'justified',
    'present',
    'paid',
    'repaid',
    'has_droit'
  ]

  const supabasePayload: any = {}
  for (const key of Object.keys(payload)) {
    const val = payload[key]
    if (booleanFields.includes(key)) {
      if (tableName === 'grades' && key === 'deleted') {
        supabasePayload[key] =
          val === 1 || val === '1' || val === 1.0 || val === '1.0' || val === true || val === 'true' ? 1 : 0
      } else {
        supabasePayload[key] =
          val === 1 ||
          val === '1' ||
          val === '1.0' ||
          val === 1.0 ||
          val === true ||
          val === 'true'
      }
    } else if (typeof val === 'boolean') {
      supabasePayload[key] = val
    } else if (typeof val === 'object' && val !== null && !(val instanceof Date)) {
      supabasePayload[key] = JSON.stringify(val)
    } else {
      supabasePayload[key] = val
    }
  }

  // Supabase personnel.payroll_start_date est de type PostgreSQL `date` : convertir YYYY-MM -> YYYY-MM-01 et '' -> null
  if (tableName === 'personnel' && 'payroll_start_date' in supabasePayload) {
    const rawPsd = supabasePayload.payroll_start_date
    if (rawPsd === '' || rawPsd === undefined) {
      supabasePayload.payroll_start_date = null
    } else if (typeof rawPsd === 'string' && /^\d{4}-\d{2}$/.test(rawPsd.trim())) {
      supabasePayload.payroll_start_date = `${rawPsd.trim()}-01`
    }
  }

  return supabasePayload
}

function deepMergeRemediationDecisions(local: any, remote: any): Record<string, any> {
  const locObj = local && typeof local === 'object' && !Array.isArray(local) ? local : {}
  const remObj = remote && typeof remote === 'object' && !Array.isArray(remote) ? remote : {}
  const merged: Record<string, any> = { ...remObj }
  for (const [k, v] of Object.entries(locObj)) {
    if (!(k in merged)) {
      merged[k] = v
    } else {
      const remTs = new Date((merged[k] as any)?.at || 0).getTime()
      const locTs = new Date((v as any)?.at || 0).getTime()
      if (locTs >= remTs) merged[k] = v
    }
  }
  return merged
}

/**
 * Deep merge finance_prices to prevent wiping out custom bus routes or uniform items,
 * while respecting recency of manual price updates between workstations.
 */
function deepMergeFinancePrices(local: any, remote: any, preferRemote = false): any {
  if (!local && !remote) return {}
  if (!local) return remote
  if (!remote) return local

  // Tombstones (deleted items)
  const tombstonedRoutes = new Set([
    ...(Array.isArray(local.deletedBusRoutes) ? local.deletedBusRoutes : []),
    ...(Array.isArray(remote.deletedBusRoutes) ? remote.deletedBusRoutes : [])
  ])

  // Bus routes: union of arrays minus tombstones
  const localRoutes = (Array.isArray(local.busRoutes) ? local.busRoutes : []).filter(
    (r: string) => !tombstonedRoutes.has(r)
  )
  const remoteRoutes = (Array.isArray(remote.busRoutes) ? remote.busRoutes : []).filter(
    (r: string) => !tombstonedRoutes.has(r)
  )
  const combinedRoutes = Array.from(new Set([...localRoutes, ...remoteRoutes]))

  // Bus prices: merge dictionaries minus tombstones, preferring the more recent workstation's changes
  const combinedBusPrices = preferRemote
    ? { ...(local.bus || {}), ...(remote.bus || {}) }
    : { ...(remote.bus || {}), ...(local.bus || {}) }
  for (const r of tombstonedRoutes) {
    delete combinedBusPrices[r]
  }

  // Tombstones for uniform items
  const tombstonedUniforms = new Set([
    ...(Array.isArray(local.deletedUniformItems) ? local.deletedUniformItems : []),
    ...(Array.isArray(remote.deletedUniformItems) ? remote.deletedUniformItems : [])
  ])

  // Uniform items: union of arrays minus tombstones
  const localUniforms = (Array.isArray(local.uniformItems) ? local.uniformItems : []).filter(
    (i: string) => !tombstonedUniforms.has(i)
  )
  const remoteUniforms = (Array.isArray(remote.uniformItems) ? remote.uniformItems : []).filter(
    (i: string) => !tombstonedUniforms.has(i)
  )
  const combinedUniforms = Array.from(new Set([...localUniforms, ...remoteUniforms]))

  // Uniform prices: merge dictionaries minus tombstones, preferring the more recent workstation's changes
  const combinedUniformPrices = preferRemote
    ? { ...(local.uniforms || {}), ...(remote.uniforms || {}) }
    : { ...(remote.uniforms || {}), ...(local.uniforms || {}) }
  for (const i of tombstonedUniforms) {
    delete combinedUniformPrices[i]
  }

  // Tuition: merge dictionaries respecting the more recent workstation's saved prices
  const tuitionKeys = Array.from(
    new Set([...Object.keys(remote.tuition || {}), ...Object.keys(local.tuition || {})])
  )
  const combinedTuition: Record<string, number> = {}
  for (const k of tuitionKeys) {
    const locVal = local.tuition?.[k]
    const remVal = remote.tuition?.[k]
    if (preferRemote) {
      combinedTuition[k] = remVal !== undefined && remVal > 0 ? remVal : (locVal || 0)
    } else {
      combinedTuition[k] = locVal !== undefined && locVal > 0 ? locVal : (remVal || 0)
    }
  }

  // Pick primary based on recency
  const primary = preferRemote ? remote : local
  const secondary = preferRemote ? local : remote

  return {
    ...secondary,
    ...primary,
    busRoutes: combinedRoutes,
    bus: combinedBusPrices,
    deletedBusRoutes: Array.from(tombstonedRoutes),
    uniformItems: combinedUniforms,
    uniforms: combinedUniformPrices,
    deletedUniformItems: Array.from(tombstonedUniforms),
    tuition: combinedTuition,
    classes: Array.from(new Set([...(primary.classes || []), ...(secondary.classes || [])]))
  }
}

/**
 * Push local changes to Supabase with batching, auto-healing of FKs, and real-time progress.
 */
async function pushLocalChanges() {
  // Ensure unqueued pending table rows are enqueued before counting
  reconcilePendingOutbox()

  const totalItemsCount = (
    db
      .prepare(
        "SELECT COUNT(*) as c FROM sync_queue WHERE status IN ('pending', 'error')"
      )
      .get() as { c: number }
  ).c

  if (totalItemsCount === 0) {
    return
  }

  let processedCount = 0
  const attemptedIds = new Set<string>()
  const sessionFailedTables = new Set<string>()

  while (true) {
    // Select batch of up to 50 items sorted by dependency order
    const queue = db
      .prepare(
        `
      SELECT * FROM sync_queue
      WHERE status IN ('pending', 'error')
      ORDER BY
        CASE WHEN status = 'error' THEN 1 ELSE 0 END ASC,
        CASE WHEN action = 'delete' THEN
          CASE table_name
            WHEN 'settings' THEN 1
            WHEN 'users' THEN 2
            WHEN 'event_payments' THEN 3
            WHEN 'bus_attendance' THEN 3
            WHEN 'canteen_attendance' THEN 3
            WHEN 'student_payments' THEN 4
            WHEN 'cash_journal' THEN 4
            WHEN 'parent_events' THEN 4
            WHEN 'grades' THEN 5
            WHEN 'time_tracking' THEN 5
            WHEN 'daily_attendance' THEN 5
            WHEN 'personnel_absences' THEN 5
            WHEN 'salary_advances' THEN 5
            WHEN 'custom_deductions' THEN 5
            WHEN 'student_fees' THEN 6
            WHEN 'class_subjects' THEN 6
            WHEN 'students' THEN 7
            WHEN 'personnel' THEN 7
            WHEN 'subjects' THEN 8
            ELSE 99
          END
        ELSE
          CASE table_name
            WHEN 'users' THEN 0
            WHEN 'settings' THEN 1
            WHEN 'subjects' THEN 2
            WHEN 'students' THEN 3
            WHEN 'personnel' THEN 3
            WHEN 'student_fees' THEN 4
            WHEN 'class_subjects' THEN 4
            WHEN 'grades' THEN 5
            WHEN 'time_tracking' THEN 5
            WHEN 'daily_attendance' THEN 5
            WHEN 'personnel_absences' THEN 5
            WHEN 'salary_advances' THEN 5
            WHEN 'custom_deductions' THEN 5
            WHEN 'student_payments' THEN 6
            WHEN 'cash_journal' THEN 6
            WHEN 'parent_events' THEN 6
            WHEN 'event_payments' THEN 7
            WHEN 'bus_attendance' THEN 7
            WHEN 'canteen_attendance' THEN 7
            ELSE 99
          END
        END ASC,
        created_at ASC
      LIMIT 50
    `
      )
      .all() as any[]

    const unattemptedItems = queue.filter((item) => !attemptedIds.has(item.id))
    if (unattemptedItems.length === 0) break

    // ESN PERFORMANCE OPTIMIZATION: Pre-fetch remote states in 1 query per table instead of 50 sequential roundtrips
    const remoteCache = new Map<string, any>()
    const itemsByTable = new Map<string, string[]>()
    for (const item of unattemptedItems) {
      if (item.table_name !== 'settings') {
        const ids = itemsByTable.get(item.table_name) || []
        ids.push(item.record_id)
        itemsByTable.set(item.table_name, ids)
      }
    }

    for (const [tName, rIds] of itemsByTable.entries()) {
      try {
        const uniqueIds = Array.from(new Set(rIds))
        const { data: rows } = await supabase
          .from(tName)
          .select(getRemoteSyncMetaColumns(tName))
          .in('id', uniqueIds)
        if (rows) {
          for (const r of rows) {
            remoteCache.set(`${tName}:${r.id}`, r)
          }
        }
      } catch {
        // Non-blocking fallback to individual lookup
      }
    }

    for (const item of unattemptedItems) {
      attemptedIds.add(item.id)

      if (sessionFailedTables.has(item.table_name)) {
        continue
      }

      // Dependency check: skip child tables if parent table failed
      const deps = TABLE_DEPENDENCIES[item.table_name] || []
      if (deps.some((d) => sessionFailedTables.has(d))) {
        continue
      }

      let payload: any = null
      try {
        let rawData: any = {}
        try {
          rawData = JSON.parse(item.data)
        } catch {
          rawData = {}
        }

        const sanitizeMeta: { originalUpdatedAt?: string } = {}
        payload = sanitizeRowPayload(item.table_name, item.action, rawData, item.record_id, sanitizeMeta)

        // Skip workstation-specific local settings from cloud push
        if (item.table_name === 'settings' && LOCAL_ONLY_SETTINGS.has(payload.key || item.record_id)) {
          db.prepare("UPDATE sync_queue SET status = 'completed', error_message = NULL WHERE id = ?").run(item.id)
          continue
        }

        // Photo upload handling (Offline-first) — bucket 'lms_files' via le helper
        // partagé (même dossier/nommage que le flux principal student.handler).
        // Import dynamique pour éviter une dépendance circulaire statique sync ↔ storage.
        if (
          item.table_name === 'students' &&
          payload.photo_path &&
          !String(payload.photo_path).startsWith('http')
        ) {
          try {
            const { uploadToStorage } = await import('./storage.service')
            payload.photo_path = await uploadToStorage(String(payload.photo_path), 'students')
          } catch (e) {
            console.error('Failed to upload photo for student:', payload.id, e)
          }
        }

        if (item.action === 'create' || item.action === 'update') {
          let upsertError: any = null

          // ── ANTI-REGRESSION SAFEGUARD (LAST-WRITE-WINS) & ANTI-RESURRECTION ──
          if (item.table_name !== 'settings') {
            try {
              let remoteRow = remoteCache.get(`${item.table_name}:${item.record_id}`)
              if (remoteRow === undefined) {
                const { data: singleRow } = await supabase
                  .from(item.table_name)
                  .select(getRemoteSyncMetaColumns(item.table_name))
                  .eq('id', item.record_id)
                  .maybeSingle()
                remoteRow = singleRow
              }

              if (remoteRow) {
                // 1. Anti-Resurrection: If remote is deleted, keep deleted on local and skip overwrite
                if (remoteRow.deleted && !payload.deleted) {
                  db.prepare(`UPDATE ${item.table_name} SET deleted = 1, sync_status = 'synced' WHERE id = ?`).run(item.record_id)
                  db.prepare("UPDATE sync_queue SET status = 'completed', error_message = NULL WHERE id = ?").run(item.id)
                  processedCount++
                  continue
                }

                // 2. Preserve print tracking: Cloud impressions always take precedence
                if (item.table_name === 'student_payments' || item.table_name === 'cash_journal') {
                  if ((remoteRow.print_count || 0) > (payload.print_count || 0)) {
                    payload.print_count = remoteRow.print_count
                    payload.last_printed_at = remoteRow.last_printed_at || payload.last_printed_at
                    payload.last_printed_by = remoteRow.last_printed_by || payload.last_printed_by
                  }
                }

                // 3. Anti-Regression vérifiée sur l'horodatage réel AVANT stamp nowIso
                if (remoteRow.updated_at) {
                  const remoteDate = new Date(remoteRow.updated_at).getTime()
                  const localDate = new Date(sanitizeMeta.originalUpdatedAt || item.created_at || '1970-01-01').getTime()
                  if (remoteDate > localDate + 1000) {
                    const { data: fullRemote } = await supabase
                      .from(item.table_name)
                      .select('*')
                      .eq('id', item.record_id)
                      .maybeSingle()
                    const localRow = db.prepare(`SELECT * FROM ${item.table_name} WHERE id = ?`).get(item.record_id) as Record<string, any> | undefined
                    if (fullRemote && localRow) {
                      const diffs = computeRowFieldDiffs(item.table_name, localRow, fullRemote)
                      if (diffs.length === 0) {
                        db.prepare("UPDATE sync_queue SET status = 'synced', synced_at = CURRENT_TIMESTAMP, error_message = NULL WHERE id = ?").run(item.id)
                        db.prepare(`UPDATE ${item.table_name} SET sync_status = 'synced' WHERE id = ?`).run(item.record_id)
                        processedCount++
                        continue
                      }
                      const colNames = new Set(
                        (db.prepare(`PRAGMA table_info(${item.table_name})`).all() as Array<{ name: string }>).map((c) => c.name)
                      )
                      const remoteConverted: Record<string, any> = { ...fullRemote }
                      for (const k of Object.keys(remoteConverted)) {
                        if (typeof remoteConverted[k] === 'boolean') remoteConverted[k] = remoteConverted[k] ? 1 : 0
                        else if (typeof remoteConverted[k] === 'object' && remoteConverted[k] !== null) remoteConverted[k] = JSON.stringify(remoteConverted[k])
                      }
                      const mergeRes = mergeRecordFields(item.table_name, localRow, remoteConverted, [item], colNames)
                      if (mergeRes.hasConflict) {
                        db.prepare(
                          `UPDATE sync_queue SET status = 'quarantined', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
                        ).run(
                          `Conflit multi-postes sur ${diffs.map((d) => d.field).join(', ')} (Cloud plus récent) : arbitrer dans Divergences Local ↔ Cloud`,
                          item.id
                        )
                        processedCount++
                        continue
                      }
                      const upCols = Object.keys(mergeRes.mergedRecord).filter((k) => colNames.has(k) && k !== 'id' && k !== 'sync_status')
                      const setClause = upCols.map((c) => `${c} = ?`).join(', ')
                      const upVals = upCols.map((c) => mergeRes.mergedRecord[c])
                      db.prepare(`UPDATE ${item.table_name} SET ${setClause} WHERE id = ?`).run(...upVals, item.record_id)
                      if (Object.keys(mergeRes.stillPendingFields).length === 0) {
                        db.prepare("UPDATE sync_queue SET status = 'synced', synced_at = CURRENT_TIMESTAMP, error_message = NULL WHERE id = ?").run(item.id)
                        db.prepare(`UPDATE ${item.table_name} SET sync_status = 'synced' WHERE id = ?`).run(item.record_id)
                        processedCount++
                        continue
                      }
                      payload = sanitizeRowPayload(item.table_name, item.action, mergeRes.mergedRecord, item.record_id)
                    }
                  }
                }
              }
            } catch (lwwErr) {
              if (isNetworkOrOfflineError(lwwErr)) throw lwwErr
              console.warn(`[Anti-Regression Check] Non-blocking warning for ${item.table_name}:${item.record_id}:`, lwwErr)
            }
          }

          if (item.table_name === 'settings') {
            const settingPayload = {
              key: payload.key,
              value: typeof payload.value === 'string' ? payload.value : JSON.stringify(payload.value),
              updated_at: payload.updated_at || new Date().toISOString()
            }

            // Deep merge finance_prices or remediation_decisions before push to prevent overwriting cloud decisions
            if (settingPayload.key === 'finance_prices' || settingPayload.key === 'remediation_decisions') {
              try {
                const { data: cloudSetting } = await supabase
                  .from('settings')
                  .select('value')
                  .eq('key', settingPayload.key)
                  .maybeSingle()
                if (cloudSetting?.value) {
                  const cloudVal = typeof cloudSetting.value === 'string' ? JSON.parse(cloudSetting.value) : cloudSetting.value
                  const localVal = typeof settingPayload.value === 'string' ? JSON.parse(settingPayload.value) : settingPayload.value
                  const merged =
                    settingPayload.key === 'finance_prices'
                      ? deepMergeFinancePrices(localVal, cloudVal)
                      : deepMergeRemediationDecisions(localVal, cloudVal)
                  settingPayload.value = JSON.stringify(merged)
                }
              } catch (mergeErr) {
                console.warn(`Error merging ${settingPayload.key} before push:`, mergeErr)
              }
            }

            const { error } = await supabase
              .from('settings')
              .upsert(settingPayload, { onConflict: 'key' })
            upsertError = error
          } else if (item.table_name === 'users') {
            const { error } = await supabase
              .from('users')
              .upsert(payload, { onConflict: 'id' })
            upsertError = error
          } else if (item.table_name === 'time_tracking') {
            const { error } = await supabase
              .from(item.table_name)
              .upsert(payload, { onConflict: 'personnel_id,month' })
            upsertError = error
          } else if (item.table_name === 'grades') {
            const { error } = await supabase
              .from(item.table_name)
              .upsert(payload, { onConflict: 'student_id,subject_id,school_year,term' })
            upsertError = error
          } else if (item.table_name === 'student_fees') {
            const { error } = await supabase
              .from('student_fees')
              .upsert(payload, { onConflict: 'student_id,school_year' })
            upsertError = error
          } else {
            const { error } = await supabase.from(item.table_name).upsert(payload)
            upsertError = error
          }

          if (upsertError) {
            throw upsertError
          }
        } else if (item.action === 'delete') {
          const { error } = await supabase
            .from(item.table_name)
            .update({ deleted: true, updated_at: new Date().toISOString() })
            .eq('id', item.record_id)
          if (error) throw error
        }

        // Mark as synced and persist the confirmed cloud timestamp locally
        db.prepare(
          `UPDATE sync_queue
           SET status = 'synced', synced_at = CURRENT_TIMESTAMP, error_message = NULL
           WHERE id = ?`
        ).run(item.id)

        try {
          if (payload?.updated_at && item.action !== 'delete') {
            db.prepare(`UPDATE ${item.table_name} SET sync_status = 'synced', updated_at = ? WHERE id = ?`).run(
              payload.updated_at,
              item.record_id
            )
          } else {
            db.prepare(`UPDATE ${item.table_name} SET sync_status = 'synced' WHERE id = ?`).run(
              item.record_id
            )
          }
        } catch {
          // Some tables like settings have key as PK
        }

        processedCount++
        const progressPercent = Math.min(
          50,
          Math.round((processedCount / Math.max(1, totalItemsCount)) * 50)
        )
        broadcastProgress({
          phase: 'pushing',
          current: processedCount,
          total: totalItemsCount,
          percent: progressPercent,
          message: `Envoi au cloud : ${item.table_name} (${processedCount}/${totalItemsCount})`,
          tableName: item.table_name,
          pendingCount: Math.max(0, totalItemsCount - processedCount)
        })
      } catch (error: any) {
        const errMsg = error?.message || 'Erreur inconnue Supabase'
        const isOffline = isNetworkOrOfflineError(error) || isNetworkOrOfflineError(errMsg)

        if (isOffline) {
          LoggerService.log(
            'warn',
            'sync',
            `Poste hors-ligne lors de l'envoi (${item.table_name}) : reprise automatique dès reconnexion`
          )
          break
        }

        // ── AUTO-HEALING ATTEMPTS ──
        let autoHealed = false

        // 1. Auto-heal: Column missing in remote schema cache (PGRST204)
        const missingColMatch = errMsg.match(/Could not find the '(\w+)' column of/i)
        if (missingColMatch && missingColMatch[1] && payload && payload[missingColMatch[1]] !== undefined) {
          const badCol = missingColMatch[1]
          console.warn(`[Auto-healing sync] Column '${badCol}' missing in remote '${item.table_name}'. Stripping and retrying.`)
          delete payload[badCol]
          const { error: retryErr } = await supabase.from(item.table_name).upsert(payload)
          if (!retryErr) {
            autoHealed = true
          }
        }

        // 2. Auto-heal: Duplicate unique constraint on student_fees (23505)
        if (!autoHealed && error?.code === '23505' && item.table_name === 'student_fees') {
          try {
            const { data: cloudRow } = await supabase
              .from('student_fees')
              .select('id')
              .eq('student_id', payload.student_id)
              .eq('school_year', payload.school_year)
              .maybeSingle()
            if (cloudRow?.id) {
              const updatePayload = { ...payload, id: cloudRow.id }
              const { error: updErr } = await supabase
                .from('student_fees')
                .update(updatePayload)
                .eq('id', cloudRow.id)
              if (!updErr) {
                autoHealed = true
              }
            }
          } catch (feeHealErr) {
            console.warn('[Auto-healing sync] student_fees resolution failed:', feeHealErr)
          }
        }

        // 2b. Auto-heal: Duplicate unique constraint on students (registration_number collision across stations)
        if (!autoHealed && error?.code === '23505' && item.table_name === 'students' && errMsg.includes('students_registration_number_key')) {
          try {
            console.warn(`[Auto-healing sync] Registration number collision on student '${item.record_id}' (${payload.registration_number}). Resolving collision...`)
            const currentYearPrefix = new Date().getFullYear().toString()

            // Check if student with this matricule in cloud is identical (same first_name, last_name)
            const { data: cloudMatch } = await supabase
              .from('students')
              .select('id, first_name, last_name, registration_number')
              .eq('registration_number', payload.registration_number)
              .eq('deleted', false)
              .maybeSingle()

            if (
              cloudMatch &&
              cloudMatch.first_name?.trim().toLowerCase() === payload.first_name?.trim().toLowerCase() &&
              cloudMatch.last_name?.trim().toLowerCase() === payload.last_name?.trim().toLowerCase()
            ) {
              // Same student created under different UUID across stations: adopt cloud ID locally.
              // Réattribution COMPLÈTE de l'historique (paiements + miroirs caisse, fiches, notes,
              // présences bus/cantine, participations événements) via mergeStudentRecordsSafe :
              // collisions UNIQUE gérées, cumul des montants événements, tombstones propagées.
              console.warn(`[Auto-healing sync] Matching student found in cloud (ID: ${cloudMatch.id}). Aligning local UUID...`)
              const oldId = item.record_id
              const newId = cloudMatch.id
              db.transaction(() => {
                const targetLocal = db.prepare('SELECT id FROM students WHERE id = ?').get(newId)
                if (!targetLocal) {
                  // Élève cloud pas encore rapatrié : la fiche locale adopte son UUID.
                  db.prepare("UPDATE students SET id = ?, sync_status = 'synced' WHERE id = ?").run(newId, oldId)
                }
                mergeStudentRecordsSafe(oldId, newId, { tombstoneSource: !!targetLocal })
              })()
              autoHealed = true
            } else {
              // Distinct student: allocate next non-colliding registration number
              const localMaxRow = db.prepare(`
                SELECT MAX(CAST(SUBSTR(registration_number, 6) AS INTEGER)) as max_num 
                FROM students 
                WHERE registration_number LIKE ?
              `).get(`${currentYearPrefix}-%`) as { max_num: number | null } | undefined

              let nextNum = (localMaxRow?.max_num || 0) + 1

              // Also check remote max to be safe
              const { data: remoteMaxRows } = await supabase
                .from('students')
                .select('registration_number')
                .ilike('registration_number', `${currentYearPrefix}-%`)
                .order('registration_number', { ascending: false })
                .limit(1)

              if (remoteMaxRows && remoteMaxRows.length > 0) {
                const remoteNum = parseInt(remoteMaxRows[0].registration_number.split('-')[1]) || 0
                if (remoteNum >= nextNum) {
                  nextNum = remoteNum + 1
                }
              }

              const newRegNum = `${currentYearPrefix}-${String(nextNum).padStart(5, '0')}`
              console.warn(`[Auto-healing sync] Reassigning unique registration_number '${newRegNum}' to student '${item.record_id}'`)

              db.prepare('UPDATE students SET registration_number = ? WHERE id = ?').run(newRegNum, item.record_id)
              payload.registration_number = newRegNum

              const { error: retryErr } = await supabase.from('students').upsert(payload)
              if (!retryErr) {
                autoHealed = true
              }
            }
          } catch (stHealErr) {
            console.warn('[Auto-healing sync] Student registration_number collision auto-heal failed:', stHealErr)
          }
        }

        // 2c. Auto-heal: Participation événement déjà canonique côté Cloud (23505 / uq_event_payments_active)
        // Une seule participation active par (événement, élève). Le montant réel est porté
        // indépendamment par student_payments + cash_journal ; event_payments n'est qu'un agrégat
        // cumulé. Si le Cloud détient déjà la ligne canonique dont le cumul COUVRE celui du poste
        // (cloud >= local), la ligne locale est un doublon d'UUID inter-postes : on adopte l'UUID
        // cloud et on marque synced SANS perte ni double compte (le Cloud a bien reçu la ligne).
        // Si local > cloud (branche divergente possible), on NE touche à rien : revue humaine (Assistant).
        if (
          !autoHealed &&
          error?.code === '23505' &&
          item.table_name === 'event_payments' &&
          /uq_event_payments|duplicate key/i.test(errMsg)
        ) {
          try {
            const localEp = db
              .prepare('SELECT id, event_id, student_id, amount_paid FROM event_payments WHERE id = ?')
              .get(item.record_id) as
              | { id: string; event_id: string; student_id: string; amount_paid: number }
              | undefined
            if (localEp) {
              const { data: cloudEp } = await supabase
                .from('event_payments')
                .select('id, amount_paid')
                .eq('event_id', localEp.event_id)
                .eq('student_id', localEp.student_id)
                .eq('deleted', false)
                .maybeSingle()
              if (cloudEp?.id) {
                const localPaid = Number(localEp.amount_paid || 0)
                const cloudPaid = Number(cloudEp.amount_paid || 0)
                if (cloudPaid >= localPaid) {
                  const healIso = new Date().toISOString()
                  db.transaction(() => {
                    const existing = db
                      .prepare('SELECT id FROM event_payments WHERE id = ?')
                      .get(cloudEp.id)
                    if (existing) {
                      // La ligne canonique existe déjà en local : doublon pur → tombstone réversible.
                      db.prepare(
                        "UPDATE event_payments SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ?"
                      ).run(healIso, item.record_id)
                    } else {
                      // Adoption de l'UUID cloud (les écritures caisse/ledger référencent student_id, pas ep.id).
                      db.prepare(
                        "UPDATE event_payments SET id = ?, sync_status = 'synced', updated_at = ? WHERE id = ?"
                      ).run(cloudEp.id, healIso, item.record_id)
                      // Réaligne les autres éléments de file visant l'ancien UUID pour éviter un résidu.
                      db.prepare(
                        "UPDATE sync_queue SET record_id = ? WHERE table_name = 'event_payments' AND record_id = ?"
                      ).run(cloudEp.id, item.record_id)
                    }
                  })()
                  console.warn(
                    `[Auto-healing sync] event_payments '${item.record_id}' aligné sur la ligne cloud canonique '${cloudEp.id}' (cloud ${cloudPaid} >= local ${localPaid}).`
                  )
                  autoHealed = true
                }
              }
            }
          } catch (epHealErr) {
            console.warn('[Auto-healing sync] event_payments collision heal failed:', epHealErr)
          }
        }

        // 3. Auto-heal: Foreign key violation missing parent student (23503)
        if (!autoHealed && error?.code === '23503' && (item.table_name === 'student_payments' || item.table_name === 'cash_journal' || item.table_name === 'student_fees')) {
          try {
            const studentId = item.table_name === 'cash_journal' ? payload.related_student_id : payload.student_id
            if (studentId) {
              const localStudent = db.prepare('SELECT * FROM students WHERE id = ?').get(studentId) as any
              if (localStudent) {
                console.warn(`[Auto-healing sync] Pushing missing parent student '${studentId}' to Supabase before retrying '${item.table_name}'`)
                const formattedStudent = sanitizeRowPayload('students', 'create', localStudent, localStudent.id)
                const { error: studentErr } = await supabase.from('students').upsert(formattedStudent)
                if (!studentErr) {
                  const { error: retryErr } = await supabase.from(item.table_name).upsert(payload)
                  if (!retryErr) {
                    autoHealed = true
                  }
                } else if (studentErr?.code === '23505') {
                  // Registration number collision on student: resolve collision and retry
                  const currentYearPrefix = new Date().getFullYear().toString()
                  const localMaxRow = db.prepare(`
                    SELECT MAX(CAST(SUBSTR(registration_number, 6) AS INTEGER)) as max_num 
                    FROM students 
                    WHERE registration_number LIKE ?
                  `).get(`${currentYearPrefix}-%`) as { max_num: number | null } | undefined
                  const nextNum = (localMaxRow?.max_num || 0) + 1
                  const newRegNum = `${currentYearPrefix}-${String(nextNum).padStart(5, '0')}`
                  db.prepare('UPDATE students SET registration_number = ? WHERE id = ?').run(newRegNum, localStudent.id)
                  formattedStudent.registration_number = newRegNum
                  const { error: retryStudentErr } = await supabase.from('students').upsert(formattedStudent)
                  if (!retryStudentErr) {
                    const { error: retryErr } = await supabase.from(item.table_name).upsert(payload)
                    if (!retryErr) {
                      autoHealed = true
                    }
                  }
                } else if (item.table_name === 'cash_journal') {
                  // Fallback: If parent student push fails on constraint, nullify related_student_id on cash_journal so ledger is not blocked
                  console.warn(`[Auto-healing sync] Student push failed (${studentErr.message}). Nullifying related_student_id on cash_journal '${item.record_id}'`)
                  payload.related_student_id = null
                  const { error: retryCjErr } = await supabase.from('cash_journal').upsert(payload)
                  if (!retryCjErr) {
                    autoHealed = true
                  }
                }
              } else if (item.table_name === 'cash_journal') {
                // Orphaned student reference in cash_journal: clear foreign key so the financial transaction is recorded
                console.warn(`[Auto-healing sync] Nullifying orphaned related_student_id on cash_journal '${item.record_id}'`)
                payload.related_student_id = null
                const { error: retryErr } = await supabase.from('cash_journal').upsert(payload)
                if (!retryErr) {
                  autoHealed = true
                }
              } else if (item.table_name === 'student_payments') {
                // Truly orphaned payment (student does not exist locally): quarantine to prevent blocking the queue
                console.warn(`[Auto-healing sync] Parent student '${studentId}' not found for payment '${item.record_id}'. Quarantining.`)
                db.prepare(`UPDATE sync_queue SET status = 'quarantined', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                  .run(`Élève parent inexistant (${studentId}) - paiement mis en quarantaine pour réconciliation`, item.id)
                continue
              }
            }
          } catch (fkHealErr) {
            console.warn('[Auto-healing sync] Foreign key resolution failed:', fkHealErr)
          }
        }

        // 4. Auto-heal: Postgres integer type mismatch for boolean false/true (22P02)
        if (!autoHealed && (error?.code === '22P02' || errMsg.includes('type integer') || errMsg.includes('integer: "false"'))) {
          try {
            console.warn(`[Auto-healing sync] Integer syntax error on '${item.table_name}' (${errMsg}). Converting booleans to 0/1 and retrying...`)
            for (const k of Object.keys(payload)) {
              if (payload[k] === false) payload[k] = 0
              else if (payload[k] === true) payload[k] = 1
            }
            const { error: retryErr } = await supabase.from(item.table_name).upsert(payload)
            if (!retryErr) {
              autoHealed = true
            }
          } catch (intHealErr) {
            console.warn('[Auto-healing sync] Integer auto-heal failed:', intHealErr)
          }
        }

        // 5. Auto-heal: class_subjects foreign key to subjects (23503)
        if (!autoHealed && error?.code === '23503' && item.table_name === 'class_subjects') {
          try {
            if (payload.subject_id) {
              const localSub = db.prepare('SELECT * FROM subjects WHERE id = ?').get(payload.subject_id) as any
              if (localSub) {
                console.warn(`[Auto-healing sync] Pushing missing parent subject '${payload.subject_id}' before retrying class_subjects`)
                const formattedSub = sanitizeRowPayload('subjects', 'create', localSub, localSub.id)
                const { error: subErr } = await supabase.from('subjects').upsert(formattedSub)
                if (!subErr) {
                  const { error: retryErr } = await supabase.from('class_subjects').upsert(payload)
                  if (!retryErr) {
                    autoHealed = true
                  }
                }
              }
            }
          } catch (csHealErr) {
            console.warn('[Auto-healing sync] class_subjects foreign key heal failed:', csHealErr)
          }
        }

        // 6. Auto-heal: subjects unique constraint collision on name (23505)
        if (!autoHealed && (error?.code === '23505' || errMsg.includes('subjects_name_key') || errMsg.includes('duplicate key')) && item.table_name === 'subjects') {
          try {
            const subRow = db.prepare('SELECT name FROM subjects WHERE id = ?').get(item.record_id) as any
            const targetName = (payload?.name || subRow?.name || '').trim()
            console.warn(`[Auto-healing sync] Subject name collision for '${targetName}'. Aligning local UUID with remote...`)
            if (targetName) {
              const { data: remoteSub } = await supabase
                .from('subjects')
                .select('id')
                .ilike('name', targetName)
                .maybeSingle()
              if (remoteSub?.id) {
                if (remoteSub.id !== item.record_id) {
                  db.prepare("UPDATE subjects SET id = ?, sync_status = 'synced' WHERE id = ?").run(remoteSub.id, item.record_id)
                  db.prepare('UPDATE class_subjects SET subject_id = ? WHERE subject_id = ?').run(remoteSub.id, item.record_id)
                  db.prepare('UPDATE grades SET subject_id = ? WHERE subject_id = ?').run(remoteSub.id, item.record_id)
                }
                db.prepare("UPDATE subjects SET sync_status = 'synced' WHERE id = ?").run(remoteSub.id)
                autoHealed = true
              }
            }
          } catch (subCollisionErr) {
            console.warn('[Auto-healing sync] Subject collision heal failed:', subCollisionErr)
          }
        }

        // 7. Auto-heal: class_subjects already existing on Supabase
        if (!autoHealed && item.table_name === 'class_subjects') {
          try {
            const { data: remoteCs } = await supabase
              .from('class_subjects')
              .select('id')
              .eq('id', item.record_id)
              .maybeSingle()
            if (remoteCs?.id) {
              db.prepare("UPDATE class_subjects SET sync_status = 'synced' WHERE id = ?").run(item.record_id)
              autoHealed = true
            }
          } catch (csCheckErr) {
            console.warn('[Auto-healing sync] class_subjects verification failed:', csCheckErr)
          }
        }

        if (autoHealed) {
          db.prepare(
            `UPDATE sync_queue
             SET status = 'synced', synced_at = CURRENT_TIMESTAMP, error_message = NULL
             WHERE id = ?`
          ).run(item.id)
          try {
            db.prepare(`UPDATE ${item.table_name} SET sync_status = 'synced' WHERE id = ?`).run(
              item.record_id
            )
          } catch {}
          processedCount++
          continue
        }

        // ── UNRECOVERABLE ROW ERROR HANDLING ──
        // Distinguish systemic table/schema failure from isolated row failure
        const isTableSchemaErr =
          error?.code === 'PGRST204' ||
          error?.code === 'PGRST200' ||
          error?.code === '42P01' ||
          errMsg.includes('relation') ||
          errMsg.includes('schema cache')

        if (isTableSchemaErr) {
          sessionFailedTables.add(item.table_name)
        }

        // Report to cloud telemetry & SQLite mouchard (with automatic 15-min deduplication)
        TelemetryService.reportSyncBlockage(
          item.table_name,
          item.record_id,
          errMsg,
          totalItemsCount
        ).catch(() => {})

        const currentRetries = Number(item.retry_count || 0) + 1
        const newStatus = currentRetries >= 5 ? 'failed' : 'error'

        db.prepare(
          `UPDATE sync_queue
           SET status = ?, retry_count = ?, error_message = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(newStatus, currentRetries, errMsg, item.id)
      }
    }
  }

  // Flush any pending telemetry to Supabase audit_logs
  await TelemetryService.flushPendingLogs().catch(() => {})
}

interface MergeResult {
  mergedRecord: Record<string, any>
  stillPendingFields: Record<string, any>
  hasConflict: boolean
  shouldKeepDelete: boolean
}

/**
 * 3-Way Field-Level Merge for concurrent offline/online modifications across workstations.
 *
 * Example Scenario:
 * - PC 1 modified fields offline on Monday (e.g. address, phone).
 * - PC 2 modified fields online on Monday evening (e.g. classroom, phone).
 * - On Wednesday, PC 1 connects and pulls PC 2's remote changes.
 *
 * Result:
 * - Non-conflicting fields are merged (PC 1 gets PC 2's classroom; PC 1 keeps address).
 * - Conflicting fields (phone) resolve via Last-Write-Wins (LWW) based on true modification timestamps.
 * - Local queue is updated so subsequent push sends the unified record without wiping out remote changes.
 */
function mergeRecordFields(
  tableName: string,
  localRecord: Record<string, any>,
  remoteRecord: Record<string, any>,
  pendingQueueItems: any[],
  colNames: Set<string>
): MergeResult {
  // 1. Check if local had a pending delete action
  const deleteItem = pendingQueueItems.find((q) => q.action === 'delete')
  if (deleteItem) {
    const localDeleteTime = new Date(deleteItem.created_at || '2000-01-01').getTime()
    const remoteUpdateTime = new Date(remoteRecord.updated_at || '2000-01-01').getTime()
    if (remoteUpdateTime > localDeleteTime) {
      // Remote was updated after local delete -> remote update wins
      return {
        mergedRecord: { ...remoteRecord },
        stillPendingFields: {},
        hasConflict: true,
        shouldKeepDelete: false
      }
    } else {
      // Local delete is newer -> local delete wins
      return {
        mergedRecord: { ...localRecord, deleted: 1 },
        stillPendingFields: { deleted: 1 },
        hasConflict: true,
        shouldKeepDelete: true
      }
    }
  }

  // 2. Aggregate local changes
  const localQueuedData: Record<string, any> = {}

  for (const q of pendingQueueItems) {
    try {
      const parsed = typeof q.data === 'string' ? JSON.parse(q.data || '{}') : (q.data || {})
      Object.assign(localQueuedData, parsed)
    } catch {}
  }

  const localChangedFields = new Set(
    Object.keys(localQueuedData).filter(
      (k) => k !== 'id' && k !== 'sync_status' && k !== 'search_text' && k !== 'created_at' && k !== 'updated_at'
    )
  )

  const mergedRecord: Record<string, any> = { ...localRecord }
  const stillPendingFields: Record<string, any> = {}
  let hasConflict = false

  for (const col of Object.keys(remoteRecord)) {
    if (!colNames.has(col) || col === 'id' || col === 'sync_status' || col === 'search_text') {
      continue
    }

    const localVal = localRecord[col]
    const remoteVal = remoteRecord[col]

    if (!localChangedFields.has(col)) {
      // Field was untouched locally by PC 1: adopt remote value (PC 2's modification)!
      mergedRecord[col] = remoteVal
    } else {
      // Field was modified locally by PC 1!
      const isSame =
        localVal === remoteVal ||
        (localVal == null && remoteVal == null) ||
        (typeof localVal === 'number' && typeof remoteVal === 'number' && localVal === remoteVal) ||
        String(localVal) === String(remoteVal)

      if (isSame) {
        mergedRecord[col] = localVal
      } else {
        // True field divergence:
        // Local user explicitly modified this field offline.
        // Preserve local modification and queue it to be propagated to cloud alongside remote merged fields.
        hasConflict = true
        mergedRecord[col] = localVal
        stillPendingFields[col] = localVal
        LoggerService.log(
          'info',
          'sync',
          `[Arbitrage Conflit] Table ${tableName}, ID ${remoteRecord.id}, Champ '${col}' : modification locale (${localVal}) préservée face à la valeur distante (${remoteVal})`
        )
      }
    }
  }

  // 3. Sensitive domain protections (Receipt numbers & print tracking)
  if (tableName === 'student_payments' || tableName === 'cash_journal') {
    if (!mergedRecord.receipt_number && localRecord.receipt_number) {
      mergedRecord.receipt_number = localRecord.receipt_number
    }
    mergedRecord.print_count = Math.max(
      Number(localRecord.print_count || 0),
      Number(remoteRecord.print_count || 0)
    )
    if (!mergedRecord.last_printed_at && localRecord.last_printed_at) {
      mergedRecord.last_printed_at = localRecord.last_printed_at
    }
    if (!mergedRecord.last_printed_by && localRecord.last_printed_by) {
      mergedRecord.last_printed_by = localRecord.last_printed_by
    }
  }

  return {
    mergedRecord,
    stillPendingFields,
    hasConflict,
    shouldKeepDelete: false
  }
}

/**
 * Pull remote changes from Supabase in batch transactions with non-destructive conflict handling.
 */
async function pullRemoteChanges(forceFullSync: boolean = false) {
  let hasPullErrors = false
  const settingsRow = db
    .prepare("SELECT value FROM settings WHERE key = 'last_sync_time'")
    .get() as { value: string } | undefined

  let fetchThreshold = '2020-01-01T00:00:00Z'
  if (!forceFullSync && settingsRow && settingsRow.value) {
    try {
      const parsed = JSON.parse(settingsRow.value)
      const dateVal = new Date(parsed)
      if (!isNaN(dateVal.getTime())) {
        // 5-minute safety overlap window to ensure no remote changes are missed due to clock drift
        fetchThreshold = new Date(dateVal.getTime() - 5 * 60 * 1000).toISOString()
      } else {
        fetchThreshold = parsed
      }
    } catch {
      fetchThreshold = settingsRow.value
    }
  }

  const tables = [
    'users',
    'students',
    'student_fees',
    'student_payments',
    'personnel',
    'time_tracking',
    'daily_attendance',
    'personnel_absences',
    'salary_advances',
    'custom_deductions',
    'cash_journal',
    'subjects',
    'grades',
    'class_subjects',
    'assessments',
    'parent_events',
    'event_payments',
    'bus_attendance',
    'canteen_attendance',
    'cash_closures'
  ]

  db.pragma('foreign_keys = OFF')

  try {
    // 0. Tombstone Parity Guard: Align all deleted records from Supabase across all workstations
    try {
      const fetchAllDeleted = async (tbl: string) => {
        let out: any[] = []
        let page = 0
        while (true) {
          const { data, error } = await supabase
            .from(tbl)
            .select('id, updated_at')
            .eq('deleted', true)
            .order('id', { ascending: true })
            .range(page * 1000, page * 1000 + 999)
          if (error || !data) break
          out = out.concat(data)
          if (data.length < 1000) break
          page++
        }
        return out
      }
      const [delStudents, delPayments, delCash, delFees, delEventPayments, delPersonnel, delUsers, delSubjects] =
        await Promise.all([
          fetchAllDeleted('students'),
          fetchAllDeleted('student_payments'),
          fetchAllDeleted('cash_journal'),
          fetchAllDeleted('student_fees'),
          fetchAllDeleted('event_payments'),
          fetchAllDeleted('personnel'),
          fetchAllDeleted('users'),
          fetchAllDeleted('subjects')
        ])

      const applyTombstonesTx = db.transaction(() => {
        const alignTableTombstones = (tbl: string, records: any[]) => {
          for (const r of records) {
            // Une intention locale non résolue (y compris quarantaine/échec) prime :
            // elle sera examinée cas par cas, jamais purgée silencieusement.
            const hasUnresolved = db.prepare(
              `SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('pending', 'error', 'quarantined', 'failed') AND action != 'delete'`
            ).get(tbl, r.id)
            if (hasUnresolved) continue

            // LWW : ne supprimer que si la version locale n'est pas plus récente que la tombstone cloud
            const localRow = db
              .prepare(`SELECT updated_at FROM ${tbl} WHERE id = ? AND deleted = 0`)
              .get(r.id) as { updated_at?: string } | undefined
            if (!localRow) continue
            const localTs = new Date(localRow.updated_at || '2000-01-01').getTime()
            const remoteTs = new Date(r.updated_at || '2000-01-01').getTime()
            if (localTs > remoteTs) continue

            if (tbl === 'students') {
              const activeChildren = db
                .prepare(
                  'SELECT COUNT(*) as c FROM student_payments WHERE student_id = ? AND deleted = 0'
                )
                .get(r.id) as { c: number }
              if (activeChildren.c > 0) continue
            }

            db.prepare(
              `UPDATE ${tbl} SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ? AND deleted = 0`
            ).run(r.updated_at || new Date().toISOString(), r.id)
            try {
              db.prepare(`DELETE FROM sync_queue WHERE table_name = ? AND record_id = ? AND action != 'delete' AND status IN ('pending', 'error')`).run(tbl, r.id)
            } catch {}
          }
        }

        alignTableTombstones('students', delStudents)
        alignTableTombstones('student_payments', delPayments)
        alignTableTombstones('cash_journal', delCash)
        alignTableTombstones('student_fees', delFees)
        alignTableTombstones('event_payments', delEventPayments)
        alignTableTombstones('personnel', delPersonnel)
        alignTableTombstones('users', delUsers)
        alignTableTombstones('subjects', delSubjects)
      })
      applyTombstonesTx()
    } catch (tombErr) {
      console.warn('[Sync] Non-blocking warning aligning tombstones:', tombErr)
    }

    for (let i = 0; i < tables.length; i++) {
      const table = tables[i]
      if (!SYNCABLE_TABLES.has(table)) continue

      const tablePercent = 50 + Math.round(((i + 1) / (tables.length + 2)) * 45)
      broadcastProgress({
        phase: 'pulling',
        current: i + 1,
        total: tables.length,
        percent: tablePercent,
        message: `Récupération depuis le cloud : ${table}...`,
        tableName: table
      })

      // Fetch paginated remote records
      let allRecords: any[] = []
      let page = 0
      const pageSize = 1000
      let fetchMore = true

      while (fetchMore) {
        const from = page * pageSize
        const to = from + pageSize - 1
        const pkCol = table === 'settings' ? 'key' : 'id'
        let query = supabase.from(table).select('*')
        // Tables de catalogue/référence critiques (parent_events, subjects, etc.) : toujours téléchargées intégralement
        if (!ALWAYS_FULL_PULL_TABLES.has(table)) {
          query = query.gt('updated_at', fetchThreshold)
        }
        query = query
          .order('updated_at', { ascending: true })
          .order(pkCol, { ascending: true })
          .range(from, to)
        const { data, error } = await (query as any)

        if (error) {
          if (error.code === 'PGRST205') {
            console.warn(`[Sync] Table non encore disponible sur Supabase : ${table} (PGRST205).`)
            fetchMore = false
            break
          }
          if (isNetworkOrOfflineError(error)) {
            LoggerService.log('warn', 'sync', `Récupération en attente de connexion réseau sur ${table}`)
            fetchMore = false
            break
          }
          LoggerService.log('error', 'sync', `Erreur de récupération sur ${table}`, error)
          hasPullErrors = true
          fetchMore = false
          break
        }

        if (data && data.length > 0) {
          allRecords.push(...data)
          if (data.length < pageSize) {
            fetchMore = false
          } else {
            page++
          }
        } else {
          fetchMore = false
        }
      }

      if (allRecords.length === 0) continue

      const tableCols = db.prepare(`PRAGMA table_info(${table})`).all() as any[]
      const colNames = new Set<string>(tableCols.map((c) => c.name))
      const hasLastSyncedAt = colNames.has('last_synced_at')

      // Wrap in SQLite transaction for maximum speed and atomic consistency
      const applyTableBatch = db.transaction((records: any[]) => {
        for (const record of records) {
          const local = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(record.id) as any
          const { search_text, ...recordToSave } = record
          delete recordToSave.sync_status
          delete recordToSave.last_synced_at

          for (const key in recordToSave) {
            const val = recordToSave[key]
            if (typeof val === 'boolean') {
              recordToSave[key] = val ? 1 : 0
            } else if (typeof val === 'object' && val !== null) {
              recordToSave[key] = JSON.stringify(val)
            }
          }

          if (recordToSave.deleted) {
            if (local) {
              // Check if local workstation has a pending edit made strictly AFTER the remote deletion
              let pendingItems: any[] = []
              try {
                pendingItems = db
                  .prepare(
                    `SELECT * FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('pending', 'error')`
                  )
                  .all(table, record.id) as any[]
              } catch {
                pendingItems = []
              }

              let localHasNewerEdit = false
              const remoteDelTime = new Date(recordToSave.updated_at || '2000-01-01').getTime()

              for (const q of pendingItems) {
                if (q.action !== 'delete') {
                  const qTime = new Date(q.created_at || q.updated_at || '2000-01-01').getTime()
                  if (qTime > remoteDelTime) {
                    localHasNewerEdit = true
                    break
                  }
                }
              }

              if (localHasNewerEdit) {
                // Local user actively edited/re-enrolled this record AFTER the remote deletion
                // Keep local active, let push propagate it
                continue
              }

              // Remote deletion confirmed (sans effacer d'éléments déjà isolés en quarantaine/failed)
              const hasBlocked = db
                .prepare(
                  `SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('quarantined', 'failed') AND action != 'delete'`
                )
                .get(table, record.id)
              if (hasBlocked) continue

              db.prepare(
                `UPDATE ${table} SET deleted = 1, sync_status = 'synced', updated_at = ? WHERE id = ?`
              ).run(recordToSave.updated_at, record.id)

              try {
                db.prepare(
                  `DELETE FROM sync_queue WHERE table_name = ? AND record_id = ? AND action != 'delete' AND status IN ('pending', 'error')`
                ).run(table, record.id)
              } catch {
                // Table might not be in sync_queue
              }
            } else {
              recordToSave.sync_status = 'synced'
              if (hasLastSyncedAt) recordToSave.last_synced_at = new Date().toISOString()
              for (const k of Object.keys(recordToSave)) {
                if (!colNames.has(k)) delete recordToSave[k]
              }
              const fields = Object.keys(recordToSave).join(', ')
              const placeholders = Object.keys(recordToSave)
                .map(() => '?')
                .join(', ')
              db.prepare(
                `INSERT INTO ${table} (${fields}) VALUES (${placeholders})`
              ).run(...Object.values(recordToSave))
            }
            continue
          }

          if (table === 'cash_journal' && !recordToSave.department) {
            recordToSave.department = 'eleve'
          }

          // Protect receipt_number & print status from regression (cloud pull must never reset local impressions or erase receipt numbers)
          if (table === 'student_payments' || table === 'cash_journal') {
            if (!recordToSave.receipt_number && local?.receipt_number) {
              recordToSave.receipt_number = local.receipt_number
            }
            recordToSave.print_count = Math.max(Number(local?.print_count || 0), Number(recordToSave.print_count || 0))
            if (!recordToSave.last_printed_at && local?.last_printed_at) {
              recordToSave.last_printed_at = local.last_printed_at
            }
            if (!recordToSave.last_printed_by && local?.last_printed_by) {
              recordToSave.last_printed_by = local.last_printed_by
            }

            // If local workstation has a verified receipt number but remote cloud has NULL, schedule cloud healing
            if (local?.receipt_number && !record.receipt_number) {
              addToSyncQueue(table, local.id, 'update', {
                id: local.id,
                receipt_number: local.receipt_number,
                updated_at: new Date().toISOString()
              })
            }
          }

          // Protect payroll_start_date from regression when remote has null/empty
          if (table === 'personnel') {
            if (!recordToSave.payroll_start_date && local?.payroll_start_date) {
              recordToSave.payroll_start_date = local.payroll_start_date
              addToSyncQueue('personnel', local.id, 'update', {
                id: local.id,
                payroll_start_date: local.payroll_start_date,
                updated_at: new Date().toISOString()
              })
            }
          }

          // Safe conflict resolution for unique constraints (tables with composite candidate keys)
          const uniqueConstraints: Record<string, string[]> = {
            student_fees: ['student_id', 'school_year'],
            bus_attendance: ['student_id', 'attendance_date'],
            canteen_attendance: ['student_id', 'attendance_date'],
            salary_calculations: ['personnel_id', 'month'],
            grades: ['student_id', 'subject_id', 'school_year', 'term'],
            custom_deductions: ['personnel_id', 'month'],
            daily_attendance: ['personnel_id', 'attendance_date'],
            class_subjects: ['class_name', 'subject_id'],
            assessments: ['school_year', 'class_name', 'term_value'],
            time_tracking: ['personnel_id', 'month']
          }

          for (const k of Object.keys(recordToSave)) {
            if (!colNames.has(k)) {
              delete recordToSave[k]
            }
          }

          // Handle table unique constraints safely
          const constraintKeys = uniqueConstraints[table]
          if (constraintKeys) {
            const hasAllKeys = constraintKeys.every(
              (k) => recordToSave[k] !== undefined && recordToSave[k] !== null
            )
            if (hasAllKeys) {
              const whereClause = constraintKeys.map((k) => `${k} = ?`).join(' AND ')
              const values = constraintKeys.map((k) => recordToSave[k])
              const conflict = db
                .prepare(`SELECT id FROM ${table} WHERE ${whereClause} AND id != ?`)
                .get(...values, record.id) as any

              if (conflict) {
                db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(conflict.id)
              }
            }
          }

          // Intelligent collision resolution for students on registration_number during PULL
          if (table === 'students' && recordToSave.registration_number) {
            const collision = db
              .prepare('SELECT * FROM students WHERE registration_number = ? AND id != ?')
              .get(recordToSave.registration_number, record.id) as any

            if (collision) {
              const sameLastName =
                (collision.last_name || '').trim().toLowerCase() === (recordToSave.last_name || '').trim().toLowerCase()
              const sameFirstName =
                (collision.first_name || '').trim().toLowerCase() === (recordToSave.first_name || '').trim().toLowerCase()

              if (sameLastName && sameFirstName) {
                // CAS A : Même élève créé sous 2 UUIDs distincts (panne de synchronisation inter-postes).
                // L'UUID Cloud fait autorité : on réaligne l'historique local sur l'UUID Cloud
                const oldId = collision.id
                const newId = record.id
                console.warn(
                  `[Pull Sync] Duplicate student detected for registration_number '${recordToSave.registration_number}' (${collision.last_name} ${collision.first_name}). Aligning local ${oldId} -> cloud ${newId}`
                )

                db.transaction(() => mergeStudentRecordsSafe(oldId, newId))()
              } else {
                // CAS B : Deux enfants réels différents ayant reçu le même matricule par deux caisses hors-ligne.
                // L'élève distant conserve son matricule officiel issu du Cloud.
                // L'élève local conserve son identité et ses paiements, et reçoit le prochain matricule libre non conflictuel.
                const yearPrefix = (recordToSave.registration_number.match(/^(\d{4})/) || [null, new Date().getFullYear().toString()])[1]
                const maxLocal = db.prepare(`
                  SELECT MAX(CAST(SUBSTR(registration_number, 6) AS INTEGER)) as max_num 
                  FROM students 
                  WHERE registration_number LIKE ?
                `).get(`${yearPrefix}-%`) as { max_num: number | null } | undefined

                const nextNum = (maxLocal?.max_num || 0) + 1
                const newRegNum = `${yearPrefix}-${String(nextNum).padStart(5, '0')}`
                console.warn(
                  `[Pull Sync] Matricule collision on ${recordToSave.registration_number} between local [${collision.last_name} ${collision.first_name}] and cloud [${recordToSave.last_name} ${recordToSave.first_name}]. Reassigning local student to ${newRegNum}`
                )

                db.prepare("UPDATE students SET registration_number = ?, sync_status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                  .run(newRegNum, collision.id)

                addToSyncQueue('students', collision.id, 'update', {
                  ...collision,
                  registration_number: newRegNum,
                  updated_at: new Date().toISOString()
                })

                try {
                  db.prepare(`
                    INSERT INTO settings_history (key, old_value, new_value, changed_by, created_at)
                    VALUES (?, ?, ?, 'sync_matricule_reassign', CURRENT_TIMESTAMP)
                  `).run(`matricule_collision:${collision.id}`, collision.registration_number, newRegNum)
                } catch {}
              }
            }
          }

          try {
            if (!local) {
              recordToSave.sync_status = 'synced'
              if (hasLastSyncedAt) recordToSave.last_synced_at = new Date().toISOString()
              const fields = Object.keys(recordToSave).join(', ')
              const placeholders = Object.keys(recordToSave)
                .map(() => '?')
                .join(', ')
              db.prepare(
                `INSERT INTO ${table} (${fields}) VALUES (${placeholders})`
              ).run(...Object.values(recordToSave))
            } else {
              // Local record exists: check if there are pending unpushed changes
              let pendingItems: any[] = []
              try {
                pendingItems = db
                  .prepare(
                    `SELECT * FROM sync_queue WHERE table_name = ? AND record_id = ? AND status IN ('pending', 'error') ORDER BY id ASC`
                  )
                  .all(table, record.id) as any[]
              } catch {
                pendingItems = []
              }

              if (pendingItems.length === 0) {
                // No pending local edits: apply remote updates directly
                const localDate = new Date(local.updated_at || '2000-01-01')
                const cloudDate = new Date(record.updated_at || '2000-01-01')
                const hasNewerPrint =
                  table === 'student_payments' &&
                  (recordToSave.print_count || 0) > (local.print_count || 0)
                const hasNewerDeparture =
                  table === 'students' &&
                  Boolean(recordToSave.departure_date) &&
                  !local?.departure_date

                const localTs = localDate.getTime()
                const cloudTs = cloudDate.getTime()
                const localStrictlyNewer = localTs > cloudTs + 1000 && !hasNewerPrint && !hasNewerDeparture
                let allowApplyRemote =
                  !localStrictlyNewer && (localTs <= cloudTs || forceFullSync || hasNewerPrint || hasNewerDeparture)
                if (forceFullSync && localStrictlyNewer) {
                  // Règle A2 : comparer champ par champ ; ne jamais écraser silencieusement une divergence locale plus récente
                  const diffs = computeRowFieldDiffs(table, local, recordToSave)
                  if (diffs.length === 0) {
                    allowApplyRemote = true
                  } else {
                    console.warn(
                      `[Pull Sync] Divergence préservée (local plus récent) sur ${table}:${record.id} (${diffs.map((d) => d.field).join(', ')})`
                    )
                  }
                }

                if (allowApplyRemote) {
                  // Un élève supprimé dans le cloud mais ayant encore des paiements actifs locaux
                  // ne doit pas être tombstoné silencieusement : divergence à réconcilier cas par cas.
                  if (
                    table === 'students' &&
                    (recordToSave.deleted === 1 || recordToSave.deleted === true) &&
                    (local.deleted === 0 || local.deleted === false)
                  ) {
                    const activeChildren = db
                      .prepare(
                        'SELECT COUNT(*) as c FROM student_payments WHERE student_id = ? AND deleted = 0'
                      )
                      .get(record.id) as { c: number }
                    if (activeChildren.c > 0) {
                      console.warn(
                        `[Pull Sync] Élève ${record.id} supprimé dans le cloud mais ${activeChildren.c} paiement(s) actif(s) en local — tombstone suspendue, à réconcilier.`
                      )
                      continue
                    }
                  }
                  delete recordToSave.id
                  delete recordToSave.sync_status
                  delete recordToSave.last_synced_at

                  const updates = Object.entries(recordToSave)
                    .filter(([k]) => colNames.has(k))
                    .map(([key]) => `${key} = ?`)
                    .join(', ')
                  const vals = Object.entries(recordToSave)
                    .filter(([k]) => colNames.has(k))
                    .map(([, v]) => v)

                  const nowIso = new Date().toISOString()
                  if (hasLastSyncedAt) {
                    db.prepare(`UPDATE ${table} SET ${updates}, sync_status = 'synced', last_synced_at = ? WHERE id = ?`).run(
                      ...vals,
                      nowIso,
                      record.id
                    )
                  } else {
                    db.prepare(`UPDATE ${table} SET ${updates}, sync_status = 'synced' WHERE id = ?`).run(
                      ...vals,
                      record.id
                    )
                  }

                  if (table === 'student_payments') {
                    try {
                      db.prepare(`
                        UPDATE cash_journal 
                        SET print_count = MAX(COALESCE(print_count, 0), ?),
                            last_printed_at = COALESCE(?, last_printed_at),
                            last_printed_by = COALESCE(?, last_printed_by),
                            receipt_number = COALESCE(?, receipt_number)
                        WHERE related_payment_id = ?
                      `).run(
                        recordToSave.print_count || 0,
                        recordToSave.last_printed_at || null,
                        recordToSave.last_printed_by || null,
                        recordToSave.receipt_number || null,
                        record.id
                      )
                    } catch {}
                  }
                }
              } else {
                // CONCURRENT EDIT DETECTED: 3-way field-level merge
                const mergeRes = mergeRecordFields(table, local, recordToSave, pendingItems, colNames)

                if (mergeRes.shouldKeepDelete) {
                  db.prepare(`UPDATE ${table} SET deleted = 1 WHERE id = ?`).run(record.id)
                  continue
                }

                // If remote update superseded local delete, remove delete queue item
                const delQ = pendingItems.find((q) => q.action === 'delete')
                if (delQ && !mergeRes.shouldKeepDelete) {
                  db.prepare(`DELETE FROM sync_queue WHERE id = ?`).run(delQ.id)
                  pendingItems = pendingItems.filter((q) => q.id !== delQ.id)
                }

                const updateCols = Object.keys(mergeRes.mergedRecord).filter(
                  (k) => colNames.has(k) && k !== 'id'
                )
                const setClause = updateCols.map((c) => `${c} = ?`).join(', ')
                const updateVals = updateCols.map((c) => mergeRes.mergedRecord[c])
                const hasPendingToPush = Object.keys(mergeRes.stillPendingFields).length > 0
                const nextStatus = hasPendingToPush ? 'pending' : 'synced'

                db.prepare(`UPDATE ${table} SET ${setClause}, sync_status = ? WHERE id = ?`).run(
                  ...updateVals,
                  nextStatus,
                  record.id
                )

                // Update sync_queue accordingly
                if (hasPendingToPush && pendingItems.length > 0) {
                  const latestQ = pendingItems[pendingItems.length - 1]
                  db.prepare(
                    `UPDATE sync_queue SET data = ?, status = 'pending', error_message = NULL WHERE id = ?`
                  ).run(
                    JSON.stringify({ ...mergeRes.mergedRecord, ...mergeRes.stillPendingFields }),
                    latestQ.id
                  )

                  if (pendingItems.length > 1) {
                    const oldIds = pendingItems.slice(0, -1).map((q) => q.id)
                    db.prepare(`DELETE FROM sync_queue WHERE id IN (${oldIds.map(() => '?').join(',')})`).run(
                      ...oldIds
                    )
                  }
                } else if (pendingItems.length > 0) {
                  const allIds = pendingItems.map((q) => q.id)
                  db.prepare(
                    `UPDATE sync_queue SET status = 'synced', synced_at = CURRENT_TIMESTAMP, error_message = NULL WHERE id IN (${allIds.map(() => '?').join(',')})`
                  ).run(...allIds)
                }

                if (table === 'student_payments') {
                  try {
                    db.prepare(`
                      UPDATE cash_journal 
                      SET print_count = MAX(COALESCE(print_count, 0), ?),
                          last_printed_at = COALESCE(?, last_printed_at),
                          last_printed_by = COALESCE(?, last_printed_by),
                          receipt_number = COALESCE(?, receipt_number)
                      WHERE related_payment_id = ?
                    `).run(
                      mergeRes.mergedRecord.print_count || 0,
                      mergeRes.mergedRecord.last_printed_at || null,
                      mergeRes.mergedRecord.last_printed_by || null,
                      mergeRes.mergedRecord.receipt_number || null,
                      record.id
                    )
                  } catch {}
                }

                if (mergeRes.hasConflict) {
                  try {
                    db.prepare(`
                      INSERT INTO settings_history (key, old_value, new_value, changed_by, created_at)
                      VALUES (?, ?, ?, 'sync_field_merge', CURRENT_TIMESTAMP)
                    `).run(
                      `conflict:${table}:${record.id}`,
                      JSON.stringify(local),
                      JSON.stringify(mergeRes.mergedRecord)
                    )
                  } catch {}
                }
              }
            }
          } catch (err) {
            console.error(`Sync error applying row in ${table}:`, err)
            hasPullErrors = true
          }
        }
      })

      applyTableBatch(allRecords)
    }

    // Pull and safely deep-merge settings from cloud (finance_prices, class_sections)
    try {
      broadcastProgress({
        phase: 'pulling',
        current: tables.length,
        total: tables.length,
        percent: 95,
        message: 'Synchronisation des tarifs et paramètres...',
        tableName: 'settings'
      })

      const { data: cloudSettings, error: settingsPullError } = await supabase
        .from('settings')
        .select('*')

      if (!settingsPullError && cloudSettings) {
        for (const remoteRow of cloudSettings) {
          if (remoteRow.key === 'finance_prices' && remoteRow.value) {
            const localPricesRow = db
              .prepare("SELECT value, updated_at FROM settings WHERE key = 'finance_prices'")
              .get() as { value: string; updated_at?: string } | undefined

            const remotePricesVal =
              typeof remoteRow.value === 'string'
                ? JSON.parse(remoteRow.value)
                : remoteRow.value
            const localPricesVal = localPricesRow
              ? typeof localPricesRow.value === 'string'
                ? JSON.parse(localPricesRow.value)
                : localPricesRow.value
              : {}

            const remoteDate = new Date(remoteRow.updated_at || '2000-01-01')
            const localDate = new Date(localPricesRow?.updated_at || '2000-01-01')
            const preferRemote = remoteDate >= localDate

            const merged = deepMergeFinancePrices(localPricesVal, remotePricesVal, preferRemote)
            db.prepare(
              `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('finance_prices', ?, ?)`
            ).run(JSON.stringify(merged), remoteRow.updated_at || new Date().toISOString())
          } else if (remoteRow.key === 'remediation_decisions' && remoteRow.value) {
            const localDecRow = db
              .prepare("SELECT value FROM settings WHERE key = 'remediation_decisions'")
              .get() as { value: string } | undefined
            const remoteDecVal = typeof remoteRow.value === 'string' ? JSON.parse(remoteRow.value) : remoteRow.value
            const localDecVal = localDecRow ? (typeof localDecRow.value === 'string' ? JSON.parse(localDecRow.value) : localDecRow.value) : {}
            const merged = deepMergeRemediationDecisions(localDecVal, remoteDecVal)
            db.prepare(
              `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('remediation_decisions', ?, ?)`
            ).run(JSON.stringify(merged), remoteRow.updated_at || new Date().toISOString())
          } else if (remoteRow.key !== 'last_sync_time' && !LOCAL_ONLY_SETTINGS.has(remoteRow.key)) {
            const localRow = db
              .prepare('SELECT value, updated_at FROM settings WHERE key = ?')
              .get(remoteRow.key) as { value: string; updated_at?: string } | undefined

            if (!localRow || new Date(localRow.updated_at || '2000-01-01') <= new Date(remoteRow.updated_at || '2000-01-01')) {
              db.prepare(
                `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)`
              ).run(
                remoteRow.key,
                typeof remoteRow.value === 'object' ? JSON.stringify(remoteRow.value) : remoteRow.value,
                remoteRow.updated_at || new Date().toISOString()
              )
            }
          }
        }
      }
    } catch (settingsErr) {
      console.error('Error pulling and merging settings:', settingsErr)
    }
  } finally {
    db.pragma('foreign_keys = ON')
  }

  if (!hasPullErrors) {
    db.prepare(
      `INSERT OR REPLACE INTO settings (key, value, updated_at)
       VALUES ('last_sync_time', ?, CURRENT_TIMESTAMP)`
    ).run(JSON.stringify(new Date().toISOString()))

    // Relève le plancher monotone des numéros de reçu au MAX local (lignes cloud
    // rapatriées incluses) pour empêcher toute réutilisation future inter-postes.
    try {
      const { PaymentRepository } = await import('../database/repositories/payment.repository')
      PaymentRepository.bumpReceiptHighWaterFromLocal()
    } catch (e) {
      console.warn('[Sync] receipt high-water bump skipped:', e)
    }
  }
}

/**
 * Assainissement intelligent et unique de l'outbox (v2.3.7):
 * S'exécute une seule fois par poste pour aligner les marqueurs 'pending' résiduels
 * sans jamais perdre de vraies modifications hors-ligne.
 */
export async function oneTimeSanitizeSyncQueue(): Promise<void> {
  try {
    const done = db
      .prepare("SELECT value FROM settings WHERE key = 'v237_sync_outbox_healed'")
      .get() as { value: string } | undefined
    if (done && done.value === 'true') {
      return
    }

    console.log('[Sanitize Outbox] Exécution de la sanitisation unique de l\'Outbox...')

    // 1. Purger les anciens éléments 'synced' de plus de 7 jours et tables structurelles
    db.prepare("DELETE FROM sync_queue WHERE status = 'synced' AND synced_at < datetime('now', '-7 days')").run()
    db.prepare("DELETE FROM sync_queue WHERE table_name IN ('class_subjects', 'subjects')").run()

    // 2. Ré-enfiler proprement les écritures 'pending' orphelines de la file (Règle n°4 : pas de faux 'synced')
    reconcilePendingOutbox()

    // 3. Compacter et dédoublonner la file sync_queue
    compactSyncQueue()

    // 4. Enregistrer la marque d'exécution
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('v237_sync_outbox_healed', 'true', CURRENT_TIMESTAMP)"
    ).run()

    console.log('[Sanitize Outbox] Sanitisation unique terminée avec succès.')
  } catch (err) {
    console.warn('[Sanitize Outbox] Erreur lors de la sanitisation unique:', err)
  }

  // Sanitisation: Compactage propre de la file sans forçage de sync_status
  try {
    compactSyncQueue()
  } catch (err239) {
    console.warn('[Sanitize Outbox] Notice:', err239)
  }
}

/**
 * Start periodic sync loop with safety checks
 */
export function startPeriodicSync() {
  setTimeout(async () => {
    try {
      const row = db
        .prepare("SELECT value FROM settings WHERE key = 'v252_deep_convergence_done'")
        .get() as { value: string } | undefined
      if (!row || !row.value) {
        console.log('[Sync] Launching automatic initial deep convergence for v2.5.2...')
        const convRes = await runDeepConvergence().catch((e) => {
          console.warn('[Sync] Auto deep convergence note:', e)
          return null
        })
        if (convRes && convRes.success) {
          db.prepare(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('v252_deep_convergence_done', 'true', CURRENT_TIMESTAMP)"
          ).run()
        }
      }

      // Volumetric Parity Self-Healing (v2.5.2) : couvre paiements, caisse, élèves ET fiches de frais.
      // Un écart persistant déclenche une convergence complète (pull intégral), au plus une
      // fois toutes les 6 heures pour éviter les boucles de rattrapage à chaque démarrage.
      try {
        const lastParityRow = db
          .prepare("SELECT value FROM settings WHERE key = 'v240_last_parity_convergence'")
          .get() as { value: string } | undefined
        const lastParity = lastParityRow ? new Date(lastParityRow.value).getTime() : 0
        const cooldownOk = Date.now() - lastParity > 6 * 60 * 60 * 1000

        if (cooldownOk) {
          // event_payments : colonne `deleted` ajoutée côté Cloud + local (migration tracée v2.4.1).
          const parityTables: Array<{ table: string; tolerance: number; filterDeleted: boolean }> = [
            { table: 'student_payments', tolerance: 2, filterDeleted: true },
            { table: 'cash_journal', tolerance: 2, filterDeleted: true },
            { table: 'students', tolerance: 2, filterDeleted: true },
            { table: 'student_fees', tolerance: 2, filterDeleted: true },
            { table: 'parent_events', tolerance: 1, filterDeleted: true },
            { table: 'event_payments', tolerance: 5, filterDeleted: true }
          ]
          let gapDetected: string | null = null
          let gapDirection: 'missing' | 'extra' | null = null
          for (const { table, tolerance, filterDeleted } of parityTables) {
            let remoteQuery = supabase.from(table).select('id', { count: 'exact', head: true })
            if (filterDeleted) remoteQuery = remoteQuery.eq('deleted', false)
            const remoteRes = await remoteQuery
            const remoteCount = remoteRes.count ?? 0
            const localRow = db
              .prepare(`SELECT count(*) as c FROM ${table}${filterDeleted ? ' WHERE deleted = 0' : ''}`)
              .get() as { c: number }
            if (remoteCount > 0 && localRow.c < remoteCount - tolerance) {
              gapDetected = `${table}: local (${localRow.c}) < cloud (${remoteCount})`
              gapDirection = 'missing'
              break
            }
            if (localRow.c > remoteCount + tolerance) {
              // Lignes locales en trop = envois perdus/non confirmés. On le signale sans
              // tirer le Cloud (un pull ne répare pas un push manquant) ; la matrice et la
              // file de synchro exposent l'écart pour remédiation au cas par cas (AGENTS.md §4).
              gapDetected = `${table}: local (${localRow.c}) > cloud (${remoteCount}) — envois possiblement perdus`
              gapDirection = 'extra'
              break
            }
          }
          if (gapDetected) {
            console.log(`[Sync] Écart volumétrique détecté (${gapDetected}).`)
            db.prepare(
              `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('v240_last_parity_convergence', ?, CURRENT_TIMESTAMP)`
            ).run(new Date().toISOString())
            if (gapDirection === 'missing') {
              console.log('[Sync] Rattrapage automatique de convergence (pull intégral)...')
              await runDeepConvergence().catch((e) => console.warn('[Sync] Auto deep convergence note:', e))
            }
          }
        }
      } catch (parityErr) {
        console.warn('[Sync] Parity check note:', parityErr)
      }
    } catch (errInit) {
      console.warn('[Sync] v2311 check note:', errInit)
    }

    await oneTimeSanitizeSyncQueue().catch(() => {})
    await syncWithCloud()
  }, 2000)

  setInterval(async () => {
    await syncWithCloud()
  }, 5 * 60 * 1000)
}

/**
 * Wipe Remote Data for development / reset purposes
 */
export async function wipeRemoteData() {
  if (!supabaseUrl || !supabaseKey) {
    return { success: false, error: 'Supabase non configuré' }
  }

  try {
    const { error: errBus } = await supabase
      .from('bus_attendance')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')
    const { error: errCanteen } = await supabase
      .from('canteen_attendance')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')
    const { error: errEventPay } = await supabase
      .from('event_payments')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')

    const { error: errCash } = await supabase
      .from('cash_journal')
      .delete()
      .not('related_student_id', 'is', null)

    const { error: err1 } = await supabase
      .from('student_payments')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')
    const { error: err2 } = await supabase
      .from('student_fees')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')
    const { error: err3 } = await supabase
      .from('students')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000')

    if (err1 || err2 || err3 || errBus || errCanteen || errEventPay || errCash) {
      return { success: false, error: 'Échec partiel de purge distante' }
    }
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}
