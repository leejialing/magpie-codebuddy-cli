// The per-model token/pool window Magpie must see after a CodeBuddy refusal.
//
// CodeBuddy's 14024 refusal is answered to the client as 429 + Retry-After
// (index.mjs), but Magpie's quota cards and `routing=expiring` also need a
// window to rest the model until the reset it named. The refusal itself only
// exists in the gateway's routing trace, so this reads that trace the way
// opencode-workbuddy-auth reads its own: the last three local days of
// `routing/*.jsonl[.gz]`, filtered to this provider's 429 attempts.

import { createReadStream, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createGunzip } from 'node:zlib'

export const PROVIDER = 'codebuddy-cli'

// A trace line can carry a request and its whole answer; the longest line seen
// in a busy day was tens of KiB, so 4 MiB is ample. A longer line is passed
// over rather than kept.
export const LINE_MAX = 4 << 20

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' ? value : '')

// The UTC offset a refusal spells out, in minutes, from "UTC+8", "UTC+08:00",
// "GMT+8". null when it spells out none: a guessed offset puts the reset hours
// from where it is, so a reset that cannot be placed is not used at all.
export function windowOffset(source) {
  const match = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(source ?? ''))
  if (!match) return null
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0)
  if (minutes > 14 * 60) return null
  return match[1] === '-' ? -minutes : minutes
}

// The instant a refusal names ("reset at …", "将在 … 重置"), or NaN when it
// names none or names it in an offset that cannot be read.
export function windowReset(source) {
  const s = String(source ?? '')
  const at =
    /reset at\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(s) ||
    /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s)
  if (!at) return NaN
  const offset = windowOffset(s)
  if (offset === null) return NaN
  return Date.UTC(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]) - offset * 60000
}

// The gateway's rest key names the account and model it rests:
// `codebuddy-cli@<account>/<model>`. The model is after the last slash so an
// account may itself contain @ or /.
export function restIdentity(rest) {
  if (typeof rest?.key !== 'string' || !rest.key.startsWith(`${PROVIDER}@`)) return null
  const tail = rest.key.slice(PROVIDER.length + 1)
  const modelAt = tail.lastIndexOf('/')
  if (modelAt <= 0 || modelAt === tail.length - 1) return null
  return { account: tail.slice(0, modelAt), model: tail.slice(modelAt + 1) }
}

function resetOfRest(rest, keyed) {
  if (!keyed || rest?.by !== 'resets' || rest.until === undefined || rest.until === null) return NaN
  if (typeof rest.until === 'number') return Number.isFinite(rest.until) ? (rest.until > 1e11 ? rest.until : rest.until * 1000) : NaN
  const parse = Date.parse(String(rest.until))
  return Number.isFinite(parse) ? parse : NaN
}

function errorMessageOf(error) {
  if (typeof error === 'string') return error
  return typeof error?.message === 'string' ? error.message : ''
}

// One routing line's CodeBuddy model refusals, appended to rows. A line that is
// not for this provider, not a 429, or names no recoverable reset is skipped.
// Exported so tests can drive a raw trace line without a file.
export function routingRefusal(line, rows) {
  if (!/"status"\s*:\s*429/.test(line)) return
  if (!line.includes(PROVIDER)) return
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  if (!object(event)) return

  // order[] maps an attempt id to the account (`who`) it ran under.
  const named = new Map()
  const ambiguous = new Set()
  for (const order of Array.isArray(event.order) ? event.order : []) {
    if (order?.provider !== undefined && order.provider !== PROVIDER) continue
    if (typeof order.id !== 'string' || typeof order.who !== 'string') continue
    if (ambiguous.has(order.id)) continue
    const was = named.get(order.id)
    if (was === undefined) named.set(order.id, order.who)
    else if (was.toLowerCase() !== order.who.toLowerCase()) {
      named.delete(order.id)
      ambiguous.add(order.id)
    }
  }

  for (const attempt of Array.isArray(event.tries) ? event.tries : []) {
    if (Number(attempt?.status) !== 429) continue
    if (attempt.provider !== undefined && attempt.provider !== PROVIDER) continue
    if (typeof attempt.model !== 'string' || !attempt.model) continue
    const error = errorMessageOf(attempt.error)
    const keyed = restIdentity(attempt.rest)
    let reset = windowReset(error)
    if (!Number.isFinite(reset)) reset = resetOfRest(attempt.rest, keyed)
    if (!Number.isFinite(reset)) continue

    const ordered = named.get(String(attempt.id ?? ''))
    // Both names are evidence; if they disagree, leave the attempt out rather
    // than pin it on either account.
    if (ordered !== undefined && keyed && ordered.toLowerCase() !== keyed.account.toLowerCase()) continue
    const account = ordered ?? keyed?.account
    if (typeof account !== 'string' || !account) continue
    rows.push({
      providerAccount: account,
      model: attempt.model,
      reset,
      t: attempt.start ?? event.time,
      status: 429,
      error,
      keyedOnly: ordered === undefined,
    })
  }
}

// Config bases in Magpie's own folder order (appdir.Config()): the host's cwd
// first, then an absolute $XDG_CONFIG_HOME/magpie, then ~/.config/magpie.
export function configBases(cwd = process.cwd(), env = process.env, home = homedir()) {
  const bases = [cwd]
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) bases.push(join(env.XDG_CONFIG_HOME, 'magpie'))
  if (home) bases.push(join(home, '.config', 'magpie'))
  return [...new Set(bases)]
}

// The first base with a routing directory is the live one; a stale copy in a
// folder Magpie does not use must not hide it.
export function routingBase(cwd = process.cwd(), env = process.env, home = homedir()) {
  for (const base of configBases(cwd, env, home)) {
    try {
      if (statSync(join(base, 'routing')).isDirectory()) return join(base, 'routing')
    } catch {}
  }
  return null
}

function dayNames(now) {
  const days = []
  const at = new Date(now)
  for (let i = 0; i < 3; i++) {
    days.push(`${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`)
    at.setDate(at.getDate() - 1)
  }
  return days
}

// The last three local days' trace files. Magpie writes a day as `.jsonl`,
// rolls a busy one into `.<n>.jsonl`, and gzips older days.
export function routingFiles(base, now = Date.now()) {
  let names
  try {
    names = readdirSync(base)
  } catch {
    return []
  }
  const found = []
  for (const day of dayNames(now)) {
    const of = []
    for (const name of names) {
      const m = /^(?:\.(\d+))?\.jsonl(\.gz)?$/.exec(name.startsWith(day) ? name.slice(day.length) : '')
      if (m) of.push({ name, n: Number(m[1] ?? 0), gz: Boolean(m[2]) })
    }
    of.sort((a, b) => a.n - b.n || Number(a.gz) - Number(b.gz))
    for (const { name, gz } of of) found.push({ path: join(base, name), gz })
  }
  return found
}

// Calls each with every whole line of a trace, streaming it. An uncompressed
// file's trailing line without a newline may be half-written, so it is left
// out; a gzip file's last line is whole and passed on.
export async function routingLines(path, compressed, each) {
  let line = []
  let lineBytes = 0
  const add = (piece) => {
    if (lineBytes + piece.length <= LINE_MAX) line.push(piece)
    else line = null
    lineBytes += piece.length
  }
  const done = () => {
    if (line && lineBytes) each(Buffer.concat(line, lineBytes).toString('utf8'))
    line = []
    lineBytes = 0
  }
  const file = createReadStream(path)
  const stream = compressed ? file.pipe(createGunzip()) : file
  if (compressed) file.on('error', (error) => stream.destroy(error))
  try {
    for await (const chunk of stream) {
      let start = 0
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        add(chunk.subarray(start, nl))
        done()
        start = nl + 1
      }
      if (start < chunk.length) add(chunk.subarray(start))
    }
    if (compressed) done()
  } catch {
    file.destroy()
    stream.destroy()
  }
}

// Parsed rows per file, so repeated usage polls do not re-read an unchanged
// trace. routingReading coalesces two polls that arrive together.
export const routingParsed = new Map()
export const routingReads = { count: 0 }
const routingReading = new Map()

export async function readRoutingRefusals(path, compressed) {
  let st
  try {
    st = statSync(path)
  } catch {
    return []
  }
  const held = routingParsed.get(path)
  const fingerprint = `${st.mtimeMs}:${st.size}`
  if (held?.fingerprint === fingerprint) return held.rows
  const going = routingReading.get(path)
  if (going) return going
  const read = (async () => {
    routingReads.count++
    const rows = []
    await routingLines(path, compressed, (line) => routingRefusal(line, rows))
    routingParsed.set(path, { path, fingerprint, rows })
    return rows
  })()
  routingReading.set(path, read)
  try {
    return await read
  } finally {
    routingReading.delete(path)
  }
}

// Drops cached files that are no longer among the three-day set.
export function pruneRoutingCache(files) {
  const current = new Set(files.map((file) => file.path))
  for (const key of routingParsed.keys()) if (!current.has(key)) routingParsed.delete(key)
}

/**
 * Refused model windows for one account: one per model, the latest future reset
 * named by any trace attempt. Empty when no routing trace exists or nothing
 * matches. Errors are swallowed: a trace that cannot be read says nothing about
 * the account rather than failing usage.
 */
export async function refusedWindows(account, {
  now = Date.now(),
  cwd = process.cwd(),
  env = process.env,
  home = homedir(),
} = {}) {
  if (typeof account !== 'string' || !account) return []
  const base = routingBase(cwd, env, home)
  if (!base) return []
  const files = routingFiles(base, now)
  pruneRoutingCache(files)
  const wanted = account.toLowerCase()
  const latest = new Map()
  for (const file of files) {
    let rows
    try {
      rows = await readRoutingRefusals(file.path, file.gz)
    } catch {
      continue
    }
    for (const row of rows) {
      if (!row.providerAccount || row.providerAccount.toLowerCase() !== wanted) continue
      if (!(row.reset > now)) continue
      const held = latest.get(row.model)
      if (held === undefined || row.reset > held) latest.set(row.model, row.reset)
    }
  }
  return [...latest.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, reset]) => ({
      name: `${model} tokens`,
      used: 100,
      display: '',
      resetsAt: new Date(reset).toISOString(),
      models: [model],
      refused: true,
    }))
}
