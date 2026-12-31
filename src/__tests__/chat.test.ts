import { UnsecuredJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, OkouApiClient } from '../api/client'
import { CHAT_SCOPES, DEVICE_SCOPE, MCP_URL } from '../config'
import { DeviceStore } from '../store'
import { DeviceChat, initialChat, type ChatState } from '../sync/engine'
import { startRecording } from '../lens/audio'
import { LENS_CONTEXT } from '../lens/display'
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk'
import { createDecoder } from 'libopus-wasm'
import { RecordedVoice, type VoiceChunk } from '../lens/recording'
import { readHistory } from '../sync/messages'
import { watchThread } from '../sync/realtime'
import type { ChatEventRow } from '../types'
import { rpc, toolResult } from './mcp-fixture'

vi.mock('../sync/realtime', () => ({ watchThread: vi.fn(() => () => {}) }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

const api = () => new OkouApiClient(async () => 'fixture-bearer', new AbortController().signal)
const identity = () => ({ userId: 'user_' + crypto.randomUUID(), orgId: 'org_fixture' })
function row(chatThreadId: string, seqId: number, fields: Partial<ChatEventRow> = {}): ChatEventRow {
  return { id: crypto.randomUUID(), chatThreadId, seqId, runId: null, revokesEventId: null,
    eventType: 'output.message', payload: { content: 'Hello' }, createdAt: new Date().toISOString(), ...fields }
}
function page(init: RequestInit, rows: ChatEventRow[], last = rows.at(-1), hasMore = false, snapshot: object | null = null) {
  return toolResult(init, { snapshot, hasMore,
    rows: rows.map(({ id: eventId, chatThreadId: threadId, ...event }) => ({ eventId, threadId, ...event })),
    cursor: { lastSeqId: last?.seqId ?? 0, lastEventId: last?.id ?? null } })
}
function tool(url: string, init: RequestInit) {
  expect(url).toBe(MCP_URL)
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' })
  const message = rpc(init)
  const headers = new Headers(init.headers)
  expect(headers.get('authorization')).toMatch(/^Bearer /)
  expect(headers.get('mcp-name')).toBe(message.params.name)
  expect(headers.get('mcp-method')).toBe('tools/call')
  expect(message).toMatchObject({ jsonrpc: '2.0', method: 'tools/call' })
  expect(message.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(headers.get('mcp-protocol-version'))
  return message.params
}

describe('fixed conversation', () => {
  it('uses the same reserved UUID after a lost create response, including concurrent opens', async () => {
    const owner = identity(), ids: string[] = []
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      expect(call.name).toBe('create_chat_thread')
      ids.push(String(call.arguments.clientThreadId))
      if (ids.length === 1) throw new TypeError('Lost response')
      return toolResult(init, { threadId: call.arguments.clientThreadId })
    })
    vi.stubGlobal('fetch', fetch)
    await expect(new DeviceStore(owner).fixedThread(api())).rejects.toThrow('Lost')
    const actual = await Promise.all([new DeviceStore(owner).fixedThread(api()), new DeviceStore(owner).fixedThread(api())])
    expect(new Set([...ids, ...actual]).size).toBe(1)
    expect(await new DeviceStore(owner).fixedThread(api())).toBe(ids[0])
  })

  it('isolates workspace bindings and replaces a thread only on a confirmed MCP thread miss', async () => {
    const owner = identity(), created: string[] = []
    let failure: number | string = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      if (call.name === 'create_chat_thread') {
        const id = String(call.arguments.clientThreadId)
        expect(call.arguments.title).toBe('Even G2')
        created.push(id)
        return toolResult(init, { threadId: id })
      }
      expect(call.name).toBe('get_chat_messages')
      if (failure && call.arguments.threadId === created[0]) {
        return typeof failure === 'number' ? new Response(null, { status: failure })
          : toolResult(init, { error: { code: failure } }, true)
      }
      return page(init, [])
    })
    let state: ChatState = initialChat
    const chat = new DeviceChat(owner, async () => 'fixture', s => { state = s })
    try {
      await chat.refresh()
      const first = state.thread
      for (failure of [503, 401, 404, 'FORBIDDEN']) {
        await chat.refresh()
        expect(state.error).toContain('get_chat_messages')
        expect(created).toEqual([first])
      }
      failure = 'NOT_FOUND'
      await chat.refresh()
      expect(state.error).toBeNull()
      expect(state.thread).toBe(created[1])
      await new DeviceStore({ ...owner, orgId: 'org_other' }).fixedThread(api())
      expect(new Set(created).size).toBe(3)
    } finally { chat.close() }
  })
})

describe('single-thread reader', () => {
  it('combines the native archive and MCP event rows and follows the paired cursor', async () => {
    const id = crypto.randomUUID(), pending = crypto.randomUUID()
    const a = row(id, 12), b = row(id, 19, { eventType: 'input.prompt', revokesEventId: pending })
    const signed = 'https://storage.example/fixture'
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
      if (String(url) === signed) {
        expect(init.credentials).toBe('omit')
        expect(init.headers).toBeUndefined()
        return new Response(JSON.stringify(a) + '\n')
      }
      const call = tool(String(url), init)
      expect(call.name).toBe('get_chat_messages')
      if (call.arguments.sinceSeqId === undefined) return page(init, [b], b, true, { url: signed, lastEventId: a.id, lastSeqId: 12 })
      expect(call.arguments).toMatchObject({ threadId: id, sinceSeqId: 19, sinceEventId: b.id })
      return page(init, [], b)
    })
    const history = await readHistory(api(), id, null)
    expect(history.reply).toEqual({ id: a.id, seqId: 12, text: 'Hello' })
    expect(history.task).toEqual({ kind: 'event', id: b.id })
    expect(history.facts.at(-1)?.revokesEventId).toBe(pending)
  })

  it('renews an unavailable signed archive and keeps the snapshot cursor when history was compacted', async () => {
    const id = crypto.randomUUID(), history = row(id, 1), signed = 'https://storage.example/archive'
    let pointers = 0
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
      if (String(url) === signed + '1') throw new TypeError('Failed to fetch')
      if (String(url) === signed + '2') return new Response(JSON.stringify(history) + '\n')
      const call = tool(String(url), init)
      expect(call.arguments.sinceSeqId).toBeUndefined()
      return page(init, [], history, false, { url: signed + ++pointers, lastEventId: history.id, lastSeqId: 1 })
    })
    expect((await readHistory(api(), id, null)).reply).toEqual({ id: history.id, seqId: 1, text: 'Hello' })
    expect(pointers).toBe(2)
  })

  it('keeps the last assistant text beyond 200 events and resolves a queued input recalled after compaction', async () => {
    const id = crypto.randomUUID(), a = row(id, 1), b = row(id, 2, { payload: { content: '**Second**' } })
    const queued = Array.from({ length: 250 }, (_, i) => row(id, i + 3, { eventType: i === 249 ? 'input.prompt' : 'input.budget',
      payload: { userMessage: { parts: [{ type: 'text', text: 'Private user prompt' }] } } }))
    const signed = 'https://storage.example/archive', archive = [a, b, ...queued]
    const tail: ChatEventRow[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url) === signed) return new Response(archive.map(r => JSON.stringify(r)).join('\n') + '\n')
      const from = tool(url, init).arguments.sinceSeqId
      const end = tail.at(-1) ?? queued.at(-1)!
      return page(init, tail.filter(r => r.seqId > Number(from ?? 0)), end, false,
        from === undefined ? { url: signed, lastSeqId: queued.at(-1)!.seqId, lastEventId: queued.at(-1)!.id } : null)
    })
    const initial = await readHistory(api(), id, null)
    expect(initial.reply?.text).toBe('Second')
    expect(JSON.stringify(initial.facts)).not.toContain('Private user prompt')
    expect(initial.task?.id).toBe(queued.at(-1)!.id)
    tail.push(row(id, 253, { eventType: 'control.revoke', revokesEventId: queued.at(-1)!.id }),
      row(id, 254, { eventType: 'output.error', payload: { error: 'System error' } }))
    const recalled = await readHistory(api(), id, initial)
    expect(recalled.reply).toEqual({ id: b.id, seqId: 2, text: 'Second' })
    expect(recalled.task).toBeNull()
    expect(recalled.working).toBe(false)
    expect(recalled.cursor.lastEventId).toBe(tail[1].id)
  })

  it('reports a persistently blocked archive without skipping rows or reopening from zero', async () => {
    const id = crypto.randomUUID(), history = row(id, 1), signed = 'https://storage.example/blocked'
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
      if (String(url) === signed) throw new TypeError('Failed to fetch')
      expect(tool(String(url), init).arguments.sinceSeqId).toBeUndefined()
      return page(init, [], history, false, { url: signed, lastEventId: history.id, lastSeqId: 1 })
    })
    await expect(readHistory(api(), id, null)).rejects.toThrow('chat history snapshot (network or cross-origin access)')
  })

  it('rebuilds an expired cursor and rejects a row belonging to another thread', async () => {
    const id = crypto.randomUUID(), old = row(id, 1)
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      return call.arguments.sinceEventId ? toolResult(init, { error: { code: 'CHAT_EVENTS_EXPIRED' } }, true)
        : page(init, [row(crypto.randomUUID(), 2)])
    })
    vi.stubGlobal('fetch', fetch)
    await expect(readHistory(api(), id, { facts: [], reply: null, task: null, working: false, cursor: { lastSeqId: 1, lastEventId: old.id } })).rejects.toThrow('Invalid chat history')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('cancel current task', () => {
  it('calls the matching tool only for the current run or queued input in the bound conversation', async () => {
    const runId = crypto.randomUUID(), eventId = crypto.randomUUID()
    const controls: object[] = []
    let thread = '', rows: ChatEventRow[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      if (call.name === 'create_chat_thread') {
        thread = String(call.arguments.clientThreadId)
        rows = [row(thread, 1, { runId, eventType: 'input.prompt' }), row(thread, 2, { id: eventId, eventType: 'input.prompt' })]
        return toolResult(init, { threadId: thread })
      }
      if (call.name === 'get_chat_messages') return page(init, rows.filter(r => r.seqId > Number(call.arguments.sinceSeqId ?? 0)), rows.at(-1))
      controls.push({ name: call.name, args: call.arguments })
      rows.push(call.name === 'cancel_run' ? row(thread, 3, { runId, eventType: 'control.interrupt' })
        : row(thread, 4, { revokesEventId: eventId, eventType: 'control.revoke' }))
      return toolResult(init, {})
    })
    let scope = CHAT_SCOPES.join(' ')
    const chat = new DeviceChat(identity(), async () => new UnsecuredJWT({ scope }).encode(), () => {})
    try {
      await chat.refresh()
      await expect(chat.cancelTask('other-thread', { kind: 'run', id: runId })).rejects.toThrow()
      await chat.cancelTask(thread, { kind: 'event', id: eventId })
      await expect(chat.cancelTask(thread, { kind: 'run', id: runId })).rejects.toThrow('sign in again to grant permission')
      expect(controls).toHaveLength(0)
      scope = DEVICE_SCOPE
      await chat.cancelTask(thread, { kind: 'run', id: runId })
      await chat.refresh()
      await chat.cancelTask(thread, { kind: 'run', id: runId })
      await chat.cancelTask(thread, { kind: 'event', id: eventId })
      await chat.refresh()
      await chat.cancelTask(thread, { kind: 'event', id: eventId })
      expect(controls).toEqual([
        { name: 'cancel_run', args: { runId } }, { name: 'revoke_queued_message', args: { threadId: thread, eventId } },
      ])
    } finally { chat.close() }
  })
})

describe('voice delivery', () => {
  it('uploads while recording, keeps the last batch on a lost receipt and sends long clips in order', async () => {
    const files = [crypto.randomUUID(), crypto.randomUUID()]
    const sends: unknown[] = [], chunks: VoiceChunk[] = []
    let lostFinalReceipt = false
    let thread = ''
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const { name, arguments: args } = tool(url, init)
      if (name === 'create_chat_thread') { thread = String(args.clientThreadId); return toolResult(init, { threadId: thread }) }
      if (name === 'get_chat_messages') return page(init, [])
      if (name === 'upload_voice_chunk') {
        const chunk = args as unknown as VoiceChunk
        chunks.push(chunk)
        const offset = chunk.offset + chunk.packets.length
        if (!chunk.samples) return toolResult(init, { offset })
        const secondClip = chunk.recordingId !== chunks[0].recordingId
        if (secondClip && !lostFinalReceipt) {
          lostFinalReceipt = true
          throw new TypeError('Lost final receipt')
        }
        return toolResult(init, { offset, fileId: files[secondClip ? 1 : 0] })
      }
      expect(name).toBe('send_chat_message')
      sends.push(args.userMessage)
      return toolResult(init, { threadId: thread, eventId: args.clientEventId })
    })
    let listener!: (event: EvenHubEvent) => void
    const bridge = { audioControl: async () => true, onEvenHubEvent: (handler: typeof listener) => {
      listener = handler
      return () => {}
    } } as unknown as EvenAppBridge
    const chat = new DeviceChat(identity(), async () => 'fixture', () => {})
    try {
      await chat.refresh()
      const recorder = await startRecording(bridge, await chat.createRecording(thread))
      const feed = (bytes: Uint8Array) => listener({ audioEvent: { audioPcm: bytes } } as EvenHubEvent)
      feed(new Uint8Array(159_999))
      expect(chunks).toHaveLength(0)
      feed(Uint8Array.of(1))
      await vi.waitFor(() => expect(chunks).toHaveLength(1))
      expect(chunks[0].packets).toHaveLength(250)
      expect(chunks[0].samples).toBeUndefined()
      expect(sends).toHaveLength(0)
      for (let i = 1; i < 168; i++) feed(new Uint8Array(160_000))
      feed(Uint8Array.of(213, 47))
      const draft = (await recorder.stop())!
      await expect(chat.sendVoice(thread, draft)).rejects.toThrow('Lost final receipt')
      expect(sends).toHaveLength(0)
      await expect(chat.sendVoice(thread, draft)).resolves.toBe('sent')
      expect(chunks).toHaveLength(171)
      const first = chunks[0].recordingId, second = chunks[162].recordingId
      expect(first).not.toBe(second)
      for (let i = 0; i < 168; i++) {
        expect(chunks[i].recordingId).toBe(i < 162 ? first : second)
        expect(chunks[i].offset).toBe((i % 162) * 250)
        expect(chunks[i].packets).toHaveLength(250)
        expect(chunks[i].samples).toBeUndefined()
      }
      expect(chunks[168]).toMatchObject({ recordingId: first, samples: 810 * 16_000, offset: 40500 })
      expect(chunks[169]).toMatchObject({ recordingId: second, samples: 480001, offset: 1500 })
      expect(chunks[170]).toEqual(chunks[169])
      expect(sends).toEqual([{ version: 1, parts: [
        ...files.map(fileId => ({ type: 'voice', clips: [{ fileId }] })), { type: 'additional_info', text: LENS_CONTEXT },
      ] }])
    } finally { chat.close() }
  }, 30_000)

  it('serializes a slow prefix, replays it exactly and flushes the codec delay for a split sample', async () => {
    const chunks: VoiceChunk[] = []
    const fileId = crypto.randomUUID()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const audio = await RecordedVoice.create(async chunk => {
      chunks.push(chunk)
      if (chunks.length === 1) { await held; throw new Error('Offline') }
      return { offset: chunk.offset + chunk.packets.length, fileId: chunk.samples ? fileId : undefined }
    })
    const pcm = Int16Array.from({ length: 160_300 }, (_, i) => 15000 * Math.sin(i / 6))
    const bytes = new Uint8Array(pcm.buffer)
    audio.append(bytes.subarray(0, 639))
    audio.append(bytes.subarray(639))
    audio.stop()
    const pending = audio.finishUpload()
    expect(chunks).toHaveLength(1)
    release()
    await expect(pending).resolves.toEqual([fileId])
    expect(chunks[1]).toEqual(chunks[0])
    expect(chunks.map(chunk => chunk.offset)).toEqual([0, 0, 250, 500])
    expect(chunks[3]).toMatchObject({ samples: pcm.length, preSkip: 312 })
    expect(chunks[3].packets).toHaveLength(2)
    const decoder = await createDecoder({ sampleRate: 16_000, channels: 1 })
    try {
      const decoded = chunks[1].packets.slice(0, 4).map(packet =>
        decoder.decode(Uint8Array.from(atob(packet), c => c.charCodeAt(0))))
      expect(decoded.every(frame => frame.length === 320)).toBe(true)
      expect(decoded[3].some(sample => Math.abs(sample) > 1000)).toBe(true)
    } finally { decoder.free() }
  })

  it('restores an expired prefix once on Send without changing the clip ID', async () => {
    const fileId = crypto.randomUUID(), chunks: VoiceChunk[] = []
    const audio = await RecordedVoice.create(async chunk => {
      chunks.push(chunk)
      if (chunk.samples && chunks.length === 2) throw new ApiError('upload_voice_chunk', null, 'CONFLICT')
      return { offset: chunk.offset + chunk.packets.length, fileId: chunk.samples ? fileId : undefined }
    })
    audio.append(new Uint8Array(160_000))
    audio.stop()
    await expect(audio.finishUpload()).resolves.toEqual([fileId])
    expect(chunks.map(chunk => chunk.offset)).toEqual([0, 250, 0, 250])
    expect(chunks.slice(2)).toEqual(chunks.slice(0, 2))
    expect(chunks[1]).toMatchObject({ samples: 80_000, preSkip: 312 })
    expect(chunks[1].packets).toHaveLength(1)
  })

  it('stops draining queued audio when discarded during an upload', async () => {
    let acknowledge!: () => void
    const held = new Promise<void>(resolve => { acknowledge = resolve })
    const chunks: VoiceChunk[] = []
    const audio = await RecordedVoice.create(async chunk => {
      chunks.push(chunk)
      await held
      return { offset: chunk.discard ? 0 : 250 }
    })
    audio.append(new Uint8Array(320_000))
    const discarded = audio.discard()
    acknowledge()
    await discarded
    expect(chunks).toHaveLength(2)
    expect(chunks[1]).toMatchObject({ recordingId: chunks[0].recordingId, discard: true, packets: [], offset: 250 })
  })

  it('rejects an invalid receipt before marking the clip complete', async () => {
    const fileId = crypto.randomUUID()
    const upload = vi.fn().mockResolvedValueOnce({ offset: 2, fileId }).mockResolvedValueOnce({ offset: 1 })
      .mockResolvedValue({ offset: 1, fileId })
    const audio = await RecordedVoice.create(upload)
    audio.append(new Uint8Array(4))
    audio.stop()
    await expect(audio.finishUpload()).rejects.toThrow('receipt')
    await expect(audio.finishUpload()).rejects.toThrow('receipt')
    await expect(audio.finishUpload()).resolves.toEqual([fileId])
    expect(upload.mock.calls[2]).toEqual(upload.mock.calls[0])
  })

  it('keeps an accepted send working until its own event arrives and reconciles a promoted server event without a second send', async () => {
    const owner = identity(), file = crypto.randomUUID(), run = crypto.randomUUID()
    let event = ''
    const inputs: string[] = []
    let thread = '', state = initialChat
    const rows: ChatEventRow[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      if (call.name === 'create_chat_thread') {
        thread = String(call.arguments.clientThreadId)
        rows.push(row(thread, 1, { payload: { content: 'Previous reply' } }))
        return toolResult(init, { threadId: thread })
      }
      if (call.name === 'get_chat_messages') return page(init, rows.filter(r => r.seqId > Number(call.arguments.sinceSeqId ?? 0)), rows.at(-1))
      if (call.name === 'upload_voice_chunk') return toolResult(init, { offset: 1, fileId: file })
      expect(call.name).toBe('send_chat_message')
      inputs.push(String(call.arguments.clientEventId))
      return toolResult(init, { threadId: thread, eventId: event })
    })
    const chat = new DeviceChat(owner, async () => 'fixture', s => { state = s })
    try {
      await chat.refresh()
      const audio = await chat.createRecording(thread)
      audio.append(new Uint8Array(4))
      audio.stop()
      event = audio.clientEventId
      expect(await chat.sendVoice(thread, audio)).toBe('sent')
      expect(await chat.sendVoice(thread, audio)).toBe('sent')
      rows.push(row(thread, 2, { eventType: 'usage.recorded' }))
      await chat.refresh()
      expect(state).toMatchObject({ working: true, pending: false, reply: { text: 'Previous reply' } })
      rows.push(row(thread, 3, { runId: run, eventType: 'input.prompt', revokesEventId: event }))
      await chat.refresh()
      expect(state.task).toEqual({ kind: 'run', id: run })
      rows.push(row(thread, 4, { runId: run, eventType: 'run.completed' }))
      await chat.refresh()
      expect(state).toMatchObject({ working: false, task: null, reply: { text: 'Previous reply' } })
      expect(await chat.sendVoice(thread, audio)).toBe('sent')
      expect(inputs).toEqual([event])
    } finally { chat.close() }
  })

  it('retries the exact send after a lost response in the same launch and rebuilds from server events on reopening', async () => {
    const owner = identity(), file = crypto.randomUUID()
    let thread = '', uploads = 0, rows: ChatEventRow[] = []
    const sends: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = tool(url, init)
      switch (call.name) {
        case 'create_chat_thread':
          thread = String(call.arguments.clientThreadId)
          return toolResult(init, { threadId: thread })
        case 'get_chat_messages':
          return page(init, rows.filter(r => r.seqId > Number(call.arguments.sinceSeqId ?? 0)), rows.at(-1))
        case 'upload_voice_chunk':
          uploads++
          expect(call.arguments).toMatchObject({ samples: 2, offset: 0, preSkip: 312 })
          return toolResult(init, { offset: 1, fileId: file })
        case 'send_chat_message':
          sends.push(call.arguments)
          throw new TypeError('Lost response')
        default: throw new Error('Unexpected tool ' + call.name)
      }
    })
    let state: ChatState = initialChat
    const open = () => new DeviceChat(owner, async () => 'fixture', (s) => { state = s })
    let chat = open()
    try {
      await chat.refresh()
      const audio = await chat.createRecording(thread)
      audio.append(new Uint8Array(4))
      audio.stop()
      await expect(chat.sendVoice(thread, audio)).resolves.toBe('pending')
      await chat.refresh()
      expect(state.pending).toBe(true)
      expect(sends).toHaveLength(1)
      expect(sends[0]).toEqual({ threadId: thread, clientEventId: audio.clientEventId,
        userMessage: { version: 1, parts: [{ type: 'voice', clips: [{ fileId: file }] },
          { type: 'additional_info', text: LENS_CONTEXT }] } })
      await chat.retryPending()
      expect(sends).toEqual([sends[0], sends[0]])
      expect(uploads).toBe(1)
      rows = [row(thread, 2, { eventType: 'input.prompt', revokesEventId: String(sends[0].clientEventId) }),
        row(thread, 3, { payload: { content: 'The reply' } })]
      chat.close()
      chat = open()
      await chat.refresh()
      await chat.retryPending()
      vi.mocked(watchThread).mock.calls.at(-1)![3]()
      await chat.refresh()
      expect(state.pending).toBe(false)
      expect(state.reply?.text).toBe('The reply')
      expect(sends).toHaveLength(2)
    } finally { chat.close() }
  })
})
