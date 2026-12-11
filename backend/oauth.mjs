import { execFile } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'

const AUTH_TIMEOUT_MS = 15_000
const CALLBACK_TIMEOUT_MS = 5 * 60_000
const CALLBACK_PATH = '/oauth/callback'
const WINDOWS = process.platform === 'win32'

class OAuthError extends Error {}

function loginRequired(reason) {
  const error = new OAuthError(`OAuth login required: ${reason} Run the bridge's login command for this endpoint.`)
  error.code = 'BRIDGE_OAUTH_LOGIN_REQUIRED'
  return error
}

function httpsUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new OAuthError('Enter the full HTTPS URL, including https://.')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new OAuthError('OAuth requires HTTPS URLs without embedded credentials or fragments.')
  }
  return url
}

function authFetch(input, init = {}) {
  const url = httpsUrl(input instanceof Request ? input.url : input)
  return fetch(input instanceof Request ? input : url, {
    ...init,
    redirect: 'error',
    signal: init.signal ?? AbortSignal.timeout(AUTH_TIMEOUT_MS),
  })
}

function checkBearer(tokens) {
  if (typeof tokens?.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer' ||
      typeof tokens.access_token !== 'string' || !tokens.access_token) {
    throw new OAuthError('The authorization server did not issue a Bearer access token.')
  }
}

function runPowerShell(script, input) {
  const windowsDirectory = process.env.SystemRoot || 'C:\\Windows'
  const executable = path.join(windowsDirectory, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout.trim())
      })
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
}

async function windowsProtectedData(action, input) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$result = [Security.Cryptography.ProtectedData]::${action}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Write([Convert]::ToBase64String($result))',
  ].join('\n')
  try {
    return await runPowerShell(script, input)
  } catch {
    throw new OAuthError('Windows could not protect or unlock the OAuth credentials for this user.')
  }
}

function openAuthorizationUrl(url) {
  const failure = () => process.stderr.write('Could not open a browser. Open the authorization URL above manually.\n')
  if (WINDOWS) {
    runPowerShell("$ErrorActionPreference = 'Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd())", url.href)
      .catch(failure)
  } else {
    execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url.href], { timeout: 15_000 }, error => {
      if (error) failure()
    })
  }
}

function credentialFile(serverUrl) {
  const stateDir = WINDOWS
    ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state')
  const id = createHash('sha256').update(serverUrl.href).digest('hex')
  return path.join(stateDir, 'mcp-stdio-http-bridge', 'oauth', id + '.json')
}

function credentialReader(file) {
  let cached
  return async () => {
    try {
      const { mode, ino, mtimeNs } = await stat(file, { bigint: true })
      if (!WINDOWS && (mode & 0o077n)) {
        throw new OAuthError('The OAuth credential file must be accessible only to its owner.')
      }
      if (cached?.ino === ino && cached.mtimeNs === mtimeNs) return cached.credentials
      let credentials = JSON.parse(await readFile(file, 'utf8'))
      if (WINDOWS) {
        if (typeof credentials?.dpapi !== 'string') throw new OAuthError('The OAuth credential file is missing Windows protection.')
        const plaintext = await windowsProtectedData('Unprotect', credentials.dpapi)
        credentials = JSON.parse(Buffer.from(plaintext, 'base64').toString('utf8'))
      }
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new Error('Invalid credentials')
      cached = { ino, mtimeNs, credentials }
      return credentials
    } catch (error) {
      if (error.code === 'ENOENT') {
        cached = undefined
        return {}
      }
      if (error instanceof OAuthError) throw error
      throw new OAuthError('Cannot read the OAuth credential file. Check its permissions and contents.')
    }
  }
}

async function updateCredentials(lockfile, file, readCredentials, update) {
  const directory = path.dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!WINDOWS && ((await stat(directory)).mode & 0o077)) {
    throw new OAuthError('The OAuth credential directory must be accessible only to its owner.')
  }

  let compromised
  let release
  try {
    release = await lockfile.lock(file, {
      realpath: false,
      retries: { retries: 10, factor: 1.3, minTimeout: 75, maxTimeout: 300 },
      onCompromised: error => { compromised = error },
    })
  } catch (error) {
    if (error.code === 'ELOCKED') throw new OAuthError('Another bridge process is updating OAuth credentials. Try again shortly.')
    throw error
  }

  const save = async (credentials) => {
    let data = JSON.stringify(credentials)
    if (WINDOWS) {
      const encrypted = await windowsProtectedData('Protect', Buffer.from(data).toString('base64'))
      data = JSON.stringify({ dpapi: encrypted })
    }
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
      if (compromised) throw new OAuthError('The OAuth credential lock was lost.')
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  try {
    return await update(await readCredentials(), save)
  } finally {
    if (!compromised) await release()
  }
}

async function receiveAuthorizationCode(authorizationUrl, redirectUrl, state, reportAuthorization) {
  let receiveCallback
  const callback = new Promise(resolve => { receiveCallback = resolve })
  const callbackUrl = new URL(redirectUrl)
  let waiting = false
  let timer
  const listener = createServer((req, res) => {
    const target = URL.canParse(req.url, callbackUrl) ? new URL(req.url, callbackUrl) : undefined
    const params = target?.searchParams
    const valid = waiting && req.method === 'GET' && target?.origin === callbackUrl.origin &&
      target.pathname === CALLBACK_PATH &&
      params.getAll('state').length === 1 && params.get('state') === state &&
      params.getAll('code').length <= 1 && params.getAll('iss').length <= 1
    res.writeHead(valid ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(valid ? 'OAuth response received. Return to the terminal.' : 'Invalid OAuth callback.')
    if (valid) {
      waiting = false
      receiveCallback(params)
    }
  })
  try {
    listener.listen(Number(callbackUrl.port), callbackUrl.hostname)
    try {
      await once(listener, 'listening')
    } catch (error) {
      if (error.code === 'EADDRINUSE') throw new OAuthError('The callback port is in use. Set BRIDGE_OAUTH_PORT to a free port.')
      throw error
    }
    waiting = true
    timer = setTimeout(() => receiveCallback(null), CALLBACK_TIMEOUT_MS)
    reportAuthorization(authorizationUrl)
    const params = await callback
    if (!params) throw new OAuthError('OAuth login timed out waiting for the browser.')
    const authorizationCode = params.get('code')
    if (params.has('error') || !authorizationCode) throw new OAuthError('The authorization server did not grant access.')
    return { authorizationCode, iss: params.get('iss') ?? undefined }
  } finally {
    clearTimeout(timer)
    listener.close()
    listener.closeAllConnections()
  }
}

async function discover(sdk, serverUrl, initializeParams, options) {
  const challenge = await authFetch(serverUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'bridge-oauth-login',
      method: 'initialize',
      params: initializeParams,
    }),
  })
  await challenge.body?.cancel()
  const { resourceMetadataUrl, scope: challengedScope, error } = sdk.extractWWWAuthenticateParams(challenge)
  if (challenge.status !== 401 && !(challenge.status === 403 && error === 'insufficient_scope')) {
    throw new OAuthError(`The MCP endpoint did not return an OAuth challenge (HTTP ${challenge.status}).`)
  }

  const { authorizationServerMetadata: metadata, resourceMetadata } = await sdk.discoverOAuthServerInfo(serverUrl, {
    resourceMetadataUrl,
    fetchFn: authFetch,
  })
  const resource = resourceMetadata?.resource
  if (!resource || !resourceMetadata.authorization_servers?.length) {
    throw new OAuthError('The MCP server must publish OAuth protected resource metadata.')
  }
  if (!sdk.checkResourceAllowed({ requestedResource: serverUrl, configuredResource: resource })) {
    throw new OAuthError('The OAuth protected resource does not match the MCP endpoint.')
  }
  if (!metadata?.code_challenge_methods_supported?.includes('S256')) {
    throw new OAuthError('The authorization server must advertise PKCE S256 in its metadata.')
  }
  const issuer = metadata.issuer
  httpsUrl(issuer)
  httpsUrl(metadata.authorization_endpoint)
  httpsUrl(metadata.token_endpoint)
  if (options.issuer && options.issuer !== issuer) {
    throw new OAuthError('The discovered authorization server does not match BRIDGE_OAUTH_ISSUER.')
  }

  let scope = options.scope || challengedScope || resourceMetadata.scopes_supported?.join(' ')
  if (scope && metadata.scopes_supported?.includes('offline_access') && !scope.split(/\s+/).includes('offline_access')) {
    scope += ' offline_access'
  }
  return { metadata, resource, scope }
}

function clientMetadata(redirectUrl) {
  return {
    client_name: 'MCP stdio HTTP bridge',
    redirect_uris: [redirectUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }
}

async function authorize(sdk, discovery, redirectUrl, registration, previous, reportAuthorization) {
  const { metadata, scope, resource } = discovery
  const issuer = metadata.issuer
  let client
  if (registration.clientId) {
    client = { client_id: registration.clientId }
  } else if (registration.clientMetadataUrl) {
    if (!metadata.client_id_metadata_document_supported) throw new OAuthError('The provider does not advertise hosted client metadata support.')
    client = { client_id: registration.clientMetadataUrl }
  } else if (previous.client?.issuer === issuer && previous.redirectUrl === redirectUrl && !previous.registration) {
    client = previous.client
  } else if (metadata.registration_endpoint) {
    client = await sdk.registerClient(issuer, {
      metadata,
      scope,
      fetchFn: authFetch,
      clientMetadata: clientMetadata(redirectUrl),
    })
    if (client.client_secret || (client.token_endpoint_auth_method && client.token_endpoint_auth_method !== 'none')) {
      throw new OAuthError('The authorization server did not register a public OAuth client.')
    }
  } else {
    const error = new OAuthError('This server requires a registered client ID or a supported Client ID Metadata Document.')
    error.code = 'BRIDGE_OAUTH_SETUP_REQUIRED'
    throw error
  }

  const state = randomBytes(32).toString('base64url')
  const authOptions = { metadata, clientInformation: client, resource }
  const { authorizationUrl, codeVerifier } = await sdk.startAuthorization(issuer, {
    ...authOptions, redirectUrl, scope, state,
  })
  const callback = await receiveAuthorizationCode(authorizationUrl, redirectUrl, state, reportAuthorization)
  const tokens = await sdk.exchangeAuthorization(issuer, {
    ...authOptions, ...callback, codeVerifier, redirectUri: redirectUrl, fetchFn: authFetch,
  })
  checkBearer(tokens)
  return {
    metadata,
    client: { client_id: client.client_id, issuer },
    tokens: { ...tokens, issuer },
    resource,
    redirectUrl,
    registration: registration.clientId || registration.clientMetadataUrl ? registration : undefined,
  }
}

async function validateClientMetadata(value, redirectUrl, timeoutMs = AUTH_TIMEOUT_MS) {
  let document
  try {
    const url = httpsUrl(value)
    if (url.pathname === '/') throw new Error('Missing document path')
    const response = await authFetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status !== 200 || !/^application\/(?:json|[^;]+\+json)(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '')) {
      await response.body?.cancel()
      throw new Error('Metadata request failed')
    }
    document = await response.json()
  } catch {
    throw new OAuthError('Could not read the client metadata. Publish the JSON file at the HTTPS URL you entered.')
  }
  if (document?.client_id !== value || !document.client_name ||
      !Array.isArray(document.redirect_uris) || !document.redirect_uris.includes(redirectUrl) ||
      (document.token_endpoint_auth_method && document.token_endpoint_auth_method !== 'none')) {
    throw new OAuthError('The published JSON must use this URL as client_id and list the displayed redirect URI for a public client.')
  }
}

async function setupRegistration(selection, metadata, redirectUrl) {
  const value = typeof selection?.value === 'string' ? selection.value.trim() : ''
  if (selection?.method === 'dynamic' && metadata.registration_endpoint) return {}
  if (selection?.method === 'registered' && value) return { clientId: value }
  if (selection?.method !== 'metadata' || !metadata.client_id_metadata_document_supported) {
    throw new OAuthError('Select a registration method and fill in the required field.')
  }
  await validateClientMetadata(value, redirectUrl)
  return { clientMetadataUrl: value }
}

async function automaticRegistration(metadata, redirectUrl) {
  if (!metadata.client_id_metadata_document_supported) return {}
  try {
    const document = JSON.parse(await readFile(new URL('../oauth-client-metadata.json', import.meta.url), 'utf8'))
    const clientId = document?.client_id
    if (typeof clientId !== 'string' || !clientId) return {}
    await validateClientMetadata(clientId, redirectUrl, 3000)
    return { clientMetadataUrl: clientId }
  } catch {
    // Providers that also advertise DCR can still register the client automatically.
    return {}
  }
}

export async function createOAuth(endpoint, initializeParams) {
  const serverUrl = httpsUrl(endpoint)
  if (Number(process.versions.node.split('.')[0]) < 20) {
    throw new OAuthError('OAuth requires Node.js 20 or newer.')
  }
  let sdk
  let lockfile
  try {
    sdk = await import('@modelcontextprotocol/client')
    lockfile = (await import('proper-lockfile')).default
  } catch {
    throw new OAuthError('OAuth dependencies are unavailable. Run npm ci in the bridge directory.')
  }

  const port = Number(process.env.BRIDGE_OAUTH_PORT ?? 8765)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OAuthError('Invalid BRIDGE_OAUTH_PORT.')
  const redirectUrl = `http://127.0.0.1:${port}${CALLBACK_PATH}`
  const options = {
    clientId: process.env.BRIDGE_OAUTH_CLIENT_ID,
    clientMetadataUrl: process.env.BRIDGE_OAUTH_CLIENT_METADATA_URL,
    issuer: process.env.BRIDGE_OAUTH_ISSUER,
    scope: process.env.BRIDGE_OAUTH_SCOPE,
  }
  if (options.clientId && options.clientMetadataUrl) throw new OAuthError('Configure only one OAuth client identifier.')
  if (options.clientMetadataUrl && httpsUrl(options.clientMetadataUrl).pathname === '/') {
    throw new OAuthError('BRIDGE_OAUTH_CLIENT_METADATA_URL must include a path to the metadata document.')
  }
  if (options.issuer) httpsUrl(options.issuer)
  const file = credentialFile(serverUrl)
  const readCredentials = credentialReader(file)
  const configuredRegistration = options.clientId || options.clientMetadataUrl
    ? { clientId: options.clientId, clientMetadataUrl: options.clientMetadataUrl }
    : undefined
  const configuredClientId = options.clientId || options.clientMetadataUrl

  async function saveAuthorization(discovery, selection, reportAuthorization) {
    try {
      await updateCredentials(lockfile, file, readCredentials, async (previous, save) => {
        const registration = selection ?? configuredRegistration ?? previous.registration ??
          await automaticRegistration(discovery.metadata, redirectUrl)
        await save(await authorize(sdk, discovery, redirectUrl, registration, previous, reportAuthorization))
      })
    } catch (error) {
      if (error instanceof OAuthError) throw error
      throw new OAuthError(`OAuth login failed (${error.name}). Check the endpoint, issuer, client registration, and redirect URI.`)
    }
  }

  async function discoverEndpoint() {
    try {
      return await discover(sdk, serverUrl, initializeParams, options)
    } catch (error) {
      if (error instanceof OAuthError) throw error
      throw new OAuthError('OAuth discovery failed. Check whether the HTTPS endpoint and the authorization server are reachable.')
    }
  }

  function checkSavedTokens(credentials) {
    if (!credentials.tokens) throw loginRequired('No credentials are saved.')
    if (configuredClientId && credentials.client?.client_id !== configuredClientId) {
      throw loginRequired('Saved credentials belong to a different OAuth client ID.')
    }
    if (options.issuer && credentials.tokens.issuer !== options.issuer) {
      throw loginRequired('Saved credentials belong to a different issuer.')
    }
    checkBearer(credentials.tokens)
  }

  return {
    async login({ openBrowser = false } = {}) {
      const discovery = await discoverEndpoint()
      await saveAuthorization(discovery, undefined, (url) => {
        process.stderr.write(`Open this URL in your browser to authorize the MCP bridge:\n${url}\n`)
        if (openBrowser) openAuthorizationUrl(url)
      })
    },
    async setup({ openBrowser = false } = {}) {
      const discovery = await discoverEndpoint()
      const { metadata } = discovery
      const { showOAuthSetup } = await import('./oauth-setup.mjs')
      await showOAuthSetup({
        endpoint: `${serverUrl.origin}${serverUrl.pathname}`,
        dynamic: Boolean(metadata.registration_endpoint),
        hosted: metadata.client_id_metadata_document_supported === true,
        clientMetadata: clientMetadata(redirectUrl),
      }, async (selection, reportAuthorization) => {
        const registration = await setupRegistration(selection, metadata, redirectUrl)
        await saveAuthorization(discovery, registration, reportAuthorization)
      }, openBrowser ? openAuthorizationUrl : undefined)
    },
    async post(init, beforeSend = () => {}) {
      const send = tokens => {
        beforeSend()
        return fetch(serverUrl, {
          ...init,
          headers: { ...init.headers, Authorization: `Bearer ${tokens.access_token}` },
          redirect: 'error',
        })
      }
      const credentials = await readCredentials()
      checkSavedTokens(credentials)
      const response = await send(credentials.tokens)
      if (response.status !== 401) return response
      await response.body?.cancel()

      const updated = await updateCredentials(lockfile, file, readCredentials, async (current, save) => {
        beforeSend()
        checkSavedTokens(current)
        if (current.tokens.access_token !== credentials.tokens.access_token) return current
        const issuer = credentials.tokens.issuer
        const metadata = current.metadata
        if (!current.tokens?.refresh_token || !issuer || metadata?.issuer !== issuer || current.client?.issuer !== issuer) {
          throw loginRequired('The saved credentials cannot be refreshed.')
        }
        let fresh
        try {
          fresh = await sdk.refreshAuthorization(issuer, {
            metadata,
            clientInformation: current.client,
            refreshToken: current.tokens.refresh_token,
            resource: current.resource,
            fetchFn: (input, request) => authFetch(input, { ...request, signal: init.signal }),
          })
        } catch (error) {
          if (['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(error.code)) {
            throw loginRequired('The authorization server rejected the saved credentials.')
          }
          throw new OAuthError('OAuth token refresh failed. Check whether the authorization server is reachable.')
        }
        checkBearer(fresh)
        const updated = { ...current, tokens: { ...fresh, issuer } }
        await save(updated)
        return updated
      })

      const retried = await send(updated.tokens)
      if (retried.status !== 401) return retried
      await retried.body?.cancel()
      throw loginRequired('The MCP endpoint rejected the refreshed token.')
    },
  }
}
