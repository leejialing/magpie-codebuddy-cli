import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PROVIDER,
  refusedWindows,
  routingParsed,
  routingReads,
  routingRefusal,
  windowReset,
} from '../model-pool.mjs'
import { CodeBuddyCliPlugin } from '../index.mjs'

const NOW = Date.parse('2026-11-10T00:00:00Z')
const FUTURE = Date.parse('2026-11-10T11:17:02Z') // 19:17:02 UTC+8
const ACCOUNT = 'LI JIALING'

function localDay(ms) {
  const at = new Date(ms)
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
}

function tempConfig(t) {
  const root = mkdtempSync(join(tmpdir(), 'cbc-pool-'))
  mkdirSync(join(root, 'routing'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeRouting(root, name, lines) {
  writeFileSync(join(root, 'routing', name), lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n')
}

function event({ account = ACCOUNT, model = 'hy3', resetText, rest, id = 'codebuddy-cli', provider = PROVIDER, time = NOW } = {}) {
  return {
    time: new Date(time).toISOString(),
    order: [{ provider: PROVIDER, id, who: account }],
    tries: [{
      id,
      provider,
      model,
      start: new Date(time).toISOString(),
      status: 429,
      error: resetText ?? 'usage limited',
      ...(rest ? { rest } : {}),
    }],
  }
}

test('a future reset text yields one refused window per model', async (t) => {
  const root = tempConfig(t)
  writeRouting(root, `${localDay(NOW)}.jsonl`, [
    event({ resetText: '该模型已到达使用限额，将在 2026-11-10 19:17:02 UTC+8 重置' }),
    // Same model again with a later reset: the latest future one wins.
    event({ resetText: '该模型已到达使用限额，将在 2026-11-10 21:17:02 UTC+8 重置' }),
  ])
  const later = Date.parse('2026-11-10T13:17:02Z')
  const windows = await refusedWindows('li jialing', { now: NOW, cwd: root, env: {}, home: root })
  assert.deepEqual(windows, [{
    name: 'hy3 tokens',
    used: 100,
    display: '',
    resetsAt: new Date(later).toISOString(),
    models: ['hy3'],
    refused: true,
  }])
})

test('a past reset or a reset with no offset is omitted', async (t) => {
  const root = tempConfig(t)
  writeRouting(root, `${localDay(NOW)}.jsonl`, [
    event({ resetText: '该模型已到达使用限额，将在 2026-11-09 19:17:02 UTC+8 重置' }),
    event({ model: 'no-offset', resetText: '该模型已到达使用限额，将在 2026-11-10 19:17:02 重置' }),
  ])
  assert.deepEqual(await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root }), [])
})

test('another account, another provider, an empty model, and a disagreeing rest are ignored', async (t) => {
  const root = tempConfig(t)
  writeRouting(root, `${localDay(NOW)}.jsonl`, [
    event({ account: 'OTHER ACCOUNT', resetText: '将在 2026-11-10 19:17:02 UTC+8 重置' }),
    event({ model: '', resetText: '将在 2026-11-10 19:17:02 UTC+8 重置' }),
    event({
      account: 'OTHER ACCOUNT',
      model: 'hy3',
      resetText: 'rate limited',
      rest: { key: `${PROVIDER}@${ACCOUNT}/hy3`, by: 'resets', until: new Date(FUTURE).toISOString() },
    }),
    {
      time: new Date(NOW).toISOString(),
      tries: [{ provider: 'workbuddy', model: 'hy3', status: 429, error: '将在 2026-11-10 19:17:02 UTC+8 重置' }],
    },
  ])
  assert.deepEqual(await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root }), [])
})

test('a rest key and until supply the reset when the message names none', async (t) => {
  const root = tempConfig(t)
  writeRouting(root, `${localDay(NOW)}.jsonl`, [{
    time: new Date(NOW).toISOString(),
    tries: [{
      id: 'different-id',
      model: 'deepseek-v4.1-flash',
      status: 429,
      error: 'usage limited',
      rest: { key: `${PROVIDER}@${ACCOUNT}/deepseek-v4.1-flash`, by: 'resets', until: new Date(FUTURE).toISOString() },
    }],
  }])
  const windows = await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].name, 'deepseek-v4.1-flash tokens')
  assert.equal(windows[0].resetsAt, new Date(FUTURE).toISOString())
  assert.deepEqual(windows[0].models, ['deepseek-v4.1-flash'])
  assert.equal(windows[0].refused, true)
})

test('malformed and torn lines are tolerated while good lines still count', async (t) => {
  const root = tempConfig(t)
  const good = event({ model: 'hy3', resetText: '将在 2026-11-10 19:17:02 UTC+8 重置' })
  writeFileSync(join(root, 'routing', `${localDay(NOW)}.jsonl`), [
    JSON.stringify(good),
    '{"status":429,"provider":"codebuddy-cli","tries": broken',
    '{"status":429,"provider":"codebuddy-cli","tries":[{"status":429,"model":"torn","error":"将在 2026-11-10 19:17:02 UTC+8 重置"}]}',
  ].join('\n'))
  const windows = await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root })
  assert.deepEqual(windows.map((window) => window.models[0]), ['hy3'])
})

test('gzip traces are read and unchanged files are not parsed again', async (t) => {
  const root = tempConfig(t)
  const name = `${localDay(NOW)}.jsonl.gz`
  writeFileSync(join(root, 'routing', name), gzipSync(JSON.stringify(event({ resetText: '将在 2026-11-10 19:17:02 UTC+8 重置' })) + '\n'))
  routingParsed.clear()
  const before = routingReads.count
  const first = await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root })
  assert.deepEqual(first.map((window) => window.models[0]), ['hy3'])
  const afterFirst = routingReads.count
  const second = await refusedWindows(ACCOUNT, { now: NOW, cwd: root, env: {}, home: root })
  assert.deepEqual(second, first)
  assert.equal(routingReads.count, afterFirst, 'an unchanged trace must come from the cache')
  assert.ok(afterFirst > before)
})

test('routingRefusal and windowReset read the shapes directly', () => {
  const rows = []
  routingRefusal(JSON.stringify(event({ resetText: 'reset at 2026-11-10 19:17:02 UTC+8' })), rows)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].providerAccount, ACCOUNT)
  assert.equal(rows[0].reset, FUTURE)
  assert.equal(windowReset('reset at 2026-11-10 19:17:02 UTC+8'), FUTURE)
  assert.ok(Number.isNaN(windowReset('reset at 2026-11-10 19:17:02')))
})

function token(name) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ sub: name, nickname: name })}.signature`
}

function creditResponse() {
  return new Response(JSON.stringify({
    code: 0,
    data: { Response: { Data: { TotalCount: 1, Accounts: [{
      ResourceId: 'one', CapacityUnit: 'credits', CycleCapacitySizePrecise: '100', CycleCapacityRemainPrecise: '40',
    }] } } },
  }))
}

function utc8Stamp(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

test('usage keeps the credit window and still adds refused windows when the meter errors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cbc-pool-usage-'))
  mkdirSync(join(root, 'magpie', 'routing'), { recursive: true })
  const live = Date.now()
  const reset = live + 3600 * 1000
  writeFileSync(join(root, 'magpie', 'routing', `${localDay(live)}.jsonl`),
    JSON.stringify(event({
      time: live,
      model: 'hy3',
      resetText: `该模型已到达使用限额，将在 ${utc8Stamp(reset)} UTC+8 重置`,
    })) + '\n')

  const originalXdg = process.env.XDG_CONFIG_HOME
  const originalFetch = globalThis.fetch
  process.env.XDG_CONFIG_HOME = root
  t.after(() => {
    process.env.XDG_CONFIG_HOME = originalXdg
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  })

  const hooks = await CodeBuddyCliPlugin()
  t.after(() => hooks.dispose())
  const auth = async () => ({ access: token(ACCOUNT), accountId: ACCOUNT })

  globalThis.fetch = async () => creditResponse()
  const good = await hooks.auth.usage(auth)
  assert.equal(good.error, undefined)
  assert.equal(good.windows[0].name, '积分')
  assert.equal(good.windows[1].refused, true)
  assert.equal(good.windows[1].models[0], 'hy3')

  globalThis.fetch = async () => new Response('SECRET', { status: 500 })
  const failed = await hooks.auth.usage(auth)
  assert.ok(failed.error)
  assert.equal(failed.windows.length, 1)
  assert.equal(failed.windows[0].refused, true)
})
