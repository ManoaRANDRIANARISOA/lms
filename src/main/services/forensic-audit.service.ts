/**
 * forensic-audit.service.ts — Recueil forensique complet (Poste ↔ Supabase + PASCOMA)
 *
 * 100 % LECTURE SEULE sur les données métier : ne fait AUCUNE confiance à `sync_queue`
 * ni à `sync_status = 'synced'` (car d'anciennes versions ont pu purger ou forcer `synced`).
 * Scanne ligne par ligne, champ par champ, puis téléverse le rapport sur Supabase (`audit_logs`)
 * pour consultation directe depuis n'importe quel poste Direction, avec export HTML/JSON optionnel.
 */

import os from 'os'
import { app } from 'electron'
import db from '../database/db'
import { supabase } from './sync.service'
import { TelemetryService } from './telemetry.service'
import { SettingsRepository } from '../database/repositories/settings.repository'
import { PASCOMA_27_STUDENTS } from '../data/pascoma_27'
import {
  computeRowFieldDiffs,
  FIELD_LABEL_FR,
  normalizeClassCompact,
  normalizePersonName,
  trigramSimilarity,
  type FieldDiff
} from './field-comparator'

export interface ForensicRowSummary {
  id: string
  label: string
  sync_status?: string
  updated_at?: string | null
  amount?: number | null
  date?: string | null
  receipt_number?: string | null
}

export interface ForensicFieldDivergence {
  id: string
  label: string
  sync_status?: string
  local_updated_at?: string | null
  cloud_updated_at?: string | null
  diffs: FieldDiff[]
}

export interface ForensicTableReport {
  table: string
  label: string
  hasDeletedColumn: boolean
  localActive: number
  localDeleted: number
  cloudActive: number
  cloudDeleted: number
  captiveCount: number
  missingCount: number
  cloudDeletedLocalActiveCount: number
  localDeletedCloudActiveCount: number
  fieldDivergenceCount: number
  captives: ForensicRowSummary[]
  missing: ForensicRowSummary[]
  cloudDeletedLocalActive: ForensicRowSummary[]
  localDeletedCloudActive: ForensicRowSummary[]
  fieldDivergences: ForensicFieldDivergence[]
}

export interface ForensicPascomaUnmatched {
  studentId: string
  registrationNumber: string | null
  name: string
  className: string | null
  createdAt: string | null
  paymentCount: number
  paymentTotal: number
  lastPaymentDate: string | null
  confirmedPresent: boolean
  closestPascoma?: {
    num: number
    name: string
    className: string
    score: number
  } | null
}

export interface ForensicAuditReport {
  station: string
  hostname: string
  platform: string
  appVersion: string
  auditedAt: string
  schoolYear: string
  cloudAvailable: boolean
  cloudError?: string
  queueCounts: {
    pending: number
    error: number
    failed: number
    quarantined: number
    skipped: number
    completed: number
    synced: number
  }
  blockedQueueItems: Array<{
    id: number
    table_name: string
    record_id: string
    action: string
    status: string
    error_message: string | null
    receipt_number: string | null
    amount: number | null
    student_id: string | null
    created_at: string
  }>
  tables: Record<string, ForensicTableReport>
  financialSummary: {
    localPaymentsActiveCount: number
    cloudPaymentsActiveCount: number
    localPaymentsTotal: number
    cloudPaymentsTotal: number
    paymentsDeltaAmount: number
    localCashIncomeTotal: number
    cloudCashIncomeTotal: number
    localCashExpenseTotal: number
    cloudCashExpenseTotal: number
    cashNetDeltaAmount: number
    bySchoolYear: Array<{
      schoolYear: string
      localCount: number
      cloudCount: number
      localTotal: number
      cloudTotal: number
      deltaAmount: number
    }>
  }
  settingsDiffs: Array<{
    key: string
    differs: boolean
    summary: string
  }>
  pascomaSummary: {
    cutoffDate: string
    totalPascomaEntries: number
    localActiveEnrolledBeforeCutoff: number
    matchedBeforeCutoff: number
    unmatchedBeforeCutoffCount: number
    newEnrolledAfterCutoffCount: number
    pascomaAbsentLocallyCount: number
    unmatchedLocal: ForensicPascomaUnmatched[]
    newEnrolledAfterCutoff: Array<{
      studentId: string
      name: string
      className: string | null
      createdAt: string | null
      lastPaymentDate: string | null
      paymentTotal: number
    }>
    pascomaAbsentLocally: Array<{
      num: number
      name: string
      className: string
      dob: string
      statusHint: string
    }>
  }
  totalDiscrepanciesCount: number
}

const AUDITED_TABLES: Array<{ table: string; label: string; hasDeleted: boolean }> = [
  { table: 'students', label: 'Élèves', hasDeleted: true },
  { table: 'student_fees', label: 'Fiches de frais', hasDeleted: true },
  { table: 'student_payments', label: 'Paiements scolaires', hasDeleted: true },
  { table: 'cash_journal', label: 'Journal de caisse', hasDeleted: true },
  { table: 'event_payments', label: 'Participations événements', hasDeleted: true },
  { table: 'parent_events', label: 'Événements parents', hasDeleted: true },
  { table: 'cash_closures', label: 'Clôtures Ticket Z', hasDeleted: false },
  { table: 'personnel', label: 'Personnel', hasDeleted: true },
  { table: 'time_tracking', label: 'Pointage heures', hasDeleted: true },
  { table: 'users', label: 'Comptes utilisateurs', hasDeleted: true }
]

const PASCOMA_CUTOFF_DATE = '2026-09-15'
const MAX_DETAIL_PER_BUCKET = 150

function cleanYear(val: unknown): string {
  return String(val ?? '').replace(/^["']+|["']+$/g, '').trim() || '(vide)'
}

async function fetchAllCloudTableRows(tableName: string): Promise<any[]> {
  const fetchAttempt = async (): Promise<any[]> => {
    const out: any[] = []
    let page = 0
    const pageSize = 1000
    for (;;) {
      const from = page * pageSize
      const pkCol = tableName === 'settings' ? 'key' : 'id'
      const { data, error } = await supabase
        .from(tableName)
        .select('*')
        .order(pkCol, { ascending: true })
        .range(from, from + pageSize - 1)
      if (error) throw new Error(`${tableName}: ${error.message}`)
      if (!data || data.length === 0) break
      out.push(...data)
      if (data.length < pageSize) break
      page++
      if (page > 200) break
    }
    return out
  }
  try {
    return await fetchAttempt()
  } catch (firstErr) {
    await new Promise((r) => setTimeout(r, 1200))
    return await fetchAttempt().catch(() => {
      throw firstErr
    })
  }
}

function getActiveSchoolYearLocal(): string {
  const raw = SettingsRepository.get('school_year') || SettingsRepository.get('current_school_year')
  const s = cleanYear(raw)
  if (s && s !== '(vide)') return s
  const now = new Date()
  const y = now.getFullYear()
  return now.getMonth() + 1 >= 8 ? `${y}-${y + 1}` : `${y - 1}-${y}`
}

function buildRowDescriptor(
  table: string,
  row: Record<string, any>,
  studentNames: Map<string, string>,
  eventNames: Map<string, string>,
  personnelNames: Map<string, string>
): ForensicRowSummary {
  const id = String(row.id || '')
  let label = id.slice(0, 12)
  let amount: number | null = null
  let date: string | null = null
  let receipt: string | null = row.receipt_number ? String(row.receipt_number) : null

  if (table === 'students') {
    const nm = `${row.last_name || ''} ${row.first_name || ''}`.trim() || id.slice(0, 8)
    label = `${nm}${row.class ? ` (${row.class})` : ''}${row.registration_number ? ` [${row.registration_number}]` : ''}`
    date = row.departure_date || row.enrollment_date || null
  } else if (table === 'student_fees') {
    const stName = studentNames.get(String(row.student_id || '')) || `Élève ${String(row.student_id || '').slice(0, 8)}`
    label = `${stName} — ${cleanYear(row.school_year)}${row.bus_route ? ` • Bus: ${row.bus_route}` : ''}`
    amount = Number(row.monthly_tuition || 0)
  } else if (table === 'student_payments') {
    const stName = studentNames.get(String(row.student_id || '')) || `Élève ${String(row.student_id || '').slice(0, 8)}`
    amount = Number(row.amount || 0)
    date = row.payment_date ? String(row.payment_date).slice(0, 10) : null
    label = `${stName} — ${row.payment_type || '?'} ${amount.toLocaleString('fr-FR')} Ar${receipt ? ` (${receipt})` : ''}`
  } else if (table === 'cash_journal') {
    amount = Number(row.amount || 0)
    date = row.transaction_date ? String(row.transaction_date).slice(0, 10) : null
    label = `${row.type || '?'} ${amount.toLocaleString('fr-FR')} Ar — ${String(row.description || row.category || '').slice(0, 55)}`
  } else if (table === 'event_payments') {
    const stName = studentNames.get(String(row.student_id || '')) || `Élève ${String(row.student_id || '').slice(0, 8)}`
    const evName = eventNames.get(String(row.event_id || '')) || `Événement`
    amount = Number(row.amount_paid || 0)
    date = row.payment_date ? String(row.payment_date).slice(0, 10) : null
    label = `${stName} — ${evName} (${amount.toLocaleString('fr-FR')} / ${Number(row.amount_due || 0).toLocaleString('fr-FR')} Ar)`
  } else if (table === 'parent_events') {
    label = String(row.name || id.slice(0, 8))
    date = row.event_date ? String(row.event_date).slice(0, 10) : null
    amount = Number(row.amount_per_parent || 0)
  } else if (table === 'cash_closures') {
    date = row.closure_date ? String(row.closure_date).slice(0, 10) : null
    amount = Number(row.expected_total || 0)
    label = `Clôture ${date || '?'} — ${row.station_code || '?'} (${row.cashier_username || '?'})`
  } else if (table === 'personnel') {
    label = `${row.last_name || ''} ${row.first_name || ''}`.trim() || id.slice(0, 8)
    date = row.departure_date || row.hire_date || null
  } else if (table === 'time_tracking') {
    const pName = personnelNames.get(String(row.personnel_id || '')) || String(row.personnel_id || '').slice(0, 8)
    label = `${pName} — ${row.month || '?'} (${Number(row.hours_worked || 0)}h)`
  } else if (table === 'users') {
    label = `${row.username || '?'} (${row.role || '?'})`
  }

  return {
    id,
    label,
    sync_status: row.sync_status ? String(row.sync_status) : undefined,
    updated_at: row.updated_at ? String(row.updated_at) : null,
    amount,
    date,
    receipt_number: receipt
  }
}

export async function runForensicAudit(options: { uploadToCloud?: boolean } = {}): Promise<{
  success: boolean
  report: ForensicAuditReport
  uploaded?: boolean
  uploadError?: string
}> {
  const station = TelemetryService.getStationCode()
  const hostname = os.hostname()
  const platform = `${process.platform} ${os.release()}`
  let appVersion = '2.5.1'
  try {
    appVersion = app.getVersion() || '2.5.1'
  } catch {}
  const auditedAt = new Date().toISOString()
  const schoolYear = getActiveSchoolYearLocal()

  // 1. Inspect sync_queue exhaustively (sans modifier la file)
  const queueAgg = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END) AS quarantined,
         SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN status = 'synced' THEN 1 ELSE 0 END) AS synced
       FROM sync_queue`
    )
    .get() as Record<string, number | null>

  const queueCounts = {
    pending: Number(queueAgg?.pending || 0),
    error: Number(queueAgg?.error || 0),
    failed: Number(queueAgg?.failed || 0),
    quarantined: Number(queueAgg?.quarantined || 0),
    skipped: Number(queueAgg?.skipped || 0),
    completed: Number(queueAgg?.completed || 0),
    synced: Number(queueAgg?.synced || 0)
  }

  const rawBlocked = db
    .prepare(
      `SELECT id, table_name, record_id, action, status, error_message, data, created_at
       FROM sync_queue
       WHERE status IN ('error', 'failed', 'quarantined', 'skipped')
       ORDER BY id DESC`
    )
    .all() as Array<Record<string, any>>

  const blockedQueueItems = rawBlocked.map((b) => {
    let payload: Record<string, any> = {}
    try {
      payload = JSON.parse(String(b.data || '{}'))
    } catch {}
    return {
      id: Number(b.id),
      table_name: String(b.table_name),
      record_id: String(b.record_id),
      action: String(b.action),
      status: String(b.status),
      error_message: b.error_message ? String(b.error_message) : null,
      receipt_number: payload.receipt_number ? String(payload.receipt_number) : null,
      amount: payload.amount !== undefined && payload.amount !== null ? Number(payload.amount) : null,
      student_id: payload.student_id || payload.related_student_id || null,
      created_at: String(b.created_at || '')
    }
  })

  // Lookup maps from local SQLite + later enriched from Cloud
  const studentNames = new Map<string, string>()
  const eventNames = new Map<string, string>()
  const personnelNames = new Map<string, string>()

  const localTablesData: Record<string, Record<string, any>[]> = {}
  for (const cfg of AUDITED_TABLES) {
    try {
      localTablesData[cfg.table] = db.prepare(`SELECT * FROM ${cfg.table}`).all() as Record<string, any>[]
    } catch {
      localTablesData[cfg.table] = []
    }
  }
  for (const s of localTablesData.students || []) {
    studentNames.set(String(s.id), `${s.last_name || ''} ${s.first_name || ''}`.trim())
  }
  for (const ev of localTablesData.parent_events || []) {
    eventNames.set(String(ev.id), String(ev.name || ''))
  }
  for (const p of localTablesData.personnel || []) {
    personnelNames.set(String(p.id), `${p.last_name || ''} ${p.first_name || ''}`.trim())
  }

  // 2. Fetch Cloud snapshot & run table-by-table, row-by-row, field-by-field comparison
  let cloudAvailable = false
  let cloudError: string | undefined
  const cloudTablesData: Record<string, Record<string, any>[]> = {}
  const settingsDiffs: Array<{ key: string; differs: boolean; summary: string }> = []

  try {
    const fetched: Array<{ table: string; rows: any[] }> = []
    for (let idx = 0; idx < AUDITED_TABLES.length; idx += 3) {
      const chunk = AUDITED_TABLES.slice(idx, idx + 3)
      const part = await Promise.all(
        chunk.map((t) => fetchAllCloudTableRows(t.table).then((rows) => ({ table: t.table, rows })))
      )
      fetched.push(...part)
    }
    for (const item of fetched) {
      cloudTablesData[item.table] = item.rows
    }
    for (const s of cloudTablesData.students || []) {
      if (!studentNames.has(String(s.id))) {
        studentNames.set(String(s.id), `${s.last_name || ''} ${s.first_name || ''}`.trim())
      }
    }
    for (const ev of cloudTablesData.parent_events || []) {
      if (!eventNames.has(String(ev.id))) eventNames.set(String(ev.id), String(ev.name || ''))
    }
    for (const p of cloudTablesData.personnel || []) {
      if (!personnelNames.has(String(p.id))) {
        personnelNames.set(String(p.id), `${p.last_name || ''} ${p.first_name || ''}`.trim())
      }
    }

    // Settings comparison (finance_prices, remediation_decisions, school_year)
    const { data: remoteSettings } = await supabase
      .from('settings')
      .select('key, value, updated_at')
      .in('key', ['finance_prices', 'remediation_decisions', 'school_year'])

    for (const key of ['finance_prices', 'remediation_decisions', 'school_year']) {
      const localVal = SettingsRepository.get(key)
      const remoteRow = (remoteSettings || []).find((r: any) => r.key === key)
      let remoteVal: unknown = remoteRow?.value ?? null
      if (typeof remoteVal === 'string') {
        try {
          remoteVal = JSON.parse(remoteVal)
        } catch {}
      }
      const lJson = JSON.stringify(localVal ?? null)
      const cJson = JSON.stringify(remoteVal ?? null)
      const differs = lJson !== cJson
      let summary = differs ? 'Valeurs différentes entre ce PC et Supabase' : 'Identique à Supabase'
      if (key === 'remediation_decisions') {
        const lc = localVal && typeof localVal === 'object' ? Object.keys(localVal as object).length : 0
        const cc = remoteVal && typeof remoteVal === 'object' ? Object.keys(remoteVal as object).length : 0
        summary = differs
          ? `Local: ${lc} décision(s) vs Cloud: ${cc} décision(s)`
          : `${lc} décision(s) partagée(s) alignées`
      } else if (key === 'finance_prices' && differs) {
        const lRoutes = Array.isArray((localVal as any)?.busRoutes) ? (localVal as any).busRoutes.length : 0
        const cRoutes = Array.isArray((remoteVal as any)?.busRoutes) ? (remoteVal as any).busRoutes.length : 0
        summary = `Grille différente (lignes bus local: ${lRoutes} vs cloud: ${cRoutes})`
      }
      settingsDiffs.push({ key, differs, summary })
    }

    cloudAvailable = true
  } catch (err: unknown) {
    cloudError = err instanceof Error ? err.message : String(err)
  }

  const tables: Record<string, ForensicTableReport> = {}
  let totalDiscrepanciesCount = blockedQueueItems.length

  for (const cfg of AUDITED_TABLES) {
    const localRows = localTablesData[cfg.table] || []
    const cloudRows = cloudTablesData[cfg.table] || []
    const isDel = (r: Record<string, any>) =>
      cfg.hasDeleted && (r.deleted === 1 || r.deleted === true || r.deleted === '1' || r.deleted === 'true')

    const localActiveRows = localRows.filter((r) => !isDel(r))
    const localDeletedRows = localRows.filter((r) => isDel(r))
    const cloudActiveRows = cloudRows.filter((r) => !isDel(r))
    const cloudDeletedRows = cloudRows.filter((r) => isDel(r))

    const localById = new Map<string, Record<string, any>>()
    for (const r of localRows) localById.set(String(r.id), r)
    const cloudById = new Map<string, Record<string, any>>()
    for (const r of cloudRows) cloudById.set(String(r.id), r)

    const captives: ForensicRowSummary[] = []
    const missing: ForensicRowSummary[] = []
    const cloudDeletedLocalActive: ForensicRowSummary[] = []
    const localDeletedCloudActive: ForensicRowSummary[] = []
    const fieldDivergences: ForensicFieldDivergence[] = []

    if (cloudAvailable) {
      for (const lr of localRows) {
        const id = String(lr.id)
        const cr = cloudById.get(id)
        const lDel = isDel(lr)
        if (!cr) {
          if (!lDel) {
            captives.push(buildRowDescriptor(cfg.table, lr, studentNames, eventNames, personnelNames))
          }
          continue
        }
        const cDel = isDel(cr)
        if (cDel && !lDel) {
          cloudDeletedLocalActive.push(buildRowDescriptor(cfg.table, lr, studentNames, eventNames, personnelNames))
        } else if (!cDel && lDel) {
          localDeletedCloudActive.push(buildRowDescriptor(cfg.table, lr, studentNames, eventNames, personnelNames))
        } else if (!cDel && !lDel) {
          const diffs = computeRowFieldDiffs(cfg.table, lr, cr)
          if (diffs.length > 0) {
            const desc = buildRowDescriptor(cfg.table, lr, studentNames, eventNames, personnelNames)
            fieldDivergences.push({
              id,
              label: desc.label,
              sync_status: desc.sync_status,
              local_updated_at: lr.updated_at ? String(lr.updated_at) : null,
              cloud_updated_at: cr.updated_at ? String(cr.updated_at) : null,
              diffs
            })
          }
        }
      }

      for (const cr of cloudActiveRows) {
        const id = String(cr.id)
        if (!localById.has(id)) {
          missing.push(buildRowDescriptor(cfg.table, cr, studentNames, eventNames, personnelNames))
        }
      }
    }

    totalDiscrepanciesCount +=
      captives.length +
      missing.length +
      cloudDeletedLocalActive.length +
      localDeletedCloudActive.length +
      fieldDivergences.length

    tables[cfg.table] = {
      table: cfg.table,
      label: cfg.label,
      hasDeletedColumn: cfg.hasDeleted,
      localActive: localActiveRows.length,
      localDeleted: localDeletedRows.length,
      cloudActive: cloudActiveRows.length,
      cloudDeleted: cloudDeletedRows.length,
      captiveCount: captives.length,
      missingCount: missing.length,
      cloudDeletedLocalActiveCount: cloudDeletedLocalActive.length,
      localDeletedCloudActiveCount: localDeletedCloudActive.length,
      fieldDivergenceCount: fieldDivergences.length,
      captives,
      missing,
      cloudDeletedLocalActive,
      localDeletedCloudActive,
      fieldDivergences
    }
  }

  // 3. Financial totals comparison (Local vs Cloud)
  const localActPmts = (localTablesData.student_payments || []).filter((p) => !(p.deleted === 1 || p.deleted === true))
  const cloudActPmts = (cloudTablesData.student_payments || []).filter((p) => !p.deleted)
  const sumAmt = (rows: any[]) => rows.reduce((s, r) => s + Number(r.amount || 0), 0)
  const localPayTot = sumAmt(localActPmts)
  const cloudPayTot = sumAmt(cloudActPmts)

  const localActCash = (localTablesData.cash_journal || []).filter((c) => !(c.deleted === 1 || c.deleted === true))
  const cloudActCash = (cloudTablesData.cash_journal || []).filter((c) => !c.deleted)
  const isIncome = (c: any) => String(c.type || '').toLowerCase() === 'income' || String(c.type || '').toLowerCase() === 'entree'
  const localCashIn = sumAmt(localActCash.filter(isIncome))
  const localCashOut = sumAmt(localActCash.filter((c) => !isIncome(c)))
  const cloudCashIn = sumAmt(cloudActCash.filter(isIncome))
  const cloudCashOut = sumAmt(cloudActCash.filter((c) => !isIncome(c)))

  const sySet = new Set<string>()
  for (const p of localActPmts) sySet.add(cleanYear(p.school_year))
  for (const p of cloudActPmts) sySet.add(cleanYear(p.school_year))
  const bySchoolYear = Array.from(sySet)
    .sort()
    .map((sy) => {
      const lRows = localActPmts.filter((p) => cleanYear(p.school_year) === sy)
      const cRows = cloudActPmts.filter((p) => cleanYear(p.school_year) === sy)
      const lt = sumAmt(lRows)
      const ct = sumAmt(cRows)
      return {
        schoolYear: sy,
        localCount: lRows.length,
        cloudCount: cRows.length,
        localTotal: lt,
        cloudTotal: ct,
        deltaAmount: lt - ct
      }
    })

  // 4. PASCOMA Official Physical List Cross-Check
  let sharedDecisions: Record<string, { status: string; at: string }> = {}
  try {
    const rawDec = SettingsRepository.get('remediation_decisions')
    const parsedDec = typeof rawDec === 'string' ? JSON.parse(rawDec) : rawDec
    if (parsedDec && typeof parsedDec === 'object') sharedDecisions = parsedDec
  } catch {}

  const pascomaPrep = PASCOMA_27_STUDENTS.map((p) => {
    const pn = normalizePersonName(p.name)
    return {
      ...p,
      pn,
      toks: new Set(pn.split(' ').filter(Boolean)),
      clsNorm: normalizeClassCompact(p.className)
    }
  })

  const localPmtsByStudent = new Map<string, { cnt: number; tot: number; lastDate: string | null }>()
  for (const p of localActPmts) {
    const sid = String(p.student_id || '')
    const prev = localPmtsByStudent.get(sid) || { cnt: 0, tot: 0, lastDate: null }
    prev.cnt += 1
    prev.tot += Number(p.amount || 0)
    const d = p.payment_date ? String(p.payment_date).slice(0, 10) : null
    if (d && (!prev.lastDate || d > prev.lastDate)) prev.lastDate = d
    localPmtsByStudent.set(sid, prev)
  }

  const allLocalStudents = localTablesData.students || []
  const activeLocalStudents = allLocalStudents.filter(
    (s) => !(s.deleted === 1 || s.deleted === true) && (!s.departure_date || !String(s.departure_date).trim())
  )

  const matchStudentVsPascoma = (s: Record<string, any>) => {
    const full = `${s.last_name || ''} ${s.first_name || ''}`.trim()
    const fn = normalizePersonName(full)
    const sToks = new Set(fn.split(' ').filter(Boolean))
    const sDob = String(s.date_of_birth || '').slice(0, 10)
    const sCls = normalizeClassCompact(s.class)
    let bestScore = 0
    let bestEntry: (typeof pascomaPrep)[number] | null = null
    for (const p of pascomaPrep) {
      let inter = 0
      for (const t of sToks) if (p.toks.has(t)) inter++
      const tokRatio = inter / Math.max(sToks.size, p.toks.size, 1)
      const triRatio = trigramSimilarity(fn, p.pn)
      const dobBonus = sDob && p.dob === sDob ? 0.3 : 0
      const clsBonus = sCls && p.clsNorm === sCls ? 0.08 : 0
      const score = Math.max(tokRatio, triRatio) + dobBonus + clsBonus
      if (score > bestScore) {
        bestScore = score
        bestEntry = p
      }
    }
    return { full, fn, sToks, sDob, sCls, bestScore, bestEntry }
  }

  const beforeCutoff = activeLocalStudents.filter(
    (s) => String(s.created_at || '2026-01-01').slice(0, 10) <= PASCOMA_CUTOFF_DATE
  )
  const afterCutoff = activeLocalStudents.filter(
    (s) => String(s.created_at || '2026-01-01').slice(0, 10) > PASCOMA_CUTOFF_DATE
  )

  let matchedBeforeCutoff = 0
  const unmatchedLocal: ForensicPascomaUnmatched[] = []
  const matchedPascomaNums = new Set<number>()

  for (const s of activeLocalStudents) {
    const m = matchStudentVsPascoma(s)
    if (m.bestScore >= 0.65 && m.bestEntry) {
      matchedPascomaNums.add(m.bestEntry.num)
      if (String(s.created_at || '2026-01-01').slice(0, 10) <= PASCOMA_CUTOFF_DATE) {
        matchedBeforeCutoff++
      }
    } else if (String(s.created_at || '2026-01-01').slice(0, 10) <= PASCOMA_CUTOFF_DATE) {
      const pStat = localPmtsByStudent.get(String(s.id)) || { cnt: 0, tot: 0, lastDate: null }
      unmatchedLocal.push({
        studentId: String(s.id),
        registrationNumber: s.registration_number || null,
        name: m.full,
        className: s.class || null,
        createdAt: s.created_at ? String(s.created_at).slice(0, 10) : null,
        paymentCount: pStat.cnt,
        paymentTotal: pStat.tot,
        lastPaymentDate: pStat.lastDate,
        confirmedPresent: Boolean(sharedDecisions[`pascoma_present:${s.id}`]),
        closestPascoma:
          m.bestEntry && m.bestScore >= 0.35
            ? {
                num: m.bestEntry.num,
                name: m.bestEntry.name,
                className: m.bestEntry.className,
                score: Number(m.bestScore.toFixed(2))
              }
            : null
      })
    }
  }

  const newEnrolledAfterCutoff = afterCutoff.map((s) => {
    const pStat = localPmtsByStudent.get(String(s.id)) || { cnt: 0, tot: 0, lastDate: null }
    return {
      studentId: String(s.id),
      name: `${s.last_name || ''} ${s.first_name || ''}`.trim(),
      className: s.class || null,
      createdAt: s.created_at ? String(s.created_at).slice(0, 10) : null,
      lastPaymentDate: pStat.lastDate,
      paymentTotal: pStat.tot
    }
  })

  // Check PASCOMA entries not matched to any active local student
  const departedOrDeletedPrepped = allLocalStudents
    .filter((s) => !activeLocalStudents.includes(s))
    .map((s) => {
      const fn = normalizePersonName(`${s.last_name || ''} ${s.first_name || ''}`.trim())
      return { s, fn, toks: new Set(fn.split(' ').filter(Boolean)) }
    })

  const pascomaAbsentLocally: Array<{
    num: number
    name: string
    className: string
    dob: string
    statusHint: string
  }> = []
  for (const p of pascomaPrep) {
    if (matchedPascomaNums.has(p.num)) continue
    let hint = 'Absent sur ce poste'
    for (const d of departedOrDeletedPrepped) {
      let inter = 0
      for (const t of d.toks) if (p.toks.has(t)) inter++
      const sc = Math.max(inter / Math.max(d.toks.size, p.toks.size, 1), trigramSimilarity(d.fn, p.pn))
      if (sc >= 0.72) {
        hint =
          d.s.deleted === 1 || d.s.deleted === true
            ? `Supprimé (deleted=1) en local`
            : `Marqué Quitté (${d.s.departure_date})`
        break
      }
    }
    pascomaAbsentLocally.push({
      num: p.num,
      name: p.name,
      className: p.className,
      dob: p.dob,
      statusHint: hint
    })
  }

  const report: ForensicAuditReport = {
    station,
    hostname,
    platform,
    appVersion,
    auditedAt,
    schoolYear,
    cloudAvailable,
    cloudError,
    queueCounts,
    blockedQueueItems,
    tables,
    financialSummary: {
      localPaymentsActiveCount: localActPmts.length,
      cloudPaymentsActiveCount: cloudActPmts.length,
      localPaymentsTotal: localPayTot,
      cloudPaymentsTotal: cloudPayTot,
      paymentsDeltaAmount: localPayTot - cloudPayTot,
      localCashIncomeTotal: localCashIn,
      cloudCashIncomeTotal: cloudCashIn,
      localCashExpenseTotal: localCashOut,
      cloudCashExpenseTotal: cloudCashOut,
      cashNetDeltaAmount: localCashIn - localCashOut - (cloudCashIn - cloudCashOut),
      bySchoolYear
    },
    settingsDiffs,
    pascomaSummary: {
      cutoffDate: PASCOMA_CUTOFF_DATE,
      totalPascomaEntries: PASCOMA_27_STUDENTS.length,
      localActiveEnrolledBeforeCutoff: beforeCutoff.length,
      matchedBeforeCutoff,
      unmatchedBeforeCutoffCount: unmatchedLocal.length,
      newEnrolledAfterCutoffCount: newEnrolledAfterCutoff.length,
      pascomaAbsentLocallyCount: pascomaAbsentLocally.length,
      unmatchedLocal,
      newEnrolledAfterCutoff,
      pascomaAbsentLocally
    },
    totalDiscrepanciesCount
  }

  let uploaded = false
  let uploadError: string | undefined
  if (options.uploadToCloud) {
    if (!cloudAvailable) {
      uploadError = cloudError || 'Serveur Cloud inaccessible au moment du contrôle'
    } else {
      const upRes = await uploadForensicAuditToCloud(report)
      uploaded = upRes.success
      uploadError = upRes.error
    }
  }

  return { success: true, report, uploaded, uploadError }
}

function compactReportForCloud(report: ForensicAuditReport): ForensicAuditReport {
  const tablesCompact: Record<string, ForensicTableReport> = {}
  for (const [k, t] of Object.entries(report.tables)) {
    tablesCompact[k] = {
      ...t,
      captives: t.captives.slice(0, MAX_DETAIL_PER_BUCKET),
      missing: t.missing.slice(0, MAX_DETAIL_PER_BUCKET),
      cloudDeletedLocalActive: t.cloudDeletedLocalActive.slice(0, MAX_DETAIL_PER_BUCKET),
      localDeletedCloudActive: t.localDeletedCloudActive.slice(0, MAX_DETAIL_PER_BUCKET),
      fieldDivergences: t.fieldDivergences.slice(0, MAX_DETAIL_PER_BUCKET)
    }
  }
  return {
    ...report,
    blockedQueueItems: report.blockedQueueItems.slice(0, MAX_DETAIL_PER_BUCKET),
    tables: tablesCompact,
    pascomaSummary: {
      ...report.pascomaSummary,
      unmatchedLocal: report.pascomaSummary.unmatchedLocal.slice(0, MAX_DETAIL_PER_BUCKET),
      newEnrolledAfterCutoff: report.pascomaSummary.newEnrolledAfterCutoff.slice(0, MAX_DETAIL_PER_BUCKET),
      pascomaAbsentLocally: report.pascomaSummary.pascomaAbsentLocally.slice(0, MAX_DETAIL_PER_BUCKET)
    }
  }
}

export async function uploadForensicAuditToCloud(
  report: ForensicAuditReport
): Promise<{ success: boolean; error?: string }> {
  try {
    const payload = compactReportForCloud(report)
    const { error } = await supabase.from('audit_logs').insert({
      action: 'station_forensic_audit',
      table_name: 'telemetry',
      record_id: report.station,
      new_value: JSON.stringify(payload)
    })
    if (error) return { success: false, error: error.message }
    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function fetchCloudForensicAudits(): Promise<{
  success: boolean
  audits: Array<ForensicAuditReport & { server_recorded_at?: string }>
  error?: string
}> {
  try {
    const { data, error } = await supabase
      .from('audit_logs')
      .select('id, record_id, new_value, timestamp')
      .eq('action', 'station_forensic_audit')
      .eq('table_name', 'telemetry')
      .order('id', { ascending: false })
      .limit(40)

    if (error) return { success: false, audits: [], error: error.message }

    const latestByMachine = new Map<string, ForensicAuditReport & { server_recorded_at?: string }>()
    for (const row of data || []) {
      try {
        const parsed =
          typeof row.new_value === 'string' ? JSON.parse(row.new_value) : (row.new_value as ForensicAuditReport)
        const key = parsed?.hostname || parsed?.station || row.record_id || 'UNKNOWN'
        if (!latestByMachine.has(key) && parsed?.station) {
          latestByMachine.set(key, {
            ...parsed,
            server_recorded_at: row.timestamp
          })
        }
      } catch {}
    }

    return { success: true, audits: Array.from(latestByMachine.values()) }
  } catch (err: unknown) {
    return { success: false, audits: [], error: err instanceof Error ? err.message : String(err) }
  }
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderForensicReportHtml(audits: ForensicAuditReport[]): string {
  const sections = audits
    .map((r) => {
      const tableRows = Object.values(r.tables)
        .map(
          (t) => `<tr>
            <td><strong>${escapeHtml(t.label)}</strong> <code>(${escapeHtml(t.table)})</code></td>
            <td>${t.localActive}</td><td>${t.cloudActive}</td>
            <td>${t.captiveCount}</td><td>${t.missingCount}</td>
            <td>${t.cloudDeletedLocalActiveCount}</td><td>${t.localDeletedCloudActiveCount}</td>
            <td><strong>${t.fieldDivergenceCount}</strong></td>
          </tr>`
        )
        .join('')

      const divRows = Object.values(r.tables)
        .flatMap((t) =>
          t.fieldDivergences.map(
            (d) => `<tr>
              <td>${escapeHtml(t.label)}</td>
              <td>${escapeHtml(d.label)}<br><small>sync_status=${escapeHtml(d.sync_status || '?')}</small></td>
              <td>${d.diffs
                .map(
                  (df) =>
                    `<div><strong>${escapeHtml(FIELD_LABEL_FR[df.field] || df.field)}</strong> : Poste = <code>${escapeHtml(
                      df.localVal
                    )}</code> vs Cloud = <code>${escapeHtml(df.cloudVal)}</code></div>`
                )
                .join('')}</td>
              <td><small>PC: ${escapeHtml(d.local_updated_at || '-')}<br>Cloud: ${escapeHtml(d.cloud_updated_at || '-')}</small></td>
            </tr>`
          )
        )
        .join('')

      return `<section class="card">
        <h2>Poste ${escapeHtml(r.station)} — ${escapeHtml(r.hostname)} (v${escapeHtml(r.appVersion)})</h2>
        <p>Audité le : <strong>${escapeHtml(r.auditedAt)}</strong> | Total écarts : <strong>${r.totalDiscrepanciesCount}</strong> | Delta paiements : <strong>${r.financialSummary.paymentsDeltaAmount.toLocaleString('fr-FR')} Ar</strong> | PASCOMA non matchés (≤ ${escapeHtml(r.pascomaSummary.cutoffDate)}) : <strong>${r.pascomaSummary.unmatchedBeforeCutoffCount}</strong> (nouveaux post-PASCOMA : ${r.pascomaSummary.newEnrolledAfterCutoffCount})</p>
        <table><thead><tr><th>Table</th><th>Actifs PC</th><th>Actifs Cloud</th><th>Captifs PC</th><th>Manquants PC</th><th>Suppr. Cloud</th><th>Suppr. Local</th><th>Champs divergents</th></tr></thead><tbody>${tableRows}</tbody></table>
        ${divRows ? `<h3>Divergences de champs</h3><table><thead><tr><th>Table</th><th>Enregistrement</th><th>Écarts</th><th>Dates</th></tr></thead><tbody>${divRows}</tbody></table>` : ''}
      </section>`
    })
    .join('')

  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Audit Forensique Multi-Postes LMS</title>
  <style>body{font-family:system-ui,-apple-system,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}h1{font-size:20px}h2{font-size:16px;margin:0 0 8px}h3{font-size:14px;margin:16px 0 8px}.card{background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:16px;margin-bottom:20px}table{width:100%;border-collapse:collapse;font-size:12px;margin-top:8px}th,td{border:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f1f5f9}code{background:#f1f5f9;padding:1px 4px;border-radius:4px}</style>
  </head><body><h1>Rapport Forensique Multi-Postes — LMS École</h1>${sections}</body></html>`
}
