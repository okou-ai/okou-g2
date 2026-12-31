import type { OpusEncoderHandle } from 'libopus-wasm'
import { ApiError } from '../api/client'
import { AUDIO_SAMPLE_RATE } from '../config'
import { isUuid } from '../types'

const FRAME = AUDIO_SAMPLE_RATE / 50 // 20 ms
const BATCH = 250
// Preserve the 13:30 split. At 32 kb/s CBR this fits both the sample and 5 MiB Ogg limits.
const CLIP_SAMPLES = AUDIO_SAMPLE_RATE * 810

export interface VoiceChunk {
  recordingId: string
  offset: number
  packets: string[]
  preSkip: number
  samples?: number
  discard?: true
}
type Upload = (chunk: VoiceChunk) => Promise<{ offset: number; fileId?: string }>

class Clip {
  private readonly recordingId = crypto.randomUUID()
  private readonly batches: VoiceChunk[] = []
  private next = 0
  private started = false
  private fileId?: string
  private tail?: VoiceChunk
  discarded = false

  constructor(private readonly preSkip: number, private readonly upload: Upload) {}

  add(packets: string[], samples?: number) {
    const chunk = { recordingId: this.recordingId, offset: this.batches.length * BATCH, packets, preSkip: this.preSkip }
    if (samples === undefined) this.batches.push(chunk)
    else this.tail = { ...chunk, samples }
  }

  async stage() {
    while (this.next < this.batches.length && !this.discarded) {
      const chunk = this.batches[this.next]
      this.started = true
      const receipt = await this.upload(chunk)
      if (receipt.offset !== chunk.offset + BATCH || receipt.fileId !== undefined) throw new Error('Invalid voice upload receipt')
      this.next++
    }
  }

  private async publish() {
    await this.stage()
    if (!this.tail || this.discarded) throw new Error('No recording to send')
    this.started = true
    const receipt = await this.upload(this.tail)
    if (receipt.offset !== this.tail.offset + this.tail.packets.length || !isUuid(receipt.fileId)) {
      throw new Error('Invalid voice upload receipt')
    }
    this.batches.length = 0
    this.tail = undefined
    return receipt.fileId
  }

  async finish() {
    if (this.fileId) return this.fileId
    try {
      this.fileId = await this.publish()
    } catch (error) {
      // Earlier clips of a long recording can outlive the server's one-hour staging window.
      // Only a confirmed position conflict permits replay from zero, once, on the same ID.
      if (!(error instanceof ApiError && error.code === 'CONFLICT' && this.next > 0)) throw error
      this.next = 0
      this.fileId = await this.publish()
    }
    return this.fileId
  }

  async discard() {
    if (!this.started || this.fileId) return
    // A closed session or an offline device leaves the server's expiry alarm in charge.
    await this.upload({ recordingId: this.recordingId, offset: this.next * BATCH,
      packets: [], preSkip: this.preSkip, discard: true }).catch(() => {})
  }
}

export class RecordedVoice {
  readonly clientEventId = crypto.randomUUID()
  private readonly frame = new Uint8Array(FRAME * 2)
  private used = 0
  private samples = 0
  private packets: string[] = []
  private readonly clips: Clip[]
  private staging?: Promise<void>
  private paused = false
  private discarded = false
  private stopped = false
  private readonly lookahead: number

  static async create(upload: Upload) {
    const { createEncoder } = await import('libopus-wasm')
    const encoder = await createEncoder({ sampleRate: AUDIO_SAMPLE_RATE, channels: 1, frameSize: FRAME,
      bitrate: 32_000, vbr: false })
    return new RecordedVoice(encoder, upload)
  }

  private constructor(private readonly encoder: OpusEncoderHandle, private readonly upload: Upload) {
    this.lookahead = encoder.getLookahead()
    this.clips = [new Clip(this.lookahead * 3, upload)]
  }

  private encode() {
    const bytes = this.encoder.encode(this.frame)
    this.packets.push(btoa(String.fromCharCode(...bytes)))
    this.used = 0
  }

  private batch(samples?: number) {
    this.clips[this.clips.length - 1].add(this.packets, samples)
    this.packets = []
  }

  append(bytes: Uint8Array) {
    for (let i = 0; i < bytes.length;) {
      const n = Math.min(bytes.length - i, this.frame.length - this.used)
      this.frame.set(bytes.subarray(i, i + n), this.used)
      this.used += n
      i += n
      if (this.used !== this.frame.length) continue
      this.encode()
      this.samples += FRAME
      if (this.packets.length === BATCH) {
        this.batch()
        if (!this.paused && !this.staging) this.staging = this.stage()
      }
      if (this.samples === CLIP_SAMPLES) {
        this.seal()
        this.encoder.reset()
        this.clips.push(new Clip(this.lookahead * 3, this.upload))
        this.samples = 0
      }
    }
  }

  private seal() {
    const remaining = Math.floor(this.used / 2)
    if (!this.samples && !remaining) { this.clips.pop(); return }
    // Flush the encoder delay even at an exact five-second boundary. The server
    // trims the last Ogg page to the unpadded 16 kHz sample count.
    this.frame.fill(0, remaining * 2)
    this.encode()
    if (remaining + this.lookahead > FRAME) {
      this.frame.fill(0)
      this.encode()
    }
    this.batch(this.samples + remaining)
  }

  stop() {
    try { this.seal() }
    finally { this.stopped = true; this.encoder.free() }
    return this.clips.length ? this : null
  }

  private async stage() {
    try { for (const clip of this.clips) await clip.stage() }
    catch { this.paused = true } // Send can replay the exact unacknowledged batch.
    finally { this.staging = undefined }
  }

  async finishUpload() {
    if (!this.stopped || this.discarded || !this.clips.length) throw new Error('No recording to send')
    await this.staging
    // Publish even the earlier clips only once the wearer chooses Send.
    const files = []
    for (const clip of this.clips) files.push(await clip.finish())
    return files
  }

  async discard() {
    if (this.discarded) return
    this.discarded = true
    if (!this.stopped) this.encoder.free()
    for (const clip of this.clips) clip.discarded = true
    await this.staging
    for (const clip of this.clips) await clip.discard()
  }
}
