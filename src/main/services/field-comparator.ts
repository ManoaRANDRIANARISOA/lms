/**
 * field-comparator.ts — Comparateur canonique multi-tables SQLite ↔ Supabase
 *
 * Partagé entre sync.service.ts, forensic-audit.service.ts et remediation.service.ts
 * pour garantir une comparaison champ par champ sans faux positifs techniques.
 */

export interface FieldDiff {
  field: string
  localVal: unknown
  cloudVal: unknown
}

export const COMPARE_IGNORE_COLS = new Set([
  'id',
  'key',
  'created_at',
  'updated_at',
  'version',
  'sync_status',
  'last_synced_at',
  'search_text',
  'is_reenrollment', // alias local student_fees non synchronisé
  'last_login' // propre à chaque poste
])

// Métadonnées d'impression convergées automatiquement par MAX(local, cloud), jamais présentées à l'arbitrage humain
export const PRINT_META_COLS = new Set([
  'print_count',
  'last_printed_at',
  'last_printed_by'
])

export const BOOLEAN_COMPARE_COLS = new Set([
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
  'has_droit',
  'is_locked'
])

export const DATE_ONLY_COMPARE_COLS = new Set([
  'payment_date',
  'transaction_date',
  'date_of_birth',
  'departure_date',
  'enrollment_date',
  'hire_date',
  'payroll_start_date',
  'start_date',
  'end_date',
  'attendance_date',
  'advance_date',
  'repayment_date',
  'event_date',
  'closure_date'
])

export const DATETIME_COMPARE_COLS = new Set([
  'last_printed_at',
  'closure_datetime'
])

export const NUMERIC_COMPARE_COLS = new Set([
  'amount',
  'enrollment_fee',
  'reenrollment_fee',
  'notebook_fee',
  'fram_fee',
  'monthly_tuition',
  'bus_monthly_fee',
  'canteen_days_per_week',
  'canteen_daily_rate',
  'print_count',
  'amount_due',
  'amount_paid',
  'amount_per_parent',
  'total_tickets',
  'expected_cash',
  'expected_check',
  'expected_mobile',
  'expected_transfer',
  'expected_total',
  'counted_cash',
  'cash_difference',
  'monthly_salary',
  'hourly_rate',
  'droit_amount',
  'cnaps_rate',
  'irsa_rate',
  'expected_monthly_hours',
  'daily_hours',
  'cnaps_amount',
  'irsa_amount',
  'hours_worked'
])

export const JSON_COMPARE_COLS = new Set([
  'siblings',
  'canteen_days',
  'uniform_items_purchased',
  'counted_breakdown',
  'teacher_subjects',
  'work_days',
  'value'
])

function canonicalJson(v: unknown): unknown {
  if (v === null || v === undefined || v === '') return null
  let parsed = v
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return trimmed
    }
  }
  if (Array.isArray(parsed)) return parsed.map(canonicalJson)
  if (parsed && typeof parsed === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(parsed as Record<string, unknown>).sort()) {
      out[k] = canonicalJson((parsed as Record<string, unknown>)[k])
    }
    return out
  }
  return parsed
}

export function normalizeFieldValue(col: string, val: unknown): unknown {
  if (BOOLEAN_COMPARE_COLS.has(col)) {
    if (val === true || val === 1 || val === 1.0) return true
    if (val === false || val === 0 || val === 0.0 || val === null || val === undefined) return false
    const s = String(val).trim().toLowerCase()
    return s === '1' || s === '1.0' || s === 'true'
  }

  if (NUMERIC_COMPARE_COLS.has(col)) {
    if (val === null || val === undefined || val === '') return 0
    const n = Number(val)
    return Number.isFinite(n) ? n : String(val).trim()
  }

  if (val === null || val === undefined) return null

  if (DATE_ONLY_COMPARE_COLS.has(col)) {
    const s = String(val).replace(/^["']+|["']+$/g, '').trim()
    if (!s || s === 'null') return null
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s
  }

  if (DATETIME_COMPARE_COLS.has(col)) {
    const s = String(val).trim()
    if (!s || s === 'null') return null
    const isoAttempt = s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') + 'Z' : s
    const ms = Date.parse(isoAttempt)
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : s
  }

  if (JSON_COMPARE_COLS.has(col)) {
    const norm = canonicalJson(val)
    if (norm === null) return null
    if (Array.isArray(norm) && norm.length === 0) return '[]'
    return JSON.stringify(norm)
  }

  let s = String(val).trim()
  if (col === 'school_year') {
    s = s.replace(/^["']+|["']+$/g, '').trim()
  }
  if (!s || s === 'null') return null
  return s
}

export function computeRowFieldDiffs(
  table: string,
  localRow: Record<string, unknown>,
  cloudRow: Record<string, unknown>,
  options: { includePrintMeta?: boolean } = {}
): FieldDiff[] {
  const diffs: FieldDiff[] = []
  const keys = new Set([...Object.keys(localRow), ...Object.keys(cloudRow)])

  for (const col of keys) {
    if (COMPARE_IGNORE_COLS.has(col)) continue
    if (!options.includePrintMeta && PRINT_META_COLS.has(col)) continue
    // Ignore local-only columns missing from Cloud row schema
    if (!(col in cloudRow) || !(col in localRow)) continue
    // cash_closures has no deleted column on Supabase
    if (table === 'cash_closures' && col === 'deleted') continue
    // photo_path: local file path vs uploaded https URL is non-blocking if both non-empty and local wasn't cleared
    if (col === 'photo_path') {
      const lStr = String(localRow[col] || '').trim()
      const cStr = String(cloudRow[col] || '').trim()
      if ((lStr && !lStr.startsWith('http') && cStr.startsWith('http')) || (lStr === '' && cStr === '')) {
        continue
      }
    }

    const nl = normalizeFieldValue(col, localRow[col])
    const nc = normalizeFieldValue(col, cloudRow[col])
    if (nl !== nc) {
      diffs.push({
        field: col,
        localVal: localRow[col] ?? null,
        cloudVal: cloudRow[col] ?? null
      })
    }
  }

  return diffs
}

export const FIELD_LABEL_FR: Record<string, string> = {
  first_name: 'Prénom',
  last_name: 'Nom',
  class: 'Classe',
  class_name: 'Classe',
  registration_number: 'Matricule',
  date_of_birth: 'Date de naissance',
  departure_date: 'Date de départ (Quitté)',
  enrollment_date: "Date d'inscription",
  gender: 'Sexe',
  father_name: 'Père',
  mother_name: 'Mère',
  guardian_name: 'Tuteur',
  father_contact: 'Tél. père',
  mother_contact: 'Tél. mère',
  guardian_contact: 'Tél. tuteur',
  address: 'Adresse',
  deleted: 'Supprimé (archivé)',
  amount: 'Montant',
  payment_date: 'Date de paiement',
  transaction_date: 'Date de transaction',
  payment_type: 'Type',
  payment_method: 'Mode de paiement',
  school_year: 'Année scolaire',
  month: 'Mois',
  description: 'Libellé / Motif',
  receipt_number: 'N° de reçu',
  original_receipt_number: 'Ancien n° de reçu',
  print_count: 'Nb impressions',
  bus_subscribed: 'Abonné bus',
  bus_route: 'Ligne bus',
  bus_monthly_fee: 'Tarif bus mensuel',
  bus_free: 'Gratuité bus',
  canteen_subscribed: 'Abonné cantine',
  canteen_days_per_week: 'Jours cantine / sem.',
  canteen_daily_rate: 'Tarif cantine / jour',
  monthly_tuition: 'Écolage mensuel',
  tuition_level: 'Niveau tarifaire',
  amount_due: 'Montant dû',
  amount_paid: 'Montant payé',
  paid: 'Payé',
  droit_amount: 'Droit',
  cnaps_rate: 'Taux CNAPS',
  irsa_rate: 'Taux IRSA',
  hours_worked: 'Heures travaillées',
  payroll_start_date: 'Début paie',
  is_personnel_child: 'Enfant du personnel',
  parent_personnel_id: 'Parent membre du personnel',
  fram_paid_by_parent: 'FRAM payé par parent',
  uniform_tshirt_purchased: 'T-shirt acheté',
  uniform_apron_purchased: 'Tablier acheté',
  uniform_shorts_purchased: 'Short acheté',
  uniform_badge_purchased: 'Badge acheté',
  place_of_birth: 'Lieu de naissance',
  previous_school: 'Ancienne école',
  father_profession: 'Profession du père',
  mother_profession: 'Profession de la mère',
  guardian_profession: 'Profession du tuteur',
  email: 'E-mail',
  category: 'Catégorie',
  subcategory: 'Sous-catégorie',
  department: 'Département',
  notes: 'Notes',
  status: 'Statut',
  username: 'Identifiant',
  full_name: 'Nom complet',
  role: 'Rôle',
  active: 'Actif'
}

export function formatFriendlyFieldValue(col: string, val: unknown): string {
  if (val === null || val === undefined || String(val).trim() === '' || String(val).trim() === 'null') {
    return '(vide)'
  }
  if (BOOLEAN_COMPARE_COLS.has(col)) {
    return normalizeFieldValue(col, val) ? 'Oui' : 'Non'
  }
  if (DATE_ONLY_COMPARE_COLS.has(col)) {
    const iso = String(val).slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      const [y, m, d] = iso.split('-')
      return `${d}/${m}/${y}`
    }
  }
  if (col === 'amount' || col === 'monthly_tuition' || col === 'bus_monthly_fee' || col === 'canteen_daily_rate' || col === 'amount_due' || col === 'amount_paid') {
    const n = Number(val)
    if (Number.isFinite(n)) return `${n.toLocaleString('fr-FR')} Ar`
  }
  if (col === 'school_year') {
    return String(val).replace(/^["']+|["']+$/g, '').trim()
  }
  return String(val).trim()
}

export function normalizePersonName(s: string | null | undefined): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function trigramSimilarity(aRaw: string, bRaw: string): number {
  const a = normalizePersonName(aRaw).replace(/\s+/g, '')
  const b = normalizePersonName(bRaw).replace(/\s+/g, '')
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 3 || b.length < 3) return a === b ? 1 : 0
  const sa = new Set<string>()
  const sb = new Set<string>()
  for (let i = 0; i <= a.length - 3; i++) sa.add(a.slice(i, i + 3))
  for (let i = 0; i <= b.length - 3; i++) sb.add(b.slice(i, i + 3))
  let inter = 0
  for (const t of sa) if (sb.has(t)) inter++
  return inter / (sa.size + sb.size - inter)
}

export function normalizeClassCompact(c: string | null | undefined): string {
  const s = normalizePersonName(c || '').replace(/\s+/g, '')
  const map: Record<string, string> = {
    '6e': '6eme',
    '6ei': '6eme',
    '6eii': '6eme',
    '5e': '5eme',
    '4e': '4eme',
    '3e': '3eme',
    '2nd': '2nde',
    '1er': '1ere',
    ts: 'terminale',
    td: 'td',
    ta: 'ta'
  }
  return map[s] || s
}
