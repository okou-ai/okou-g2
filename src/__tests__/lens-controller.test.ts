import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  ImageRawDataUpdate, ImageRawDataUpdateResult, OsEventTypeList as Gesture, type EvenAppBridge, type EvenHubEvent,
  type CreateStartUpPageContainer, type RebuildPageContainer, type TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import { loadLibopus } from 'libopus-wasm'
import { RecordedVoice, type VoiceChunk } from '../lens/recording'
import { getTextWidth } from '@evenrealities/pretext'
import { listeningLabel } from '../lens/screens'
import { LensController, type LensView } from '../lens/controller'
import type { LensReply } from '../lens/messages'
import { orbitFrame } from '../lens/orbit'

vi.mock('../lens/orbit', async importOriginal => ({
  ...await importOriginal<typeof import('../lens/orbit')>(),
  // Only the WebView decodes the sprite sheet. Exercise the real native
  // container, scheduling and update calls separately from that browser API.
  orbitFrame: vi.fn(async (ms: number) => new ImageRawDataUpdate({
    containerID: 10, containerName: 'orbit', imageData: Uint8Array.of(Math.floor(ms / 125)),
  })),
}))

const ready: LensView = { awaitingSignIn: false, thread: 'bound', reply: null, working: false, task: null, status: '', canRecord: true, pending: false }
const signingIn = { awaitingSignIn: true, canRecord: false, thread: null, status: 'Sign in on your phone' }
const task = { kind: 'run', id: 'running' } as const
const reply = (seqId: number, text: string): LensReply => ({ id: String(seqId), seqId, text })

beforeAll(async () => { await loadLibopus() })
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

async function setup(open = async () => true, stop = async () => true, initial: Partial<LensView> = {}) {
  const listeners = new Set<(event: EvenHubEvent) => void>()
  let displayed: RebuildPageContainer
  const bridge = {
    createStartUpPageContainer: vi.fn(async (_page: CreateStartUpPageContainer) => 0),
    rebuildPageContainer: vi.fn(async (page: RebuildPageContainer) => { displayed = page; return true }),
    updateImageRawData: vi.fn(async (_image: ImageRawDataUpdate): Promise<ImageRawDataUpdateResult> => ImageRawDataUpdateResult.success),
    textContainerUpgrade: vi.fn(async (update: TextContainerUpgrade) => {
      const target = displayed.textObject!.find(box => box.containerID === update.containerID)!
      target.content = update.content?.trimEnd()
      target.textColor = update.textColor
      return true
    }),
    audioControl: vi.fn((enabled: boolean) => enabled ? open() : stop()),
    onEvenHubEvent: (cb: (e: EvenHubEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    shutDownPageContainer: vi.fn(async () => true),
  }
  const chunks: VoiceChunk[] = []
  const create = () => RecordedVoice.create(async chunk => {
    chunks.push(chunk)
    return { offset: chunk.offset + chunk.packets.length, fileId: chunk.samples ? crypto.randomUUID() : undefined }
  })
  const send = vi.fn(async (_thread: string, audio: RecordedVoice) => {
    await audio.finishUpload()
    return 'sent' as const
  })
  const cancel = vi.fn(async () => {})
  const refresh = vi.fn()
  const error = vi.fn()
  const controller = new LensController(bridge as unknown as EvenAppBridge, send, refresh, error, cancel, create)
  onTestFinished(() => controller.close())
  controller.update({ ...ready, ...initial })
  await controller.start()
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const emit = (e: EvenHubEvent) => { for (const cb of listeners) cb(e); return settle() }
  const tap = (eventType?: Gesture) => emit({ sysEvent: { eventType } } as EvenHubEvent)
  const select = (index?: number) => emit({ listEvent: { containerID: 5, currentSelectItemIndex: index } } as EvenHubEvent)
  const frame = () => emit({ audioEvent: { audioPcm: new Uint8Array([1, 0, 2, 0]) } } as EvenHubEvent)
  const update = (patch: Partial<LensView>) => { controller.update({ ...ready, ...patch }); return settle() }
  const page = () => displayed
  const box = (name: string) => page().textObject?.find(v => v.containerName === name)
  const options = () => page().listObject?.[0]?.itemContainer?.itemName
  await settle()
  return { emit, controller, bridge, send, chunks, cancel, refresh, error, update, tap, select, frame, page, box, options }
}

describe('glasses reader', () => {
  it('keeps the orbit visible while phone sign-in is pending and opens the reply after approval', async () => {
    const g = await setup(undefined, undefined, signingIn)
    const startup = g.bridge.createStartUpPageContainer.mock.calls[0][0]
    expect(startup.imageObject?.[0]?.containerName).toBe('orbit')
    expect(g.box('secondary-hint')?.content).toBe(signingIn.status)
    expect(g.box('primary-hint')).toBeUndefined()
    const draws = g.bridge.updateImageRawData
    const builds = g.bridge.rebuildPageContainer.mock.calls.length
    await vi.advanceTimersByTimeAsync(16_000)
    const first = draws.mock.lastCall?.[0]
    await vi.advanceTimersByTimeAsync(125)
    expect(draws.mock.lastCall?.[0].containerName).toBe('orbit')
    expect(draws.mock.lastCall?.[0].imageData).not.toEqual(first?.imageData)
    expect(g.bridge.rebuildPageContainer).toHaveBeenCalledTimes(builds)

    await g.update({ reply: reply(1, 'Signed in') })
    expect(g.box('body')?.content).toBe('Signed in')
    const held = draws.mock.calls.length
    await vi.advanceTimersByTimeAsync(15_000)
    expect(draws).toHaveBeenCalledTimes(held)
    expect(g.page().imageObject).toBeUndefined()
    await g.update(signingIn)
    expect(g.page().imageObject?.[0]?.containerName).toBe('orbit')
  })

  it('skips an orbit frame if the reply arrived while the sign-in artwork was decoding', async () => {
    let finish!: (image: ImageRawDataUpdate) => void
    vi.mocked(orbitFrame).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const g = await setup(undefined, undefined, signingIn)
    await g.update({ reply: reply(1, 'Restored conversation') })
    finish(new ImageRawDataUpdate({ containerID: 10, containerName: 'orbit', imageData: [0] }))
    await vi.advanceTimersByTimeAsync(500)
    expect(g.box('body')?.content).toBe('Restored conversation')
    expect(g.bridge.updateImageRawData).not.toHaveBeenCalled()
  })

  it('opens on the latest reply and keeps a reply unread if displaying it after sleep fails', async () => {
    const first = reply(1, 'Already in the conversation')
    const g = await setup(undefined, undefined, { reply: first })
    const startup = g.bridge.createStartUpPageContainer.mock.calls[0]![0]
    expect(startup.textObject?.find(box => box.containerName === 'body')?.content).toBe(first.text)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    await vi.advanceTimersByTimeAsync(15_000)
    const answer = reply(2, 'This is the latest reply.')
    expect(g.page().textObject!.every(v => !v.content)).toBe(true)
    expect(g.page().imageObject).toBeUndefined()
    await g.update({ reply: answer })
    expect(g.box('title')).toMatchObject({ content: 'OKOU', xPosition: 27, yPosition: 0 })
    expect(g.page().imageObject?.[0]).toMatchObject({ xPosition: 4, yPosition: 4, width: 20, height: 20 })
    g.bridge.rebuildPageContainer.mockResolvedValueOnce(false)
    await g.tap()
    expect(g.error).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(g.box('title')?.content).toBe('OKOU')
    await g.tap()
    expect(g.box('body')?.content).toBe(answer.text)
    expect(g.box('title')?.content).toBe('OKOU')
    expect(g.box('voice-status')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(g.page().textObject!.every(v => !v.content)).toBe(true)
    expect(g.page().imageObject).toBeUndefined()
  })

  it('counts inactivity from the last reader gesture and consumes every kind of wake gesture', async () => {
    const answer = reply(1, Array.from({ length: 20 }, (_, i) => 'Line ' + i).join('\n'))
    const g = await setup(undefined, undefined, { reply: answer })
    await vi.advanceTimersByTimeAsync(14_999)
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    const middle = g.box('body')?.content
    expect(middle).toMatch(/^Line 8/)
    for (const gesture of [Gesture.CLICK_EVENT, Gesture.DOUBLE_CLICK_EVENT, Gesture.LONG_PRESS_EVENT,
      Gesture.SCROLL_BOTTOM_EVENT, Gesture.SCROLL_TOP_EVENT]) {
      await vi.advanceTimersByTimeAsync(14_999)
      await g.update({ reply: answer, working: true })
      await g.tap(Gesture.LONG_PRESS_RELEASE_EVENT)
      expect(g.box('body')?.content).toBe(middle)
      await vi.advanceTimersByTimeAsync(1)
      expect(g.page().textObject!.every(box => !box.content)).toBe(true)
      expect(g.page().imageObject?.[0]).toMatchObject({ xPosition: 4, yPosition: 4, width: 28, height: 20 })
      await g.tap(gesture)
      expect(g.box('body')?.content).toBe(middle)
      expect(g.box('primary-hint')?.content).toBe('Tap to speak')
      expect(g.options()).toBeUndefined()
    }
    expect(g.bridge.audioControl).not.toHaveBeenCalled()
    expect(g.bridge.shutDownPageContainer).not.toHaveBeenCalled()
  })

  it('hops three dots over two seconds, then holds unread ahead of running work until the reply is read', async () => {
    const g = await setup(undefined, undefined, { task, working: true })
    await vi.advanceTimersByTimeAsync(15_000)
    const sends = g.bridge.updateImageRawData
    const pixels = () => sends.mock.lastCall![0].imageData as Uint8Array
    const tops = () => [3, 14, 25].map(x => {
      for (let y = 0; y < 20; y++) if (pixels()[y * 28 + x] > 127) return y
      return -1
    })
    const first = pixels()
    const builds = g.bridge.rebuildPageContainer.mock.calls.length
    expect(tops()).toEqual([8, 8, 8])
    await vi.advanceTimersByTimeAsync(375)
    expect(tops()[0]).toBe(2)
    await vi.advanceTimersByTimeAsync(250)
    expect(tops()[1]).toBe(2)
    await vi.advanceTimersByTimeAsync(125)
    expect(tops()[2]).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(pixels().every(value => !value)).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(pixels()).toEqual(first)
    expect(g.bridge.rebuildPageContainer).toHaveBeenCalledTimes(builds)

    const unread = reply(7, 'The new answer')
    await g.update({ task, working: true, reply: unread })
    expect(g.box('title')?.content).toBe('OKOU')
    const held = sends.mock.calls.length
    await vi.advanceTimersByTimeAsync(4000)
    await g.update({ task, working: true, reply: unread })
    expect(sends).toHaveBeenCalledTimes(held)
    await g.tap()
    expect(g.box('body')?.content).toBe(unread.text)
    await g.update({ task, reply: unread })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(pixels()).toEqual(first)
    g.controller.close()
    const closed = sends.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(sends).toHaveBeenCalledTimes(closed)
  })

  it('keeps only one standby image in flight and discards missed poses when an unread reply arrives', async () => {
    const g = await setup(undefined, undefined, { working: true })
    let finish!: (result: ImageRawDataUpdateResult) => void
    const sends = g.bridge.updateImageRawData
    sends.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(16_000)
    expect(sends).toHaveBeenCalledTimes(1)
    await g.update({ working: true, reply: reply(1, 'Unread') })
    finish(ImageRawDataUpdateResult.sendFailed)
    await vi.advanceTimersByTimeAsync(2500)
    expect(sends).toHaveBeenCalledTimes(2)
    expect(g.box('title')?.content).toBe('OKOU')
    expect(g.error).not.toHaveBeenCalled()
  })

  it('opens the system exit confirmation from the root and gives the reader a fresh interval after dismissal', async () => {
    const g = await setup()
    await g.tap(Gesture.DOUBLE_CLICK_EVENT)
    expect(g.bridge.shutDownPageContainer).toHaveBeenCalledExactlyOnceWith(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    await g.tap(Gesture.FOREGROUND_EXIT_EVENT)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(g.box('title')).toBeUndefined()
  })

  it('scrolls only the latest reply, keeps its position on refresh, and switches to a new reply immediately', async () => {
    const g = await setup()
    const lines = Array.from({ length: 18 }, (_, i) => 'Line ' + (i + 1))
    const answer = reply(2, lines.join('\n'))
    await g.update({ reply: answer })
    const first = g.box('body')?.content
    expect(first).toBe(lines.slice(0, 8).join('\n'))
    expect(g.box('page-arrows')?.content).toBe('∨')
    await g.tap(Gesture.SCROLL_TOP_EVENT)
    expect(g.box('body')?.content).toBe(first)
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    const middle = g.box('body')?.content
    expect(middle).toBe(lines.slice(8, 16).join('\n'))
    expect(g.box('page-arrows')?.content).toBe('∧ ∨')
    await g.update({ reply: { ...answer }, working: true, task })
    expect(g.box('body')?.content).toBe(middle)
    await g.tap(Gesture.SCROLL_TOP_EVENT)
    expect(g.box('body')?.content).toBe(first)
    for (let n = 0; n < 4; n++) await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    expect(g.box('body')?.content).toMatch(/Line 18$/)
    expect(g.box('page-arrows')?.content).toBe('∧')
    await g.update({ reply: reply(3, 'New answer') })
    await g.tap(Gesture.SCROLL_TOP_EVENT)
    expect(g.box('body')?.content).toBe('New answer')
    expect(g.box('page-arrows')).toBeUndefined()
  })

  it('reads and turns the same reply through recording, sending, working and completion', async () => {
    const g = await setup()
    const answer = reply(1, Array.from({ length: 20 }, (_, i) => 'Line ' + i).join('\n'))
    await g.update({ reply: answer })
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    const selected = g.box('body')?.content
    expect(selected).toMatch(/^Line 8/)
    let delivered!: () => void
    g.send.mockImplementationOnce(() => new Promise(resolve => { delivered = () => resolve('sent') }))
    await g.tap()
    expect(g.box('body')?.content).toBe(selected)
    await g.frame()
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    expect(g.box('body')?.content).toMatch(/^Line 16/)
    expect(g.box('page-arrows')?.content).toBe('∧')
    expect(g.box('voice-status')?.content).toBe(listeningLabel(0))
    expect(g.bridge.audioControl.mock.calls).toEqual([[true, expect.anything()]])
    expect(g.send).not.toHaveBeenCalled()
    await g.tap()
    expect(g.box('voice-status')?.content).toBe('● Sending')
    await vi.advanceTimersByTimeAsync(30_000)
    const checkSending = async () => {
      expect(g.box('primary-hint')).toBeUndefined()
      expect(g.box('secondary-hint')).toBeUndefined()
      for (const action of [Gesture.CLICK_EVENT, Gesture.DOUBLE_CLICK_EVENT, Gesture.LONG_PRESS_EVENT]) {
        await g.tap(action)
        expect(g.box('voice-status')?.content).toBe('● Sending')
        expect(g.options()).toBeUndefined()
      }
      expect(g.bridge.shutDownPageContainer).not.toHaveBeenCalled()
      expect(g.send).toHaveBeenCalledTimes(1)
      expect(g.refresh).not.toHaveBeenCalled()
    }
    await checkSending()
    expect(g.box('body')?.content).toMatch(/^Line 16/)
    await g.tap(Gesture.SCROLL_TOP_EVENT)
    expect(g.box('body')?.content).toBe(selected)
    expect(g.box('page-arrows')?.content).toBe('∧ ∨')
    expect(g.send).toHaveBeenCalledTimes(1)
    await g.update({ reply: answer, pending: true })
    delivered()
    await vi.advanceTimersByTimeAsync(0)
    expect(g.box('body')?.content).toBe(selected)
    await checkSending()
    await g.tap(Gesture.SCROLL_TOP_EVENT)
    expect(g.box('page-arrows')?.content).toBe('∨')
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    await g.update({ reply: answer, working: true, task })
    expect(g.box('voice-status')?.content).toBe('● Working')
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    expect(g.box('body')?.content).toBe(selected)
    const finished = reply(3, 'Done.')
    await g.update({ reply: finished, working: true, task })
    expect(g.box('body')?.content).toBe('Done.')
    await g.update({ reply: finished })
    expect(g.box('voice-status')).toBeUndefined()
    expect(g.box('body')?.content).toBe('Done.')
  })

  it('stops writing to the lens after system exit and redraws the current state on return', async () => {
    const g = await setup()
    await g.update({ task })
    await g.tap(Gesture.SYSTEM_EXIT_EVENT)
    const writes = g.bridge.textContainerUpgrade.mock.calls.length
    await g.update({ reply: reply(1, 'Arrived after exit') })
    await vi.advanceTimersByTimeAsync(3000)
    expect(g.bridge.textContainerUpgrade).toHaveBeenCalledTimes(writes)
    await g.tap(Gesture.FOREGROUND_ENTER_EVENT)
    expect(g.box('body')?.content).toBe('Arrived after exit')
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
  })

  it('places visible glyphs at all four screen edges in the reader, recorder and menu', async () => {
    const g = await setup()
    const corners = (primary: string, secondary: string, status: string) => {
      expect(g.box('title')).toMatchObject({ xPosition: 0, yPosition: 0 })
      expect(g.box('voice-status')).toMatchObject({ content: status, xPosition: 576 - getTextWidth(status), yPosition: 0 })
      const left = g.box('primary-hint')!, right = g.box('secondary-hint')!
      expect(left).toMatchObject({ content: primary, xPosition: 0, yPosition: 261 })
      expect(right).toMatchObject({ content: secondary, xPosition: 576 - getTextWidth(secondary), yPosition: 261 })
      expect(left.width!).toBeLessThan(right.xPosition!)
      expect(right.yPosition! + right.height!).toBe(288)
    }
    await g.update({ working: true, task, reply: reply(1, '中'.repeat(600)) })
    corners('Tap to speak', 'Hold: menu', '● Working')
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.tap(Gesture.DOUBLE_CLICK_EVENT)
    await vi.advanceTimersByTimeAsync(30_000)
    corners('Tap to select', 'Swipe: choose · Hold: back', '● Working')
    expect(g.box('page-arrows')).toBeUndefined()
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.tap()
    await g.tap(Gesture.SCROLL_BOTTOM_EVENT)
    corners('Tap to send', 'Hold: discard', listeningLabel(0))
    const arrows = g.box('page-arrows')!
    expect(arrows.content).toBe('∧ ∨')
    expect(Math.abs(arrows.xPosition! + getTextWidth(arrows.content!) / 2 - 288)).toBeLessThanOrEqual(0.5)
    expect(arrows.yPosition).toBe(g.box('primary-hint')!.yPosition)
    expect(arrows.xPosition!).toBeGreaterThan(g.box('primary-hint')!.width!)
    expect(arrows.xPosition! + arrows.width!).toBeLessThan(g.box('secondary-hint')!.xPosition!)
  })

  it('uses the selected native menu action and never cancels a replacement task', async () => {
    const g = await setup()
    await g.update({ task })
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.tap(Gesture.LONG_PRESS_RELEASE_EVENT)
    expect(g.options()).toEqual(['Cancel current task', 'Back to main menu', 'Back to Okou'])
    await g.update({ task: { ...task, id: 'next' } })
    await g.select()
    expect(g.cancel).not.toHaveBeenCalled()
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.select()
    expect(g.cancel).toHaveBeenCalledExactlyOnceWith('bound', { ...task, id: 'next' })
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.select(2)
    expect(g.box('title')?.content).toBe('OKOU')
    expect(g.bridge.shutDownPageContainer).not.toHaveBeenCalled()
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.select(1)
    expect(g.bridge.shutDownPageContainer).toHaveBeenCalledExactlyOnceWith(0)
    expect(g.bridge.audioControl).not.toHaveBeenCalled()
  })
})

describe('glasses microphone', () => {
  it('completes a submitted recording when a second gesture arrives while the microphone is closing', async () => {
    let closed!: () => void
    const g = await setup(undefined, () => new Promise<boolean>(resolve => { closed = () => resolve(true) }))
    await g.tap(); await g.frame(); await g.tap()
    expect(g.box('voice-status')?.content).toBe('● Sending')
    expect(g.box('primary-hint')).toBeUndefined()
    expect(g.box('secondary-hint')).toBeUndefined()
    await g.tap(Gesture.DOUBLE_CLICK_EVENT)
    closed()
    await vi.advanceTimersByTimeAsync(0)
    expect(g.chunks.map(chunk => chunk.samples)).toEqual([2])
    expect(g.bridge.shutDownPageContainer).not.toHaveBeenCalled()
  })

  it('sends the captured PCM once on tap and returns to the reader', async () => {
    const g = await setup()
    await g.frame()
    expect(g.bridge.audioControl).not.toHaveBeenCalled()
    await g.tap()
    expect(g.box('voice-status')?.content).toBe('● Listening ００:００')
    expect(g.box('body')?.content).toBe('')
    await g.frame(); await g.frame()
    await g.tap()
    expect(g.send).toHaveBeenCalledTimes(1)
    const [thread] = g.send.mock.calls[0]!
    expect(thread).toBe('bound')
    expect(g.chunks).toMatchObject([{ offset: 0, samples: 4, preSkip: 312 }])
    expect(g.chunks[0].packets).toHaveLength(1)
    expect(g.bridge.audioControl).toHaveBeenLastCalledWith(false)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    await g.update({ reply: reply(1, 'Answer') })
    expect(g.box('body')?.content).toBe('Answer')
  })

  it('keeps recording past one minute and discards on request', async () => {
    const g = await setup()
    await g.tap(); await g.frame()
    await g.update({ reply: reply(1, 'Arrived during recording') })
    expect(g.box('voice-status')?.yPosition).toBe(g.box('title')?.yPosition)
    expect(g.box('voice-status')?.xPosition).toBeGreaterThan(g.box('title')!.xPosition!)
    await g.tap(Gesture.DOUBLE_CLICK_EVENT)
    await vi.advanceTimersByTimeAsync(65_000)
    expect(g.bridge.audioControl).toHaveBeenCalledTimes(1)
    expect(g.box('voice-status')?.content).toBe(listeningLabel(0))
    await g.tap(Gesture.LONG_PRESS_EVENT)
    expect(g.box('body')?.content).toBe('Arrived during recording')
    expect(g.bridge.audioControl).toHaveBeenLastCalledWith(false)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(g.page().imageObject).toBeUndefined()
    expect(g.send).not.toHaveBeenCalled()
  })

  it('discards a staged prefix on hold without sending a message', async () => {
    const g = await setup()
    await g.tap()
    await g.emit({ audioEvent: { audioPcm: new Uint8Array(160_000) } } as EvenHubEvent)
    expect(g.chunks).toHaveLength(1)
    await g.tap(Gesture.LONG_PRESS_EVENT)
    expect(g.chunks[1]).toMatchObject({ recordingId: g.chunks[0].recordingId, offset: 250, packets: [], discard: true })
    expect(g.send).not.toHaveBeenCalled()
  })

  it('updates the anchored listening clock from captured PCM without rebuilding the page', async () => {
    const g = await setup()
    await g.tap()
    await g.frame()
    await g.tap(Gesture.LONG_PRESS_EVENT)
    await g.tap()
    const start = g.box('voice-status')!
    expect(start.content).toBe('● Listening ００:００')
    const builds = g.bridge.rebuildPageContainer.mock.calls.length
    const packet = (length: number) => g.emit({ audioEvent: { audioPcm: new Uint8Array(length) } } as EvenHubEvent)
    await packet(31_999)
    expect(start.content).toBe('● Listening ００:００')
    await packet(1)
    expect(start.content).toBe('● Listening ００:０１')
    expect(start.textColor).toBe(2)
    expect(g.box('primary-hint')?.content).toBe('Tap to send')
    expect(g.box('secondary-hint')?.yPosition).toBe(261)
    await packet(58 * 32_000)
    expect(start.content).toBe('● Listening ００:５９')
    await packet(32_000)
    expect(start.content).toBe('● Listening ０１:００')
    expect(start.textColor).toBe(4)
    expect(g.box('voice-status')).toBe(start)
    expect(g.bridge.rebuildPageContainer).toHaveBeenCalledTimes(builds)
    expect(listeningLabel(5999)).toBe('● Listening ９９:５９')
    expect(listeningLabel(6000)).toBe('● Listening １００:００')
  })

  it('sends the beginning and end of a take across the old cutoff', async () => {
    const g = await setup()
    await g.tap(); await g.frame()
    await vi.advanceTimersByTimeAsync(61_000)
    await g.frame(); await g.tap()
    expect(g.send).toHaveBeenCalledTimes(1)
    expect(g.chunks.map(chunk => chunk.samples)).toEqual([4])
  })

  it('keeps the whole recording available to an explicit send while the lens exits', async () => {
    const g = await setup()
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    g.send.mockImplementationOnce(async (_thread, audio) => {
      await paused
      await audio.finishUpload()
      return 'sent'
    })
    await g.tap(); await g.frame(); await g.tap()
    expect(g.box('voice-status')?.content).toBe('● Sending')
    expect(g.box('voice-status')?.yPosition).toBe(0)
    expect(g.box('secondary-hint')).toBeUndefined()
    expect(g.box('page-arrows')).toBeUndefined()
    await g.tap(Gesture.SYSTEM_EXIT_EVENT)
    resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(g.chunks.map(chunk => chunk.samples)).toEqual([2])
    expect(g.send).toHaveBeenCalledTimes(1)
  })

  it('closes an opening microphone when the workspace changes or the wearer holds to discard', async () => {
    let release!: () => void
    const g = await setup(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
    await g.tap()
    await g.update({ thread: 'other-workspace' })
    release()
    await g.frame()
    expect(g.bridge.audioControl).toHaveBeenLastCalledWith(false)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    await g.tap()
    expect(g.box('secondary-hint')?.content).toBe('Hold: discard')
    await g.tap(Gesture.LONG_PRESS_EVENT)
    release()
    await g.frame()
    expect(g.bridge.audioControl).toHaveBeenLastCalledWith(false)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    expect(g.send).not.toHaveBeenCalled()
  })

  it('keeps a failed send available until the wearer retries or holds to discard', async () => {
    const g = await setup()
    g.send.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline'))
    await g.tap(); await g.frame(); await g.tap()
    await vi.advanceTimersByTimeAsync(30_000)
    await g.tap(Gesture.DOUBLE_CLICK_EVENT)
    expect(g.box('voice-status')?.content).toBe('Send failed')
    expect(g.box('secondary-hint')?.content).toBe('Hold: discard')
    await g.tap()
    expect(g.send.mock.calls[1]![1]).toBe(g.send.mock.calls[0]![1])
    await g.tap(Gesture.LONG_PRESS_EVENT)
    expect(g.box('primary-hint')?.content).toBe('Tap to speak')
    expect(g.send).toHaveBeenCalledTimes(2)
    expect(g.bridge.shutDownPageContainer).not.toHaveBeenCalled()
  })
})
