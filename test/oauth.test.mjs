import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createOAuth } from '../backend/oauth.mjs'

const resource = 'https://mcp.example.test/mcp'
const resourceMetadata = 'https://mcp.example.test/.well-known/oauth-protected-resource'
const issuer = 'https://auth.example.test'
const clientId = 'https://bridge.example.test/oauth/client.json'
const projectDocument = JSON.parse(await readFile(new URL('../oauth-client-metadata.json', import.meta.url), 'utf8'))

async function unusedPort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return String(port)
}

async function exerciseSetup(t, registration) {
  const dynamic = registration === 'dynamic'
  const project = registration === 'project'
  const override = registration === 'override'
  const expectedClientId = dynamic ? 'registered-test-client' : project ? projectDocument.client_id : clientId
  const tempParent = path.resolve(tmpdir())
  const temp = await mkdtemp(path.join(tempParent, 'mcp-bridge-oauth-test-'))
  assert.equal(path.dirname(path.resolve(temp)), tempParent)
  t.after(() => rm(temp, { recursive: true, force: true }))
  const port = await unusedPort()
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`
  const environment = {
    LOCALAPPDATA: temp,
    XDG_STATE_HOME: temp,
    BRIDGE_OAUTH_PORT: port,
    BRIDGE_OAUTH_CLIENT_ID: undefined,
    BRIDGE_OAUTH_CLIENT_METADATA_URL: override ? clientId : undefined,
    BRIDGE_OAUTH_ISSUER: issuer,
    BRIDGE_OAUTH_SCOPE: 'read',
  }
  for (const [name, value] of Object.entries(environment)) {
    const previous = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }

  const actualFetch = globalThis.fetch
  let browserFlow
  let approvedChallenge
  let activeToken
  let refreshes = 0
  let registrations = 0
  let projectMetadataRequests = 0
  async function submitRegistration(setupUrl) {
    const page = await actualFetch(setupUrl)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.match(await page.text(), /Connect with OAuth/)
    const statusUrl = new URL('./status', setupUrl)
    const initial = await (await actualFetch(statusUrl)).json()
    assert.equal(initial.details.hosted, !dynamic)
    assert.equal(initial.details.dynamic, dynamic)
    assert.equal(initial.details.clientMetadata.redirect_uris[0], redirectUri)
    const authorizeUrl = new URL('./authorize', setupUrl)
    const selection = JSON.stringify({ method: registration, value: dynamic ? '' : clientId })
    const rejected = await actualFetch(authorizeUrl, {
      method: 'POST',
      headers: { Origin: 'https://other.example.test', 'Content-Type': 'application/json' },
      body: selection,
    })
    assert.equal(rejected.status, 404)
    const accepted = await actualFetch(authorizeUrl, {
      method: 'POST',
      headers: { Origin: setupUrl.origin, 'Content-Type': 'application/json' },
      body: selection,
    })
    assert.equal(accepted.status, 202)
    let step
    for (let attempt = 0; attempt < 30; attempt++) {
      step = await (await actualFetch(statusUrl)).json()
      if (step.stage !== 'working') break
      await delay(50)
    }
    assert.equal(step.stage, 'consent', step.message)
    return new URL(step.authorizationUrl)
  }
  t.mock.method(process.stderr, 'write', (output) => {
    const direct = String(output).startsWith('Open this URL in your browser')
    if (!direct && !String(output).startsWith('Open this URL to set up OAuth')) return true
    const url = new URL(String(output).trim().split('\n').at(-1))
    browserFlow = (async () => {
      assert.equal(direct, project || override)
      const authorization = direct ? url : await submitRegistration(url)
      assert.equal(authorization.origin + authorization.pathname, issuer + '/authorize')
      assert.equal(authorization.searchParams.get('redirect_uri'), redirectUri)
      assert.equal(authorization.searchParams.get('client_id'), expectedClientId)
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
      assert.equal(authorization.searchParams.get('resource'), resource)
      assert.equal(authorization.searchParams.get('scope'), 'read')
      approvedChallenge = authorization.searchParams.get('code_challenge')
      const state = authorization.searchParams.get('state')
      assert.ok(state)
      const invalid = await actualFetch(redirectUri + '?code=fake&state=incorrect')
      assert.equal(invalid.status, 400)
      await invalid.body.cancel()
      const valid = await actualFetch(redirectUri + '?' + new URLSearchParams({ code: 'fake', state, iss: issuer }))
      assert.equal(valid.status, 200)
      await valid.body.cancel()
    })()
    browserFlow.catch(() => {})
    return true
  })

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(init.redirect, 'error')
    switch (String(input)) {
      case resource:
        if (activeToken && init.headers.Authorization === `Bearer ${activeToken}`) {
          return Response.json({ authenticated: true })
        }
        return new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadata}", scope="read extra"` },
        })
      case resourceMetadata:
        return Response.json({ resource, authorization_servers: [issuer] })
      case projectDocument.client_id:
        assert.ok(!dynamic)
        projectMetadataRequests++
        return project
          ? Response.json({ ...projectDocument, redirect_uris: [redirectUri] })
          : new Response(null, { status: 404 })
      case clientId:
        return Response.json({
          client_id: clientId,
          client_name: 'Test bridge',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        })
      case issuer + '/.well-known/oauth-authorization-server':
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          client_id_metadata_document_supported: !dynamic,
          registration_endpoint: dynamic ? issuer + '/register' : undefined,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        })
      case issuer + '/register': {
        assert.ok(dynamic)
        const request = JSON.parse(init.body)
        assert.equal(request.token_endpoint_auth_method, 'none')
        assert.deepEqual(request.redirect_uris, [redirectUri])
        registrations++
        return Response.json({ ...request, client_id: expectedClientId }, { status: 201 })
      }
      case issuer + '/token': {
        const params = new URLSearchParams(init.body)
        assert.equal(params.get('resource'), resource)
        assert.equal(params.get('client_id'), expectedClientId)
        if (params.get('grant_type') === 'authorization_code') {
          assert.equal(params.get('code'), 'fake')
          assert.equal(params.get('redirect_uri'), redirectUri)
          assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), approvedChallenge)
          return Response.json({ token_type: 'Bearer', access_token: 'first', refresh_token: 'refresh-first' })
        }
        assert.equal(params.get('grant_type'), 'refresh_token')
        assert.equal(params.get('refresh_token'), refreshes === 0 ? 'refresh-first' : 'refresh-second')
        refreshes++
        return Response.json({ token_type: 'Bearer', access_token: activeToken, refresh_token: 'refresh-second' })
      }
      default:
        assert.fail(`Unexpected request to ${input}`)
    }
  })

  const init = { method: 'POST', headers: {}, body: '{}' }
  const bridge = await createOAuth(resource, { protocolVersion: '2025-06-18' })
  await assert.rejects(bridge.post(init), /OAuth login required/)
  if (project || override) {
    await bridge.login()
  } else {
    if (!dynamic) await assert.rejects(bridge.login(), { code: 'BRIDGE_OAUTH_SETUP_REQUIRED' })
    await bridge.setup()
  }
  await browserFlow
  assert.equal(registrations, dynamic ? 1 : 0)
  assert.equal(projectMetadataRequests, project || registration === 'metadata' ? 1 : 0)
  if (process.platform === 'win32') {
    const savedDir = path.join(temp, 'mcp-stdio-http-bridge', 'oauth')
    const [savedFile] = await readdir(savedDir)
    const savedData = JSON.parse(await readFile(path.join(savedDir, savedFile), 'utf8'))
    assert.deepEqual(Object.keys(savedData), ['dpapi'])
    assert.ok(savedData.dpapi.length > 50)
  }
  activeToken = 'first'
  assert.equal((await bridge.post(init)).status, 200)

  const secondBridge = await createOAuth(resource, { protocolVersion: '2025-06-18' })
  activeToken = 'second'
  const responses = await Promise.all([bridge.post(init), secondBridge.post(init)])
  assert.deepEqual(responses.map(response => response.status), [200, 200])
  assert.equal(refreshes, 1)

  activeToken = 'third'
  assert.equal((await bridge.post(init)).status, 200)
  assert.equal(refreshes, 2)
}

for (const registration of ['project', 'override', 'metadata', 'dynamic']) {
  test(`OAuth setup via ${registration}, protected storage, and token rotation`, { timeout: 20_000 },
    t => exerciseSetup(t, registration))
}
