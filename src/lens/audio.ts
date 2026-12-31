import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { AUDIO_SAMPLE_RATE } from '../config'
import type { RecordedVoice } from './recording'

/** Normalize the several shapes a host may use for the PCM payload. */
function toBytes(pcm: unknown): Uint8Array | null {
  if (pcm instanceof Uint8Array) return pcm
  if (Array.isArray(pcm)) return Uint8Array.from(pcm as number[])
  if (typeof pcm === 'string') {
    const binary = atob(pcm)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  }
  return null
}

export interface Recorder {
  readonly seconds: number
  stop(): Promise<RecordedVoice | null>
  cancel(): Promise<void>
}

export async function startRecording(bridge: EvenAppBridge, recording: RecordedVoice, onSecond?: () => void): Promise<Recorder> {
  let totalBytes = 0
  let seconds = 0
  let failed = false
  const unsubscribe = bridge.onEvenHubEvent(event => {
    if (failed || !event.audioEvent) return
    try {
      const bytes = toBytes(event.audioEvent.audioPcm)
      if (!bytes) return
      recording.append(bytes)
      totalBytes += bytes.length
    } catch {
      failed = true
      return
    }
    const elapsed = Math.floor(totalBytes / (2 * AUDIO_SAMPLE_RATE))
    if (elapsed !== seconds) {
      seconds = elapsed
      onSecond?.()
    }
  })
  try {
    if (!await bridge.audioControl(true, AudioInputSource.Glasses)) throw new Error('The glasses microphone did not start')
  } catch (error) {
    unsubscribe()
    void recording.discard()
    throw error
  }

  const closeMic = async () => {
    unsubscribe()
    if (!await bridge.audioControl(false)) throw new Error('Could not close the microphone')
  }
  return {
    get seconds() { return seconds },
    async stop() {
      try {
        await closeMic()
        if (failed) throw new Error('Could not encode the recording')
        return recording.stop()
      } catch (error) {
        void recording.discard()
        throw error
      }
    },
    cancel() {
      void recording.discard()
      return closeMic()
    },
  }
}
