import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const script = fileURLToPath(new URL('../mcp-stdio-http-bridge.mjs', import.meta.url))
const localTools = ['bridge_status', 'bridge_list_tools', 'bridge_call']
const init = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'pagination-test', version: '1' },
}

function tools(...names) {
  return names.map(name => ({ name, inputSchema: { type: 'object' } }))
}

async function fixture(t, onRequest, { initiallyDisabled = false } = {}) {
  const parent = path.resolve(tmpdir())
  const cacheDir = await mkdtemp(path.join(parent, 'mcp-bridge-pagination-'))
  assert.equal(path.dirname(path.resolve(cacheDir)), parent)

  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const { result, status = 200, headers = {} } = await onRequest(message, req.headers)
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(result === undefined ? undefined : JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    } catch (error) {
      res.writeHead(500).end(error.message)
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const localScript = path.join(cacheDir, path.basename(script))
  const stateDir = path.join(cacheDir, '.bridge-disabled')
  const marker = path.join(stateDir, createHash('sha256').update(url).digest('hex'))
  await copyFile(script, localScript)
  await mkdir(stateDir)
  if (initiallyDisabled) await writeFile(marker, '')
  const child = spawn(process.execPath, [localScript, url], {
    windowsHide: true,
    env: {
      ...process.env,
      BRIDGE_CACHE_DIR: cacheDir,
      BRIDGE_STATUS_TOOL: 'bridge_status',
      BRIDGE_TOOL_PREFIX: 'bridge',
      BRIDGE_PROBE_MS: '0',
    },
  })
  child.stderr.resume()
  const exited = once(child, 'exit')
  const reader = readline.createInterface({ input: child.stdout })
  const lines = reader[Symbol.asyncIterator]()
  let id = 0

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    reader.close()
    server.close()
    server.closeAllConnections()
    await rm(cacheDir, { recursive: true, force: true })
  })

  return {
    setDisabled(disabled) {
      return disabled ? writeFile(marker, '') : rm(marker)
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
    },
    async expectToolsChanged() {
      while (true) {
        const { value, done } = await lines.next()
        assert.ok(!done, 'Bridge exited before the tools/list_changed notification')
        if (JSON.parse(value).method === 'notifications/tools/list_changed') return
      }
    },
    async request(method, params) {
      const requestId = ++id
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
      while (true) {
        const { value, done } = await lines.next()
        assert.ok(!done, `Bridge exited before replying to ${method}`)
        const reply = JSON.parse(value)
        if (reply.id === requestId) return reply
      }
    },
    async readCache() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const file = (await readdir(cacheDir)).find(name => name.endsWith('.tools.json'))
        if (file) return JSON.parse(await readFile(path.join(cacheDir, file), 'utf8'))
        await delay(20)
      }
      assert.fail('The bridge did not populate the tool cache')
    },
  }
}

function initialization(id) {
  return {
    headers: { 'Mcp-Session-Id': id },
    result: { protocolVersion: init.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } },
  }
}

test('switching a backend off hides all tools and stops forwarding', { timeout: 15_000 }, async (t) => {
  let requests = 0
  const bridge = await fixture(t, (message) => {
    requests++
    if (message.method === 'initialize') return initialization('session')
    if (message.method === 'notifications/initialized') return { status: 202 }
    if (message.method === 'tools/list') return { result: { tools: tools('fixture_tool') } }
    assert.equal(message.method, 'tools/call')
    return { result: { content: [{ type: 'text', text: 'called' }] } }
  }, { initiallyDisabled: true })

  const handshake = await bridge.request('initialize', init)
  assert.equal(handshake.result.capabilities.tools.listChanged, true)
  const disabledMessage = 'This MCP server is disabled by MCP Bridge. Ask the user to explicitly re-enable it from the Manage-MCP-Servers interface before retrying.'
  assert.equal(handshake.result.instructions, disabledMessage)
  bridge.notify('notifications/initialized')
  assert.deepEqual((await bridge.request('tools/list')).result.tools, [])
  assert.equal(requests, 0)

  await bridge.setDisabled(false)
  await bridge.expectToolsChanged()
  assert.deepEqual((await bridge.request('tools/list')).result.tools.map(tool => tool.name), ['fixture_tool', ...localTools])
  await bridge.readCache()
  await bridge.setDisabled(true)
  await bridge.expectToolsChanged()
  const before = requests
  assert.deepEqual((await bridge.request('tools/list')).result, { tools: [] })
  assert.deepEqual((await bridge.request('tools/list', { cursor: 'old' })).result, { tools: [] })
  for (const name of ['fixture_tool', ...localTools]) {
    const response = await bridge.request('tools/call', { name, arguments: { tool: 'fixture_tool' } })
    assert.equal(response.result.isError, true)
    assert.equal(response.result.content[0].text, disabledMessage)
  }
  assert.deepEqual((await bridge.request('resources/list')).result.resources, [])
  const read = await bridge.request('resources/read', { uri: 'fixture://document' })
  assert.equal(read.error.message, disabledMessage)
  assert.equal(requests, before)
  await bridge.setDisabled(false)
  const resumed = await bridge.request('tools/call', { name: 'fixture_tool' })
  assert.equal(resumed.result.content[0].text, 'called')
})

test('warmup and the local tool collect all pages while client cursors pass through', { timeout: 15_000 }, async (t) => {
  let mode = 'online'
  const names = ['first', 'second', 'third']
  const bridge = await fixture(t, (message) => {
    if (mode === 'offline') return { status: message.method === 'initialize' ? 503 : 404 }
    if (message.method === 'initialize') return initialization('session')
    if (message.method === 'notifications/initialized') return { status: 202 }
    assert.equal(message.method, 'tools/list')
    const cursor = message.params?.cursor
    if (mode === 'repeat') return { result: { tools: tools('incomplete'), nextCursor: 'repeated' } }
    if (cursor === undefined) return { result: { tools: tools('first', 'bridge_status'), nextCursor: 'next_1' } }
    if (cursor === 'next_1') return { result: { tools: [], nextCursor: 'next_2' } }
    assert.equal(cursor, 'next_2')
    return { result: { tools: tools('second', 'first', 'third') } }
  })

  await bridge.request('initialize', init)
  assert.deepEqual((await bridge.readCache()).map(tool => tool.name), names)

  const first = await bridge.request('tools/list')
  assert.equal(first.result.nextCursor, 'next_1')
  assert.deepEqual(first.result.tools.map(tool => tool.name), ['first', ...localTools])
  const second = await bridge.request('tools/list', { cursor: first.result.nextCursor })
  assert.equal(second.result.nextCursor, 'next_2')
  assert.deepEqual(second.result.tools, [])
  const third = await bridge.request('tools/list', { cursor: second.result.nextCursor })
  assert.equal(third.result.nextCursor, undefined)
  assert.deepEqual(third.result.tools.map(tool => tool.name), ['second', 'first', 'third'])
  assert.deepEqual((await bridge.readCache()).map(tool => tool.name), names)

  const live = await bridge.request('tools/call', { name: 'bridge_list_tools' })
  assert.equal(live.result.isError, undefined)
  assert.deepEqual(JSON.parse(live.result.content[0].text).map(tool => tool.name), names)

  mode = 'repeat'
  const incomplete = await bridge.request('tools/call', { name: 'bridge_list_tools' })
  assert.equal(incomplete.result.isError, true)
  assert.match(incomplete.result.content[0].text, /repeated tools\/list cursor/)
  assert.deepEqual((await bridge.readCache()).map(tool => tool.name), names)

  mode = 'offline'
  const offline = await bridge.request('tools/list')
  assert.deepEqual(offline.result.tools.map(tool => tool.name), [...names, ...localTools])
  const staleCursor = await bridge.request('tools/list', { cursor: 'next_2' })
  assert.equal(staleCursor.error.code, -32602)
})

test('a session restart between pages retries the complete catalog', { timeout: 15_000 }, async (t) => {
  let session = 0
  const requests = []
  const bridge = await fixture(t, (message, headers) => {
    if (message.method === 'initialize') return initialization(String(++session))
    if (message.method === 'notifications/initialized') return { status: 202 }
    assert.equal(message.method, 'tools/list')
    const id = headers['mcp-session-id']
    const cursor = message.params?.cursor
    requests.push([id, cursor])
    if (cursor === undefined) return { result: { tools: tools(`first-${id}`), nextCursor: `next-${id}` } }
    if (id === '1') return { status: 404 }
    assert.equal(cursor, 'next-2')
    return { result: { tools: tools('second-2') } }
  })

  await bridge.request('initialize', init)
  assert.deepEqual((await bridge.readCache()).map(tool => tool.name), ['first-2', 'second-2'])
  assert.deepEqual(requests, [['1', undefined], ['1', 'next-1'], ['2', undefined], ['2', 'next-2']])
})
