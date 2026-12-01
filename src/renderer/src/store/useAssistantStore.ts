import { create } from 'zustand'

export interface AssistantFinding {
  id: string
  category: string
  classification: 'auto' | 'decision'
  severity: 'high' | 'medium' | 'low'
  title: string
  detail: string
  recommendation: string
  action: string
  params: Record<string, any>
  affectedCount: number
  amountImpact?: number
  evidence?: Record<string, any>
}

export interface AssistantScanResult {
  success: boolean
  stationCode?: string
  schoolYear?: string
  scannedAt?: string
  cloudAvailable?: boolean
  autoCount?: number
  decisionCount?: number
  findings?: AssistantFinding[]
  error?: string
}

interface AssistantState {
  // Persisté hors du composant : changer de page ne réinitialise plus le scan,
  // le contournement Ticket Z (activé par défaut Direction), les sections repliées ni le scroll.
  result: AssistantScanResult | null
  bypassZ: boolean
  collapsed: Record<string, boolean>
  filter: string
  scrollTop: number
  setResult: (result: AssistantScanResult | null) => void
  setBypassZ: (bypassZ: boolean) => void
  setCollapsed: (collapsed: Record<string, boolean>) => void
  toggleCollapsed: (category: string) => void
  setFilter: (filter: string) => void
  setScrollTop: (scrollTop: number) => void
}

export const useAssistantStore = create<AssistantState>((set) => ({
  result: null,
  bypassZ: true,
  collapsed: {},
  filter: '',
  scrollTop: 0,
  setResult: (result) => set({ result }),
  setBypassZ: (bypassZ) => set({ bypassZ }),
  setCollapsed: (collapsed) => set({ collapsed }),
  toggleCollapsed: (category) =>
    set((s) => ({ collapsed: { ...s.collapsed, [category]: !s.collapsed[category] } })),
  setFilter: (filter) => set({ filter }),
  setScrollTop: (scrollTop) => set({ scrollTop })
}))