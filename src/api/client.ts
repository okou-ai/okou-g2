import { version } from '../../app.json'
import { MCP_URL } from '../config'

const protocol = '2026-07-28'
const clientMeta = {
  'io.modelcontextprotocol/protocolVersion': protocol,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'okou-g2', version },
}

type Tool = 'create_chat_thread' | 'get_chat_messages' | 'get_chat_realtime_token' | 'send_chat_message' |
  'revoke_queued_message' | 'cancel_run' | 'upload_voice_chunk'

export class ApiError extends Error {
  constructor(tool: Tool, readonly status: number | null, readonly code?: string) {
    super('Okou MCP ' + tool + (status ? ' returned HTTP ' + status : ' failed') + (code ? ' (' + code + ')' : ''))
  }

  get missingThread() { return this.status === null && (this.code === 'NOT_FOUND' || this.code === 'CHAT_THREAD_NOT_FOUND') }

  get rejected() {
    if (this.status !== null) return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 409 && this.status !== 429
    return ['BAD_REQUEST', 'INVALID_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'CHAT_THREAD_NOT_FOUND'].includes(this.code ?? '')
  }
}

export type TokenProvider = () => Promise<string>

type ToolReply<T> = {
  jsonrpc: string
  id: string
  error?: { code: number }
  result?: { isError?: boolean; structuredContent?: T & { error?: { code?: string } } }
}

export class OkouApiClient {
  constructor(readonly getToken: TokenProvider, readonly signal: AbortSignal) {}

  async call<T>(tool: Tool, args: object, accessToken?: string): Promise<T> {
    const token = accessToken ?? await this.getToken()
    this.signal.throwIfAborted()
    const id = crypto.randomUUID()
    const response = await fetch(MCP_URL, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: this.signal,
      headers: {
        authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'mcp-protocol-version': protocol, 'mcp-method': 'tools/call', 'mcp-name': tool,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args, _meta: clientMeta } }),
    }).catch((error: unknown) => {
      this.signal.throwIfAborted()
      if (error instanceof TypeError && typeof location !== 'undefined') {
        throw new Error(tool + ' could not reach api.okou.ai/mcp from ' + location.origin + '.', { cause: error })
      }
      throw error
    })
    if (!response.ok) throw new ApiError(tool, response.status)
    // Okou's stateless tools return a single JSON-RPC result with structured content.
    const reply = await response.json() as ToolReply<T>
    if (reply.jsonrpc !== '2.0' || reply.id !== id) throw new Error('Invalid MCP response')
    if (reply.error) throw new Error('Okou MCP rejected ' + tool + ' (' + reply.error.code + ')')
    if (reply.result?.isError) throw new ApiError(tool, null, reply.result.structuredContent?.error?.code)
    const body = reply.result?.structuredContent
    if (!body || typeof body !== 'object') throw new Error('Missing MCP tool result')
    return body
  }
}
