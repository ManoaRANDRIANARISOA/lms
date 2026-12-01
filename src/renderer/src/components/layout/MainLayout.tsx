/**
 * MainLayout.tsx — Authenticated Application Layout
 *
 * Wraps all authenticated routes with the sidebar and session ping.
 *
 * @module components/layout/MainLayout
 */

import React, { useEffect, useRef, useState } from 'react'
import { Routes, Route, useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuthStore } from '@/store/useAuthStore'
import Sidebar from '@/components/layout/Sidebar'
import ProtectedRoute from '@/components/shared/ProtectedRoute'
import { useAppStore } from '@/store/useAppStore'
import { useAssistantStore } from '@/store/useAssistantStore'
// Pages
import StudentList from '@/pages/students/StudentList'
import StudentDetail from '@/pages/students/StudentDetail'
import StudentForm from '@/pages/students/StudentForm'
import CertificatePage from '@/pages/students/CertificatePage'
import { useStudentStore } from '@/store/useStudentStore'
import Settings from '@/pages/Settings'
import AttendancePage from '@/pages/AttendancePage'
import EventsPage from '@/pages/EventsPage'
import FinanceJournal from '@/pages/finance/FinanceJournal'
import PaymentAlerts from '@/pages/finance/PaymentAlerts'
import FinanceConfig from '@/pages/finance/FinanceConfig'
import PaymentTraceability from '@/pages/finance/PaymentTraceability'
import ReportsPage from '@/pages/reports/ReportsPage'
import DashboardPage from '@/pages/DashboardPage'
import PersonnelList from '@/pages/personnel/PersonnelList'
import PersonnelForm from '@/pages/personnel/PersonnelForm'
import PersonnelDetail from '@/pages/personnel/PersonnelDetail'
import PersonnelPayroll from '@/pages/personnel/PersonnelPayroll'
import GradeEntry from '@/pages/grades/GradeEntry'
import GradeBook from '@/pages/grades/GradeBook'
import SubjectManager from '@/pages/grades/SubjectManager'
import ReportCardView from '@/pages/grades/ReportCardView'
import UserManagementPage from '@/pages/auth/UserManagementPage'
import AuditLogPage from '@/pages/auth/AuditLogPage'
import AssistantPage from '@/pages/AssistantPage'

function StudentDetailRoute(): React.JSX.Element | null {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [isEditing, setIsEditing] = useState(false)
  const { currentStudent, currentFees, getStudent } = useStudentStore()

  useEffect(() => {
    if (id) {
      getStudent(id)
    }
  }, [id, getStudent])

  if (!id) return null

  if (isEditing) {
    return (
      <div className="p-6 w-full h-full">
        <StudentForm
          initialData={currentStudent}
          initialFees={currentFees}
          onSuccess={() => {
            setIsEditing(false)
            if (id) getStudent(id)
          }}
          onCancel={() => setIsEditing(false)}
        />
      </div>
    )
  }

  return (
    <StudentDetail
      studentId={id}
      onBack={() => {
        const from = searchParams.get('from')
        if (from === 'assistant') navigate('/assistant')
        else if (from === 'tracabilite') navigate('/finance/tracabilite')
        else navigate('/students')
      }}
      onEdit={() => setIsEditing(true)}
    />
  )
}

export default function MainLayout(): React.JSX.Element {
  const token = useAuthStore((s) => s.token)
  const user = useAuthStore((s) => s.user)
  const fetchSettings = useAppStore((s) => s.fetchSettings)
  const globalYear = useAppStore((s) => s.currentYear)
  const activityPingInterval = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    fetchSettings()
  }, [])

  // Scan silencieux des incohérences pour notifier l'Administration / Direction
  useEffect(() => {
    if (!user || (user.role !== 'admin' && user.role !== 'direction')) return
    const runBgScan = async () => {
      try {
        if (window.api?.sync?.scanInconsistencies) {
          const res = await window.api.sync.scanInconsistencies()
          if (res?.success) {
            useAssistantStore.getState().setResult(res)
          }
        }
      } catch {
        // Ignorer silencieusement en arrière-plan
      }
    }
    const timer = setTimeout(runBgScan, 2500)
    window.addEventListener('app:sync-completed', runBgScan)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('app:sync-completed', runBgScan)
    }
  }, [user?.id, user?.role])

  // Ping d'activité toutes les 5 min pour maintenir la session
  useEffect(() => {
    if (token) {
      activityPingInterval.current = setInterval(
        async () => {
          try {
            await window.api.auth.activity(token)
          } catch {
            // Ignorer les erreurs de ping
          }
        },
        5 * 60 * 1000
      )
    }

    return () => {
      if (activityPingInterval.current) {
        clearInterval(activityPingInterval.current)
      }
    }
  }, [token])

  if (!globalYear) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background text-foreground">
        Chargement de la configuration...
      </div>
    )
  }

  return (
    <div className="flex h-screen bg-background text-foreground font-sans">
      <Sidebar />
      <main id="main-scroll-container" className="flex-1 overflow-auto bg-background p-6">
        <div className="w-full h-full">
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/students" element={<StudentList />} />
            <Route path="/students/:id" element={<StudentDetailRoute />} />
            <Route path="/certificate/:studentId" element={<CertificatePage />} />
            <Route path="/attendance" element={<AttendancePage />} />
            <Route path="/events" element={<EventsPage />} />
            <Route
              path="/finance"
              element={
                <ProtectedRoute resource="cash_journal">
                  <FinanceJournal />
                </ProtectedRoute>
              }
            />
            <Route
              path="/finance/alertes"
              element={
                <ProtectedRoute resource="payments">
                  <PaymentAlerts />
                </ProtectedRoute>
              }
            />
            <Route
              path="/finance/config"
              element={
                <ProtectedRoute resource="payments" allowedRoles={['admin', 'direction']}>
                  <FinanceConfig />
                </ProtectedRoute>
              }
            />
            <Route
              path="/finance/tracabilite"
              element={
                <ProtectedRoute resource="payments" allowedRoles={['admin', 'direction']}>
                  <PaymentTraceability />
                </ProtectedRoute>
              }
            />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/personnel" element={<PersonnelList />} />
            <Route path="/personnel/payroll" element={<PersonnelPayroll />} />
            <Route path="/personnel/new" element={<PersonnelForm />} />
            <Route path="/personnel/:id" element={<PersonnelDetail />} />
            <Route path="/personnel/:id/edit" element={<PersonnelForm />} />

            <Route path="/grades/entry" element={<GradeEntry />} />
            <Route path="/grades/book" element={<GradeBook />} />
            <Route path="/grades/subjects" element={<SubjectManager />} />
            <Route path="/grades/report/:studentId" element={<ReportCardView />} />
            <Route
              path="/settings"
              element={
                <ProtectedRoute resource="settings">
                  <Settings />
                </ProtectedRoute>
              }
            />
            <Route
              path="/users"
              element={
                <ProtectedRoute resource="users">
                  <UserManagementPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/audit"
              element={
                <ProtectedRoute resource="audit">
                  <AuditLogPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/assistant"
              element={
                <ProtectedRoute resource="payments" allowedRoles={['admin', 'direction']}>
                  <AssistantPage />
                </ProtectedRoute>
              }
            />
          </Routes>
        </div>
      </main>
    </div>
  )
}
