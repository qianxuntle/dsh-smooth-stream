/**
 * Unit coverage for the Host-side settings-channel registrar: the documented
 * `connection.rpc.handle()` path first, a direct webServer route behind the
 * connection's own request fence when a kernel generation cannot mount the
 * service path, and fail-closed when even the fence is missing.
 *
 * The plugin's shipped registration lives in settings.host.spec.tsx; this
 * file speaks only in fixtures so it tests the module contract without
 * depending on which channel the plugin currently uses.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it, vi } from 'vitest'
import { registerSettingsChannel } from '../src/settings-channel.ts'

const CHANNEL = '/ss-test'
const ENDPOINTS = { read: 'settings.read', write: 'settings.write' } as const

/** One recorded reply, so a route can be driven without a real socket. */
interface Exchange {
  status: number
  body: string
}

/** Web server stand-in that records routes and drops them on disposal. */
function fakeWebServer(routes: WebRoute[]) {
  return {
    register(route: WebRoute): () => void {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
}

/** Minimal Context: two named services and an eagerly run effect. */
function fakeCtx(parts: { connection?: unknown; webServer?: unknown }): Context {
  return {
    get(key: string): unknown {
      if (key === 'connection') return parts.connection
      if (key === 'webServer') return parts.webServer
      return undefined
    },
    effect(run: () => () => void): () => void { return run() },
  } as unknown as Context
}

/** A connection whose rpc.handle throws (or works), plus the trust fence. */
function fencedConnection(handleThrows: boolean): unknown {
  return {
    rpc: {
      handle(): () => void {
        if (handleThrows) throw new Error('cannot get property "webServer" without inject')
        return () => {}
      },
    },
    requestRejection(request: unknown): 401 | undefined {
      return (request as IncomingMessage).headers.cookie === undefined ? 401 : undefined
    },
  }
}

/** A settings handler small enough to reason about: one in-memory store. */
function testHandler(store: { enabled: boolean }): ConnectionRpcHandler {
  return async (endpoint: string, payload: unknown) => {
    if (endpoint === ENDPOINTS.read) return { ok: true, value: { ...store } }
    if (endpoint === ENDPOINTS.write) {
      Object.assign(store, payload as Partial<{ enabled: boolean }>)
      return { ok: true, value: { ...store } }
    }
    return { ok: false, error: { code: 'internal', message: `unknown endpoint ${JSON.stringify(endpoint)}`, details: {} } }
  }
}

/** Drive one route with a request envelope and capture the reply. */
async function call(
  route: WebRoute,
  endpoint: string,
  payload: unknown,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Exchange> {
  const method = options.method ?? 'POST'
  const headers = options.headers ?? { 'content-type': 'application/json', cookie: 'dsh=browser' }
  const body = options.body
    ?? JSON.stringify({ type: 'client-request', rpcId: 'probe-1', method: endpoint, payload })
  const req = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
  req.method = method
  req.url = `${CHANNEL}/${endpoint}`
  req.headers = headers
  const state: Exchange = { status: 0, body: '' }
  const res = {
    writeHead(status: number) { state.status = status; return res },
    end(value?: string) { state.body = value ?? '' },
    on() { return res },
  } as unknown as ServerResponse
  await route.handler(req, res)
  return state
}

describe('smooth-stream settings channel registrar', () => {
  it('prefers the connection service when rpc.handle works', () => {
    const routes: WebRoute[] = []
    const release = vi.fn()
    const connection = { rpc: { handle: vi.fn(() => release) } }
    const dispose = registerSettingsChannel(
      fakeCtx({ connection, webServer: fakeWebServer(routes) }),
      CHANNEL,
      testHandler({ enabled: true }),
    )
    expect(connection.rpc.handle).toHaveBeenCalledWith(CHANNEL, expect.any(Function), { authority: 'loopback' })
    expect(routes).toEqual([])
    dispose()
    expect(release).toHaveBeenCalledOnce()
  })

  it('mounts the channel directly when the connection service cannot, and serves the settings', async () => {
    const routes: WebRoute[] = []
    const store = { enabled: true }
    const dispose = registerSettingsChannel(
      fakeCtx({ connection: fencedConnection(true), webServer: fakeWebServer(routes) }),
      CHANNEL,
      testHandler(store),
    )

    const route = routes.find(candidate => candidate.path === CHANNEL)
    expect(route).toMatchObject({ kind: 'prefix', path: CHANNEL })

    const read = await call(route as WebRoute, ENDPOINTS.read, {})
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body)).toEqual({
      type: 'server-response',
      rpcId: 'probe-1',
      result: { ok: true, value: { enabled: true } },
    })

    const write = await call(route as WebRoute, ENDPOINTS.write, { enabled: false })
    expect(write.status).toBe(200)
    expect(JSON.parse(write.body)).toMatchObject({ result: { ok: true, value: { enabled: false } } })

    dispose()
    expect(routes).toEqual([])
  })

  it('keeps the connection request fence and the router rules on the direct route', async () => {
    const routes: WebRoute[] = []
    registerSettingsChannel(
      fakeCtx({ connection: fencedConnection(true), webServer: fakeWebServer(routes) }),
      CHANNEL,
      testHandler({ enabled: true }),
    )
    const route = routes.find(candidate => candidate.path === CHANNEL) as WebRoute

    const anonymous = await call(route, ENDPOINTS.read, {}, { headers: { 'content-type': 'application/json' } })
    expect(anonymous).toEqual({ status: 401, body: 'unauthorized' })

    const wrongMethod = await call(route, ENDPOINTS.read, {}, { method: 'GET' })
    expect(wrongMethod.status).toBe(404)

    const wrongType = await call(route, ENDPOINTS.read, {}, { headers: { 'content-type': 'text/plain', cookie: 'dsh=browser' } })
    expect(wrongType.status).toBe(415)

    const notJson = await call(route, ENDPOINTS.read, {}, { body: 'not json' })
    expect(notJson.status).toBe(400)

    const mismatched = await call(route, ENDPOINTS.read, {}, {
      body: JSON.stringify({ type: 'client-request', rpcId: 'probe-2', method: 'settings.write', payload: {} }),
    })
    expect(JSON.parse(mismatched.body)).toMatchObject({
      rpcId: 'probe-2',
      result: { ok: false, error: { code: 'gateway/bad-request' } },
    })

    const malformed = await call(route, ENDPOINTS.read, {}, { body: JSON.stringify({ rpcId: 7 }) })
    expect(JSON.parse(malformed.body)).toMatchObject({
      rpcId: 'invalid-request',
      result: { ok: false, error: { code: 'gateway/bad-request' } },
    })
  })

  it('fails closed instead of exposing the channel without the connection fence', () => {
    const routes: WebRoute[] = []
    const connection = {
      rpc: {
        handle(): () => void { throw new Error('cannot get property "webServer" without inject') },
      },
    }
    expect(() => registerSettingsChannel(
      fakeCtx({ connection, webServer: fakeWebServer(routes) }),
      CHANNEL,
      testHandler({ enabled: true }),
    )).toThrow(/requestRejection/)
    expect(routes).toEqual([])
  })
})
