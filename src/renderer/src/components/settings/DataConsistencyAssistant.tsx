/**
 * DataConsistencyAssistant.tsx — Assistant de remédiation interactif par poste
 *
 * Scanne les incohérences local ↔ Supabase et présente deux groupes :
 *   - Cas évidents : correction automatique déterministe (un clic).
 *   - Cas à décider : regroupés pour décision humaine, avec conseil du logiciel.
 *
 * Toutes les applications sont non destructives, tracées (settings_history) et
 * propagées par la synchronisation. Réservé à la Direction / Admin.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/store/useAuthStore'
import {
  useAssistantStore,
  type AssistantFinding as Finding,
  type AssistantScanResult as ScanResult
} from '@/store/useAssistantStore'
import { SyncQueuePanel } from '@/components/sync/SyncQueuePanel'
import { toast } from 'sonner'
import { confirmDialog } from '@/components/shared/ConfirmDialog'
import {
  ScanSearch,
  RefreshCw,
  CheckCircle,
  Sparkles,
  ShieldAlert,
  ShieldCheck,
  AlertTriangle,
  CloudOff,
  UserCheck,
  Trash2,
  ArrowUpToLine,
  ArrowDownToLine,
  Search,
  Info,
  ExternalLink,
  ChevronDown,
  ChevronRight
} from 'lucide-react'

interface StudentOption {
  id: string
  first_name: string
  last_name: string
  class?: string
  class_name?: string
  registration_number?: string
}

const severityStyle: Record<string, string> = {
  high: 'bg-rose-100 text-rose-800',
  medium: 'bg-amber-100 text-amber-800',
  low: 'bg-slate-100 text-slate-700'
}

const categoryMeta: Record<string, { label: string; guidance: string; order: number }> = {
  cloud_parity: { label: 'Parité Cloud', guidance: 'Captifs / manquants / tombstones. Convergence non destructive.', order: 0 },
  orphan_payment: { label: 'Paiements orphelins', guidance: "Écritures rattachées à un élève supprimé. Rattacher au bon élève ou archiver si la suppression était volontaire.", order: 1 },
  reverse_tombstone: { label: 'Suppressions non propagées', guidance: "Une suppression locale n'est pas remontée au Cloud. Pousser la suppression ou rapatrier la version cloud.", order: 2 },
  receipt_collision: { label: 'Collisions de numéro de reçu', guidance: "Deux paiements RÉELS partagent le même n° de reçu. Ne jamais fusionner. Conserver les deux (documents légaux) ou renuméroter le plus récent s'il n'a jamais été imprimé.", order: 3 },
  duplicate_candidate: { label: 'Candidats doublons', guidance: "Écritures identiques (élève, type, montant, date). ATTENTION : plusieurs articles d'uniforme au même prix le même jour sont légitimes. Vérifier les preuves avant de garder l'ancien.", order: 4 },
  orphan_journal: { label: 'Journal orphelin', guidance: 'Écriture de caisse sans paiement rattaché. Rattacher ou archiver avec motif.', order: 5 },
  duplicate_fee: { label: 'Fiches de frais dupliquées', guidance: 'Plusieurs fiches pour un même élève/année. Garder la plus ancienne (ou la plus complète).', order: 6 },
  fee_misalignment: { label: 'Écarts tarifaires', guidance: 'Fiche vs grille centralisée. Conserver si tarif négocié, sinon appliquer la grille. Décision par élève.', order: 7 },
  receipt_compliance: { label: 'Conformité des reçus', guidance: 'Reçus manquants, hors norme ou année incohérente. Examiner au cas par cas ; un reçu remis est un document légal.', order: 8 },
  abnormal_amount: { label: 'Montants anormaux', guidance: 'Montants négatifs ou nuls hors remise. Contrôler dans la Traçabilité.', order: 9 },
  orphan_fee: { label: 'Fiches de frais orphelines', guidance: 'Fiches actives rattachées à un élève supprimé ou introuvable. Restaurer l\'élève, rattacher à un élève actif ou archiver.' , order: 10 },
  subscription_incoherence: { label: 'Souscriptions incohérentes', guidance: 'Abonnés bus sans axe/tarif valide (ou cantine sans tarif). Affecter une ligne, marquer « variable », gratuité ou désabonner (individuellement ou en lot).', order: 11 },
  creator_identity: { label: 'Identités créateur dupliquées', guidance: 'Comptes désignant la même personne (cause racine des collisions). Normalisation via migration tracée, hors assistant.', order: 12 },
  duplicate_closure: { label: 'Clôtures dupliquées', guidance: 'Plusieurs clôtures même poste/jour/compte. Examiner dans le module Caisse.', order: 13 },
  missing_closure: { label: 'Journées sans clôture', guidance: 'Paiements sans clôture de caisse. Vérifier le processus journalier.', order: 14 },
  audit_signal: { label: "Signaux d'audit", guidance: 'Mois hors exercice ou antidatage récent (> 7 jours). Vérifier la fiche élève puis confirmer normal.', order: 15 },
  event_payment_blocked: { label: 'Participations événement bloquées', guidance: "Collision d'UUID inter-postes : le Cloud détient déjà la participation canonique. Cas sûr (cumul cloud ≥ local) adoptable sans perte ; cumul local supérieur → arbitrage. L'argent encaissé reste tracé dans la caisse.", order: 16 },
  wrong_school_year: { label: 'Paiements sur année scolaire / mois décalé', guidance: "Paiements encaissés mais enregistrés sur une mauvaise année scolaire (ex. 2027-2028 au lieu de 2026-2027), empêchant les mois d'apparaître cochés. Réaligner sur l'année active ou conserver si paiement anticipé volontaire.", order: 17 },
  student_duplicate_candidate: { label: "Doublons d'élèves potentiels", guidance: "Fiches actives portant le même nom (ou même date de naissance et classe). Fusionner si c'est le même élève, ou laisser séparés s'il s'agit d'homonymes / jumeaux.", order: 18 },
  pascoma_reconciliation: { label: 'Vérification liste physique PASCOMA (2026-2027)', guidance: "Élèves inscrits avant le 15/09/2026 non retrouvés exactement sur la liste officielle PASCOMA. Vérifier leurs paiements récents et l'orthographe proche : marquer « Quitté » s'ils sont partis, ou « Confirmer présent » s'ils fréquentent toujours l'école.", order: 19 },
  field_divergence: { label: 'Informations différentes entre ce PC et les autres PC', guidance: "Cas rares où un dossier a une information différente sur cet ordinateur et sur le serveur commun. Regardez les deux colonnes puis choisissez simplement la bonne information.", order: 2 }
}
const catOrder = (c: string): number => categoryMeta[c]?.order ?? 99

const MONEY_MODIFYING_ACTIONS = new Set([
  'merge_to_twin',
  'reassign_orphan_group',
  'archive_orphan_group',
  'realign_fee_single',
  'resolve_receipt_collision',
  'resolve_duplicate_candidate',
  'resolve_orphan_journal',
  'realign_payment_school_year',
  'resolve_event_payment_aggregate',
  'resolve_receipt_compliance',
  'resolve_abnormal_amount',
  'resolve_orphan_fee',
  'resolve_duplicate_fee',
  'resolve_subscription_incoherence',
  'resolve_field_divergence'
])

const getStudentIdForFinding = (f: Finding): string =>
  String(
    f.params?.studentId ||
      f.evidence?.studentId ||
      f.evidence?.relatedStudentId ||
      f.params?.suggestedKeepId ||
      ''
  ).trim()

export const DataConsistencyAssistant: React.FC = () => {
  const user = useAuthStore((s) => s.user)
  const navigate = useNavigate()
  const isAdmin = user?.role === 'admin' || user?.role === 'direction'

  const [scanning, setScanning] = useState(false)
  const result = useAssistantStore((s) => s.result)
  const setResult = useAssistantStore((s) => s.setResult)
  const bypassZ = useAssistantStore((s) => s.bypassZ)
  const setBypassZ = useAssistantStore((s) => s.setBypassZ)
  const collapsed = useAssistantStore((s) => s.collapsed)
  const toggleCollapsed = useAssistantStore((s) => s.toggleCollapsed)
  const filter = useAssistantStore((s) => s.filter)
  const setFilter = useAssistantStore((s) => s.setFilter)
  const savedScrollTop = useAssistantStore((s) => s.scrollTop)
  const setSavedScrollTop = useAssistantStore((s) => s.setScrollTop)
  const [processingId, setProcessingId] = useState<string | null>(null)
  const [batchRunning, setBatchRunning] = useState(false)

  // Decision sub-state per finding
  const [orphanTarget, setOrphanTarget] = useState<Record<string, string>>({})
  const [orphanSearch, setOrphanSearch] = useState<Record<string, string>>({})
  const [orphanResults, setOrphanResults] = useState<Record<string, StudentOption[]>>({})
  const [archiveReason, setArchiveReason] = useState<Record<string, string>>({})
  const [dupChoice, setDupChoice] = useState<Record<string, string>>({})
  const [showHelp, setShowHelp] = useState(false)
  const [unifyRunning, setUnifyRunning] = useState(false)
  const [epPreview, setEpPreview] = useState<Record<string, { safeCount: number; reviewCount: number; rows: Array<Record<string, any>> }>>({})
  const [subSelected, setSubSelected] = useState<Record<string, Record<string, boolean>>>({})
  const [subRouteChoice, setSubRouteChoice] = useState<Record<string, string>>({})
  const [subCustomFee, setSubCustomFee] = useState<Record<string, string>>({})
  const [subCanteenRate, setSubCanteenRate] = useState<Record<string, string>>({})
  const scrollRestoredRef = useRef(false)

  // Mémorise et restaure la position de scroll dans <main id="main-scroll-container">
  useEffect(() => {
    const mainEl = document.getElementById('main-scroll-container')
    if (!mainEl) return
    if (!scrollRestoredRef.current && savedScrollTop > 0) {
      scrollRestoredRef.current = true
      requestAnimationFrame(() => {
        mainEl.scrollTop = savedScrollTop
      })
    }
    const onScroll = () => {
      setSavedScrollTop(mainEl.scrollTop)
    }
    mainEl.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      setSavedScrollTop(mainEl.scrollTop)
      mainEl.removeEventListener('scroll', onScroll)
    }
  }, [result])

  const runScan = useCallback(async () => {
    if (!window.api?.sync?.scanInconsistencies) return
    setScanning(true)
    try {
      const res = (await window.api.sync.scanInconsistencies()) as ScanResult
      if (!res.success) {
        toast.error(res.error || 'Échec du scan')
        setResult(null)
      } else {
        setResult(res)
        if (!res.cloudAvailable) {
          toast.info('Cloud injoignable : seules les incohérences locales sont affichées.')
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      toast.error(`Erreur de scan : ${msg}`)
    } finally {
      setScanning(false)
    }
  }, [])

  const apply = useCallback(
    async (finding: Finding, action: string, params: Record<string, any>, successFallback: string) => {
      if (!window.api?.sync?.applyRemediation) return
      const isNonMutatingDecision =
        ['keep', 'keep_both', 'keep_ok', 'review', 'confirm_present'].includes(String(params?.decision || '')) ||
        action === 'review_only' ||
        action === 'resolve_audit_signal'
      const touchesMoney = MONEY_MODIFYING_ACTIONS.has(action) && !isNonMutatingDecision
      if (touchesMoney && bypassZ) {
        const okDouble = await confirmDialog({
          title: 'Validation Direction (Ticket Z)',
          message:
            `Cette action modifie des données financières (${finding.title}) avec outrepassement éventuel du Ticket Z.\n\n` +
            "Elle sera enregistrée dans settings_history et propagée sur tous les postes. Confirmez-vous l'exécution ?",
          confirmText: 'Confirmer (2e validation)'
        })
        if (!okDouble) return
      }
      setProcessingId(finding.id)
      try {
        const finalParams = bypassZ ? { ...params, bypassTicketZ: true } : params
        const res = await window.api.sync.applyRemediation(action, finalParams)
        if (res.success) {
          toast.success(res.message || successFallback)
          await runScan()
        } else {
          toast.error(res.error || 'Échec de la remédiation')
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        toast.error(`Erreur : ${msg}`)
      } finally {
        setProcessingId(null)
      }
    },
    [runScan, bypassZ]
  )

  const runEpPreview = useCallback(async (finding: Finding) => {
    if (!window.api?.sync?.applyRemediation) return
    setProcessingId(finding.id)
    try {
      const res = await window.api.sync.applyRemediation('reconcile_blocked_event_payments', { dryRun: true })
      if (res.success) {
        const d = (res.details || {}) as { safeCount?: number; reviewCount?: number; rows?: Array<Record<string, any>> }
        setEpPreview((p) => ({
          ...p,
          [finding.id]: { safeCount: d.safeCount || 0, reviewCount: d.reviewCount || 0, rows: d.rows || [] }
        }))
        toast.success(res.message || 'Prévisualisation prête (aucune donnée modifiée).')
      } else {
        toast.error(res.error || 'Échec de la prévisualisation')
      }
    } catch (err: unknown) {
      toast.error(`Erreur : ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setProcessingId(null)
    }
  }, [])

  const runAutoBatch = useCallback(async () => {
    const autos = (result?.findings || []).filter(
      (f) => f.classification === 'auto' && f.action !== 'reconcile_blocked_event_payments'
    )
    if (autos.length === 0) return
    const okConfirm = await confirmDialog({
      title: 'Corrections automatiques',
      message: `Appliquer automatiquement les ${autos.length} correction(s) évidente(s) ? Aucune donnée ne sera perdue.`
    })
    if (!okConfirm) return
    const hasMoneyAuto = autos.some((f) => MONEY_MODIFYING_ACTIONS.has(f.action))
    if (hasMoneyAuto && bypassZ) {
      const okSecond = await confirmDialog({
        title: 'Double confirmation financière (Ticket Z)',
        message: `Confirmer l'application groupée sur ${autos.length} constat(s) avec contournement Ticket Z tracé dans settings_history ?`,
        confirmText: 'Valider définitivement'
      })
      if (!okSecond) return
    }
    setBatchRunning(true)
    let ok = 0
    for (const f of autos) {
      try {
        const res = await window.api.sync.applyRemediation(
          f.action,
          bypassZ ? { ...f.params, bypassTicketZ: true } : f.params
        )
        if (res.success) ok++
        else toast.error(`${f.title} : ${res.error || 'échec'}`)
      } catch {
        toast.error(`${f.title} : erreur`)
      }
    }
    setBatchRunning(false)
    toast.success(`${ok}/${autos.length} correction(s) automatique(s) appliquée(s).`)
    await runScan()
  }, [result, runScan, bypassZ])

  const runUnifyCertain = useCallback(async () => {
    const certains = (result?.findings || []).filter(
      (f) =>
        f.classification === 'decision' &&
        f.category === 'duplicate_candidate' &&
        f.evidence?.certain === true
    )
    if (certains.length === 0) return
    const totalAmount = certains.reduce((s, f) => s + (f.amountImpact || 0), 0)
    const okConfirm = await confirmDialog({
      title: 'Unifier les doublons certains',
      message:
        `Unifier ${certains.length} groupe(s) de doublons CERTAINS ?\n\n` +
        `Le plus récent de chaque groupe sera archivé (soft-delete réversible) ; l'écriture la plus ancienne et son reçu d'origine sont conservés. Aucun reçu papier imprimé n'est concerné. Journée non scellée (Ticket Z).\n\n` +
        `Montant total dédupliqué : ${totalAmount.toLocaleString('fr-FR')} Ar. Chaque décision est tracée et propagée aux autres postes.\n\nContinuer ?`,
      confirmText: 'Unifier',
      variant: 'danger'
    })
    if (!okConfirm) return
    setUnifyRunning(true)
    let ok = 0
    for (const f of certains) {
      try {
        const res = await window.api.sync.applyRemediation('resolve_duplicate_candidate', {
          decision: 'keep_old',
          keepId: f.params.keepId,
          studentId: f.params.studentId,
          ...(bypassZ ? { bypassTicketZ: true } : {})
        })
        if (res.success) ok++
        else toast.error(`${f.title} : ${res.error || 'échec'}`)
      } catch {
        toast.error(`${f.title} : erreur`)
      }
    }
    setUnifyRunning(false)
    toast.success(`${ok}/${certains.length} groupe(s) de doublons certains unifié(s).`)
    await runScan()
  }, [result, runScan, bypassZ])

  const searchStudents = useCallback(async (findingId: string, term: string) => {
    setOrphanSearch((p) => ({ ...p, [findingId]: term }))
    if (!term.trim() || !window.api?.student?.list) {
      setOrphanResults((p) => ({ ...p, [findingId]: [] }))
      return
    }
    try {
      const res = await window.api.student.list({ search: term.trim() })
      const list = (res?.students || []) as StudentOption[]
      setOrphanResults((p) => ({ ...p, [findingId]: list.slice(0, 8) }))
    } catch {
      setOrphanResults((p) => ({ ...p, [findingId]: [] }))
    }
  }, [])

  if (!isAdmin) return null

  const term = filter.trim().toLowerCase()
  const matchesFilter = (f: Finding): boolean =>
    !term ||
    f.title.toLowerCase().includes(term) ||
    f.category.toLowerCase().includes(term) ||
    (f.detail || '').toLowerCase().includes(term) ||
    (categoryMeta[f.category]?.label || '').toLowerCase().includes(term)
  const findings = (result?.findings || []).filter(matchesFilter)
  const autos = findings.filter((f) => f.classification === 'auto')
  const batchAutos = autos.filter((f) => f.action !== 'reconcile_blocked_event_payments')
  const decisions = findings
    .filter((f) => f.classification === 'decision')
    .sort((a, b) => catOrder(a.category) - catOrder(b.category))
  const certainDups = decisions.filter(
    (f) => f.category === 'duplicate_candidate' && f.evidence?.certain === true
  )

  return (
    <div className="bg-white p-6 rounded-xl shadow-sm w-full border border-indigo-100">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
        <h2 className="text-lg font-semibold text-gray-800 flex items-center gap-2">
          <ScanSearch className="w-5 h-5 text-indigo-600" />
          Assistant de cohérence des données
        </h2>
        <Button
          onClick={runScan}
          disabled={scanning}
          className="bg-indigo-600 hover:bg-indigo-700 text-white text-sm"
        >
          {scanning ? <RefreshCw className="w-4 h-4 mr-1.5 animate-spin" /> : <ScanSearch className="w-4 h-4 mr-1.5" />}
          {scanning ? 'Scan en cours...' : 'Scanner ce poste'}
        </Button>
      </div>
      <p className="text-xs text-gray-500 mb-4 leading-relaxed">
        Compare la base locale de ce poste au Cloud Supabase, regroupe les incohérences et propose
        une correction. Les cas évidents sont corrigés automatiquement ; les cas ambigus (suppression
        volontaire possible, homonymes) restent à votre décision, avec l'avis du logiciel. Toute
        action est tracée et propagée aux autres postes.
      </p>

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setShowHelp((v) => !v)}
          className="text-xs h-7 text-indigo-700 border-indigo-300 hover:bg-indigo-50"
        >
          <Info className="w-3.5 h-3.5 mr-1" /> {showHelp ? 'Masquer le guide' : "Guide d'utilisation"}
        </Button>
        {result && (
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-gray-400" />
            <Input
              placeholder="Filtrer les constats (élève, reçu, famille...)"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="pl-8 text-xs h-8 bg-white"
            />
          </div>
        )}
      </div>

      <label
        className={cn(
          'flex items-start gap-2 mb-4 p-2.5 rounded-lg border text-[11px] cursor-pointer transition-colors',
          bypassZ
            ? 'bg-amber-50 border-amber-300 text-amber-900'
            : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
        )}
      >
        <input
          type="checkbox"
          checked={bypassZ}
          onChange={(e) => setBypassZ(e.target.checked)}
          className="mt-0.5 w-3.5 h-3.5 accent-amber-600"
        />
        <span className="leading-relaxed">
          <span className="font-semibold flex items-center gap-1">
            <ShieldAlert className="w-3.5 h-3.5" /> Outrepasser le Ticket Z (Direction — actif par défaut)
          </span>
          Autorise les corrections sur des journées clôturées (Z) avec double confirmation obligatoire
          pour toute écriture financière et traçabilité complète dans <code>settings_history</code>.
        </span>
      </label>

      {showHelp && (
        <div className="mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-[11px] text-gray-700 space-y-1.5 leading-relaxed">
          <p className="font-semibold text-indigo-900 text-xs">Comment utiliser l'assistant</p>
          <p><b>1. Scanner ce poste</b> : compare votre base locale au Cloud et liste les anomalies, regroupées par famille (en-têtes gris).</p>
          <p><b>2. Cas évidents (vert)</b> : correction automatique non destructive, en un clic ou « Tout corriger ».</p>
          <p><b>3. Cas à décider (rouge)</b> : AUCUNE action automatique sur l'argent. Lisez les preuves (reçus, caissier, heures, impressions) puis choisissez. Le bouton vert « Garder les deux / conserver » est le choix sûr par défaut.</p>
          <p><b>Confiance</b> : « forte » = type unique par période + même caissier + mêmes secondes (doublon probable). « Ambigu » = plusieurs articles au même prix le même jour possibles → ne pas fusionner sans vérification.</p>
          <p><b>Reçus papier</b> : un reçu déjà imprimé est un document légal détenu par le parent. Il n'est jamais renuméroté sans votre confirmation explicite ; le numéro d'origine est toujours conservé en référence.</p>
          <p><b>Journée scellée (Ticket Z)</b> : toute modification est refusée tant que la caisse du jour est verrouillée. Déverrouillage Direction requis.</p>
          <p><b>Traçabilité</b> : chaque décision est enregistrée et propagée aux autres postes. Rien n'est supprimé définitivement (archivage = soft-delete réversible).</p>
        </div>
      )}

      {result && (
        <div className="flex flex-wrap items-center gap-2 mb-4 text-[11px]">
          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
            Poste : {result.stationCode || 'non configuré'}
          </span>
          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700">
            Année : {result.schoolYear}
          </span>
          {result.cloudAvailable ? (
            <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">Cloud joint</span>
          ) : (
            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 flex items-center gap-1">
              <CloudOff className="w-3 h-3" /> Cloud injoignable
            </span>
          )}
          <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800">
            {result.autoCount || 0} évident(s)
          </span>
          <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800">
            {result.decisionCount || 0} à décider
          </span>
          {result.scannedAt && (
            <span className="text-gray-400">
              {new Date(result.scannedAt).toLocaleString('fr-FR')}
            </span>
          )}
        </div>
      )}

      {!result && !scanning && (
        <div className="py-10 text-center text-gray-400 text-xs border-2 border-dashed border-gray-200 rounded-xl">
          Lancez un scan pour détecter les incohérences de ce poste.
        </div>
      )}

      {result && findings.length === 0 && (
        <div className="py-10 text-center text-xs flex flex-col items-center gap-2 bg-emerald-50 rounded-xl border border-emerald-200">
          <CheckCircle className="w-8 h-8 text-emerald-500" />
          <span className="font-semibold text-gray-800 text-sm">Aucune incohérence détectée</span>
          <span className="text-gray-500">Ce poste est aligné avec le Cloud.</span>
        </div>
      )}

      {/* --- Cas évidents --- */}
      {autos.length > 0 && (
        <div className="mb-5">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-semibold text-emerald-800 flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" /> Cas évidents — correction automatique
            </h3>
            <Button
              size="sm"
              onClick={runAutoBatch}
              disabled={batchRunning || processingId !== null || batchAutos.length === 0}
              className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {batchRunning ? <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" /> : <CheckCircle className="w-3.5 h-3.5 mr-1" />}
              Tout corriger ({batchAutos.length})
            </Button>
          </div>
          <div className="space-y-2">
            {autos.map((f) => {
              const autoSid = getStudentIdForFinding(f)
              return (
              <div key={f.id} className="p-3 border border-emerald-200 bg-emerald-50/40 rounded-lg">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex-1 min-w-[200px]">
                    <div className="flex items-center gap-2 mb-1">
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${severityStyle[f.severity]}`}>
                        {f.affectedCount}
                      </span>
                      <span className="text-sm font-semibold text-gray-900">{f.title}</span>
                      {f.amountImpact ? (
                        <span className="text-[11px] text-gray-500">
                          {f.amountImpact.toLocaleString('fr-FR')} Ar
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-gray-600 leading-relaxed">{f.detail}</p>
                    <p className="text-[11px] text-emerald-800 mt-1 flex items-start gap-1">
                      <Info className="w-3 h-3 shrink-0 mt-0.5" /> {f.recommendation}
                    </p>
                    {autoSid && (
                      <button
                        type="button"
                        onClick={() => navigate(`/students/${autoSid}?tab=finance&from=assistant`)}
                        className="mt-1 text-[10px] text-indigo-700 hover:underline inline-flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" /> Voir la fiche élève
                      </button>
                    )}
                  </div>
                  {f.action !== 'reconcile_blocked_event_payments' && (
                    <Button
                      size="sm"
                      onClick={() => apply(f, f.action, f.params, 'Correction appliquée.')}
                      disabled={processingId === f.id || batchRunning}
                      className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white shrink-0"
                    >
                      {processingId === f.id ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : 'Appliquer'}
                    </Button>
                  )}
                </div>
                {f.action === 'realign_payment_school_year' && Array.isArray(f.evidence?.lines) && (
                  <div className="mt-2 border border-emerald-200 rounded bg-white divide-y divide-gray-100 max-h-36 overflow-y-auto">
                    {(f.evidence.lines as Array<Record<string, any>>).map((l) => (
                      <div key={l.id} className="p-1.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold text-gray-800">{l.paymentType}</span>
                          <span className="text-gray-500"> · {(l.amount || 0).toLocaleString('fr-FR')} Ar · {l.paymentDate}</span>
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[10px]">
                          <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800">
                            {l.currentYear}{l.currentMonth ? ` (${l.currentMonth})` : ''}
                          </span>
                          <span>→</span>
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                            {l.proposedYear}{l.proposedMonth ? ` (${l.proposedMonth})` : ''}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {f.action === 'reconcile_blocked_event_payments' && (() => {
                  const preview = epPreview[f.id]
                  const lines = (preview?.rows || (f.evidence?.lines as Array<Record<string, any>>) || [])
                  const safeCount = preview?.safeCount ?? (f.evidence?.safeCount as number) ?? f.affectedCount
                  const reviewCount = preview?.reviewCount ?? (f.evidence?.reviewCount as number) ?? 0
                  return (
                    <div className="mt-2 space-y-2">
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">{safeCount} cas sûr(s)</span>
                        {reviewCount > 0 && (
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">{reviewCount} à arbitrer</span>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={processingId === f.id}
                          onClick={() => runEpPreview(f)}
                          className="text-xs h-7 text-indigo-700 border-indigo-300 hover:bg-indigo-50"
                        >
                          {processingId === f.id ? <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" /> : <ScanSearch className="w-3.5 h-3.5 mr-1" />}
                          Prévisualiser (dry-run)
                        </Button>
                        <Button
                          size="sm"
                          disabled={processingId === f.id || safeCount === 0}
                          onClick={async () => {
                            const ok = await confirmDialog({
                              title: 'Adoption des participations sûres',
                              message: `Exécuter l'adoption des ${safeCount} participation(s) sûre(s) ? Le Cloud détient déjà la ligne canonique (cumul ≥ local). Aucune perte ni double compte.`
                            })
                            if (!ok) return
                            apply(f, 'reconcile_blocked_event_payments', { dryRun: false, mode: 'safe' }, 'Participations sûres alignées sur le Cloud.')
                          }}
                          className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
                        >
                          <CheckCircle className="w-3.5 h-3.5 mr-1" /> Exécuter les cas sûrs
                        </Button>
                      </div>
                      {lines.length > 0 && (
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-48 overflow-y-auto custom-scrollbar">
                          {lines.map((l) => (
                            <div key={l.id} className="p-2 text-[11px] flex flex-wrap items-center justify-between gap-1">
                              <span className="font-semibold text-gray-800">{l.student}</span>
                              <span className="text-gray-600">{l.event}</span>
                              <span className="font-mono">
                                local {(l.localPaid || 0).toLocaleString('fr-FR')} / cloud {l.cloudPaid == null ? '—' : (l.cloudPaid || 0).toLocaleString('fr-FR')} Ar
                              </span>
                              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${l.verdict === 'safe' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
                                {l.verdict === 'safe' ? 'sûr' : 'à arbitrer'}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      <p className="text-[10px] text-gray-500 leading-relaxed">
                        Le montant encaissé est porté par les écritures de caisse (student_payments / cash_journal),
                        indépendantes de cet agrégat. L'adoption ne modifie aucun encaissement.
                      </p>
                    </div>
                  )
                })()}
                {f.action === 'resolve_receipt_collision' && Array.isArray(f.evidence?.lines) && (
                  <div className="mt-2 border border-emerald-200 rounded bg-white divide-y divide-gray-100 max-h-36 overflow-y-auto">
                    {(f.evidence.lines as Array<Record<string, any>>).map((l) => (
                      <div key={l.id} className="p-1.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold text-gray-800">{l.student}</span>
                          <span className="text-gray-500"> · {(l.amount || 0).toLocaleString('fr-FR')} Ar · {l.type} · {l.date}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={(l.printCount || 0) > 0 ? 'text-rose-600' : 'text-emerald-700 font-semibold'}>
                            {(l.printCount || 0) > 0 ? `imprimé ×${l.printCount}` : 'non imprimé (cible renumérotation)'}
                          </span>
                          {l.studentId && (
                            <button
                              type="button"
                              onClick={() => navigate(`/students/${l.studentId}?tab=finance&from=assistant`)}
                              className="text-[10px] text-indigo-700 hover:underline inline-flex items-center gap-0.5"
                            >
                              <ExternalLink className="w-2.5 h-2.5" /> Fiche
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {f.action === 'resolve_duplicate_candidate' && Array.isArray(f.evidence?.lines) && (
                  <div className="mt-2 border border-emerald-200 rounded bg-white divide-y divide-gray-100 max-h-36 overflow-y-auto">
                    {(f.evidence.lines as Array<Record<string, any>>).map((l, idxLine) => (
                      <div key={l.id} className="p-1.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-mono text-gray-800">{l.receipt || 'sans reçu'}</span>
                          {l.description ? <span className="text-gray-600"> · {l.description}</span> : null}
                          <span className="text-gray-400"> · {l.createdBy || ''}</span>
                        </div>
                        <span className={idxLine === 0 ? 'text-emerald-700 font-semibold text-[10px]' : 'text-rose-600 text-[10px]'}>
                          {idxLine === 0 ? '✓ conservé' : 'à archiver'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              )
            })}
          </div>
        </div>
      )}

      {/* --- Doublons certains : unification automatique (batch 1 clic) --- */}
      {certainDups.length > 0 && (
        <div className="mb-5 p-3 border border-emerald-300 bg-emerald-50/50 rounded-lg">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-700" />
              <h3 className="text-sm font-semibold text-emerald-900">
                Doublons certains — unification automatique
              </h3>
              <span className="text-[11px] text-emerald-700">({certainDups.length} groupe(s))</span>
            </div>
            <Button
              size="sm"
              onClick={runUnifyCertain}
              disabled={unifyRunning || processingId !== null}
              className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {unifyRunning ? (
                <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" />
              ) : (
                <CheckCircle className="w-3.5 h-3.5 mr-1" />
              )}
              Unifier les certains ({certainDups.length})
            </Button>
          </div>
          <p className="text-[11px] text-emerald-800 mt-1 leading-relaxed">
            Écritures identiques (élève, type, montant, date, mois), même caissier, créées à quelques
            secondes, même mode et libellé, <b>aucun reçu papier imprimé</b> sur les plus récentes,
            journée non scellée. Le plus récent est archivé (réversible) ; l'ancien et son reçu
            d'origine sont conservés. Chaque décision est tracée et propagée.
          </p>
        </div>
      )}

      {/* --- Cas à décider --- */}
      {decisions.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-rose-800 flex items-center gap-1.5 mb-2">
            <ShieldAlert className="w-4 h-4" /> Cas à décider — avis du logiciel
          </h3>
          <div className="space-y-3">
            {decisions.map((f, idx) => {
              const candidates = (f.evidence?.candidates || []) as StudentOption[]
              const target = orphanTarget[f.id] || ''
              const results = orphanResults[f.id] || []
              const reason = archiveReason[f.id] || ''
              const showHeader = idx === 0 || decisions[idx - 1].category !== f.category
              const meta = categoryMeta[f.category]
              const familyCount = decisions.filter((d) => d.category === f.category).length
              return (
                <React.Fragment key={f.id}>
                {showHeader && meta && (
                  <button
                    type="button"
                    onClick={() => toggleCollapsed(f.category)}
                    className="w-full text-left pt-2 pb-1 border-b border-gray-200 hover:bg-gray-50 rounded-t transition-colors"
                  >
                    <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wide flex items-center gap-1.5">
                      {collapsed[f.category] ? (
                        <ChevronRight className="w-3.5 h-3.5 text-gray-400" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-gray-400" />
                      )}
                      {meta.label} <span className="text-gray-400 normal-case">({familyCount})</span>
                      <span className="ml-auto text-[10px] font-normal normal-case text-indigo-500">
                        {collapsed[f.category] ? 'déplier' : 'replier'}
                      </span>
                    </h4>
                    <p className="text-[11px] text-gray-500 leading-relaxed pl-5">{meta.guidance}</p>
                  </button>
                )}
                {!collapsed[f.category] && (
                <div className="p-3 border border-rose-200 bg-rose-50/30 rounded-lg space-y-2">
                  <div className="flex items-center gap-2 mb-1">
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${severityStyle[f.severity]}`}>
                      {f.affectedCount}
                    </span>
                    <span className="text-sm font-semibold text-gray-900">{f.title}</span>
                    {f.amountImpact ? (
                      <span className="text-[11px] text-gray-500">{f.amountImpact.toLocaleString('fr-FR')} Ar</span>
                    ) : null}
                  </div>
                  <p className="text-[11px] text-gray-600 leading-relaxed">{f.detail}</p>
                  <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 flex items-start gap-1">
                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" /> {f.recommendation}
                  </p>

                  {f.action === 'resolve_duplicate_candidate' && f.evidence?.certain === true && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                      <ShieldCheck className="w-3 h-3" /> Doublon certain — unifiable en 1 clic
                    </span>
                  )}

                  {((f.action === 'resolve_duplicate_candidate' && f.evidence?.confidence !== 'high') ||
                    (f.action === 'resolve_receipt_collision' && f.params.laterPrinted)) && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                      <ShieldCheck className="w-3 h-3" /> Conseil sûr : conserver les deux
                    </span>
                  )}

                  <div className="flex flex-wrap items-center gap-3">
                    {getStudentIdForFinding(f) && (
                      <button
                        type="button"
                        onClick={() => navigate(`/students/${getStudentIdForFinding(f)}?tab=finance&from=assistant`)}
                        className="text-[11px] font-medium text-blue-700 hover:underline flex items-center gap-1 w-fit"
                      >
                        <ExternalLink className="w-3 h-3" /> Voir la fiche paiements de l&apos;élève
                      </button>
                    )}
                    {['resolve_duplicate_candidate', 'resolve_receipt_collision', 'resolve_orphan_journal', 'resolve_duplicate_fee', 'resolve_orphan_fee', 'resolve_receipt_compliance', 'resolve_abnormal_amount', 'resolve_audit_signal'].includes(f.action) && (
                      <button
                        type="button"
                        onClick={() => navigate('/finance/tracabilite')}
                        className="text-[10px] text-indigo-600 hover:underline flex items-center gap-1 w-fit"
                      >
                        <ExternalLink className="w-3 h-3" /> Vérifier dans la Traçabilité
                      </button>
                    )}
                  </div>

                  {/* Orphan group: reassign or archive */}
                  {f.action === 'review_orphan' && (
                    <div className="space-y-2 pt-1">
                      {candidates.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {candidates.map((c) => (
                            <button
                              key={c.id}
                              onClick={() => setOrphanTarget((p) => ({ ...p, [f.id]: c.id }))}
                              className={`text-[11px] px-2 py-1 rounded border transition-colors ${
                                target === c.id
                                  ? 'bg-blue-600 text-white border-blue-600'
                                  : 'bg-white text-gray-700 border-gray-300 hover:bg-blue-50'
                              }`}
                            >
                              {c.last_name} {c.first_name} {c.registration_number ? `(${c.registration_number})` : ''}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-gray-400" />
                        <Input
                          placeholder="Rechercher un élève cible (nom, prénom, matricule)..."
                          value={orphanSearch[f.id] || ''}
                          onChange={(e) => searchStudents(f.id, e.target.value)}
                          className="pl-8 text-xs h-8 bg-white"
                        />
                      </div>
                      {results.length > 0 && (
                        <div className="border border-blue-200 rounded-md bg-white max-h-32 overflow-y-auto divide-y divide-blue-50">
                          {results.map((s) => (
                            <button
                              key={s.id}
                              onClick={() => setOrphanTarget((p) => ({ ...p, [f.id]: s.id }))}
                              className={`w-full text-left p-2 text-xs flex justify-between items-center ${
                                target === s.id ? 'bg-blue-100 font-semibold text-blue-900' : 'hover:bg-blue-50/50 text-gray-700'
                              }`}
                            >
                              <span>{s.last_name} {s.first_name} {s.class || s.class_name ? `(${s.class || s.class_name})` : ''}</span>
                              <span className="text-[10px] text-gray-400 font-mono">{s.registration_number || s.id.slice(0, 8)}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {!!f.evidence?.studentDeleted && (
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Restaurer la fiche élève',
                                message: `Restaurer la fiche supprimée « ${f.evidence?.studentName || ''} » ? Ses ${f.evidence?.paymentCount || 0} paiement(s) actif(s) restent rattachés et la fiche de frais est réactivée. Choix sûr si la suppression n'était pas volontaire.`
                              })
                              if (!ok) return
                              apply(f, 'restore_student', { studentId: f.params.studentId, confirm: true }, 'Fiche restaurée, paiements rattachés.')
                            }}
                            className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Restaurer la fiche
                          </Button>
                        )}
                        <Button
                          size="sm"
                          disabled={!target || processingId === f.id}
                          onClick={() =>
                            apply(f, 'reassign_orphan_group', { studentId: f.params.studentId, targetStudentId: target }, 'Écritures rattachées.')
                          }
                          className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                        >
                          <UserCheck className="w-3.5 h-3.5 mr-1" /> Rattacher à l'élève choisi
                        </Button>
                        <Input
                          placeholder="Motif d'archivage (si suppression volontaire)..."
                          value={reason}
                          onChange={(e) => setArchiveReason((p) => ({ ...p, [f.id]: e.target.value }))}
                          className="text-xs h-7 bg-white flex-1 min-w-[180px]"
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!reason.trim() || processingId === f.id}
                          onClick={async () => {
                            const ok = await confirmDialog({
                              title: 'Archiver les paiements orphelins',
                              message: 'Archiver ces paiements orphelins ? Ils seront marqués supprimés et propagés.',
                              confirmText: 'Archiver',
                              variant: 'danger'
                            })
                            if (!ok) return
                            apply(f, 'archive_orphan_group', { studentId: f.params.studentId, reason: reason.trim() }, 'Paiements archivés.')
                          }}
                          className="text-xs h-7 text-rose-600 border-rose-300 hover:bg-rose-50"
                        >
                          <Trash2 className="w-3.5 h-3.5 mr-1" /> Archiver
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Reverse tombstone: push or resurrect */}
                  {f.action === 'resolve_reverse_tombstone' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        disabled={processingId === f.id}
                        onClick={async () => {
                          const ok = await confirmDialog({
                            title: 'Pousser la suppression au Cloud',
                            message: 'Confirmer la suppression dans le Cloud (pousser la tombstone locale) ?',
                            confirmText: 'Confirmer',
                            variant: 'danger'
                          })
                          if (!ok) return
                          apply(f, 'resolve_reverse_tombstone', { ...f.params, decision: 'push_tombstone' }, 'Tombstone poussée.')
                        }}
                        className="text-xs h-7 bg-rose-600 hover:bg-rose-700 text-white"
                      >
                        <ArrowUpToLine className="w-3.5 h-3.5 mr-1" /> Pousser la suppression
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() =>
                          apply(f, 'resolve_reverse_tombstone', { ...f.params, decision: 'resurrect_local' }, 'Version cloud rapatriée.')
                        }
                        className="text-xs h-7 text-blue-700 border-blue-300 hover:bg-blue-50"
                      >
                        <ArrowDownToLine className="w-3.5 h-3.5 mr-1" /> Rapatrier du Cloud
                      </Button>
                    </div>
                  )}

                  {/* Audit signals: review only */}
                  {f.action === 'review_only' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => navigate(String(f.params?.targetPath || '/finance/tracabilite'))}
                        className="text-xs h-7 text-indigo-700 border-indigo-300 hover:bg-indigo-50"
                      >
                        <ExternalLink className="w-3.5 h-3.5 mr-1" />{' '}
                        {f.params?.targetPath === '/finance' ? 'Ouvrir la Caisse' : 'Ouvrir la Traçabilité'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'review_only', {}, 'Constat marqué consulté.')}
                        className="text-xs h-7 text-gray-600"
                      >
                        Marquer consulté
                      </Button>
                    </div>
                  )}

                  {/* Fee misalignment: apply grid or keep negotiated tariff (per student) */}
                  {f.action === 'realign_fee_single' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        disabled={processingId === f.id}
                        onClick={async () => {
                          const ok = await confirmDialog({
                            title: 'Appliquer la grille centralisée',
                            message: 'Appliquer la grille centralisée à cette fiche ? Le tarif enregistré sera remplacé et propagé au Cloud.'
                          })
                          if (!ok) return
                          apply(f, 'realign_fee_single', { ...f.params, decision: 'apply_grid' }, 'Tarif appliqué selon la grille.')
                        }}
                        className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                      >
                        <CheckCircle className="w-3.5 h-3.5 mr-1" /> Appliquer la grille
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'realign_fee_single', { ...f.params, decision: 'keep' }, 'Tarif actuel conservé.')}
                        className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Conserver le tarif actuel
                      </Button>
                    </div>
                  )}

                  {/* Candidat doublon (classe B) : preuves + choix humain, jamais auto */}
                  {f.action === 'resolve_duplicate_candidate' && (() => {
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    const confidence = f.evidence?.confidence
                    const chosen = dupChoice[f.id] || (f.params.keepId as string)
                    const anyPrinted = lines.some((l) => (l.printCount || 0) > 0)
                    return (
                      <div className="space-y-2 pt-1">
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${confidence === 'high' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'}`}>
                          {confidence === 'high' ? 'Confiance forte — confirmer' : 'Ambigu — vérifier avant de décider'}
                        </span>
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-40 overflow-y-auto">
                          {lines.map((l) => (
                            <button
                              key={l.id}
                              onClick={() => setDupChoice((p) => ({ ...p, [f.id]: l.id }))}
                              className={`w-full text-left p-2 text-[11px] flex flex-wrap justify-between gap-1 ${chosen === l.id ? 'bg-blue-50 font-semibold' : 'hover:bg-gray-50'}`}
                            >
                              <span className="font-mono">{l.receipt || 'sans reçu'}</span>
                              <span>{l.createdBy} · {l.createdAt ? new Date(l.createdAt).toLocaleString('fr-FR') : ''}</span>
                              <span className={(l.printCount || 0) > 0 ? 'text-rose-600' : 'text-gray-400'}>
                                {(l.printCount || 0) > 0 ? `imprimé ×${l.printCount}` : 'non imprimé'}
                              </span>
                              <span className="text-[10px] text-blue-700">{chosen === l.id ? '✓ à conserver' : ''}</span>
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const keepId = chosen
                              const msg = anyPrinted
                                ? "ATTENTION : au moins un reçu a déjà été imprimé (document légal). Archiver le(s) doublon(s) en conservant la sélection ? Confirmez-vous que les reçus papier archivés ne font pas foi ?"
                                : "Archiver le(s) doublon(s) et conserver l'écriture sélectionnée ? Le reçu d'origine est préservé."
                              const ok = await confirmDialog({
                                title: 'Résolution de doublon',
                                message: msg,
                                confirmText: 'Confirmer',
                                variant: anyPrinted ? 'danger' : 'default'
                              })
                              if (!ok) return
                              apply(
                                f,
                                'resolve_duplicate_candidate',
                                { ...f.params, decision: keepId === f.params.keepId ? 'keep_old' : 'keep_chosen', keepId, chosenId: keepId, confirmPrinted: true },
                                'Doublon(s) archivé(s), écriture conservée.'
                              )
                            }}
                            className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                          >
                            <CheckCircle className="w-3.5 h-3.5 mr-1" /> Garder la sélection
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={() => apply(f, 'resolve_duplicate_candidate', { ...f.params, decision: 'keep_both' }, 'Les deux écritures conservées.')}
                            className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Garder les deux
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Collision de reçu (classe A) : conserver ou renuméroter (Option A : non imprimé prioritaire) */}
                  {f.action === 'resolve_receipt_collision' && (() => {
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    const laterPrinted = !!f.params.laterPrinted
                    const targetPid = String(f.params.targetPaymentId || f.params.laterPaymentId || '')
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-40 overflow-y-auto">
                          {lines.map((l) => (
                            <div key={l.id} className="p-2 text-[11px] flex flex-wrap justify-between items-center gap-1">
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-gray-800">{l.student}</span>
                                {l.studentId && (
                                  <button
                                    type="button"
                                    onClick={() => navigate(`/students/${l.studentId}?tab=finance&from=assistant`)}
                                    className="text-[10px] text-blue-700 hover:underline inline-flex items-center gap-0.5"
                                  >
                                    <ExternalLink className="w-2.5 h-2.5" /> Fiche
                                  </button>
                                )}
                              </div>
                              <span>{(l.amount || 0).toLocaleString('fr-FR')} Ar · {l.type} · {l.date}</span>
                              <span>{l.createdBy} · {l.createdAt ? new Date(l.createdAt).toLocaleString('fr-FR') : ''}</span>
                              <span className={(l.printCount || 0) > 0 ? 'text-rose-600' : 'text-emerald-700 font-medium'}>
                                {(l.printCount || 0) > 0 ? `imprimé ×${l.printCount}` : 'non imprimé'}
                                {targetPid === l.id ? ' (cible)' : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={() => apply(f, 'resolve_receipt_collision', { ...f.params, decision: 'keep_both' }, 'Collision conservée (documents légaux préservés).')}
                            className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Conserver les deux
                          </Button>
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const msg = laterPrinted
                                ? "ATTENTION : ce reçu a DÉJÀ été imprimé et peut être détenu par le parent. Le renuméroter attribuera un nouveau n° tout en gardant l'ancien numéro dans « Référence d'origine » pour le suivi papier. Confirmer ?"
                                : "Renuméroter ce paiement non imprimé pour lever la collision ? La référence d'origine sera conservée et propagée."
                              const ok = await confirmDialog({
                                title: 'Renuméroter le reçu',
                                message: msg,
                                confirmText: 'Renuméroter',
                                variant: laterPrinted ? 'danger' : 'default'
                              })
                              if (!ok) return
                              apply(f, 'resolve_receipt_collision', { ...f.params, decision: 'renumber_target', confirmPrinted: true }, "Reçu renuméroté, référence d'origine préservée.")
                            }}
                            className="text-xs h-7 bg-amber-600 hover:bg-amber-700 text-white"
                          >
                            <ArrowUpToLine className="w-3.5 h-3.5 mr-1" /> Renuméroter la cible
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Participation événement divergente : arbitrage humain par ligne */}
                  {f.action === 'resolve_event_payment_aggregate' && (() => {
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    const hasCloud = !!f.params.hasCloud
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100">
                          {lines.map((l) => (
                            <div key={l.id} className="p-2 text-[11px] space-y-0.5">
                              <div className="flex flex-wrap justify-between gap-1">
                                <span className="font-semibold text-gray-800">{l.student}</span>
                                <span className="text-gray-600">{l.event}</span>
                              </div>
                              <div className="flex flex-wrap gap-3 font-mono text-[10px]">
                                <span className="text-blue-700">Cumul local : {(l.localPaid || 0).toLocaleString('fr-FR')} Ar</span>
                                <span className="text-gray-700">Cumul cloud : {l.cloudPaid == null ? '—' : (l.cloudPaid || 0).toLocaleString('fr-FR')} Ar</span>
                              </div>
                              <p className="text-[10px] text-amber-700">{l.reason}</p>
                            </div>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const msg = hasCloud
                                ? "Pousser le cumul local (le plus élevé) vers la participation cloud ? L'argent encaissé reste tracé dans la caisse ; seul l'agrégat de participation est aligné."
                                : "Repousser réellement cette participation vers le Cloud (aucune ligne active côté Cloud) ? Vérifiez d'abord que la suppression cloud n'était pas volontaire."
                              const ok = await confirmDialog({
                                title: 'Arbitrage participation événement',
                                message: msg
                              })
                              if (!ok) return
                              apply(f, 'resolve_event_payment_aggregate', { ...f.params, decision: 'push_local', confirm: true }, 'Participation arbitrée et alignée.')
                            }}
                            className="text-xs h-7 bg-amber-600 hover:bg-amber-700 text-white"
                          >
                            <ArrowUpToLine className="w-3.5 h-3.5 mr-1" /> {hasCloud ? 'Pousser le cumul local' : 'Repousser vers le Cloud'}
                          </Button>
                          {hasCloud && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={processingId === f.id}
                              onClick={async () => {
                                const ok = await confirmDialog({
                                  title: 'Conserver le cumul Cloud',
                                  message: "Conserver l'agrégat cloud et aligner la participation locale ? L'argent encaissé reste tracé dans la caisse."
                                })
                                if (!ok) return
                                apply(f, 'resolve_event_payment_aggregate', { ...f.params, decision: 'keep_cloud' }, 'Agrégat cloud conservé, participation alignée.')
                              }}
                              className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                            >
                              <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Garder le Cloud
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={() => apply(f, 'resolve_event_payment_aggregate', { ...f.params, decision: 'review' }, 'Constat marqué comme consulté.')}
                            className="text-xs h-7 text-gray-600 border-gray-300 hover:bg-gray-50"
                          >
                            Consulter
                          </Button>
                          <button
                            onClick={() => navigate('/finance/tracabilite')}
                            className="text-[10px] text-indigo-600 hover:underline flex items-center gap-1 w-fit"
                          >
                            <ExternalLink className="w-3 h-3" /> Vérifier dans la Traçabilité
                          </button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Journal orphelin (classe D) : détails complets + vérification fiche élève + recréer/archiver */}
                  {f.action === 'resolve_orphan_journal' && (() => {
                    const ev = (f.evidence || {}) as Record<string, any>
                    const effectiveReason = archiveReason[f.id] ?? String(f.params?.suggestedReason || '')
                    const alreadyCovered = Boolean(ev.alreadyCovered)
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white p-2.5 text-[11px] space-y-1">
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                            <span>
                              <b className="text-gray-700">Élève rattaché :</b>{' '}
                              <span className="text-gray-900 font-medium">{ev.studentName || 'Non renseigné'}</span>
                              {ev.studentClass ? <span className="text-gray-500"> ({ev.studentClass})</span> : null}
                              {ev.studentMatricule ? <span className="font-mono text-[10px] text-gray-400"> · {ev.studentMatricule}</span> : null}
                            </span>
                            <span>
                              <b className="text-gray-700">Date / Caissier :</b>{' '}
                              <span>{ev.date} · {ev.createdBy || 'inconnu'}</span>
                            </span>
                            {ev.receipt ? (
                              <span>
                                <b className="text-gray-700">Reçu :</b>{' '}
                                <span className="font-mono">{ev.receipt}</span>
                              </span>
                            ) : null}
                          </div>
                          <div>
                            <b className="text-gray-700">Libellé / Motif caisse :</b>{' '}
                            <span className="text-gray-800">{ev.description || 'Aucun libellé'}</span>
                            {ev.category ? <span className="text-gray-500"> ({ev.category}{ev.paymentMethod ? ` · ${ev.paymentMethod}` : ''})</span> : null}
                          </div>
                          <div>
                            <b className="text-gray-700">Vérification fiche paiements élève :</b>{' '}
                            {alreadyCovered ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                                Déjà payé/couvert sur la fiche ({ev.coveringReceipt} du {ev.coveringDate}) — aucun manque à gagner
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-semibold">
                                Aucun paiement actif équivalent trouvé sur la fiche élève
                              </span>
                            )}
                          </div>
                          <div>
                            <b className="text-gray-700">Origine du blocage :</b>{' '}
                            <span className={ev.parentDeleted ? 'text-amber-800 font-medium' : 'text-rose-700 font-medium'}>
                              {ev.causeLabel || `Paiement lié absent (${ev.relatedPaymentId || ''})`}
                            </span>
                          </div>
                          <div className="text-emerald-800">
                            <b>Action recommandée :</b> {ev.recommendedAction || f.recommendation}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {!!ev.relatedStudentId && !alreadyCovered && (
                            <Button
                              size="sm"
                              disabled={processingId === f.id}
                              onClick={async () => {
                                const ok = await confirmDialog({
                                  title: 'Recréer le paiement lié sur la fiche élève',
                                  message: `Restaurer/recréer le paiement de ${Number(ev.amount || 0).toLocaleString('fr-FR')} Ar pour ${ev.studentName} à partir de cette écriture caisse (${ev.receipt || ''}) ? Aucune nouvelle écriture de caisse ne sera ajoutée.`
                                })
                                if (!ok) return
                                apply(f, 'resolve_orphan_journal', { ...f.params, decision: 'recreate_payment', studentId: ev.relatedStudentId }, 'Paiement rattaché sur la fiche élève.')
                              }}
                              className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                            >
                              <CheckCircle className="w-3.5 h-3.5 mr-1" /> Recréer le paiement lié
                            </Button>
                          )}
                          <Input
                            placeholder="Motif d'archivage (audit)..."
                            value={effectiveReason}
                            onChange={(e) => setArchiveReason((p) => ({ ...p, [f.id]: e.target.value }))}
                            className="text-xs h-7 bg-white flex-1 min-w-[200px]"
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!effectiveReason.trim() || processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Archiver écriture orpheline',
                                message: `Archiver cette écriture de caisse orpheline ?\n\nMotif : ${effectiveReason.trim()}\nSoft-delete tracé et propagé.`,
                                confirmText: 'Archiver',
                                variant: 'danger'
                              })
                              if (!ok) return
                              apply(f, 'resolve_orphan_journal', { ...f.params, decision: 'archive', reason: effectiveReason.trim() }, 'Écriture archivée.')
                            }}
                            className="text-xs h-7 text-rose-600 border-rose-300 hover:bg-rose-50"
                          >
                            <Trash2 className="w-3.5 h-3.5 mr-1" /> Archiver
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={processingId === f.id}
                            onClick={() => apply(f, 'resolve_orphan_journal', { ...f.params, decision: 'review' }, 'Constat marqué consulté.')}
                            className="text-xs h-7 text-gray-600"
                          >
                            Marquer consulté
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Fiches de frais orphelines (classe G) : détails + restaurer élève, rattacher ou archiver */}
                  {f.action === 'resolve_orphan_fee' && (() => {
                    const ev = (f.evidence || {}) as Record<string, any>
                    const hasPmts = Number(ev.activePaymentsCount || 0) > 0
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white p-2.5 text-[11px] flex flex-wrap gap-x-4 gap-y-1">
                          <span><b className="text-gray-700">Élève :</b> {ev.studentName}</span>
                          {ev.studentMatricule ? <span><b className="text-gray-700">Matricule :</b> <span className="font-mono">{ev.studentMatricule}</span></span> : null}
                          <span><b className="text-gray-700">Année :</b> {ev.schoolYear || 'N/A'}</span>
                          <span><b className="text-gray-700">Classe :</b> {ev.className || 'N/A'}</span>
                          <span><b className="text-gray-700">Écolage :</b> {Number(ev.monthlyTuition || 0).toLocaleString('fr-FR')} Ar</span>
                          {ev.busSubscribed ? <span><b className="text-gray-700">Bus :</b> {ev.busRoute || 'Sans axe'}</span> : null}
                          <span className={hasPmts ? 'text-rose-700 font-semibold' : 'text-gray-500'}>
                            {ev.activePaymentsCount || 0} paiement(s) actif(s)
                            {hasPmts ? ` (${Number(ev.activePaymentsTotal || 0).toLocaleString('fr-FR')} Ar)` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Search className="w-3.5 h-3.5 text-gray-400" />
                          <Input
                            placeholder="Rechercher un élève actif à qui rattacher cette fiche..."
                            value={orphanSearch[f.id] || ''}
                            onChange={(e) => searchStudents(f.id, e.target.value)}
                            className="text-xs h-7 bg-white"
                          />
                        </div>
                        {results.length > 0 && (
                          <div className="border border-blue-200 rounded-md bg-white max-h-32 overflow-y-auto divide-y divide-blue-50">
                            {results.map((s) => (
                              <button
                                key={s.id}
                                onClick={() => setOrphanTarget((p) => ({ ...p, [f.id]: s.id }))}
                                className={`w-full text-left p-2 text-xs flex justify-between items-center ${
                                  target === s.id ? 'bg-blue-100 font-semibold text-blue-900' : 'hover:bg-blue-50/50 text-gray-700'
                                }`}
                              >
                                <span>{s.last_name} {s.first_name} {s.class || s.class_name ? `(${s.class || s.class_name})` : ''}</span>
                                <span className="text-[10px] text-gray-400 font-mono">{s.registration_number || s.id.slice(0, 8)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          {!!ev.studentDeleted && (
                            <Button
                              size="sm"
                              disabled={processingId === f.id}
                              onClick={async () => {
                                const ok = await confirmDialog({
                                  title: 'Restaurer la fiche élève',
                                  message: `Restaurer l'élève supprimé « ${ev.studentName || ''} » ? Sa fiche redeviendra active avec ses ${ev.activePaymentsCount || 0} paiement(s).`
                                })
                                if (!ok) return
                                apply(f, 'restore_student', { studentId: f.params.studentId, confirm: true }, 'Élève restauré.')
                              }}
                              className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
                            >
                              <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Restaurer l'élève
                            </Button>
                          )}
                          <Button
                            size="sm"
                            disabled={!target || processingId === f.id}
                            onClick={() =>
                              apply(f, 'resolve_orphan_fee', { ...f.params, decision: 'reassign', targetStudentId: target }, 'Fiche rattachée à l\'élève choisi.')
                            }
                            className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                          >
                            <UserCheck className="w-3.5 h-3.5 mr-1" /> Rattacher
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Archiver la fiche de frais orpheline',
                                message: hasPmts
                                  ? `Attention : cet élève supprimé a encore ${ev.activePaymentsCount} paiement(s) actif(s). Archiver quand même cette fiche de frais ? (Soft-delete réversible et propagé).`
                                  : `Archiver cette fiche de frais orpheline pour ${ev.studentName || ''} (${ev.schoolYear || ''}) ?`,
                                confirmText: 'Archiver',
                                variant: 'danger'
                              })
                              if (!ok) return
                              apply(
                                f,
                                'resolve_orphan_fee',
                                { ...f.params, decision: 'archive', reason: `Archivage manuel assistant (${ev.schoolYear || ''})` },
                                'Fiche de frais archivée.'
                              )
                            }}
                            className="text-xs h-7 text-rose-600 border-rose-300 hover:bg-rose-50"
                          >
                            <Trash2 className="w-3.5 h-3.5 mr-1" /> Archiver la fiche
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Souscriptions incohérentes (bus / cantine) : regroupement + sélection multiple + ligne ou variable */}
                  {f.action === 'resolve_subscription_incoherence' && (() => {
                    const kind = String(f.evidence?.kind || 'bus')
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    const routes = (f.evidence?.routes || []) as Array<{ name: string; price: number }>
                    const selectedMap = subSelected[f.id] || {}
                    const selectedIds = lines.map((l) => l.feeId).filter((fid) => selectedMap[fid])
                    const allSelected = lines.length > 0 && selectedIds.length === lines.length
                    const bulkChoice = subRouteChoice[f.id] || ''
                    const bulkCustom = subCustomFee[f.id] || ''
                    const bulkRate = subCanteenRate[f.id] || ''

                    const toggleAll = () => {
                      if (allSelected) {
                        setSubSelected((p) => ({ ...p, [f.id]: {} }))
                      } else {
                        const next: Record<string, boolean> = {}
                        for (const l of lines) next[l.feeId] = true
                        setSubSelected((p) => ({ ...p, [f.id]: next }))
                      }
                    }

                    const runBusUpdate = async (feeIds: string[], choice: string, feeVal: string) => {
                      if (feeIds.length === 0 || !choice) return
                      const customFeeNum = Number(feeVal || 0) || 0
                      if (choice === '__variable__') {
                        await apply(
                          f,
                          'resolve_subscription_incoherence',
                          { mode: 'set_variable', feeIds, customFee: customFeeNum },
                          `${feeIds.length} fiche(s) marquée(s) en tarif variable.`
                        )
                      } else if (choice === '__free__') {
                        await apply(
                          f,
                          'resolve_subscription_incoherence',
                          { mode: 'set_free', feeIds },
                          `${feeIds.length} élève(s) passé(s) en gratuité transport.`
                        )
                      } else if (choice === '__unsubscribe__') {
                        const ok = await confirmDialog({
                          title: 'Désabonner du transport',
                          message: `Désabonner ${feeIds.length} élève(s) du bus ? Ils ne recevront plus d'alerte d'impayé transport.`,
                          confirmText: 'Désabonner'
                        })
                        if (!ok) return
                        await apply(
                          f,
                          'resolve_subscription_incoherence',
                          { mode: 'unsubscribe_bus', feeIds },
                          `${feeIds.length} élève(s) désabonné(s) du transport.`
                        )
                      } else {
                        await apply(
                          f,
                          'resolve_subscription_incoherence',
                          { mode: 'set_route', feeIds, busRoute: choice, customFee: customFeeNum },
                          `${feeIds.length} fiche(s) assignée(s) à « ${choice} ».`
                        )
                      }
                    }

                    return (
                      <div className="space-y-2 pt-1">
                        {kind === 'bus' ? (
                          <>
                            <div className="flex flex-wrap items-center gap-2 bg-white p-2 rounded border border-gray-200">
                              <button
                                type="button"
                                onClick={toggleAll}
                                className="text-[11px] font-medium text-indigo-700 hover:underline px-1"
                              >
                                {allSelected ? 'Tout désélectionner' : `Tout sélectionner (${lines.length})`}
                              </button>
                              <select
                                value={bulkChoice}
                                onChange={(e) => setSubRouteChoice((p) => ({ ...p, [f.id]: e.target.value }))}
                                className="h-7 rounded border border-gray-300 bg-white px-2 text-xs text-gray-800 flex-1 min-w-[200px]"
                              >
                                <option value="">Choisir une ligne de bus ou action groupée...</option>
                                <option value="__variable__">Tarif variable (selon le mois)</option>
                                <option value="__free__">Gratuité transport (bus gratuit)</option>
                                <option value="__unsubscribe__">Désabonner du transport</option>
                                {routes.map((r) => (
                                  <option key={r.name} value={r.name}>
                                    {r.name} ({r.price.toLocaleString('fr-FR')} Ar)
                                  </option>
                                ))}
                              </select>
                              {bulkChoice && bulkChoice !== '__free__' && bulkChoice !== '__unsubscribe__' && (
                                <Input
                                  type="number"
                                  placeholder="Tarif fixe Ar (optionnel)"
                                  value={bulkCustom}
                                  onChange={(e) => setSubCustomFee((p) => ({ ...p, [f.id]: e.target.value }))}
                                  className="h-7 text-xs w-36 bg-white"
                                />
                              )}
                              <Button
                                size="sm"
                                disabled={selectedIds.length === 0 || !bulkChoice || processingId === f.id}
                                onClick={() => runBusUpdate(selectedIds, bulkChoice, bulkCustom)}
                                className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                              >
                                <CheckCircle className="w-3.5 h-3.5 mr-1" /> Appliquer ({selectedIds.length})
                              </Button>
                            </div>
                            <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-64 overflow-y-auto">
                              {lines.map((l) => {
                                const rowKey = `${f.id}:${l.feeId}`
                                const rowChoice = subRouteChoice[rowKey] || ''
                                return (
                                  <div key={l.feeId} className="p-2 text-[11px] flex flex-wrap items-center justify-between gap-2">
                                    <label className="flex items-center gap-2 cursor-pointer min-w-[200px] flex-1">
                                      <input
                                        type="checkbox"
                                        checked={!!selectedMap[l.feeId]}
                                        onChange={(e) =>
                                          setSubSelected((p) => ({
                                            ...p,
                                            [f.id]: { ...(p[f.id] || {}), [l.feeId]: e.target.checked }
                                          }))
                                        }
                                      />
                                      <div>
                                        <span className="font-semibold text-gray-900">{l.studentName}</span>
                                        <span className="text-gray-500"> · {l.className || 'N/A'} · {l.schoolYear}</span>
                                        {l.studentId && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.preventDefault()
                                              navigate(`/students/${l.studentId}?tab=finance&from=assistant`)
                                            }}
                                            className="ml-2 text-[10px] text-blue-700 hover:underline inline-flex items-center gap-0.5"
                                          >
                                            <ExternalLink className="w-2.5 h-2.5" /> Fiche
                                          </button>
                                        )}
                                        <div className="text-[10px] text-gray-400">
                                          Axe actuel : <span className="text-rose-700 font-medium">{l.currentRoute || 'Aucun'}</span>
                                          {l.busPaymentsCount > 0 ? <span className="text-emerald-700 ml-2">({l.busPaymentsCount} paiement(s) bus)</span> : null}
                                        </div>
                                      </div>
                                    </label>
                                    <div className="flex items-center gap-1.5">
                                      <select
                                        value={rowChoice}
                                        onChange={(e) => setSubRouteChoice((p) => ({ ...p, [rowKey]: e.target.value }))}
                                        className="h-7 rounded border border-gray-300 bg-white px-1.5 text-[11px] max-w-[180px]"
                                      >
                                        <option value="">Ligne...</option>
                                        <option value="__variable__">Variable</option>
                                        <option value="__free__">Gratuit</option>
                                        <option value="__unsubscribe__">Désabonner</option>
                                        {routes.map((r) => (
                                          <option key={r.name} value={r.name}>
                                            {r.name} ({r.price.toLocaleString('fr-FR')})
                                          </option>
                                        ))}
                                      </select>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={!rowChoice || processingId === f.id}
                                        onClick={() => runBusUpdate([l.feeId], rowChoice, '')}
                                        className="text-[11px] h-7 px-2 text-blue-700 border-blue-300 hover:bg-blue-50"
                                      >
                                        OK
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={processingId === f.id}
                                        onClick={() => runBusUpdate([l.feeId], '__variable__', '')}
                                        className="text-[11px] h-7 px-2 text-amber-800 border-amber-300 hover:bg-amber-50"
                                        title="Marquer cet élève en tarif variable"
                                      >
                                        Variable
                                      </Button>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </>
                        ) : (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center gap-2 bg-white p-2 rounded border border-gray-200">
                              <button
                                type="button"
                                onClick={toggleAll}
                                className="text-[11px] font-medium text-indigo-700 hover:underline px-1"
                              >
                                {allSelected ? 'Tout désélectionner' : `Tout sélectionner (${lines.length})`}
                              </button>
                              <Input
                                type="number"
                                placeholder="Tarif journalier cantine (Ar)"
                                value={bulkRate}
                                onChange={(e) => setSubCanteenRate((p) => ({ ...p, [f.id]: e.target.value }))}
                                className="h-7 text-xs w-44 bg-white"
                              />
                              <Button
                                size="sm"
                                disabled={selectedIds.length === 0 || !(Number(bulkRate) > 0) || processingId === f.id}
                                onClick={() =>
                                  apply(
                                    f,
                                    'resolve_subscription_incoherence',
                                    { mode: 'set_canteen_rate', feeIds: selectedIds, canteenDailyRate: Number(bulkRate) },
                                    'Tarif cantine mis à jour.'
                                  )
                                }
                                className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                              >
                                Appliquer ({selectedIds.length})
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={selectedIds.length === 0 || processingId === f.id}
                                onClick={() =>
                                  apply(
                                    f,
                                    'resolve_subscription_incoherence',
                                    { mode: 'unsubscribe_canteen', feeIds: selectedIds },
                                    'Élèves désabonnés de la cantine.'
                                  )
                                }
                                className="text-xs h-7 text-rose-600 border-rose-300"
                              >
                                Désabonner ({selectedIds.length})
                              </Button>
                            </div>
                            <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-48 overflow-y-auto">
                              {lines.map((l) => (
                                <label key={l.feeId} className="p-2 text-[11px] flex items-center gap-2 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={!!selectedMap[l.feeId]}
                                    onChange={(e) =>
                                      setSubSelected((p) => ({
                                        ...p,
                                        [f.id]: { ...(p[f.id] || {}), [l.feeId]: e.target.checked }
                                      }))
                                    }
                                  />
                                  <span className="font-semibold text-gray-900">{l.studentName}</span>
                                  <span className="text-gray-500">· {l.className || 'N/A'} · {l.schoolYear}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })()}

                  {/* Fiches de frais dupliquées (classe G) : garder l'ancienne ou les deux */}
                  {f.action === 'resolve_duplicate_fee' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        disabled={processingId === f.id}
                        onClick={async () => {
                          const ok = await confirmDialog({
                            title: 'Archiver les fiches dupliquées',
                            message: 'Archiver les fiches dupliquées et conserver la plus ancienne ?',
                            confirmText: 'Archiver',
                            variant: 'danger'
                          })
                          if (!ok) return
                          apply(f, 'resolve_duplicate_fee', { ...f.params, decision: 'keep_old' }, 'Fiche(s) dupliquée(s) archivée(s).')
                        }}
                        className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                      >
                        <CheckCircle className="w-3.5 h-3.5 mr-1" /> Garder l'ancienne
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'resolve_duplicate_fee', { ...f.params, decision: 'keep_both' }, 'Fiches conservées.')}
                        className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Garder les deux
                      </Button>
                    </div>
                  )}

                  {/* Paiements sur mauvaise année scolaire / mois décalé */}
                  {f.action === 'realign_payment_school_year' && (() => {
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-44 overflow-y-auto">
                          {lines.map((l) => (
                            <div key={l.id} className="p-2 text-[11px] flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <span className="font-semibold text-gray-800">{l.paymentType}</span>
                                <span className="text-gray-500"> · {(l.amount || 0).toLocaleString('fr-FR')} Ar · encaissé le {l.paymentDate}</span>
                                {l.receiptNumber ? <span className="font-mono text-[10px] text-gray-400"> · {l.receiptNumber}</span> : null}
                              </div>
                              <div className="flex items-center gap-1.5 font-mono text-[10px]">
                                <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800">
                                  {l.currentYear}{l.currentMonth ? ` (${l.currentMonth})` : ''}
                                </span>
                                <span>→</span>
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                                  {l.proposedYear}{l.proposedMonth ? ` (${l.proposedMonth})` : ''}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: "Réaligner sur l'année scolaire active",
                                message: `Réaligner ${lines.length} paiement(s) de ${f.evidence?.studentName || ''} sur l'année ${f.params.targetSchoolYear} ? Les mois apparaîtront immédiatement cochés sur sa fiche.`,
                                confirmText: 'Réaligner'
                              })
                              if (!ok) return
                              apply(f, 'realign_payment_school_year', { ...f.params, decision: 'realign' }, "Paiement(s) réaligné(s) sur l'année scolaire active.")
                            }}
                            className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                          >
                            <CheckCircle className="w-3.5 h-3.5 mr-1" /> Réaligner sur {f.params.targetSchoolYear}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Conserver tel quel',
                                message: "Conserver ces paiements sur leur année d'enregistrement actuelle ? Ce signalement ne s'affichera plus."
                              })
                              if (!ok) return
                              apply(f, 'realign_payment_school_year', { ...f.params, decision: 'keep' }, 'Paiement(s) conservé(s) tel quel.')
                            }}
                            className="text-xs h-7 text-gray-600 border-gray-300 hover:bg-gray-50"
                          >
                            Conserver tel quel
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Doublon d'élève actif */}
                  {f.action === 'resolve_student_duplicate' && (() => {
                    const lines = (f.evidence?.lines || []) as Array<Record<string, any>>
                    const chosenKeepId = dupChoice[f.id] || (f.params.suggestedKeepId as string)
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white divide-y divide-gray-100 max-h-48 overflow-y-auto">
                          {lines.map((l) => (
                            <button
                              key={l.id}
                              onClick={() => setDupChoice((p) => ({ ...p, [f.id]: l.id }))}
                              className={`w-full text-left p-2 text-[11px] flex flex-wrap items-center justify-between gap-2 ${
                                chosenKeepId === l.id ? 'bg-blue-50 font-semibold' : 'hover:bg-gray-50'
                              }`}
                            >
                              <div>
                                <span className="font-mono text-gray-500 mr-1.5">{l.registrationNumber || l.id.slice(0, 8)}</span>
                                <span className="text-gray-900">{l.fullName}</span>
                                <span className="text-gray-500"> · {l.className || 'Sans classe'}{l.dob ? ` · Né(e) ${l.dob}` : ''}</span>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="text-emerald-700 font-mono">
                                  {l.paymentCount} pmt ({(l.paymentTotal || 0).toLocaleString('fr-FR')} Ar)
                                </span>
                                <span className="text-[10px] text-blue-700">
                                  {chosenKeepId === l.id ? '✓ fiche principale' : ''}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    navigate(`/students/${l.id}?tab=finance&from=assistant`)
                                  }}
                                  className="text-[10px] text-indigo-700 hover:underline inline-flex items-center gap-0.5"
                                >
                                  <ExternalLink className="w-2.5 h-2.5" /> Fiche
                                </button>
                              </div>
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Fusionner les fiches doublons',
                                message:
                                  'Fusionner toutes les fiches de ce groupe vers la fiche sélectionnée ?\n\n' +
                                  "Tous les paiements, notes et présences seront réunis sur la fiche conservée sans double comptage en caisse, et la fiche doublon sera désactivée (deleted = 1) et propagée au Cloud.",
                                confirmText: 'Fusionner',
                                variant: 'danger'
                              })
                              if (!ok) return
                              apply(
                                f,
                                'resolve_student_duplicate',
                                { ...f.params, decision: 'merge', keepId: chosenKeepId },
                                'Fiches fusionnées vers le dossier sélectionné.'
                              )
                            }}
                            className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                          >
                            <UserCheck className="w-3.5 h-3.5 mr-1" /> Fusionner vers la sélection
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: 'Laisser séparés',
                                message: "Confirmer qu'il s'agit bien de deux élèves distincts (homonymes ou jumeaux) ? Ce signalement ne s'affichera plus."
                              })
                              if (!ok) return
                              apply(
                                f,
                                'resolve_student_duplicate',
                                { ...f.params, decision: 'keep_both' },
                                'Fiches conservées séparément.'
                              )
                            }}
                            className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Laisser séparés
                          </Button>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Signaux d'audit réels */}
                  {f.action === 'resolve_audit_signal' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'resolve_audit_signal', { ...f.params, decision: 'confirm_ok' }, 'Signal confirmé normal.')}
                        className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Confirmer normal
                      </Button>
                    </div>
                  )}

                  {/* Conformité des reçus */}
                  {f.action === 'resolve_receipt_compliance' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'resolve_receipt_compliance', { ...f.params, decision: 'keep_ok' }, 'Reçu validé.')}
                        className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Conserver tel quel
                      </Button>
                      <Button
                        size="sm"
                        disabled={processingId === f.id}
                        onClick={async () => {
                          const printed = Number(f.evidence?.printCount || 0) > 0
                          const ok = await confirmDialog({
                            title: 'Normaliser le numéro de reçu',
                            message: printed
                              ? 'Ce reçu a déjà été imprimé. Lui attribuer un nouveau numéro conforme en conservant l&apos;ancien en référence d&apos;origine ?'
                              : 'Attribuer un numéro de reçu conforme REC-AAAA-C<poste>-XXXXX en conservant l&apos;ancien en référence d&apos;origine ?',
                            confirmText: 'Normaliser',
                            variant: printed ? 'danger' : 'default'
                          })
                          if (!ok) return
                          apply(f, 'resolve_receipt_compliance', { ...f.params, decision: 'renumber', confirmPrinted: true }, 'Reçu normalisé.')
                        }}
                        className="text-xs h-7 bg-blue-600 hover:bg-blue-700 text-white"
                      >
                        <ArrowUpToLine className="w-3.5 h-3.5 mr-1" /> Attribuer un n° conforme
                      </Button>
                    </div>
                  )}

                  {/* Montants anormaux (0 Ar en cash / négatifs) */}
                  {f.action === 'resolve_abnormal_amount' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {!!f.params.isZeroCash && (
                        <Button
                          size="sm"
                          disabled={processingId === f.id}
                          onClick={async () => {
                            const ok = await confirmDialog({
                              title: 'Convertir en Remise (0 Ar)',
                              message: "Marquer cet enregistrement à 0 Ar comme une remise / gratuité officielle (méthode 'discount') ? Ce paiement ne sera plus signalé comme anormal."
                            })
                            if (!ok) return
                            apply(f, 'resolve_abnormal_amount', { ...f.params, decision: 'to_discount' }, 'Converti en remise.')
                          }}
                          className="text-xs h-7 bg-emerald-600 hover:bg-emerald-700 text-white"
                        >
                          <CheckCircle className="w-3.5 h-3.5 mr-1" /> Passer en Remise
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={() => apply(f, 'resolve_abnormal_amount', { ...f.params, decision: 'keep_ok' }, 'Montant validé.')}
                        className="text-xs h-7 text-gray-700 border-gray-300"
                      >
                        Conserver tel quel
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processingId === f.id}
                        onClick={async () => {
                          const ok = await confirmDialog({
                            title: 'Archiver cette écriture',
                            message: "Archiver (soft-delete) ce paiement à montant anormal ? Action réversible et propagée.",
                            confirmText: 'Archiver',
                            variant: 'danger'
                          })
                          if (!ok) return
                          apply(f, 'resolve_abnormal_amount', { ...f.params, decision: 'archive' }, 'Écriture archivée.')
                        }}
                        className="text-xs h-7 text-rose-600 border-rose-300 hover:bg-rose-50"
                      >
                        <Trash2 className="w-3.5 h-3.5 mr-1" /> Archiver
                      </Button>
                    </div>
                  )}

                  {/* Vérification présence PASCOMA (2026-2027) */}
                  {f.action === 'resolve_pascoma_candidate' && (() => {
                    const ev = (f.evidence || {}) as Record<string, any>
                    return (
                      <div className="space-y-2 pt-1">
                        <div className="border border-gray-200 rounded bg-white p-2.5 text-[11px] space-y-1">
                          <div className="flex flex-wrap gap-x-4 gap-y-1">
                            <span><b className="text-gray-700">Matricule :</b> <span className="font-mono">{ev.registrationNumber || '—'}</span></span>
                            <span><b className="text-gray-700">Classe :</b> {ev.className || '?'}</span>
                            {ev.dob ? <span><b className="text-gray-700">Né(e) :</b> {ev.dob}</span> : null}
                            <span className={ev.hasRecentPay ? 'text-emerald-700 font-semibold' : 'text-amber-800 font-medium'}>
                              {ev.paymentCount || 0} paiement(s) · {Number(ev.paymentTotal || 0).toLocaleString('fr-FR')} Ar
                              {ev.lastPaymentDate ? ` (dernier : ${ev.lastPaymentDate})` : ' (aucun)'}
                            </span>
                          </div>
                          {ev.closestPascomaName && (
                            <div className="text-indigo-800">
                              <b>Correspondance proche sur PASCOMA (#{ev.closestPascomaNum}) :</b> « {ev.closestPascomaName} » ({ev.closestPascomaClass}{ev.closestPascomaDob ? ` · ${ev.closestPascomaDob}` : ''})
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={processingId === f.id}
                            onClick={() => apply(f, 'resolve_pascoma_candidate', { ...f.params, decision: 'confirm_present' }, 'Élève confirmé présent.')}
                            className="text-xs h-7 text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Confirmer présent à l&apos;école
                          </Button>
                          <Button
                            size="sm"
                            disabled={processingId === f.id}
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: "Marquer l'élève comme Quitté",
                                message: `Marquer ${ev.studentName} comme Quitté(e) au ${ev.suggestedDepartureDate} ?\n\nL'élève sera retiré de la liste active et des alertes d'impayés sur TOUS les PC tout en gardant son historique de reçus.`,
                                confirmText: 'Marquer Quitté'
                              })
                              if (!ok) return
                              apply(f, 'resolve_pascoma_candidate', { ...f.params, decision: 'mark_departed', departureDate: ev.suggestedDepartureDate }, 'Élève marqué Quitté et synchronisé.')
                            }}
                            className="text-xs h-7 bg-amber-600 hover:bg-amber-700 text-white"
                          >
                              <UserCheck className="w-3.5 h-3.5 mr-1" /> Marquer Quitté ({ev.suggestedDepartureDate})
                            </Button>
                          </div>
                        </div>
                      )
                    })()}

                    {/* Informations différentes PC vs Serveur commun (langage simple non-technique) */}
                    {f.action === 'resolve_field_divergence' && (() => {
                      const ev = (f.evidence || {}) as Record<string, any>
                      const diffs: Array<{
                        field: string
                        fieldLabel: string
                        localVal: unknown
                        cloudVal: unknown
                        localValFr?: string
                        cloudValFr?: string
                      }> = ev.diffs || []
                      const fmtDate = (iso: unknown) => {
                        const s = String(iso || '').slice(0, 10)
                        if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return ''
                        const [y, m, d] = s.split('-')
                        return `${d}/${m}/${y}`
                      }
                      const recChoice = String(ev.recommendedChoice || '')
                      return (
                        <div className="space-y-2 pt-1">
                          <div className="overflow-x-auto border border-gray-200 rounded bg-white">
                            <table className="w-full text-[11px] text-left">
                              <thead className="bg-gray-50 border-b text-gray-600">
                                <tr>
                                  <th className="px-2 py-1">Information</th>
                                  <th className="px-2 py-1 text-indigo-800">Sur ce PC</th>
                                  <th className="px-2 py-1 text-emerald-800">Sur le serveur commun (autres PC)</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y">
                                {diffs.map((d) => (
                                  <tr key={d.field}>
                                    <td className="px-2 py-1 font-medium text-gray-800">{d.fieldLabel || d.field}</td>
                                    <td className="px-2 py-1 font-medium text-indigo-900 bg-indigo-50/40">
                                      {d.localValFr || (d.localVal === null || d.localVal === undefined || d.localVal === '' ? '(vide)' : String(d.localVal))}
                                    </td>
                                    <td className="px-2 py-1 font-medium text-emerald-900 bg-emerald-50/40">
                                      {d.cloudValFr || (d.cloudVal === null || d.cloudVal === undefined || d.cloudVal === '' ? '(vide)' : String(d.cloudVal))}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {(ev.localUpdatedAt || ev.cloudUpdatedAt) && (
                            <div className="text-[10px] text-gray-500 flex flex-wrap gap-3">
                              {ev.localUpdatedAt ? <span>Dernière modif sur ce PC : {fmtDate(ev.localUpdatedAt)}</span> : null}
                              {ev.cloudUpdatedAt ? <span>Dernière modif sur le serveur : {fmtDate(ev.cloudUpdatedAt)}</span> : null}
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              size="sm"
                              variant={recChoice === 'keep_local' ? 'default' : 'outline'}
                              disabled={processingId === f.id}
                              onClick={() =>
                                apply(
                                  f,
                                  'resolve_field_divergence',
                                  { ...f.params, decision: 'keep_local' },
                                  'Information de ce PC conservée et partagée aux autres postes.'
                                )
                              }
                              className={`text-xs h-7 ${
                                recChoice === 'keep_local'
                                  ? 'bg-indigo-600 hover:bg-indigo-700 text-white'
                                  : 'text-indigo-700 border-indigo-300 hover:bg-indigo-50'
                              }`}
                            >
                              Garder la version de ce PC{recChoice === 'keep_local' ? ' (Conseillé)' : ''}
                            </Button>
                            <Button
                              size="sm"
                              variant={recChoice === 'apply_cloud' ? 'default' : 'outline'}
                              disabled={processingId === f.id}
                              onClick={() =>
                                apply(
                                  f,
                                  'resolve_field_divergence',
                                  { ...f.params, decision: 'apply_cloud' },
                                  'Information du serveur commun appliquée sur ce PC.'
                                )
                              }
                              className={`text-xs h-7 ${
                                recChoice === 'apply_cloud'
                                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                  : 'text-emerald-700 border-emerald-300 hover:bg-emerald-50'
                              }`}
                            >
                              Prendre la version du serveur commun{recChoice === 'apply_cloud' ? ' (Conseillé)' : ''}
                            </Button>
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                  )}
                  </React.Fragment>
              )
            })}
          </div>
        </div>
      )}

      {/* --- File de synchronisation bloquée (écritures orphelines / quarantaine) --- */}
      <div className="mt-6 pt-5 border-t border-gray-200">
        <SyncQueuePanel />
      </div>
    </div>
  )
}