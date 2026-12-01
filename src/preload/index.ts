/**
 * preload/index.ts — Preload Bridge (Secure IPC API)
 *
 * Exposes a type-safe API from the main process to the renderer
 * via Electron's contextBridge. All IPC channels are defined here.
 *
 * Security: Only the channels explicitly listed here are accessible
 * from the renderer process. No direct access to Node.js or Electron APIs.
 *
 * @module Preload
 */

import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// --------------------------------------------
// Custom API for Renderer
// --------------------------------------------
const api = {
  // --------------------------------------------
  // Student Management
  // --------------------------------------------
  student: {
    create: (data: Record<string, unknown>) => ipcRenderer.invoke('student:create', data),
    list: (filters?: Record<string, unknown>) => ipcRenderer.invoke('student:list', filters),
    get: (id: string, schoolYear?: string) => ipcRenderer.invoke('student:get', id, schoolYear),
    update: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('student:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('student:delete', id),
    reEnroll: (
      id: string,
      newClass: string,
      targetYear: string,
      initialPaymentDroit?: number,
      initialPaymentFram?: number,
      isNewStudent?: boolean
    ) =>
      ipcRenderer.invoke(
        'student:reEnroll',
        id,
        newClass,
        targetYear,
        initialPaymentDroit,
        initialPaymentFram,
        isNewStudent
      ),
    getServiceStats: () => ipcRenderer.invoke('student:serviceStats'),
    repair: (targetYear: string) => ipcRenderer.invoke('student:repair', targetYear),
    rectifyEnrollmentType: (
      studentId: string,
      schoolYear: string,
      newType: 'enrollment' | 'reenrollment'
    ) => ipcRenderer.invoke('student:rectifyEnrollmentType', studentId, schoolYear, newType),
    getPendingEnrollmentRectifications: (schoolYear: string) =>
      ipcRenderer.invoke('student:getPendingEnrollmentRectifications', schoolYear),
    batchRectifyEnrollmentType: (
      studentIds: string[],
      schoolYear: string,
      newType: 'enrollment' | 'reenrollment'
    ) =>
      ipcRenderer.invoke(
        'student:batchRectifyEnrollmentType',
        studentIds,
        schoolYear,
        newType
      ),
    syncFeesWithPricing: (schoolYear: string) =>
      ipcRenderer.invoke('student:syncFeesWithPricing', schoolYear),

    repairSync: () => ipcRenderer.invoke('student:repairSync'),
    resetDatabase: (includeRemote: boolean) => ipcRenderer.invoke('db:reset', includeRemote)
  },

  // --------------------------------------------
  // Payment Management
  // --------------------------------------------
  payment: {
    create: (data: Record<string, unknown>) => ipcRenderer.invoke('payment:create', data),
    getByStudent: (studentId: string, schoolYear?: string) =>
      ipcRenderer.invoke('payment:getByStudent', studentId, schoolYear),
    getAll: (filters?: Record<string, unknown>) => ipcRenderer.invoke('payment:getAll', filters),
    getTuitionStatus: (studentId: string, schoolYear: string) =>
      ipcRenderer.invoke('payment:getTuitionStatus', studentId, schoolYear),
    getUnpaidAlerts: (schoolYear: string) =>
      ipcRenderer.invoke('payment:getUnpaidAlerts', schoolYear),
    getExpectedRevenue: (schoolYear: string) =>
      ipcRenderer.invoke('payment:getExpectedRevenue', schoolYear),
    checkFramFratrie: (studentId: string, schoolYear: string) =>
      ipcRenderer.invoke('payment:checkFramFratrie', studentId, schoolYear),
    getTraceability: (filters?: Record<string, unknown>) =>
      ipcRenderer.invoke('payment:getTraceability', filters),
    getAuditTrail: (paymentId: string) => ipcRenderer.invoke('payment:getAuditTrail', paymentId)
  },

  // --------------------------------------------
  // Attendance (Bus & Canteen)
  // --------------------------------------------
  attendance: {
    recordBus: (date: string, records: Array<Record<string, unknown>>) =>
      ipcRenderer.invoke('attendance:recordBus', date, records),
    recordCanteen: (date: string, records: Array<Record<string, unknown>>) =>
      ipcRenderer.invoke('attendance:recordCanteen', date, records),
    getBusSubscribers: (date: string) => ipcRenderer.invoke('attendance:getBusSubscribers', date),
    getCanteenSubscribers: (date: string) =>
      ipcRenderer.invoke('attendance:getCanteenSubscribers', date),
    getBusAttendance: (date: string) => ipcRenderer.invoke('attendance:getBusAttendance', date),
    getCanteenAttendance: (date: string) =>
      ipcRenderer.invoke('attendance:getCanteenAttendance', date)
  },

  // --------------------------------------------
  // Events
  // --------------------------------------------
  event: {
    create: (data: Record<string, unknown>) => ipcRenderer.invoke('event:create', data),
    list: (schoolYear?: string) => ipcRenderer.invoke('event:list', schoolYear),
    getById: (id: string) => ipcRenderer.invoke('event:getById', id),
    update: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('event:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('event:delete', id),
    addParticipants: (eventId: string, studentIds: string[], amountDue?: number) =>
      ipcRenderer.invoke('event:addParticipants', eventId, studentIds, amountDue),
    recordPayment: (eventId: string, studentId: string, amount: number, paymentMethod?: string) =>
      ipcRenderer.invoke('event:recordPayment', eventId, studentId, amount, paymentMethod),
    getByStudent: (studentId: string, schoolYear?: string) =>
      ipcRenderer.invoke('event:getByStudent', studentId, schoolYear)
  },

  // --------------------------------------------
  // Settings
  // --------------------------------------------
  settings: {
    get: (key: string) => ipcRenderer.invoke('settings:get', key),
    set: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
    getAll: () => ipcRenderer.invoke('settings:getAll'),
    renameBusRoute: (oldRoute: string, newRoute: string) =>
      ipcRenderer.invoke('settings:renameBusRoute', oldRoute, newRoute)
  },

  // --------------------------------------------
  // Authentication & User Management
  // --------------------------------------------
  auth: {
    // Public channels (no prior auth required)
    login: (username: string, password: string) =>
      ipcRenderer.invoke('auth:login', username, password),
    checkSession: (token: string) => ipcRenderer.invoke('auth:checkSession', token),

    // Authenticated channels
    logout: (token?: string) => ipcRenderer.invoke('auth:logout', token),
    getCurrentUser: () => ipcRenderer.invoke('auth:getCurrentUser'),
    getPermissions: () => ipcRenderer.invoke('auth:getPermissions'),
    activity: (token: string) => ipcRenderer.invoke('auth:activity', token),

    // User management (admin only)
    listUsers: () => ipcRenderer.invoke('auth:listUsers'),
    createUser: (userData: Record<string, unknown>) =>
      ipcRenderer.invoke('auth:createUser', userData),
    updateUser: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('auth:updateUser', id, updates),
    deactivateUser: (id: string) => ipcRenderer.invoke('auth:deactivateUser', id),

    // Password management
    changePassword: (userId: string, currentPassword: string, newPassword: string) =>
      ipcRenderer.invoke('auth:changePassword', userId, currentPassword, newPassword),
    resetPassword: (userId: string, newPassword: string) =>
      ipcRenderer.invoke('auth:resetPassword', userId, newPassword),

    // Audit logs (admin + direction read)
    getAuditLogs: (filters?: Record<string, unknown>) =>
      ipcRenderer.invoke('auth:getAuditLogs', filters)
  },

  // --------------------------------------------
  // Personnel Management
  // --------------------------------------------
  personnel: {
    create: (data: Record<string, unknown>) => ipcRenderer.invoke('personnel:create', data),
    list: (filters?: Record<string, unknown>) => ipcRenderer.invoke('personnel:list', filters),
    get: (id: string) => ipcRenderer.invoke('personnel:get', id),
    update: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('personnel:delete', id),
    getPayrollSummary: (month: string) => ipcRenderer.invoke('personnel:getPayrollSummary', month),
    ignoreMonth: (personnelId: string, month: string, reason?: string) =>
      ipcRenderer.invoke('personnel:ignoreMonth', personnelId, month, reason),
    unignoreMonth: (personnelId: string, month: string) =>
      ipcRenderer.invoke('personnel:unignoreMonth', personnelId, month),
    setTimeTracking: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:setTimeTracking', data),
    getTimeTracking: (personnelId: string) =>
      ipcRenderer.invoke('personnel:getTimeTracking', personnelId),
    deleteTimeTracking: (id: string) => ipcRenderer.invoke('personnel:deleteTimeTracking', id),
    createAbsence: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:createAbsence', data),
    getAbsences: (personnelId: string) => ipcRenderer.invoke('personnel:getAbsences', personnelId),
    deleteAbsence: (id: string) => ipcRenderer.invoke('personnel:deleteAbsence', id),
    createAdvance: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:createAdvance', data),
    getAdvances: (personnelId: string) => ipcRenderer.invoke('personnel:getAdvances', personnelId),
    markAdvanceRepaid: (id: string, repaymentDate: string) =>
      ipcRenderer.invoke('personnel:markAdvanceRepaid', id, repaymentDate),
    createDeduction: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:createDeduction', data),
    getDeductions: (personnelId: string, month?: string) =>
      ipcRenderer.invoke('personnel:getDeductions', personnelId, month),
    deleteDeduction: (id: string) => ipcRenderer.invoke('personnel:deleteDeduction', id),
    calculateSalary: (personnelId: string, month: string) =>
      ipcRenderer.invoke('personnel:calculateSalary', personnelId, month),
    getMonthlyAttendance: (personnelId: string, year: number, month: number) =>
      ipcRenderer.invoke('personnel:getMonthlyAttendance', personnelId, year, month),
    getDailyAttendance: (date: string) => ipcRenderer.invoke('personnel:getDailyAttendance', date),
    setBulkAttendance: (records: Record<string, unknown>[]) =>
      ipcRenderer.invoke('personnel:setBulkAttendance', records),
    setAttendance: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('personnel:setAttendance', data),
    deleteAttendance: (id: string) => ipcRenderer.invoke('personnel:deleteAttendance', id),
    createSalaryExpense: (
      personnelId: string,
      month: string,
      netAmount: number,
      description?: string
    ) =>
      ipcRenderer.invoke(
        'personnel:createSalaryExpense',
        personnelId,
        month,
        netAmount,
        description
      )
  },

  // --------------------------------------------
  // Grades & Subjects
  // --------------------------------------------
  grade: {
    createSubject: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('grade:createSubject', data),
    listSubjects: () => ipcRenderer.invoke('grade:listSubjects'),
    updateSubject: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('grade:updateSubject', id, updates),
    deleteSubject: (id: string) => ipcRenderer.invoke('grade:deleteSubject', id),
    createGrade: (data: Record<string, unknown>) => ipcRenderer.invoke('grade:createGrade', data),
    updateGrade: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('grade:updateGrade', id, updates),
    deleteGrade: (id: string) => ipcRenderer.invoke('grade:deleteGrade', id),
    getGradesByStudent: (studentId: string, schoolYear: string, term?: number) =>
      ipcRenderer.invoke('grade:getGradesByStudent', studentId, schoolYear, term),
    getGradesByClass: (className: string, schoolYear: string, term: number) =>
      ipcRenderer.invoke('grade:getGradesByClass', className, schoolYear, term),
    getStudentAverage: (studentId: string, schoolYear: string, term: number) =>
      ipcRenderer.invoke('grade:getStudentAverage', studentId, schoolYear, term),
    getClassAverages: (className: string, schoolYear: string, term: number) =>
      ipcRenderer.invoke('grade:getClassAverages', className, schoolYear, term),
    getClassRanking: (className: string, schoolYear: string, term: number) =>
      ipcRenderer.invoke('grade:getClassRanking', className, schoolYear, term),
    // Class Subjects (Phase 3)
    getClassSubjects: (className: string) =>
      ipcRenderer.invoke('grade:getClassSubjects', className),
    getAllClassSubjects: () => ipcRenderer.invoke('grade:getAllClassSubjects'),
    createClassSubject: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('grade:createClassSubject', data),
    updateClassSubject: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('grade:updateClassSubject', id, updates),
    deleteClassSubject: (id: string) => ipcRenderer.invoke('grade:deleteClassSubject', id),
    getClassesWithSubjects: () => ipcRenderer.invoke('grade:getClassesWithSubjects'),
    getClassSubjectAverages: (className: string, schoolYear: string, term: number) =>
      ipcRenderer.invoke('grade:getClassSubjectAverages', className, schoolYear, term)
  },

  // --------------------------------------------
  // Cash Journal
  // --------------------------------------------
  cashJournal: {
    create: (data: Record<string, unknown>) => ipcRenderer.invoke('cashjournal:create', data),
    list: (filters?: Record<string, unknown>) => ipcRenderer.invoke('cashjournal:list', filters),
    get: (id: string) => ipcRenderer.invoke('cashjournal:get', id),
    update: (id: string, updates: Record<string, unknown>) =>
      ipcRenderer.invoke('cashjournal:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('cashjournal:delete', id),
    getDailyBalance: (date: string) => ipcRenderer.invoke('cashjournal:getDailyBalance', date),
    getMonthlyBalance: (year: number, month: number) =>
      ipcRenderer.invoke('cashjournal:getMonthlyBalance', year, month),
    getBalanceSummary: (startDate: string, endDate: string) =>
      ipcRenderer.invoke('cashjournal:getBalanceSummary', startDate, endDate),
    getTotalBalance: () => ipcRenderer.invoke('cashjournal:getTotalBalance'),
    getDistinctCashiers: () => ipcRenderer.invoke('cashjournal:getDistinctCashiers'),
    getCashierDailySummary: (date: string, cashier?: string, stationCode?: string) =>
      ipcRenderer.invoke('cashjournal:getCashierDailySummary', date, cashier, stationCode),
    createClosure: (input: Record<string, unknown>) =>
      ipcRenderer.invoke('cashjournal:createClosure', input),
    getClosure: (date: string, cashier?: string, stationCode?: string) =>
      ipcRenderer.invoke('cashjournal:getClosure', date, cashier, stationCode),
    unlockClosure: (closureId: string, reason?: string) =>
      ipcRenderer.invoke('cashjournal:unlockClosure', closureId, reason),
    listClosures: (schoolYear?: string) =>
      ipcRenderer.invoke('cashjournal:listClosures', schoolYear),
    printTicketZ: (data: Record<string, unknown>, copies?: number) =>
      ipcRenderer.invoke('cashjournal:printTicketZ', data, copies)
  },

  // --------------------------------------------
  // Dashboard
  // --------------------------------------------
  dashboard: {
    getStats: () => ipcRenderer.invoke('dashboard:getStats')
  },

  // --------------------------------------------
  // Reports & Export
  // --------------------------------------------
  report: {
    monthlyFinance: (year: number, month: number) =>
      ipcRenderer.invoke('report:monthlyFinance', year, month),
    unpaid: (schoolYear: string) => ipcRenderer.invoke('report:unpaid', schoolYear),
    payroll: (year: number, month: number) => ipcRenderer.invoke('report:payroll', year, month),
    tuition: (schoolYear: string) => ipcRenderer.invoke('report:tuition', schoolYear)
  },
  assessment: {
    create: (data: any) => ipcRenderer.invoke('assessment:create', data),
    list: (schoolYear: string, className?: string) =>
      ipcRenderer.invoke('assessment:list', schoolYear, className),
    update: (id: string, updates: any) => ipcRenderer.invoke('assessment:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('assessment:delete', id)
  },
  export: {
    csv: (
      data: Record<string, unknown>[],
      columns: Array<{ key: string; label: string }>,
      filename: string
    ) => ipcRenderer.invoke('export:csv', data, columns, filename),
    file: (options: {
      format: 'xlsx' | 'xls' | 'csv' | 'json' | 'pdf'
      data: Record<string, unknown>[]
      columns: Array<{ key: string; label: string; width?: number }>
      defaultFilename?: string
      title?: string
      subtitle?: string
      schoolName?: string
      schoolYear?: string
      csvDelimiter?: ';' | ','
    }) => ipcRenderer.invoke('export:file', options)
  },

  // --------------------------------------------
  // Email Service
  // --------------------------------------------
  email: {
    configure: (config: Record<string, unknown>) => ipcRenderer.invoke('email:configure', config),
    testConnection: (credentials?: { gmail_address?: string; gmail_app_password?: string }) =>
      ipcRenderer.invoke('email:testConnection', credentials),
    sendNow: (to: string, subject: string, body: string) =>
      ipcRenderer.invoke('email:sendNow', to, subject, body),
    getStatus: () => ipcRenderer.invoke('email:getStatus'),
    getLogs: () => ipcRenderer.invoke('email:getLogs'),
    sendDailyReport: (targetDate?: string) =>
      ipcRenderer.invoke('email:sendDailyReport', targetDate)
  },

  // --------------------------------------------
  // PDF Generation
  // --------------------------------------------
  pdf: {
    generateReceipt: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('pdf:generateReceipt', data),
    generateCertificate: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('pdf:generateCertificate', data),
    generateReportCard: (
      studentData: Record<string, unknown>,
      grades: unknown[],
      generalAverage: number
    ) => ipcRenderer.invoke('pdf:generateReportCard', studentData, grades, generalAverage),
    generatePayslip: (
      personnelData: Record<string, unknown>,
      salaryCalc: Record<string, unknown>
    ) => ipcRenderer.invoke('pdf:generatePayslip', personnelData, salaryCalc),
    generateDailyReport: (data: Record<string, unknown>) =>
      ipcRenderer.invoke('pdf:generateDailyReport', data),
    openFile: (filePath: string) => ipcRenderer.invoke('pdf:openFile', filePath)
  },

  // --------------------------------------------
  // Thermal Printer (POS-80 ESC/POS)
  // --------------------------------------------
  printer: {
    printReceipt: (data: Record<string, unknown>, copies?: number) =>
      ipcRenderer.invoke('printer:printReceipt', data, copies),
    getPrinters: () => ipcRenderer.invoke('printer:getPrinters'),
    testPrint: (printerName?: string) => ipcRenderer.invoke('printer:testPrint', printerName),
    checkStatus: () => ipcRenderer.invoke('printer:checkStatus'),
    installDriver: () => ipcRenderer.invoke('printer:installDriver'),
    autoDetectPort: () => ipcRenderer.invoke('printer:autoDetectPort'),
    clearQueue: (printerName?: string) => ipcRenderer.invoke('printer:clearQueue', printerName),
    setPort: (portName: string, printerName?: string) =>
      ipcRenderer.invoke('printer:setPort', portName, printerName)
  },

  // --------------------------------------------
  // Dialogs
  // --------------------------------------------
  dialog: {
    openFile: () => ipcRenderer.invoke('dialog:openFile'),
    confirmSync: (message: string) => ipcRenderer.sendSync('dialog:confirmSync', message)
  },

  // --------------------------------------------
  // App
  // --------------------------------------------
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    isPackaged: () => ipcRenderer.invoke('app:isPackaged')
  },

  // --------------------------------------------
  // Cloud Synchronization
  // --------------------------------------------
  sync: {
    getStatus: () => ipcRenderer.invoke('sync:getStatus'),
    start: (forceFullSync?: boolean) => ipcRenderer.invoke('sync:start', forceFullSync),
    getErrors: () => ipcRenderer.invoke('sync:getErrors'),
    retryErrors: () => ipcRenderer.invoke('sync:retryErrors'),
    quarantineAndUnblock: () => ipcRenderer.invoke('sync:quarantineAndUnblock'),
    getReconciliationItems: () => ipcRenderer.invoke('sync:getReconciliationItems'),
    reconcileAttachStudent: (queueId: number, targetStudentId: string) =>
      ipcRenderer.invoke('sync:reconcileAttachStudent', queueId, targetStudentId),
    reconcileCreateMissingStudent: (queueId: number, studentData: any) =>
      ipcRenderer.invoke('sync:reconcileCreateMissingStudent', queueId, studentData),
    reconcileConvertToGeneralCash: (queueId: number) =>
      ipcRenderer.invoke('sync:reconcileConvertToGeneralCash', queueId),
    reconcileDiscardOrphan: (queueId: number, reason: string) =>
      ipcRenderer.invoke('sync:reconcileDiscardOrphan', queueId, reason),
    runDeepConvergence: () => ipcRenderer.invoke('sync:runDeepConvergence'),
    scanInconsistencies: () => ipcRenderer.invoke('sync:scanInconsistencies'),
    applyRemediation: (action: string, params: Record<string, unknown>) =>
      ipcRenderer.invoke('sync:applyRemediation', action, params),
    onProgress: (callback: (data: any) => void) => {
      const listener = (_event: IpcRendererEvent, data: any) => callback(data)
      ipcRenderer.on('sync:progress', listener)
      return () => {
        ipcRenderer.removeListener('sync:progress', listener)
      }
    }
  },

  // --------------------------------------------
  // Telemetry ("Mouchard" Multi-postes)
  // --------------------------------------------
  telemetry: {
    fetchStationErrors: (limit?: number) => ipcRenderer.invoke('telemetry:fetchStationErrors', limit),
    clearStationErrors: () => ipcRenderer.invoke('telemetry:clearStationErrors'),
    fetchWorkstationHeartbeats: () => ipcRenderer.invoke('telemetry:fetchWorkstationHeartbeats'),
    runForensicAudit: () => ipcRenderer.invoke('telemetry:runForensicAudit'),
    fetchForensicAudits: () => ipcRenderer.invoke('telemetry:fetchForensicAudits'),
    exportForensicAudit: (payload: { format: 'html' | 'json'; audits: any[] }) =>
      ipcRenderer.invoke('telemetry:exportForensicAudit', payload),
    broadcastRemoteCommand: (command: string, params?: any) =>
      ipcRenderer.invoke('telemetry:broadcastRemoteCommand', command, params),
    reportError: (context: string, message: string, details?: any) =>
      ipcRenderer.invoke('telemetry:reportError', context, message, details)
  },

  // --------------------------------------------
  // System Logs
  // --------------------------------------------
  logs: {
    get: (limit?: number, offset?: number) => ipcRenderer.invoke('logs:get', limit, offset),
    clear: () => ipcRenderer.invoke('logs:clear'),
    onError: (callback: (event: IpcRendererEvent, data: any) => void) => {
      // Remove all previous listeners to avoid duplicates if component remounts
      ipcRenderer.removeAllListeners('app:log-error')
      ipcRenderer.on('app:log-error', callback)
    }
  },

  // --------------------------------------------
  // Remote Application Updater
  // --------------------------------------------
  updater: {
    check: () => ipcRenderer.invoke('updater:check'),
    install: () => ipcRenderer.invoke('updater:install'),
    getDownloadedInfo: () => ipcRenderer.invoke('updater:getDownloadedInfo'),
    onChecking: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('updater:checking', listener)
      return () => ipcRenderer.removeListener('updater:checking', listener)
    },
    onUpdateAvailable: (callback: (info: any) => void) => {
      const listener = (_event: IpcRendererEvent, info: any) => callback(info)
      ipcRenderer.on('updater:update-available', listener)
      return () => ipcRenderer.removeListener('updater:update-available', listener)
    },
    onUpdateNotAvailable: (callback: (info: any) => void) => {
      const listener = (_event: IpcRendererEvent, info: any) => callback(info)
      ipcRenderer.on('updater:update-not-available', listener)
      return () => ipcRenderer.removeListener('updater:update-not-available', listener)
    },
    onDownloadProgress: (callback: (progress: any) => void) => {
      const listener = (_event: IpcRendererEvent, progress: any) => callback(progress)
      ipcRenderer.on('updater:download-progress', listener)
      return () => ipcRenderer.removeListener('updater:download-progress', listener)
    },
    onUpdateDownloaded: (callback: (info: any) => void) => {
      const listener = (_event: IpcRendererEvent, info: any) => callback(info)
      ipcRenderer.on('updater:update-downloaded', listener)
      return () => ipcRenderer.removeListener('updater:update-downloaded', listener)
    },
    onError: (callback: (err: any) => void) => {
      const listener = (_event: IpcRendererEvent, err: any) => callback(err)
      ipcRenderer.on('updater:error', listener)
      return () => ipcRenderer.removeListener('updater:error', listener)
    }
  },

  // --------------------------------------------
  // Duplicate Students
  // --------------------------------------------
  duplicates: {
    scan: () => ipcRenderer.invoke('duplicates:scan'),
    merge: (keepId: string, removeId: string) =>
      ipcRenderer.invoke('duplicates:merge', { keepId, removeId }),
    scanPayments: () => ipcRenderer.invoke('duplicates:scanPayments'),
    resolvePayment: (keepPaymentId: string, removePaymentId: string, reason?: string) =>
      ipcRenderer.invoke('duplicates:resolvePayment', { keepPaymentId, removePaymentId, reason }),
    autoResolveCollisions: () => ipcRenderer.invoke('duplicates:autoResolveCollisions')
  }
}

// --------------------------------------------
// Context Bridge Setup
// --------------------------------------------
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
