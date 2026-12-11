import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

const SETUP_TIMEOUT_MS = 15 * 60_000

async function readSelection(request) {
  let length = 0
  const chunks = []
  for await (const chunk of request) {
    length += chunk.length
    if (length > 8192) throw new Error('The setup request is too large.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function showOAuthSetup(details, configure, openBrowser) {
  const route = '/' + randomBytes(24).toString('base64url') + '/'
  const nonce = randomBytes(18).toString('base64url')
  const template = await readFile(new URL('./oauth-setup.html', import.meta.url), 'utf8')
  const html = template.replace('SETUP_SCRIPT_NONCE', nonce)
  let status = { stage: 'ready' }
  let origin
  let finish
  let timer
  const complete = new Promise(resolve => { finish = resolve })
  const server = createServer((request, response) => {
    if (!origin || request.headers.host !== new URL(origin).host) {
      response.writeHead(400).end()
      return
    }

    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const json = (code, value) => {
      response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    }
    if (request.method === 'GET' && request.url === route) {
      response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`)
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
    } else if (request.method === 'GET' && request.url === route + 'status') {
      json(200, { details, ...status })
    } else if (request.method === 'POST' && request.url === route + 'authorize' &&
               request.headers.origin === origin && request.headers['content-type'] === 'application/json') {
      if (status.stage === 'working' || status.stage === 'consent' || status.stage === 'done') {
        return json(409, { message: 'A sign-in is already in progress or complete.' })
      }
      timer.refresh()
      status = { stage: 'working' }
      readSelection(request)
        .then((selection) => {
          json(202, status)
          return configure(selection, (url) => {
            status = { stage: 'consent', authorizationUrl: url.href }
          })
        }, () => {
          json(400, { message: 'Invalid setup request.' })
          throw new Error('Invalid setup request.')
        })
        .then(() => {
          status = { stage: 'done' }
          clearTimeout(timer)
          timer = setTimeout(finish, 2000)
        }, (error) => { status = { stage: 'error', message: error.message } })
    } else {
      response.writeHead(404).end()
    }
  })

  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = `http://127.0.0.1:${server.address().port}`
    const url = new URL(route, origin)
    process.stderr.write(`Open this URL to set up OAuth for the MCP bridge:\n${url}\n`)
    openBrowser?.(url)
    timer = setTimeout(() => finish('OAuth setup timed out.'), SETUP_TIMEOUT_MS)
    const error = await complete
    if (error) throw new Error(error)
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
}
