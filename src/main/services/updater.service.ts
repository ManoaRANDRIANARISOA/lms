import { autoUpdater } from 'electron-updater'
import { BrowserWindow, app } from 'electron'
import * as fs from 'fs'
import { LoggerService } from './logger.service'

export interface UpdateInfoPayload {
  version: string
  releaseDate?: string
  releaseNotes?: string | Array<{ version: string; note: string | null }> | null
}

export class UpdaterService {
  private static mainWindow: BrowserWindow | null = null
  private static initialized = false
  private static downloadedUpdateInfo: UpdateInfoPayload | null = null
  private static downloadedFilePath: string | null = null
  private static activeCheckPromise: Promise<{ success: boolean; error?: string; isDev?: boolean }> | null = null
  private static isDownloading = false

  static init(window: BrowserWindow) {
    this.mainWindow = window
    if (this.initialized) return
    this.initialized = true

    // Configure autoUpdater
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true

    autoUpdater.on('checking-for-update', () => {
      LoggerService.log('info', 'updater', 'Vérification des mises à jour distantes (GitHub Releases)...')
      this.sendToRenderer('updater:checking', {})
    })

    autoUpdater.on('update-available', (info) => {
      this.isDownloading = true
      LoggerService.log('info', 'updater', `Mise à jour disponible : v${info.version}`, info)
      this.sendToRenderer('updater:update-available', {
        version: info.version,
        releaseDate: info.releaseDate,
        releaseNotes: info.releaseNotes
      })
    })

    autoUpdater.on('update-not-available', (info) => {
      this.isDownloading = false
      LoggerService.log('info', 'updater', `Application à jour (v${info.version})`)
      this.sendToRenderer('updater:update-not-available', {
        version: info.version
      })
    })

    autoUpdater.on('download-progress', (progressObj) => {
      this.isDownloading = true
      this.sendToRenderer('updater:download-progress', {
        percent: Math.round(progressObj.percent),
        bytesPerSecond: progressObj.bytesPerSecond,
        transferred: progressObj.transferred,
        total: progressObj.total
      })
    })

    autoUpdater.on('update-downloaded', (info) => {
      this.isDownloading = false
      const filePath = (info as unknown as { downloadedFile?: string })?.downloadedFile || null
      if (filePath && !fs.existsSync(filePath)) {
        LoggerService.log('warn', 'updater', `Fichier téléchargé introuvable après écriture : ${filePath}`)
        this.downloadedUpdateInfo = null
        this.downloadedFilePath = null
        this.sendToRenderer('updater:error', {
          error: 'Le fichier téléchargé est introuvable (supprimé ou bloqué). Veuillez relancer la vérification.'
        })
        return
      }
      LoggerService.log('info', 'updater', `Mise à jour v${info.version} téléchargée avec succès`)
      this.downloadedFilePath = filePath
      this.downloadedUpdateInfo = {
        version: info.version,
        releaseNotes: info.releaseNotes
      }
      this.sendToRenderer('updater:update-downloaded', {
        version: info.version,
        releaseNotes: info.releaseNotes
      })
    })

    autoUpdater.on('error', (err) => {
      this.isDownloading = false
      if (!this.downloadedFilePath || !fs.existsSync(this.downloadedFilePath)) {
        this.downloadedUpdateInfo = null
        this.downloadedFilePath = null
      }
      LoggerService.log('warn', 'updater', `Info mise à jour : ${err.message}`)
      this.sendToRenderer('updater:error', { error: err.message })
    })

    // Check on startup if packaged
    if (app.isPackaged) {
      setTimeout(() => {
        this.checkForUpdates()
      }, 5000)

      // Periodic check every 2 hours
      setInterval(() => {
        this.checkForUpdates()
      }, 2 * 60 * 60 * 1000)
    }
  }

  static async checkForUpdates(): Promise<{ success: boolean; error?: string; isDev?: boolean }> {
    if (!app.isPackaged) {
      return { success: true, isDev: true }
    }

    // Éviter toute double vérification / double téléchargement simultané (race condition temp-*.exe)
    if (this.downloadedUpdateInfo && (!this.downloadedFilePath || fs.existsSync(this.downloadedFilePath))) {
      this.sendToRenderer('updater:update-downloaded', this.downloadedUpdateInfo)
      return { success: true }
    }
    if (this.isDownloading) {
      return { success: true }
    }
    if (this.activeCheckPromise) {
      return this.activeCheckPromise
    }

    this.activeCheckPromise = (async () => {
      try {
        await autoUpdater.checkForUpdates()
        return { success: true }
      } catch (err: unknown) {
        this.isDownloading = false
        const msg = err instanceof Error ? err.message : String(err)
        return { success: false, error: msg }
      } finally {
        this.activeCheckPromise = null
      }
    })()

    return this.activeCheckPromise
  }

  static getDownloadedUpdateInfo(): UpdateInfoPayload | null {
    if (this.downloadedFilePath && !fs.existsSync(this.downloadedFilePath)) {
      this.downloadedUpdateInfo = null
      this.downloadedFilePath = null
      return null
    }
    return this.downloadedUpdateInfo
  }

  static quitAndInstall(): void {
    if (this.downloadedFilePath && !fs.existsSync(this.downloadedFilePath)) {
      this.downloadedUpdateInfo = null
      this.downloadedFilePath = null
      throw new Error("Le fichier d'installation n'est plus présent dans le cache. Cliquez sur « Réessayer ».")
    }
    autoUpdater.quitAndInstall(false, true)
  }

  private static sendToRenderer(channel: string, data: any): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data)
    }
  }
}
