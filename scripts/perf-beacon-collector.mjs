#!/usr/bin/env node
/**
 * Collector for the plugin's live performance beacon.
 *
 * The plugin runs in the Electron renderer, which cannot write files. It
 * instead POSTs a small JSON report to this server (via `sendBeacon`, so no
 * CORS handshake is involved). Each report is appended to a JSONL file so a
 * run can be inspected after the fact.
 *
 * usage: node scripts/perf-beacon-collector.mjs [--port 8899] [--out <file>]
 */
import { createServer } from 'node:http'
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const flagValue = (name, fallback) => {
  const index = args.indexOf(name)
  if (index === -1) return fallback
  const value = args[index + 1]
  return value === undefined || value.startsWith('--') ? fallback : value
}
const port = Number(flagValue('--port', '8899'))
const outFile = flagValue('--out', join(root, 'scratch', 'perf-beacon.jsonl'))
const flagFile = flagValue('--flag-file', join(root, 'scratch', 'perf-flags.json'))

writeFileSync(outFile, '')
console.log(`collector listening on http://127.0.0.1:${port}`)
console.log(`writing to ${outFile}`)

let count = 0
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  if (request.method === 'GET' && url.pathname === '/flag') {
    // Runtime switches for the renderer. The plugin polls this, so a flag can
    // be flipped in a running window without a rebuild.
    let flags = {}
    try {
      flags = JSON.parse(readFileSync(flagFile, 'utf8'))
    } catch {
      flags = {}
    }
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    })
    response.end(JSON.stringify(flags))
    return
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
    })
    response.end()
    return
  }
  if (request.method !== 'POST') {
    response.writeHead(405)
    response.end('POST only')
    return
  }
  let body = ''
  request.on('data', chunk => { body += chunk })
  request.on('end', () => {
    try {
      const parsed = JSON.parse(body)
      appendFileSync(outFile, `${JSON.stringify(parsed)}\n`)
      count += 1
      console.log(`#${count} ${JSON.stringify(parsed).slice(0, 300)}`)
    } catch (error) {
      appendFileSync(outFile, `${JSON.stringify({ raw: body.slice(0, 2000) })}\n`)
      count += 1
    }
    response.writeHead(204, { 'Access-Control-Allow-Origin': '*' })
    response.end()
  })
})

server.listen(port, '127.0.0.1', () => {
  console.log('ready')
})
