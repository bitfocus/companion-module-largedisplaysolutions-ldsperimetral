import {
  InstanceBase,
  InstanceStatus,
  runEntrypoint,
  type SomeCompanionConfigField,
} from '@companion-module/base'
import * as http from 'node:http'
import { getConfigFields, type ModuleConfig } from './config.js'
import { getActions } from './actions.js'
import { getVariableDefinitions } from './variables.js'
import { getFeedbacks } from './feedbacks.js'
import { getPresets } from './presets.js'
import { UpgradeScripts } from './upgrades.js'

interface ApiResponse<T = unknown> {
  status: number
  message: string | null
  result: T
}

interface PlaylistInfo {
  name: string
  filename: string
  is_quick_action: boolean
  has_button: boolean
  sequence_count: number
}

interface SequenceInfo {
  name: string
  filename: string
  is_on_top: boolean
}

interface ReproductionState {
  is_playing: boolean
  is_paused: boolean
  is_render_active: boolean
  is_quickaction: boolean
  current_playlist: string
  current_sequence: string
  current_sequence_index: number
  current_overlay_sequence_name: string
  current_sequence_elapsed_time: string
  current_sequence_total_time: string
}

class LDSperimetralInstance extends InstanceBase<ModuleConfig> {
  public config!: ModuleConfig
  private pollInterval?: NodeJS.Timeout
  private timeInterval?: NodeJS.Timeout
  private lastStatus?: InstanceStatus
  private isPolling = false
  private isTimePolling = false
  private destroyed = false
  private openRequests = new Set<http.ClientRequest>()

  private playlists: PlaylistInfo[] = []
  private overlays: SequenceInfo[] = []
  private lastPlaylistIds = ''
  private lastOverlayIds = ''

  public getPlaylistChoices() {
    return this.playlists.map((p) => ({ id: p.name, label: `${p.name} (${p.sequence_count} seq)` }))
  }

  public getOverlayChoices() {
    return this.overlays.map((o) => ({ id: o.name, label: o.name }))
  }

  public async init(config: ModuleConfig): Promise<void> {
    this.config = config
    this.destroyed = false
    this.setStatus(InstanceStatus.Connecting)

    if (!this.isHostValid()) {
      this.setStatus(InstanceStatus.BadConfig, 'Invalid or empty host')
      return
    }

    this.setVariableDefinitions(getVariableDefinitions())
    this.setFeedbackDefinitions(getFeedbacks(this))
    this.updateActionsAndPresets(true)

    await this.refreshLists()
    await this.pollState()
    this.updateActionsAndPresets()

    this.startPolling()
    this.log('info', `LDSperimetral ready → ${config.host}:${config.port}`)
  }

  public async destroy(): Promise<void> {
    this.destroyed = true
    if (this.pollInterval) clearInterval(this.pollInterval)
    if (this.timeInterval) clearInterval(this.timeInterval)
    this.pollInterval = undefined
    this.timeInterval = undefined
    for (const req of this.openRequests) {
      try {
        req.destroy()
      } catch {
        // ignore
      }
    }
    this.openRequests.clear()
  }

  public async configUpdated(config: ModuleConfig): Promise<void> {
    this.config = config
    this.setStatus(InstanceStatus.Connecting)

    if (!this.isHostValid()) {
      this.setStatus(InstanceStatus.BadConfig, 'Invalid or empty host')
      if (this.pollInterval) clearInterval(this.pollInterval)
      if (this.timeInterval) clearInterval(this.timeInterval)
      this.pollInterval = undefined
      this.timeInterval = undefined
      return
    }

    this.updateActionsAndPresets(true)
    await this.refreshLists()
    await this.pollState()
    this.updateActionsAndPresets()
    this.startPolling()
  }

  public getConfigFields(): SomeCompanionConfigField[] {
    return getConfigFields()
  }

  private isHostValid(): boolean {
    const host = (this.config.host || '').trim()
    return host.length > 0
  }

  private setStatus(status: InstanceStatus, message?: string) {
    if (status === this.lastStatus) return
    this.lastStatus = status
    this.updateStatus(status, message)
  }

  private setConnectionStatus(ok: boolean, message?: string) {
    if (this.destroyed) return
    const next = ok ? InstanceStatus.Ok : InstanceStatus.ConnectionFailure
    this.setStatus(next, message)
  }

  private startPolling() {
    if (this.pollInterval) clearInterval(this.pollInterval)
    if (this.timeInterval) clearInterval(this.timeInterval)

    const intervalMs = Math.max(1000, (this.config.refreshInterval || 60) * 1000)
    this.log('debug', `Polling every ${intervalMs / 1000}s`)

    this.pollInterval = setInterval(async () => {
      if (this.destroyed || this.isPolling) return
      this.isPolling = true
      try {
        await this.pollState()
        await this.refreshLists()
        this.updateActionsAndPresets()
      } finally {
        this.isPolling = false
      }
    }, intervalMs)

    if (this.config.fastTimeUpdate) {
      this.timeInterval = setInterval(async () => {
        if (this.destroyed || this.isTimePolling) return
        this.isTimePolling = true
        try {
          await this.pollReproductionState()
        } finally {
          this.isTimePolling = false
        }
      }, 1000)
    }
  }

  public async refreshAfterCommand() {
    await new Promise((r) => setTimeout(r, 500))
    if (this.destroyed) return
    await this.pollReproductionState()
  }

  private async pollState() {
    await this.pollReproductionState()
    await this.pollInstanceName()
  }

  private clearPlaybackVariablesOnFailure() {
    if (this.destroyed) return
    this.setVariableValues({
      is_playing: 'false',
      is_paused: 'false',
    })
    this.checkFeedbacks('is_playing', 'is_paused')
  }

  private async pollReproductionState() {
    if (this.destroyed) return
    try {
      const data = await this.makeRequest('/ws/remoteplayer/get_reproduction_state')
      if (this.destroyed) return
      if (data) {
        const json = JSON.parse(data) as ApiResponse<ReproductionState>
        if (json.status === 0 && json.result) {
          const s = json.result
          this.setVariableValues({
            is_playing: s.is_playing ? 'true' : 'false',
            is_paused: s.is_paused ? 'true' : 'false',
            current_playlist: s.current_playlist || '',
            current_sequence: s.current_sequence || '',
            current_sequence_index: String(s.current_sequence_index ?? -1),
            current_overlay: s.current_overlay_sequence_name || '',
            elapsed_ms: s.current_sequence_elapsed_time || '0',
            total_ms: s.current_sequence_total_time || '0',
          })
          this.checkFeedbacks('is_playing', 'is_paused')
          this.setConnectionStatus(true)
        } else {
          this.clearPlaybackVariablesOnFailure()
          this.setConnectionStatus(false, 'Invalid response from LDSperimetral')
        }
      } else {
        this.clearPlaybackVariablesOnFailure()
        this.setConnectionStatus(false, 'No reply from LDSperimetral')
      }
    } catch (e) {
      this.log('debug', `pollReproductionState error: ${e}`)
      this.clearPlaybackVariablesOnFailure()
      this.setConnectionStatus(false, String(e))
    }
  }

  private async pollInstanceName() {
    if (this.destroyed) return
    try {
      const nameRaw = await this.makeRequest('/ws/remoteplayer/get_instance_name')
      if (this.destroyed) return
      if (nameRaw) {
        const nameJson = JSON.parse(nameRaw) as ApiResponse<string>
        if (nameJson.status === 0) {
          this.setVariableValues({ instance_name: nameJson.result || '' })
        }
      }
    } catch (e) {
      this.log('debug', `pollInstanceName error: ${e}`)
    }
  }

  private updateActionsAndPresets(force = false) {
    if (this.destroyed) return
    const plIds = this.playlists.map((p) => p.name).join('|')
    const ovIds = this.overlays.map((o) => o.name).join('|')
    if (!force && plIds === this.lastPlaylistIds && ovIds === this.lastOverlayIds) return
    this.lastPlaylistIds = plIds
    this.lastOverlayIds = ovIds
    this.log('info', `Playlists: ${this.playlists.length}, Overlays: ${this.overlays.length}`)
    this.setActionDefinitions(getActions(this))
    this.setPresetDefinitions(getPresets(this))
  }

  private async refreshLists() {
    if (this.destroyed) return
    try {
      const plRaw = await this.makeRequest('/ws/remoteplayer/list_playlists')
      if (this.destroyed) return
      if (plRaw) {
        const json = JSON.parse(plRaw) as ApiResponse<PlaylistInfo[]>
        if (json.status === 0 && Array.isArray(json.result)) {
          this.playlists = json.result
        }
      }

      const ovRaw = await this.makeRequest('/ws/remoteplayer/list_overlay_sequences')
      if (this.destroyed) return
      if (ovRaw) {
        const json = JSON.parse(ovRaw) as ApiResponse<SequenceInfo[]>
        if (json.status === 0 && Array.isArray(json.result)) {
          this.overlays = json.result
        }
      }
    } catch (e) {
      this.log('debug', `refreshLists error: ${e}`)
    }
  }

  public async makeRequest(path: string): Promise<string | void> {
    if (this.destroyed) return
    const host = (this.config.host || '').trim()
    if (!host) return
    const url = `http://${host}:${this.config.port}${path}`

    return new Promise((resolve) => {
      const req = http.get(url, (res) => {
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          this.openRequests.delete(req)
          const code = res.statusCode ?? 0
          if (code >= 200 && code < 300) {
            resolve(data.trim())
          } else {
            this.log('warn', `← HTTP ${code} for ${path}`)
            resolve()
          }
        })
      })
      this.openRequests.add(req)
      req.on('error', (err) => {
        this.openRequests.delete(req)
        this.log('debug', `Request error: ${err.message}`)
        resolve()
      })
      req.setTimeout(3000, () => {
        this.openRequests.delete(req)
        req.destroy()
        resolve()
      })
    })
  }
}

export default LDSperimetralInstance

runEntrypoint(LDSperimetralInstance, UpgradeScripts)
