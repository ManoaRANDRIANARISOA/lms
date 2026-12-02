import React, { useState, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import {
  Search,
  RefreshCw,
  Download,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertTriangle,
  Users,
  Wallet,
  Laptop
} from 'lucide-react'
import { toast } from 'sonner'

interface ForensicPanelProps {
  visible: boolean
}

const fmtAr = (n: number | null | undefined) => `${Number(n || 0).toLocaleString('fr-FR')} Ar`

export const ForensicAuditPanel: React.FC<ForensicPanelProps> = ({ visible }) => {
  const [audits, setAudits] = useState<any[]>([])
  const [selectedKey, setSelectedKey] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [expandedBucket, setExpandedBucket] = useState<string | null>(null)
  const [showPascomaDetail, setShowPascomaDetail] = useState(false)

  const loadAudits = async () => {
    if (!window.api?.telemetry?.fetchForensicAudits) return
    setLoading(true)
    try {
      const res = await window.api.telemetry.fetchForensicAudits()
      if (res.success && Array.isArray(res.audits)) {
        setAudits(res.audits)
        if (!selectedKey && res.audits.length > 0) {
          setSelectedKey(res.audits[0].hostname || res.audits[0].station)
        }
      } else if (res.error) {
        toast.error(`Chargement audits forensiques : ${res.error}`)
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (visible) loadAudits()
  }, [visible])

  const handleRunAndBroadcast = async () => {
    setRunning(true)
    try {
      toast.info('Analyse forensique complète de ce poste + ordre envoyé aux autres PC...')
      if (window.api?.telemetry?.broadcastRemoteCommand) {
        await window.api.telemetry.broadcastRemoteCommand('forensic_audit_all')
      }
      if (window.api?.telemetry?.runForensicAudit) {
        const res = await window.api.telemetry.runForensicAudit()
        if (res.success && res.report) {
          if (res.uploaded) {
            toast.success(
              `Rapport Poste ${res.report.station} publié sur Supabase (${res.report.totalDiscrepanciesCount} écart(s)). Les autres PC publieront au prochain battement.`
            )
          } else {
            toast.warning(`Audit calculé localement, envoi Cloud incomplet : ${res.uploadError || 'hors-ligne'}`)
          }
          setSelectedKey(res.report.hostname || res.report.station)
          await loadAudits()
        } else {
          toast.error(res.error || 'Échec audit forensique')
        }
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const handleExport = async (format: 'html' | 'json') => {
    if (!window.api?.telemetry?.exportForensicAudit || audits.length === 0) return
    const res = await window.api.telemetry.exportForensicAudit({ format, audits })
    if (res.success && res.filePath) {
      toast.success(`Rapport exporté : ${res.filePath}`)
    } else if (!res.canceled && res.error) {
      toast.error(`Erreur export : ${res.error}`)
    }
  }

  if (!visible) return null

  const current =
    audits.find((a) => (a.hostname || a.station) === selectedKey) || audits[0] || null

  return (
    <div className="bg-slate-50/90 border border-indigo-200 rounded-xl p-4 space-y-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Search className="w-4 h-4 text-indigo-600" />
            Recueil Forensique Multi-Postes (Lecture Seule : PC ↔ Supabase ↔ PASCOMA)
          </h4>
          <p className="text-[11px] text-slate-600">
            Scanne chaque enregistrement et chaque champ sans se fier à <code>sync_queue</code> ni à{' '}
            <code>sync_status = synced</code>. Les rapports de chaque PC sont centralisés sur Supabase.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={handleRunAndBroadcast}
            disabled={running}
            className="h-7 text-xs gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white"
          >
            <Search className={`w-3.5 h-3.5 ${running ? 'animate-spin' : ''}`} />
            {running ? 'Audit en cours...' : 'Auditer ce PC + ordonner tous les PC'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={loadAudits}
            disabled={loading}
            className="h-7 text-xs gap-1.5 bg-white"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Actualiser Cloud
          </Button>
          {audits.length > 0 && (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => handleExport('html')}
                className="h-7 text-xs gap-1 bg-white"
                title="Optionnel : sauvegarder un rapport HTML lisible hors-ligne"
              >
                <Download className="w-3.5 h-3.5" /> HTML
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => handleExport('json')}
                className="h-7 text-xs gap-1 bg-white"
                title="Optionnel : sauvegarder les données brutes JSON"
              >
                <Download className="w-3.5 h-3.5" /> JSON
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Station tabs */}
      {audits.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-6 text-center text-xs text-slate-500">
          {loading
            ? 'Chargement des rapports forensiques depuis Supabase...'
            : 'Aucun rapport forensique enregistré sur Supabase pour le moment. Cliquez sur « Auditer ce PC + ordonner tous les PC ».'}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {audits.map((a) => {
              const key = a.hostname || a.station
              const active = (current?.hostname || current?.station) === key
              const count = Number(a.totalDiscrepanciesCount || 0)
              return (
                <button
                  key={key}
                  onClick={() => {
                    setSelectedKey(key)
                    setExpandedBucket(null)
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all flex items-center gap-2 ${
                    active
                      ? 'bg-indigo-600 text-white border-indigo-700 shadow-xs'
                      : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  <Laptop className="w-3.5 h-3.5" />
                  <span>Poste {a.station}</span>
                  <span className={`text-[10px] opacity-80`}>v{a.appVersion}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                      !a.cloudAvailable
                        ? 'bg-rose-100 text-rose-800'
                        : count === 0
                          ? active
                            ? 'bg-emerald-400/30 text-white'
                            : 'bg-emerald-100 text-emerald-800'
                          : active
                            ? 'bg-rose-400/30 text-white'
                            : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {!a.cloudAvailable ? 'Cloud hors-ligne' : count === 0 ? '0 écart' : `${count} écart(s)`}
                  </span>
                </button>
              )
            })}
          </div>

          {current && !current.cloudAvailable && (
            <div className="bg-rose-50 border border-rose-300 text-rose-900 rounded-lg p-3 text-xs flex items-center justify-between gap-2">
              <span>
                <b>Attention :</b> ce rapport a été généré alors que le serveur Cloud était injoignable ({current.cloudError || 'coupure réseau'}). Relancez l&apos;audit lorsque ce poste est connecté.
              </span>
            </div>
          )}

          {current && (
            <div className="space-y-4">
              {/* Top summary cards */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1">
                  <div className="font-bold text-slate-800 flex items-center gap-1.5">
                    <Wallet className="w-3.5 h-3.5 text-indigo-600" />
                    Totaux Financiers (PC vs Cloud)
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Paiements PC / Cloud :</span>
                    <span className="font-mono font-semibold">
                      {current.financialSummary?.localPaymentsActiveCount} / {current.financialSummary?.cloudPaymentsActiveCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Encaissements PC :</span>
                    <span className="font-mono font-semibold">{fmtAr(current.financialSummary?.localPaymentsTotal)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Encaissements Cloud :</span>
                    <span className="font-mono font-semibold">{fmtAr(current.financialSummary?.cloudPaymentsTotal)}</span>
                  </div>
                  <div className="flex justify-between border-t pt-1">
                    <span className="text-slate-600 font-medium">Delta Paiements :</span>
                    <span
                      className={`font-mono font-bold ${
                        current.financialSummary?.paymentsDeltaAmount === 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {fmtAr(current.financialSummary?.paymentsDeltaAmount)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-600 font-medium">Delta Caisse nette :</span>
                    <span
                      className={`font-mono font-bold ${
                        current.financialSummary?.cashNetDeltaAmount === 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {fmtAr(current.financialSummary?.cashNetDeltaAmount)}
                    </span>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1">
                  <div className="font-bold text-slate-800 flex items-center gap-1.5">
                    {current.totalDiscrepanciesCount === 0 ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                    )}
                    État Poste {current.station} & File Locale
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Machine : <b className="text-slate-700">{current.hostname}</b> · Audité le{' '}
                    {new Date(current.auditedAt).toLocaleString('fr-FR')}
                  </div>
                  <div className="text-[11px] pt-1">
                    File <code>sync_queue</code> :{' '}
                    <span className="font-mono">
                      attente={current.queueCounts?.pending || 0}, erreur={current.queueCounts?.error || 0}, échec=
                      {current.queueCounts?.failed || 0}, quarantaine={current.queueCounts?.quarantined || 0}
                    </span>
                  </div>
                  {(current.settingsDiffs || []).map((sd: any) => (
                    <div key={sd.key} className="flex justify-between text-[11px]">
                      <span className="font-mono text-slate-600">{sd.key}</span>
                      <span className={sd.differs ? 'text-amber-700 font-semibold' : 'text-emerald-700'}>
                        {sd.summary}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1">
                  <div className="font-bold text-slate-800 flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-indigo-600" />
                    Croisement Physique PASCOMA (≤ {current.pascomaSummary?.cutoffDate})
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Liste officielle PASCOMA :</span>
                    <span className="font-semibold">{current.pascomaSummary?.totalPascomaEntries || 0} élèves</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Actifs PC ≤ {current.pascomaSummary?.cutoffDate} :</span>
                    <span className="font-semibold">
                      {current.pascomaSummary?.matchedBeforeCutoff || 0} matchés /{' '}
                      <b className="text-amber-700">{current.pascomaSummary?.unmatchedBeforeCutoffCount || 0} à vérifier</b>
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Nouveaux inscrits &gt; {current.pascomaSummary?.cutoffDate} :</span>
                    <span className="font-semibold text-indigo-700">
                      {current.pascomaSummary?.newEnrolledAfterCutoffCount || 0} élève(s)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">PASCOMA absents actifs sur ce PC :</span>
                    <span className="font-semibold">{current.pascomaSummary?.pascomaAbsentLocallyCount || 0}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setShowPascomaDetail((v) => !v)}
                    className="w-full h-6 text-[11px] mt-1"
                  >
                    {showPascomaDetail ? 'Masquer détails PASCOMA' : 'Voir détails PASCOMA'}
                  </Button>
                </div>
              </div>

              {/* Per-table parity matrix */}
              <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-100 border-b text-[11px] text-slate-700">
                    <tr>
                      <th className="py-2 px-3">Table</th>
                      <th className="py-2 px-2 text-center">Actifs PC</th>
                      <th className="py-2 px-2 text-center">Actifs Cloud</th>
                      <th className="py-2 px-2 text-center">Captifs PC</th>
                      <th className="py-2 px-2 text-center">Manquants PC</th>
                      <th className="py-2 px-2 text-center">Suppr. Cloud</th>
                      <th className="py-2 px-2 text-center">Suppr. Local</th>
                      <th className="py-2 px-2 text-center">Champs divergents</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {Object.values(current.tables || {}).map((t: any) => {
                      const renderBucketBtn = (bucketKey: string, count: number, tone: string) => {
                        if (!count) return <span className="text-emerald-600">0</span>
                        const id = `${t.table}:${bucketKey}`
                        const isOpen = expandedBucket === id
                        return (
                          <button
                            onClick={() => setExpandedBucket(isOpen ? null : id)}
                            className={`px-2 py-0.5 rounded font-bold text-[11px] inline-flex items-center gap-1 ${tone}`}
                          >
                            {count}
                            {isOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                          </button>
                        )
                      }
                      const bucketItems: any[] = expandedBucket?.startsWith(`${t.table}:`)
                        ? t[expandedBucket.split(':')[1]] || []
                        : []

                      return (
                        <React.Fragment key={t.table}>
                          <tr className="hover:bg-slate-50">
                            <td className="py-2 px-3 font-medium text-slate-900">
                              {t.label} <span className="text-[10px] font-mono text-slate-400">({t.table})</span>
                            </td>
                            <td className="py-2 px-2 text-center font-mono">{t.localActive}</td>
                            <td className="py-2 px-2 text-center font-mono">{t.cloudActive}</td>
                            <td className="py-2 px-2 text-center">
                              {renderBucketBtn('captives', t.captiveCount, 'bg-amber-100 text-amber-800')}
                            </td>
                            <td className="py-2 px-2 text-center">
                              {renderBucketBtn('missing', t.missingCount, 'bg-blue-100 text-blue-800')}
                            </td>
                            <td className="py-2 px-2 text-center">
                              {renderBucketBtn('cloudDeletedLocalActive', t.cloudDeletedLocalActiveCount, 'bg-purple-100 text-purple-800')}
                            </td>
                            <td className="py-2 px-2 text-center">
                              {renderBucketBtn('localDeletedCloudActive', t.localDeletedCloudActiveCount, 'bg-orange-100 text-orange-800')}
                            </td>
                            <td className="py-2 px-2 text-center">
                              {renderBucketBtn('fieldDivergences', t.fieldDivergenceCount, 'bg-rose-100 text-rose-800')}
                            </td>
                          </tr>
                          {expandedBucket?.startsWith(`${t.table}:`) && bucketItems.length > 0 && (
                            <tr className="bg-slate-50">
                              <td colSpan={8} className="p-3">
                                <div className="max-h-64 overflow-y-auto space-y-1.5 text-[11px]">
                                  {bucketItems.map((it: any) => (
                                    <div key={it.id} className="bg-white border border-slate-200 rounded p-2">
                                      <div className="flex flex-wrap justify-between gap-2">
                                        <span className="font-semibold text-slate-800">{it.label}</span>
                                        <span className="font-mono text-[10px] text-slate-400">
                                          {it.id.slice(0, 12)}… · sync_status={it.sync_status || '?'}
                                        </span>
                                      </div>
                                      {Array.isArray(it.diffs) && it.diffs.length > 0 && (
                                        <div className="mt-1 space-y-0.5 text-slate-700">
                                          {it.diffs.map((df: any) => (
                                            <div key={df.field}>
                                              <b>{df.field}</b> : PC = <code>{String(df.localVal ?? '—')}</code> vs Cloud ={' '}
                                              <code>{String(df.cloudVal ?? '—')}</code>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Optional PASCOMA breakdown */}
              {showPascomaDetail && current.pascomaSummary && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-[11px]">
                  <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5 max-h-64 overflow-y-auto">
                    <div className="font-bold text-slate-800">
                      Actifs locaux ≤ {current.pascomaSummary.cutoffDate} non matchés PASCOMA (
                      {current.pascomaSummary.unmatchedBeforeCutoffCount})
                    </div>
                    {(current.pascomaSummary.unmatchedLocal || []).map((u: any) => (
                      <div key={u.studentId} className="border-b border-slate-100 pb-1">
                        <b>{u.name}</b> ({u.className || '?'}) · {u.paymentCount} pmt ({fmtAr(u.paymentTotal)}, dernier{' '}
                        {u.lastPaymentDate || '—'})
                        {u.confirmedPresent ? ' · [Confirmé présent]' : ''}
                        {u.closestPascoma
                          ? ` · Proche: #${u.closestPascoma.num} ${u.closestPascoma.name} (${u.closestPascoma.className})`
                          : ''}
                      </div>
                    ))}
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5 max-h-64 overflow-y-auto">
                    <div className="font-bold text-slate-800">
                      Nouveaux inscrits &gt; {current.pascomaSummary.cutoffDate} ({current.pascomaSummary.newEnrolledAfterCutoffCount})
                    </div>
                    {(current.pascomaSummary.newEnrolledAfterCutoff || []).map((n: any) => (
                      <div key={n.studentId} className="border-b border-slate-100 pb-1">
                        <b>{n.name}</b> ({n.className || '?'}) · créé le {n.createdAt} · {fmtAr(n.paymentTotal)}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
