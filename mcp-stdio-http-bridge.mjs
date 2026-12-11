#!/usr/bin/env node
// stdio <-> MCP Streamable HTTP bridge. Dependencies are only needed for OAuth.
// Works for any MCP HTTP server (x64dbg, x32dbg, Malcat, ...): point it at the
// right URL/token via CLI args, nothing in this file is target-specific.
//
// Usage: node mcp-stdio-http-bridge.mjs <url> ["<HeaderName>: <HeaderValue>" | --oauth]
//        node mcp-stdio-http-bridge.mjs login [<url>]
//        node mcp-stdio-http-bridge.mjs setup <url>
//   node mcp-stdio-http-bridge.mjs http://127.0.0.1:9009/mcp
//   node mcp-stdio-http-bridge.mjs http://127.0.0.1:9094/ "Authorization: Bearer TOKEN"
//
// Optional env vars:
//   BRIDGE_PROBE_MS    reconnect probe interval while offline (default 5000, 0 = off)
//   BRIDGE_CONNECT_MS  timeout for a backend connect/initialize attempt (default 3000)
//   BRIDGE_STATUS_TOOL name of the local status tool (default "bridge_status", "" = none)
//   BRIDGE_TOOL_PREFIX prefix for <prefix>_call / <prefix>_list_tools (default: STATUS_TOOL minus "_status")
//   BRIDGE_CACHE_DIR   where the backend tool list is cached (default: .bridge-cache next to this script)
//
// v2.1: some clients (e.g. Cowork's device proxy) read tools/list only once and
// ignore notifications/tools/list_changed. Two mitigations:
//   * the last-known backend tool list is cached on disk and served while the
//     backend is offline, so the real tools are visible from session start;
//     calling one lazily connects to the backend once it is running;
//   * <prefix>_list_tools + <prefix>_call give a generic pass-through that works
//     even with a stale/empty tool list.
//
// OFFLINE-TOLERANT BEHAVIOUR (v2)
// If the backend is not running, the bridge no longer fails the MCP handshake.
// It answers `initialize` itself (advertising tools.listChanged), exposes only a
// local status tool, and probes the backend in the background. As soon as the
// backend is reachable it performs the real initialize against it and emits
// `notifications/tools/list_changed`, so the client can re-fetch the real tool
// list. If the backend goes away later, tool calls return a tool-level error
// (isError: true) instead of a JSON-RPC error, and the probe loop restarts.
// A backend restart (new Mcp-Session-Id, HTTP 404/400 on the old one) is handled
// with a transparent re-initialize and one retry.

import readline from 'node:readline'
import { createInterface as createPrompt } from 'node:readline/promises'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE_VERSION = '2.2.3'
const DISABLED_MESSAGE = 'This MCP server is disabled by MCP Bridge. Ask the user to explicitly re-enable it from the Manage-MCP-Servers interface before retrying.'
const [, , firstArg, secondArg, extraArg] = process.argv
const login = firstArg === 'login'
const setup = firstArg === 'setup'
let url = login || setup ? secondArg : firstArg
if (login && !url && process.stdin.isTTY) {
  const prompt = createPrompt({ input: process.stdin, output: process.stderr })
  try {
    url = (await prompt.question('HTTPS URL of the MCP server: ')).trim()
  } finally {
    prompt.close()
  }
}
const useOAuth = login || setup || secondArg === '--oauth'
const headerArg = useOAuth ? undefined : secondArg
if (!url || (useOAuth && extraArg !== undefined)) {
  process.stderr.write('Usage: node mcp-stdio-http-bridge.mjs <url> ["Header: Value" | --oauth]\n')
  process.stderr.write('       node mcp-stdio-http-bridge.mjs login [<url>]\n')
  process.stderr.write('       node mcp-stdio-http-bridge.mjs setup <url>\n')
  process.exit(1)
}

let oauth
let oauthInitialization
let browserLoginStarted = false
let browserLoginError
async function enableOAuth() {
  oauthInitialization ??= import('./backend/oauth.mjs')
    .catch((error) => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
      throw new Error('OAuth requires a checkout of the bridge repository with npm ci completed.')
    })
    .then(({ createOAuth }) => createOAuth(url, defaultInitParams()))
  oauth = await oauthInitialization
  return oauth
}

async function loginOrSetup() {
  try {
    await oauth.login({ openBrowser: true })
  } catch (error) {
    if (error.code !== 'BRIDGE_OAUTH_SETUP_REQUIRED') throw error
    await oauth.setup({ openBrowser: true })
  }
}

if (useOAuth) {
  try {
    await enableOAuth()
    if (login || setup) {
      if (setup) await oauth.setup({ openBrowser: true })
      else await loginOrSetup()
      process.stderr.write('OAuth credentials saved. The bridge can now connect.\n')
      process.exit(0)
    }
  } catch (error) {
    process.stderr.write(`[mcp-stdio-http-bridge] ${error.message}\n`)
    process.exit(1)
  }
}

let headerName = null
let headerValue = null
if (headerArg) {
  const sepIdx = headerArg.indexOf(':')
  if (sepIdx === -1) {
    process.stderr.write('Header argument must be of the form "Name: Value"\n')
    process.exit(1)
  }
  headerName = headerArg.slice(0, sepIdx).trim()
  headerValue = headerArg.slice(sepIdx + 1).trim()
}

const PROBE_MS = numEnv('BRIDGE_PROBE_MS', 5000)
const CONNECT_MS = numEnv('BRIDGE_CONNECT_MS', 3000)
const STATUS_TOOL = process.env.BRIDGE_STATUS_TOOL ?? 'bridge_status'
// Prefix for the other local tools (<prefix>_call, <prefix>_list_tools).
const PREFIX = process.env.BRIDGE_TOOL_PREFIX || (STATUS_TOOL ? STATUS_TOOL.replace(/_status$/, '') : 'bridge')
const CALL_TOOL = `${PREFIX}_call`
const LIST_TOOL = `${PREFIX}_list_tools`
const LOCAL_TOOLS = new Set([STATUS_TOOL, CALL_TOOL, LIST_TOOL].filter(Boolean))
const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = process.env.BRIDGE_CACHE_DIR || path.join(BRIDGE_DIR, '.bridge-cache')
const CACHE_FILE = path.join(CACHE_DIR, url.replace(/[^a-z0-9]+/gi, '_') + '.tools.json')
const DISABLED_FILE = path.join(BRIDGE_DIR, '.bridge-disabled', createHash('sha256').update(url).digest('hex'))
function numEnv(name, def) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v >= 0 ? v : def
}

// ---------------------------------------------------------------- state
let sessionId = null
let backendReady = false
let backendInit = null // backend's initialize result
let connecting = null // shared in-flight connect promise
let clientInitParams = null // params of the client's initialize
let clientInitialized = false // client sent notifications/initialized
let lastError = null
let probeTimer = null
let internalId = 0
let toolListRefresh = null

function log(...args) {
  process.stderr.write('[mcp-stdio-http-bridge] ' + args.join(' ') + '\n')
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function isRequest(m) {
  return m && typeof m.method === 'string' && Object.prototype.hasOwnProperty.call(m, 'id')
}

function reply(m, result) {
  send({ jsonrpc: '2.0', id: m.id, result })
}

function replyError(m, code, text) {
  if (m && Object.prototype.hasOwnProperty.call(m, 'id')) {
    send({ jsonrpc: '2.0', id: m.id, error: { code, message: text } })
  }
}

function notifyToolsChanged() {
  if (clientInitialized) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
}

class BridgeDisabled extends Error {}

function isDisabled() {
  return fs.existsSync(DISABLED_FILE)
}

function assertEnabled() {
  if (isDisabled()) throw new BridgeDisabled()
}

let wasDisabled = isDisabled()
fs.watchFile(DISABLED_FILE, { persistent: false, interval: 1000 }, () => {
  const disabled = isDisabled()
  if (disabled === wasDisabled) return
  wasDisabled = disabled
  if (disabled) stopProbe()
  else if (!backendReady) startProbe()
  notifyToolsChanged()
})

function describeFetchError(err) {
  if (err?.code === 'BRIDGE_OAUTH_LOGIN_REQUIRED') return err.message
  const code = err?.cause?.code || err?.code || err?.name
  if (code === 'ECONNREFUSED') return `backend not running or not listening at ${url} (connection refused)`
  if (code === 'TimeoutError' || code === 'AbortError') return `backend at ${url} did not answer in time`
  return `backend at ${url} unreachable: ${err?.message || code}`
}

// ---------------------------------------------------------------- HTTP helpers
async function postWithOAuth(init) {
  try {
    const response = await oauth.post(init, assertEnabled)
    if (response.ok && browserLoginError) {
      browserLoginStarted = false
      browserLoginError = undefined
    }
    return response
  } catch (error) {
    assertEnabled()
    if (error.code !== 'BRIDGE_OAUTH_LOGIN_REQUIRED' || process.env.BRIDGE_OAUTH_AUTO_LOGIN === '0') throw error
    if (!browserLoginStarted) {
      browserLoginStarted = true
      loginOrSetup().then(
        () => {
          browserLoginStarted = false
          log('OAuth credentials saved. The bridge will reconnect.')
        },
        (error) => {
          browserLoginError = error.message
          log(browserLoginError)
        }
      )
    }
    error.message = browserLoginError
      ? `OAuth login required: ${browserLoginError}`
      : 'OAuth login required: complete the sign-in in your browser. The bridge will reconnect automatically.'
    throw error
  }
}

async function post(message, { timeoutMs } = {}) {
  assertEnabled()
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (headerName) headers[headerName] = headerValue
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  if (oauth && message.method !== 'initialize' && backendInit?.protocolVersion) {
    headers['MCP-Protocol-Version'] = backendInit.protocolVersion
  }
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  }
  let res = oauth ? await postWithOAuth(init) : await fetch(url, init)
  if (!oauth && !headerName && url.startsWith('https:') && res.status === 401) {
    const challenge = res.headers.get('www-authenticate') || ''
    if (/(?:^|,\s*)Bearer\s/i.test(challenge) && /\bresource_metadata\s*=/i.test(challenge)) {
      await res.body?.cancel()
      await enableOAuth()
      res = await postWithOAuth(init)
    }
  }
  const newSession = res.headers.get('mcp-session-id')
  if (newSession) sessionId = newSession
  return res
}

// Calls onMessage(obj) for every JSON-RPC message in the response body.
async function readMessages(res, onMessage) {
  const contentType = res.headers.get('content-type') || ''
  const emit = (text) => {
    if (!text.trim()) return
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      log('non-JSON payload from backend:', text.slice(0, 200))
      return
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) onMessage(m)
  }

  if (contentType.includes('text/event-stream')) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let data = []
    const flushEvent = () => {
      if (data.length) emit(data.join('\n'))
      data = []
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '')
        buf = buf.slice(idx + 1)
        if (line === '') flushEvent()
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      }
    }
    if (buf.startsWith('data:')) data.push(buf.slice(5).trimStart())
    flushEvent()
  } else {
    emit(await res.text())
  }
}

// ---------------------------------------------------------------- backend lifecycle
function defaultInitParams() {
  return {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-stdio-http-bridge', version: BRIDGE_VERSION },
  }
}

function ensureBackend() {
  if (isDisabled()) return Promise.resolve(false)
  if (backendReady) return Promise.resolve(true)
  if (connecting) return connecting
  connecting = (async () => {
    sessionId = null
    const id = `bridge-init-${++internalId}`
    try {
      const res = await post(
        { jsonrpc: '2.0', id, method: 'initialize', params: clientInitParams || defaultInitParams() },
        { timeoutMs: CONNECT_MS }
      )
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status} on initialize: ${text.slice(0, 200)}`)
      }
      let result = null
      let error = null
      await readMessages(res, (m) => {
        if (m.id === id) {
          result = m.result ?? null
          error = m.error ?? null
        }
      })
      if (error) throw new Error(`initialize rejected: ${error.message || JSON.stringify(error)}`)
      if (!result) throw new Error('initialize returned no result')
      backendInit = result
      const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { timeoutMs: CONNECT_MS })
      await ack.text().catch(() => '')
      backendReady = true
      lastError = null
      stopProbe()
      warmCache() // fire-and-forget: keeps the on-disk tool list current
      log(`backend online at ${url}` + (result.serverInfo?.name ? ` (${result.serverInfo.name})` : ''))
      return true
    } catch (err) {
      if (!(err instanceof BridgeDisabled)) {
        lastError = err instanceof Error && !err.cause ? err.message : describeFetchError(err)
      }
      return false
    } finally {
      connecting = null
    }
  })()
  return connecting
}

function markOffline(reason) {
  const wasReady = backendReady
  backendReady = false
  sessionId = null
  lastError = reason
  if (wasReady) {
    log('backend went offline:', reason)
    notifyToolsChanged()
  }
  startProbe()
}

function startProbe() {
  if (probeTimer || !PROBE_MS || !clientInitParams || isDisabled()) return
  probeTimer = setInterval(async () => {
    if (backendReady) return stopProbe()
    if (await ensureBackend()) notifyToolsChanged()
  }, PROBE_MS)
}

function stopProbe() {
  if (probeTimer) clearInterval(probeTimer)
  probeTimer = null
}

// ---------------------------------------------------------------- local (offline) answers
function statusText() {
  if (!backendReady && lastError?.startsWith('OAuth login required:')) {
    return `AUTH_REQUIRED: ${lastError}`
  }
  return backendReady
    ? `ONLINE: ${url}` + (backendInit?.serverInfo?.name ? ` (${backendInit.serverInfo.name} ${backendInit.serverInfo.version ?? ''})`.trimEnd() : '')
    : `OFFLINE: ${url} — ${lastError || 'not connected yet'}. Start the target application / its MCP server; ` +
        `the bridge reconnects automatically${PROBE_MS ? ` (probe every ${PROBE_MS} ms)` : ''}. ` +
        `If the client does not refresh its tool list, call this tool again or start a new session.`
}

function localToolDefs() {
  const defs = []
  if (STATUS_TOOL)
    defs.push({
      name: STATUS_TOOL,
      description:
        `Local tool of the stdio<->HTTP bridge. Reports whether the MCP backend at ${url} is reachable ` +
        `and forces an immediate reconnect attempt.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    })
  defs.push({
    name: LIST_TOOL,
    description:
      `Lists the tools currently exposed by the MCP backend at ${url} (name, description, input schema). ` +
      `Use it when the backend tools are not visible in this session, then invoke them via ${CALL_TOOL}.`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  defs.push({
    name: CALL_TOOL,
    description:
      `Generic pass-through: invokes any tool of the MCP backend at ${url} by name. Works even when the ` +
      `client's tool list is stale (e.g. the backend was started after the session). Get names/schemas from ${LIST_TOOL}.`,
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Backend tool name' },
        arguments: { type: 'object', description: 'Arguments object for the backend tool', additionalProperties: true },
      },
      required: ['tool'],
      additionalProperties: false,
    },
  })
  return defs
}

function loadCachedTools() {
  try {
    const t = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))
    return Array.isArray(t) ? t : []
  } catch {
    return []
  }
}

function saveCachedTools(tools) {
  const temporary = `${CACHE_FILE}.${randomUUID()}.tmp`
  try {
    const clean = tools.filter((t) => !LOCAL_TOOLS.has(t.name))
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(temporary, JSON.stringify(clean, null, 1), { flag: 'wx' })
    fs.renameSync(temporary, CACHE_FILE)
  } catch (err) {
    log('cannot write tool cache:', err.message)
    try { fs.rmSync(temporary, { force: true }) } catch {}
  }
}

function mergeTools(backendTools, includeLocal = true) {
  const out = backendTools.filter((t) => !LOCAL_TOOLS.has(t.name))
  return includeLocal ? out.concat(localToolDefs()) : out
}

// POST an internal request and return the JSON-RPC response with the same id.
async function request(method, params) {
  const id = `bridge-${++internalId}`
  const res = await post({ jsonrpc: '2.0', id, method, params })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const e = new Error(`HTTP ${res.status} from backend: ${text.slice(0, 300)}`)
    e.status = res.status
    throw e
  }
  let out = null
  await readMessages(res, (m) => {
    if (m.id === id) out = m
  })
  assertEnabled()
  if (!out) throw new Error(`no response to ${method}`)
  return out
}

class BackendSessionChanged extends Error {}

// Retry the whole operation so a catalog retry starts with a fresh cursor.
async function withBackendRetry(operation) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await ensureBackend())) return null
    try {
      return await operation()
    } catch (err) {
      if (err instanceof BridgeDisabled) throw err
      if (err instanceof BackendSessionChanged) {
        if (attempt === 0) continue
        throw err
      }
      if ((err.status === 404 || err.status === 400) && attempt === 0) {
        backendReady = false
        continue
      }
      if (err.status) throw err
      markOffline(describeFetchError(err))
      return null
    }
  }
  return null
}

async function collectTools() {
  const session = backendInit
  const tools = new Map()
  const cursors = new Set()
  let cursor
  while (true) {
    const page = await request('tools/list', cursor === undefined ? {} : { cursor })
    if (!backendReady || backendInit !== session) {
      throw new BackendSessionChanged('The backend session changed while listing tools.')
    }
    if (page.error) return page
    const { tools: pageTools, nextCursor } = page.result ?? {}
    if (!Array.isArray(pageTools) || pageTools.some((tool) => typeof tool?.name !== 'string')) {
      return { error: { message: 'The backend returned an invalid tools/list page.' } }
    }
    for (const tool of pageTools) {
      if (!tools.has(tool.name)) tools.set(tool.name, tool)
    }
    if (nextCursor == null) return { result: { tools: [...tools.values()] } }
    if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) {
      return { error: { message: 'The backend returned an invalid or repeated tools/list cursor.' } }
    }
    cursors.add(nextCursor)
    cursor = nextCursor
  }
}

function refreshTools() {
  toolListRefresh ??= withBackendRetry(collectTools)
    .then((response) => {
      if (response?.result) {
        saveCachedTools(response.result.tools)
        log(`cached ${response.result.tools.length} backend tools -> ${CACHE_FILE}`)
      }
      return response
    })
    .finally(() => { toolListRefresh = null })
  return toolListRefresh
}

function warmCache() {
  if (toolListRefresh) return
  refreshTools().catch((err) => log('warmCache failed:', err.message))
}

function offlineToolError(m) {
  reply(m, { content: [{ type: 'text', text: statusText() }], isError: true })
}

function answerDisabled(m) {
  if (!isRequest(m)) return
  switch (m.method) {
    case 'ping': return reply(m, {})
    case 'tools/list': return reply(m, { tools: [] })
    case 'resources/list': return reply(m, { resources: [] })
    case 'resources/templates/list': return reply(m, { resourceTemplates: [] })
    case 'prompts/list': return reply(m, { prompts: [] })
    case 'tools/call':
      return reply(m, { content: [{ type: 'text', text: DISABLED_MESSAGE }], isError: true })
    default: return replyError(m, -32001, DISABLED_MESSAGE)
  }
}

function answerOffline(m) {
  switch (m.method) {
    case 'ping':
      return reply(m, {})
    case 'tools/list':
      if (m.params?.cursor !== undefined) {
        return replyError(m, -32602, 'The backend cursor is unavailable offline. Restart tools/list without a cursor.')
      }
      return reply(m, { tools: mergeTools(loadCachedTools()) })
    case 'tools/call':
      return offlineToolError(m)
    case 'resources/list':
      return reply(m, { resources: [] })
    case 'resources/templates/list':
      return reply(m, { resourceTemplates: [] })
    case 'prompts/list':
      return reply(m, { prompts: [] })
    default:
      return replyError(m, -32001, statusText())
  }
}

// ---------------------------------------------------------------- message handling
async function handleInitialize(m) {
  clientInitParams = m.params || defaultInitParams()
  const online = await ensureBackend()
  const disabled = isDisabled()
  const base = online && !disabled
    ? structuredClone(backendInit)
    : {
        protocolVersion: clientInitParams.protocolVersion || '2025-06-18',
        capabilities: {},
        serverInfo: { name: 'mcp-stdio-http-bridge', version: BRIDGE_VERSION },
        instructions: disabled ? DISABLED_MESSAGE
          : `MCP backend ${url} is currently offline; its tools will appear once it is started.`,
      }
  base.capabilities = base.capabilities || {}
  base.capabilities.tools = { ...(base.capabilities.tools || {}), listChanged: true }
  reply(m, base)
  if (!online && !disabled) {
    log('initialize answered locally —', lastError)
    startProbe()
  }
}

async function forwardOnce(m) {
  const res = await post(m)
  if (res.status === 202) {
    await res.text().catch(() => '')
    return { ok: true }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    return { ok: false, status: res.status, text }
  }
  const isToolsList = m.method === 'tools/list'
  const firstPage = m.params?.cursor === undefined
  await readMessages(res, (out) => {
    assertEnabled()
    if (isToolsList && out.id === m.id && Array.isArray(out.result?.tools)) {
      if (firstPage && !toolListRefresh) {
        if (out.result.nextCursor == null) saveCachedTools(out.result.tools)
        else warmCache()
      }
      out.result.tools = mergeTools(out.result.tools, firstPage)
    }
    send(out)
  })
  return { ok: true }
}

async function forward(m) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let r
    try {
      r = await forwardOnce(m)
    } catch (err) {
      if (err instanceof BridgeDisabled || isDisabled()) return answerDisabled(m)
      markOffline(describeFetchError(err))
      return isRequest(m) ? answerOffline(m) : undefined
    }
    if (r.ok) return
    // Session lost (backend restarted): re-initialize once and retry.
    if ((r.status === 404 || r.status === 400) && attempt === 0) {
      log(`HTTP ${r.status}, re-initializing backend session`)
      backendReady = false
      if (await ensureBackend()) {
        notifyToolsChanged()
        continue
      }
      if (isDisabled()) return answerDisabled(m)
      markOffline(lastError)
      return isRequest(m) ? answerOffline(m) : undefined
    }
    log(`HTTP ${r.status} from backend:`, r.text.slice(0, 500))
    if (m.method === 'tools/call') {
      return reply(m, { content: [{ type: 'text', text: `HTTP ${r.status} from backend: ${r.text.slice(0, 300)}` }], isError: true })
    }
    return replyError(m, -32000, `HTTP ${r.status} from backend: ${r.text.slice(0, 300)}`)
  }
}

async function handle(m) {
  if (m.method === 'initialize') return handleInitialize(m)

  if (m.method === 'notifications/initialized') {
    clientInitialized = true // bridge already sent its own initialized to the backend
    return
  }

  if (isDisabled()) return answerDisabled(m)

  if (m.method === 'tools/call' && LOCAL_TOOLS.has(m.params?.name)) return handleLocalTool(m)

  if (!backendReady) {
    // Lazy reconnect on demand (the backend may have just started).
    const wasReady = backendReady
    if (await ensureBackend()) {
      if (!wasReady && m.method !== 'tools/list') notifyToolsChanged()
    } else {
      if (isDisabled()) return answerDisabled(m)
      if (isRequest(m)) answerOffline(m)
      return // drop notifications / client responses while offline
    }
  }

  return forward(m)
}

async function handleLocalTool(m) {
  const name = m.params.name
  const args = m.params.arguments || {}
  const wasReady = backendReady
  try {
    if (name === STATUS_TOOL) {
      const online = await ensureBackend()
      if (isDisabled()) return answerDisabled(m)
      reply(m, { content: [{ type: 'text', text: statusText() }], isError: !online })
    } else if (name === LIST_TOOL) {
      const r = await refreshTools()
      if (isDisabled()) return answerDisabled(m)
      if (!r) {
        const cached = loadCachedTools()
        return reply(m, {
          content: [{ type: 'text', text: statusText() + (cached.length ? `\nCached tool list (${cached.length}):\n` + JSON.stringify(cached.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))) : '') }],
          isError: true,
        })
      }
      if (r.error) return reply(m, { content: [{ type: 'text', text: `tools/list error: ${r.error.message}` }], isError: true })
      const tools = (r.result?.tools || []).filter((t) => !LOCAL_TOOLS.has(t.name))
      reply(m, { content: [{ type: 'text', text: JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))) }] })
    } else if (name === CALL_TOOL) {
      if (!args.tool || typeof args.tool !== 'string')
        return reply(m, { content: [{ type: 'text', text: `"tool" (string) is required. Use ${LIST_TOOL} to see available tools.` }], isError: true })
      const r = await withBackendRetry(() => request('tools/call', { name: args.tool, arguments: args.arguments || {} }))
      if (isDisabled()) return answerDisabled(m)
      if (!r) return offlineToolError(m)
      if (r.error) return reply(m, { content: [{ type: 'text', text: `backend error ${r.error.code}: ${r.error.message}` }], isError: true })
      reply(m, r.result)
    }
  } catch (err) {
    if (err instanceof BridgeDisabled || isDisabled()) return answerDisabled(m)
    reply(m, { content: [{ type: 'text', text: `bridge error: ${err.message}` }], isError: true })
  }
  if (backendReady && !wasReady) notifyToolsChanged()
}

// ---------------------------------------------------------------- main loop
const rl = readline.createInterface({ input: process.stdin, terminal: false })

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch (err) {
    log('failed to parse stdin line as JSON:', err.message)
    return
  }
  handle(msg).catch((err) => {
    log('handler error:', err.message)
    if (isRequest(msg)) replyError(msg, -32603, `bridge internal error: ${err.message}`)
  })
})

rl.on('close', () => process.exit(0))

const authMode = oauth ? ' with OAuth' : headerName ? ` with header "${headerName}"` : ' (no auth header)'
log(`bridging stdio <-> ${url}${authMode} [offline-tolerant v${BRIDGE_VERSION}]`)
