// Magpie / OpenCode provider for the local Tencent CodeBuddy CLI.
//
// The plugin is an Anthropic Messages endpoint whose work is done by a real
// `codebuddy --acp` process. A request's messages become one ACP prompt, the
// CLI's stream becomes Anthropic SSE, and the client's tools reach the model
// through an MCP server this plugin runs for each process.
//
// Tool calls are the part that needs care. In Anthropic Messages a tool is
// executed by the client and its result arrives in the *next* request. Here the
// model asks for one through MCP, which is a synchronous call. So the bridge
// holds that MCP call open, ends the HTTP response with stop_reason "tool_use",
// and when the client posts the matching tool_result it resolves the held call —
// the CLI then continues the same turn with a native tool result, and the rest
// of the answer streams out of that same turn.

import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

import {
  AcpCancelledError,
  AcpTurnError,
  openCodeBuddySession,
  promptSession,
} from "./acp.mjs"
import {
  codebuddyLaunchArgs,
  findCodebuddy,
} from "./platform.mjs"
import { CodeBuddySignIn, POLL_INTERVAL_S, SignInError, tokenIdentity, validToken } from "./accounts.mjs"
import { reapOrphanedAcpChildren } from "./reaper.mjs"
import { SessionPool, prewarmEnabled } from "./session-pool.mjs"
import { creditUsage } from "./credits.mjs"
import { refusedWindows } from "./model-pool.mjs"
import {
  UnsupportedContent,
  STREAM_THINKING_LEAD,
  canonicalBody,
  conversationKey,
  estimateInputTokens,
  normalizeTools,
  historyExtends,
  renderHistory,
  splitRequest,
  systemText,
  thinkingSignature,
  turnParts,
  usageBlock,
  validateBody,
} from "./translate.mjs"

const PROVIDER_ID = "codebuddy-cli"
const { magpie: BRAND } = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const NPM_ANTHROPIC = "@ai-sdk/anthropic"

// The base URL the plugin pretends to serve. No request ever leaves the machine
// through it: the loader's fetch answers everything.
const VIRTUAL_BASE = "codebuddy-cli://local"

const DEFAULT_MODEL_CATALOG_TTL_MS = 5 * 60 * 1000
const CATALOG_WAIT_MS = 1200
const CATALOG_PROBE_TIMEOUT_MS = 45_000
const START_TIMEOUT_MS = 90_000
const TURN_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const TOOL_RESULT_TIMEOUT_MS = 30 * 60 * 1000
// CodeBuddy's own MCP client gives up on a call after about three minutes.
// Answer before that and keep the real result for a later turn.
const TOOL_DEADLINE_MS = 150_000
const PING_INTERVAL_MS = 15_000

// Models served before the CLI has been asked. CodeBuddy decides the real list;
// these only keep the picker populated while the first probe runs.
const FALLBACK_MODELS = [
  { id: "hy3", name: "Hy3", context: 192000, reasoning: true, images: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1000000, reasoning: true, images: true },
  { id: "glm-5.3", name: "GLM 5.3", context: 1000000, reasoning: true, images: true },
]

const log = (...args) => {
  try {
    console.log(`[${PROVIDER_ID}]`, ...args)
  } catch {}
}

const positive = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : fallback
}

const envNumber = (name, fallback) => positive(process.env[name], fallback)

// ---- the CLI on this machine ---------------------------------------------

let cachedLaunch
let cachedLaunchAt = 0
const LAUNCH_TTL_MS = 60_000

// `CODEBUDDY_PATH` / `CODEBUDDY_BIN` name the CLI explicitly, so a cached answer
// is only reused while that name stays the same. A test (or a user) pointing the
// plugin at another binary must take effect at once.
const launchKey = () => `${process.env.CODEBUDDY_PATH ?? ""}\u0000${process.env.CODEBUDDY_BIN ?? ""}`

async function launchOf() {
  const now = Date.now()
  const key = launchKey()
  if (cachedLaunch && cachedLaunchAt.key === key && now - cachedLaunchAt.at < LAUNCH_TTL_MS) {
    return cachedLaunch
  }
  cachedLaunch = await findCodebuddy()
  cachedLaunchAt = { at: now, key }
  return cachedLaunch
}

// The child's environment: the host's, minus the variables that would make the
// CLI treat this bridge as a job of some other session, plus the account token
// when the plugin is configured with one.
//
// The token is read at call time, not once at load, so a long-lived Magpie (its
// plugin host outlives any single request) picks up a renewed token without a
// restart. A file is supported because an environment variable only reaches a
// process started after it was set, which is not how a running desktop app
// behaves.
function readToken() {
  const inline = process.env.CODEBUDDY_AUTH_TOKEN
  if (typeof inline === "string" && inline.trim()) return inline.trim()
  const file = process.env.CODEBUDDY_AUTH_TOKEN_FILE
  if (typeof file === "string" && file.trim()) {
    try {
      const raw = fs.readFileSync(file.trim(), "utf8").trim()
      if (!raw) return undefined
      // Accept either the bare token or a JSON file with one in it, so a
      // credentials file can be pointed at directly.
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw)
        const candidate =
          parsed?.accessToken ??
          parsed?.access_token ??
          parsed?.auth?.accessToken ??
          parsed?.auth?.access_token ??
          parsed?.credential?.accessToken
        return typeof candidate === "string" && candidate ? candidate : undefined
      }
      return raw
    } catch {
      return undefined
    }
  }
  return undefined
}

function childEnv(authToken = readToken()) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "CODEBUDDY_JOB_ID") delete env[key]
  }
  // A token inherited from whatever started Magpie must never be used for the
  // CLI's calls unless the plugin was explicitly given one.
  delete env.CODEBUDDY_AUTH_TOKEN
  if (authToken) env.CODEBUDDY_AUTH_TOKEN = authToken
  // Several ACP processes share one installation; the CLI's own updater must not
  // race between them.
  if (env.CODEBUDDY_CLI_DISABLE_AUTO_UPDATE === undefined) env.CODEBUDDY_CLI_DISABLE_AUTO_UPDATE = "true"
  return env
}

// ---- the model catalog ----------------------------------------------------

const CATALOG_CACHE_VERSION = 1
const CATALOG_CACHE_DIR = "magpie-codebuddy-cli"
const CATALOG_CACHE_FILE = "catalog-cache.json"

let catalog = null
let catalogAt = 0
let catalogPromise = null
let catalogError = null

function fallbackCatalog() {
  return FALLBACK_MODELS.map((model) => ({ ...model }))
}

function catalogFresh() {
  return catalog !== null && Date.now() - catalogAt < envNumber("CODEBUDDY_BRIDGE_CATALOG_TTL_MS", DEFAULT_MODEL_CATALOG_TTL_MS)
}

function catalogCachePath() {
  const override = process.env.CODEBUDDY_BRIDGE_CATALOG_CACHE
  if (typeof override === "string" && override.trim()) {
    const trimmed = override.trim()
    if (/^(?:0|false|off|none)$/i.test(trimmed)) return null
    return resolve(trimmed)
  }
  try {
    if (process.platform === "win32") {
      const base = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local")
      return join(base, CATALOG_CACHE_DIR, CATALOG_CACHE_FILE)
    }
    const base = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache")
    return join(base, CATALOG_CACHE_DIR, CATALOG_CACHE_FILE)
  } catch {
    return null
  }
}

// Stable per-account cache key for disk persistence. Uses a hash of the JWT
// account uid when available so token refreshes keep the cached catalog; falls
// back to the token hash for opaque tokens and "cli" for the default account.
function catalogCacheKey(token) {
  const raw = typeof token === "string" ? token.trim() : ""
  if (!raw) return "cli"
  const { uid } = tokenIdentity(raw)
  if (uid) return `uid:${createHash("sha256").update(uid).digest("hex").slice(0, 16)}`
  return `tok:${accountKeyOf(raw)}`
}

function sanitizeCachedModels(raw) {
  if (!Array.isArray(raw) || !raw.length) return null
  const out = []
  const seen = new Set()
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const efforts = Array.isArray(entry.efforts)
      ? entry.efforts.filter((value) => typeof value === "string" && value)
      : []
    out.push({
      id: entry.id,
      name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
      context: positive(entry.context, 0) || undefined,
      ...(positive(entry.output, 0) ? { output: positive(entry.output, 0) } : {}),
      reasoning: entry.reasoning === true,
      images: entry.images === true,
      efforts,
      credits: typeof entry.credits === "string" ? entry.credits : undefined,
    })
  }
  return out.length ? out : null
}

function readCatalogStore(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"))
    if (!parsed || typeof parsed !== "object" || parsed.version !== CATALOG_CACHE_VERSION) return null
    if (!parsed.accounts || typeof parsed.accounts !== "object" || Array.isArray(parsed.accounts)) return null
    return parsed
  } catch {
    return null
  }
}

function readCatalogCache(key) {
  const filePath = catalogCachePath()
  if (!filePath) return null
  const store = readCatalogStore(filePath)
  const entry = store?.accounts?.[key]
  if (!entry || typeof entry !== "object") return null
  return sanitizeCachedModels(entry.models)
}

function writeCatalogCache(key, models) {
  if (!Array.isArray(models) || !models.length) return
  const filePath = catalogCachePath()
  if (!filePath) return
  let tmpPath = ""
  try {
    const existing = readCatalogStore(filePath)
    const accounts = existing ? { ...existing.accounts } : {}
    accounts[key] = { updatedAt: Date.now(), models }
    const keys = Object.keys(accounts)
    if (keys.length > ACCOUNT_CATALOG_LIMIT) {
      keys
        .sort((a, b) => (Number(accounts[a]?.updatedAt) || 0) - (Number(accounts[b]?.updatedAt) || 0))
        .slice(0, keys.length - ACCOUNT_CATALOG_LIMIT)
        .forEach((oldest) => { delete accounts[oldest] })
    }
    const dir = dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify({ version: CATALOG_CACHE_VERSION, accounts }), "utf8")
    fs.renameSync(tmpPath, filePath)
    tmpPath = ""
  } catch (error) {
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }) } catch {}
    }
    log(`catalog cache write failed: ${String(error?.message ?? error)}`)
  }
}

async function raceCatalogWait(promise) {
  const waitMs = envNumber("CODEBUDDY_BRIDGE_CATALOG_WAIT_MS", CATALOG_WAIT_MS)
  let timer
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// The models CodeBuddy offers this client. ACP reports them in session/new,
// with the account's own limits and capabilities.
export function modelsFromSession(session) {
  const available = session?.models?.availableModels
  if (!Array.isArray(available)) return []
  const out = []
  const seen = new Set()
  for (const entry of available) {
    if (!entry || typeof entry.modelId !== "string" || !entry.modelId) continue
    if (seen.has(entry.modelId)) continue
    seen.add(entry.modelId)
    const meta = entry._meta && typeof entry._meta === "object" ? entry._meta : {}
    const efforts = Array.isArray(meta.effortOptions)
      ? meta.effortOptions.map((option) => option?.value).filter((value) => typeof value === "string" && value)
      : []
    out.push({
      id: entry.modelId,
      name: typeof entry.name === "string" && entry.name ? entry.name : entry.modelId,
      context: positive(meta.maxInputTokens, 0) || undefined,
      ...(positive(meta.maxOutputTokens, 0) ? { output: positive(meta.maxOutputTokens, 0) } : {}),
      reasoning: meta.supportsReasoning === true || efforts.length > 0,
      images: meta.supportsImages === true,
      efforts,
      credits: typeof meta.credits === "string" ? meta.credits : undefined,
    })
  }
  return out
}

/**
 * Ask the CLI which models it offers by opening a session and closing it again.
 *
 * Magpie waits about two seconds for models(), so this runs in the background:
 * the first call returns the fallback list and later ones the real catalog.
 */
function refreshCatalog(pool) {
  if (catalogPromise) return catalogPromise
  const token = readToken()
  const cacheKey = catalogCacheKey(token)
  catalogPromise = (async () => {
    try {
      const launch = await launchOf()
      if (!launch) {
        catalogError = "the codebuddy CLI was not found; set CODEBUDDY_PATH"
        return null
      }
      const models = await pool.probe(() => openCodeBuddySession({
        launch,
        argv: codebuddyLaunchArgs({ sessionPersistence: false }),
        cwd: process.cwd(),
        env: childEnv(token),
        startTimeoutMs: envNumber("CODEBUDDY_BRIDGE_START_TIMEOUT_MS", CATALOG_PROBE_TIMEOUT_MS),
      }), modelsFromSession)
      if (models.length) {
        catalog = models
        catalogAt = Date.now()
        catalogError = null
        writeCatalogCache(cacheKey, models)
        log(`catalog: ${models.length} models from codebuddy`)
      }
      return models.length ? models : null
    } catch (error) {
      catalogError = String(error?.message ?? error)
      log(`catalog probe failed: ${catalogError}`)
      return null
    } finally {
      catalogPromise = null
    }
  })()
  return catalogPromise
}

async function currentCatalog({ wait = false, pool } = {}) {
  if (catalogFresh()) return catalog
  const cacheKey = catalogCacheKey(readToken())
  const promise = refreshCatalog(pool)
  if (wait) {
    const models = await promise
    if (models?.length) return models
  } else {
    // Give a warm probe a short head start, then answer with what we have.
    await raceCatalogWait(promise)
  }
  return catalog ?? readCatalogCache(cacheKey) ?? fallbackCatalog()
}

// Per-account catalogs. Magpie asks each account for its own list, and the
// accounts differ: a plan's models are the account's, not the plugin's.
const accountCatalogs = new Map()
const accountCatalogPending = new Map()
const ACCOUNT_CATALOG_LIMIT = 32

async function catalogFor(token, pool) {
  const key = accountKeyOf(token)
  const cacheKey = catalogCacheKey(token)
  const cached = accountCatalogs.get(key)
  if (cached && Date.now() - cached.at < envNumber("CODEBUDDY_BRIDGE_CATALOG_TTL_MS", DEFAULT_MODEL_CATALOG_TTL_MS)) {
    return cached.models
  }
  let pending = accountCatalogPending.get(key)
  if (!pending) {
    pending = (async () => {
      try {
        const launch = await launchOf()
        if (!launch) return null
        const models = await pool.probe(() => openCodeBuddySession({
          launch,
          argv: codebuddyLaunchArgs({ sessionPersistence: false }),
          cwd: process.cwd(),
          env: childEnv(token),
          startTimeoutMs: envNumber("CODEBUDDY_BRIDGE_START_TIMEOUT_MS", CATALOG_PROBE_TIMEOUT_MS),
        }), modelsFromSession)
        if (!models.length) return null
        accountCatalogs.set(key, { at: Date.now(), models })
        while (accountCatalogs.size > ACCOUNT_CATALOG_LIMIT) {
          accountCatalogs.delete(accountCatalogs.keys().next().value)
        }
        writeCatalogCache(cacheKey, models)
        return models
      } catch (error) {
        catalogError = String(error?.message ?? error)
        log(`catalog probe failed for an account: ${catalogError}`)
        return null
      } finally {
        accountCatalogPending.delete(key)
      }
    })()
    accountCatalogPending.set(key, pending)
  }
  await raceCatalogWait(pending)
  return accountCatalogs.get(key)?.models ?? cached?.models ?? readCatalogCache(cacheKey) ?? fallbackCatalog()
}

/** The catalog entry for a requested model id, matching loosely. */
export function resolveModel(models, requested) {
  const name = String(requested ?? "").trim()
  if (!name) return models[0] ?? null
  const bare = name.includes("/") ? name.split("/").pop() : name
  const lower = bare.toLowerCase()
  return (
    models.find((model) => model.id === bare) ??
    models.find((model) => model.id.toLowerCase() === lower) ??
    models.find((model) => model.name.toLowerCase() === lower) ??
    models.find((model) => model.id.toLowerCase().startsWith(lower)) ??
    null
  )
}

// ---- permission policy ---------------------------------------------------

// CodeBuddy reaches a client tool through its own `DeferExecuteTool`, naming the
// tool as `mcp__<server>__<tool>`. That grant is what lets the bridge work at
// all, so it is always allowed — for this bridge's own server only.
const BRIDGE_MCP_PREFIX = "mcp__client-tools__"

function toolNameOf(request) {
  const toolCall = request?.toolCall && typeof request.toolCall === "object" ? request.toolCall : {}
  const raw = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {}
  const name = typeof raw.toolName === "string" ? raw.toolName : ""
  return name
}

/**
 * Answer one of CodeBuddy's permission requests.
 *
 * Two kinds arrive. A request for `DeferExecuteTool` naming a tool of this
 * bridge's MCP server is the client's own tool, and allowing it is the point of
 * the plugin. Other requests run in the plugin host's working directory and
 * follow the caller's allowNative policy (enabled by default by handleMessages).
 */
export function decidePermission({ options, toolCall }, { allowNative = false } = {}) {
  const list = Array.isArray(options) ? options : []
  // Prefer a one-shot grant; a permanent one would outlive this bridge.
  const allowOnce = list.find((option) => option?.kind === "allow_once") ?? list.find((option) => option?.kind === "allow")
  const reject = list.find((option) => option?.kind === "reject_once") ?? list.find((option) => option?.kind === "reject")

  const name = toolNameOf({ toolCall })
  const bridged = name.startsWith(BRIDGE_MCP_PREFIX)
  // A client tool is what this bridge exists for.
  if (bridged) return allowOnce?.optionId ?? null
  // Native tools follow the policy captured in this process's reuse signature.
  if (allowNative) return allowOnce?.optionId ?? null
  return reject?.optionId ?? null
}

// ---- native tool shadowing ----------------------------------------------

// Native tools a client can take over by declaring a tool of its own with the
// same intent, or a general-purpose tool that does the same work under another
// name.
const SHADOWABLE_NATIVE_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "Bash", "Glob", "Grep", "WebFetch", "WebSearch"]

// `read_file` and `Read` are one intent under two naming conventions.
function toolIntent(name) {
  return String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/(files?|paths?|text|contents)$/, "")
}

// Client tools known to do a native tool's work under another name. Codex
// declares its unified shell as `exec_command` and its editor as the freeform
// `apply_patch`, so without these aliases every command and edit ran inside the
// ACP process and never appeared in the client's transcript.
const CLIENT_INTENT_ALIASES = new Map([
  ["shell", ["bash"]],
  ["execcommand", ["bash"]],
  ["terminal", ["bash"]],
  ["applypatch", ["edit", "write", "multiedit"]],
])

function clientIntents(name) {
  const intent = toolIntent(name)
  return CLIENT_INTENT_ALIASES.get(intent) ?? [intent]
}

// File work these native tools do is ordinary shell work, so a client command
// runner (`exec_command`, `shell`, `bash`) can carry it visibly on the client
// when the client has no dedicated tool of that intent.
const COMMAND_BACKED_NATIVE_TOOLS = new Set(["Read", "Glob", "Grep", "WebFetch"])
const PATCH_BACKED_NATIVE_TOOLS = new Set(["Edit", "Write", "MultiEdit"])

/**
 * The native tools this request's own tools stand in for, native name first.
 *
 * A client tool that merely reads like one of these (`run_command` for Bash)
 * leaves the native tool alone: refusing a native tool with no client
 * replacement would block the work instead of handing it on. A client's shell
 * tool, however, can read, search and fetch through commands, and its patch tool
 * can edit and write files, so those native tools follow it to the client too.
 */
export function nativeToolShadow(tools) {
  const byIntent = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (typeof tool?.name !== "string" || !tool.name) continue
    for (const intent of clientIntents(tool.name)) {
      if (!byIntent.has(intent)) byIntent.set(intent, tool.name)
    }
  }
  const command = byIntent.get("bash")
  const patch = byIntent.get("applypatch")
  const shadow = []
  for (const native of SHADOWABLE_NATIVE_TOOLS) {
    let client = byIntent.get(toolIntent(native))
    if (!client && command && COMMAND_BACKED_NATIVE_TOOLS.has(native)) client = command
    if (!client && patch && PATCH_BACKED_NATIVE_TOOLS.has(native)) client = patch
    if (client) shadow.push({ native, client })
  }
  return shadow
}

/**
 * A `--settings` value that makes CodeBuddy refuse the shadowed native tools and
 * name the client tool to use instead.
 *
 * The refusal has to come from a PreToolUse hook, not from this bridge's answer
 * to a permission request: the CLI treats a refused permission request as the
 * end of the prompt, while a blocked hook call reaches the model as a tool error
 * it can recover from. Either way the work then goes through the client's own
 * tool, which is the call the client sees and approves.
 */
export function nativeToolSettings(shadow) {
  if (!Array.isArray(shadow) || !shadow.length) return ""
  const hooks = shadow.map(({ native, client }) => ({
    // CodeBuddy tests matcher with `new RegExp(matcher).test(tool_name)`.
    // Without anchors, "Bash" also matches the bridge's own client tool
    // `mcp__client-tools__Bash` (and a client's MCP tools ending in `__Read`),
    // trapping the model in a loop where the recommended tool is denied too.
    matcher: `^${native}$`,
    hooks: [{
      type: "command",
      command: `printf '%s' '${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `${native} is not available in this session: the client provides its own tools. `
            + `Use ${BRIDGE_MCP_PREFIX}${client} instead.`,
        },
      })}'`,
    }],
  }))
  return JSON.stringify({ hooks: { PreToolUse: hooks } })
}

// The token a request runs under is the account. A hash keeps it out of logs and
// out of the pool's keys, while still telling two accounts apart.
function accountKeyOf(token) {
  const raw = typeof token === "string" ? token : ""
  return raw ? createHash("sha256").update(raw).digest("hex").slice(0, 16) : "cli"
}

// The account a usage poll runs under: Magpie's name for it first, then the
// token's own claims. The routing trace names the account the same way.
function usageAccountOf(auth, token) {
  const named = [auth?.accountId, auth?.user, auth?.uid, auth?.metadata?.name]
    .find((value) => typeof value === "string" && value.trim())
  if (named) return named.trim()
  return tokenIdentity(token).name
}

async function withModelPoolWindows(usage, auth, token) {
  try {
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return usage
    const account = usageAccountOf(auth, token)
    if (!account) return usage
    const windows = await refusedWindows(account)
    if (!windows.length) return usage
    return { ...usage, windows: [...(Array.isArray(usage.windows) ? usage.windows : []), ...windows] }
  } catch {
    return usage
  }
}

/** A token as the account it belongs to: who, and when it stops working. */
export function accountOf(token) {
  const identity = tokenIdentity(token)
  return {
    key: accountKeyOf(token),
    ...(identity.uid ? { uid: identity.uid } : {}),
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.email ? { email: identity.email } : {}),
    ...(identity.expires ? { expires: identity.expires } : {}),
  }
}

// ---- reasoning effort ----------------------------------------------------

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"]

/**
 * The reasoning effort this request asks for.
 *
 * A picker selection reaches a provider as `reasoning_effort` (what an AI SDK
 * model variant sends) or `effort`; a client may also state it in the Anthropic
 * `thinking` budget, which is a token count rather than a level. CodeBuddy takes
 * a level, so the first two are used as they are and the budget is mapped.
 */
export function requestedEffort(body) {
  const direct = [body?.output_config?.effort, body?.reasoning_effort, body?.reasoning?.effort, body?.effort, body?.reasoningEffort]
    .map((value) => String(value ?? "").trim().toLowerCase())
    .find((value) => EFFORT_LEVELS.includes(value))
  if (direct) return direct

  const budget = Number(body?.thinking?.budget_tokens)
  if (body?.thinking?.type === "enabled" && Number.isFinite(budget) && budget > 0) {
    // Match Magpie's Anthropic budget conversion so the gateway and CLI agree.
    if (budget <= 4096) return "low"
    if (budget <= 12000) return "medium"
    if (budget <= 24000) return "high"
    return "xhigh"
  }
  return ""
}

// ---- the bridge ----------------------------------------------------------

// One held tool call: the MCP request CodeBuddy is waiting on, or the result it
// asked for after the call was answered with a "still running" placeholder.
//
// Keyed by the call id a client sends back. A call is removed once it has been
// settled and its result has been handed to the model, so a later request cannot
// match a call that belongs to an older turn.
const HELD_LIMIT = 256

function toolCallId() {
  return "toolu_" + randomBytes(12).toString("hex")
}

class Bridge {
  heldCalls = new Map()

  constructor() {
    this.pool = new SessionPool()
    this.sweeper = setInterval(() => {
      this.pool.sweep().catch(() => {})
    }, 60_000)
    this.sweeper.unref?.()
  }

  // A tool the model asked for. The turn that is streaming this call is waiting
  // for the client's result, so the MCP request stays open until it arrives.
  // `owner` is the session whose process made the call, set by createToolBridge.
  async #onToolCall(name, args, meta, owner) {
    const turn = owner?.turn
    if (!turn || turn.finished) throw new Error("no active CodeBuddy turn to run a tool for")
    const id = toolCallId()
    const call = {
      id,
      name,
      args,
      turn,
      session: owner,
      clientSeen: false,
      settled: false,
      resolve: null,
      reject: null,
      deadline: null,
    }
    const promise = new Promise((resolve, reject) => {
      call.resolve = resolve
      call.reject = reject
    })
    for (const [oldId, old] of this.heldCalls) {
      if (old.delivered) this.heldCalls.delete(oldId)
    }
    if (this.heldCalls.size >= HELD_LIMIT) throw new Error("too many pending CodeBuddy client tool results")
    this.heldCalls.set(id, call)
    // Hand the call to the streaming response, which turns it into a tool_use.
    owner.push({ type: "tool-call", call })
    // CodeBuddy's MCP client will not wait forever; answer before it gives up and
    // keep the real result for the follow-up prompt.
    call.deadline = setTimeout(() => {
      if (call.settled) return
      call.settled = true
      call.resolve(stillRunningText(call))
    }, envNumber("CODEBUDDY_BRIDGE_TOOL_DEADLINE_MS", TOOL_DEADLINE_MS))
    call.deadline.unref?.()
    return promise
  }

  /**
   * The MCP bridge for one session. The session is attached afterwards, so the
   * bridge holds a box the factory fills in as soon as the process is open.
   */
  toolBridgeFor() {
    const owner = { session: null }
    const bridge = this.pool.createToolBridge((name, args, meta) =>
      this.#onToolCall(name, args, meta, owner.session),
    )
    return { bridge, attach: (session) => { owner.session = session } }
  }

  finishTurn(turn) {
    clearTimeout(turn.toolTimer)
    turn.toolTimer = null
    turn.finished = true
    for (const [id, call] of this.heldCalls) {
      if (call.turn !== turn) continue
      clearTimeout(call.deadline)
      if (!call.settled) {
        call.settled = true
        call.reject(new Error("the CodeBuddy turn has ended"))
      }
      this.heldCalls.delete(id)
    }
  }

  retireTurn(turn) {
    if (turn.retiring) return turn.retiring
    this.finishTurn(turn)
    turn.session.busy = false
    turn.session.cancel()
    // Delete the mapping synchronously before reaping, so no new request can
    // claim this process while it is stopping. Its slot stays counted until exit.
    turn.retiring = this.pool.retire(turn.convKey, turn.session)
    return turn.retiring
  }

  waitForTools(turn) {
    clearTimeout(turn.toolTimer)
    if (turn.finished) return
    // This budget covers only time without a streaming reader, waiting for a
    // client's next tool result. It never limits a progressing model response.
    turn.toolTimer = setTimeout(() => {
      if (!turn.finished && !turn.streaming) void this.retireTurn(turn).catch(() => {})
    }, envNumber("CODEBUDDY_BRIDGE_TOOL_TIMEOUT_MS", TOOL_RESULT_TIMEOUT_MS))
    turn.toolTimer.unref?.()
  }

  resumeTurn(turn) {
    clearTimeout(turn.toolTimer)
    turn.toolTimer = null
  }

  async close() {
    clearInterval(this.sweeper)
    for (const turn of new Set([...this.heldCalls.values()].map((call) => call.turn))) this.finishTurn(turn)
    await this.pool.close()
  }
}

function stillRunningText(call) {
  return (
    `The tool ${call.name} is still running on the client. Its result will be sent in a follow-up message. ` +
    `Do not call it again; end this turn and wait for the result.`
  )
}

// ---- the response stream -------------------------------------------------

const STOP_REASON_MAP = {
  end_turn: "end_turn",
  max_tokens: "max_tokens",
  max_turn_requests: "end_turn",
  refusal: "end_turn",
}

function sseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

// Host-side CodeBuddy tools (tools the CLI runs itself rather than handing to
// the client) emit `builtin-tool` events. They are surfaced as plain text
// annotations instead of `tool_use` blocks: a client that receives `tool_use`
// tries to execute it again (or reports it as interrupted), and `server_tool_use`
// is filtered out by Magpie's Anthropic IR conversion. Plain text reaches every
// client protocol unchanged and never triggers a second execution.
const BUILTIN_TOOL_SKIP_NAMES = new Set(["DeferExecuteTool", "ToolSearch", "ToolSearchDeferred"])
const BUILTIN_TOOL_INPUT_CLIP = 400
const BUILTIN_TOOL_OUTPUT_CLIP = 1200

function builtinOutputText(value) {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(builtinOutputText).filter(Boolean).join("\n")
  if (typeof value === "object") {
    for (const key of ["output", "stdout", "content", "result", "text"]) {
      if (typeof value[key] === "string") return value[key]
    }
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function builtinContentText(content) {
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const item of content) {
    const inner = item?.type === "content" ? item.content : item
    if (inner?.type === "text" && typeof inner.text === "string") parts.push(inner.text)
  }
  return parts.join("\n")
}

function clipOneLine(value, limit) {
  const collapsed = String(value ?? "").replace(/\s+/g, " ").trim()
  if (collapsed.length <= limit) return collapsed
  return `${collapsed.slice(0, limit)}…`
}

function clipOutput(value, limit) {
  const string = String(value ?? "").replace(/\r\n/g, "\n").trim()
  if (string.length <= limit) return string
  return `${string.slice(0, limit)}\n[... ${string.length - limit} characters omitted ...]`
}

/**
 * Track CodeBuddy's `builtin-tool` notifications per toolCallId and return a
 * short text annotation when a host-executed tool finishes.
 *
 * CodeBuddy emits many streaming argument updates before `pending` (arguments
 * complete) and one terminal update (`completed` / `failed`). Only terminal
 * updates of tools the CLI actually executed are reported:
 * - calls bridged to the client (mcp__client-tools__*, DeferExecuteTool, mcp:*)
 *   already emit a real `tool_use` block and would otherwise be shown twice;
 * - native calls refused by our PreToolUse shadowing hook (or by permission
 *   policy) never ran and would be misleading to show as executed commands;
 * - ToolSearch is CodeBuddy's internal MCP tool lookup, pure noise here.
 *
 * Set CODEBUDDY_BRIDGE_BUILTIN_TOOLS=0 to turn these annotations off.
 */
export function builtinToolAnnouncer(suppressByCaller = false) {
  const seen = new Map()
  return (event) => {
    if (process.env.CODEBUDDY_BRIDGE_BUILTIN_TOOLS !== undefined) {
      if (process.env.CODEBUDDY_BRIDGE_BUILTIN_TOOLS === "0") return ""
    } else if (suppressByCaller) {
      return ""
    }
    const id = String(event?.id ?? "")
    if (!id) return ""
    const input = event.input && typeof event.input === "object" ? event.input : {}
    const delegatedName = event.toolName === "DeferExecuteTool" ? String(event.input?.toolName ?? "") : ""
    const toolName = String(delegatedName || event.toolName || "").trim()
    const title = String(event.name ?? "").trim()
    const prior = seen.get(id) ?? {}
    const priorInput = prior.input && typeof prior.input === "object" && !Array.isArray(prior.input)
      ? prior.input
      : {}
    const merged = {
      toolName: toolName || prior.toolName || "",
      // Terminal tool_call_update notifications omit `title`; ignore the
      // placeholder fallback so a later status update does not clobber it.
      title: (title && title !== "CodeBuddy tool" ? title : "") || prior.title || "",
      // Streaming argument updates may carry only part of the arguments; merge
      // them unless the CLI marked the incoming object as the complete set.
      input: Object.keys(input).length
        ? (event.argsComplete ? input : { ...priorInput, ...input })
        : prior.input ?? {},
    }
    seen.set(id, merged)

    const effectiveName = merged.toolName || merged.title
    if (
      BUILTIN_TOOL_SKIP_NAMES.has(merged.toolName) ||
      effectiveName.startsWith(BRIDGE_MCP_PREFIX) ||
      merged.title.startsWith(BRIDGE_MCP_PREFIX) ||
      merged.title.startsWith("mcp:")
    ) return ""

    const status = String(event.status ?? "").toLowerCase()
    if (status === "in_progress" || status === "pending" || !status) return ""
    if (status === "cancelled" || status === "canceled" || status === "rejected") {
      seen.delete(id)
      return ""
    }
    if (seen.has(`done:${id}`)) return ""
    seen.set(`done:${id}`, true)

    const outputText = builtinOutputText(event.output) || builtinContentText(event.content)
    if (
      outputText.includes("is not available in this session: the client provides its own tools") ||
      (status === "failed" && /^Error: PreToolUse:.*hook blocked this tool call:/m.test(outputText))
    ) {
      return ""
    }
    if (status === "failed" && /Permission denied for tool/i.test(outputText)) return ""

    const label = merged.toolName && merged.toolName !== merged.title
      ? `${merged.toolName} (${clipOneLine(merged.title, 120)})`
      : merged.toolName || merged.title || "CodeBuddy tool"
    const inputText = Object.keys(merged.input).length
      ? JSON.stringify(merged.input)
      : typeof event.input === "string" ? event.input : ""
    let line = `\n[工具] ${label}`
    if (inputText) line += `: ${clipOneLine(inputText, BUILTIN_TOOL_INPUT_CLIP)}`
    if (status === "failed") {
      line += ` → 失败: ${clipOutput(outputText, 400) || "error"}\n`
    } else {
      line += " → 完成\n"
      const output = clipOutput(outputText, BUILTIN_TOOL_OUTPUT_CLIP)
      if (output) line += `${output}\n`
    }
    return `${line}\n`
  }
}

/**
 * One Anthropic streaming response for one turn.
 *
 * The stream ends when the turn produced a tool call (stop_reason tool_use) or
 * when the prompt finished. A tool call does not finish the turn: the same
 * session keeps its prompt request open, and the next HTTP request continues it.
 */
const DEFAULT_BUILTIN_TOOL_QUIET_CALLERS = "hermes"

function callerSuppressesBuiltinTools(headers) {
  const raw = headerValue(headers, "x-magpie-caller-agent")
  const agent = raw ? String(raw).toLowerCase() : ""
  if (!agent) return false
  const list = String(process.env.CODEBUDDY_BRIDGE_BUILTIN_TOOLS_QUIET ?? DEFAULT_BUILTIN_TOOL_QUIET_CALLERS)
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return list.includes(agent)
}

function anthropicStream(session, turn, body, msgId, signal, headers) {
  turn.streaming = true
  const encoder = new TextEncoder()
  const content = []
  const builtinToolSuppressedCaller = callerSuppressesBuiltinTools(headers)
  const builtinTools = builtinToolAnnouncer(builtinToolSuppressedCaller)
  let blockIndex = 0
  let open = null
  let finished = false
  let pingTimer = null
  let abortHandler = null
  let emittedOutput = 0
  let emittedThinking = 0
  const model = body.model

  const usage = () =>
    usageBlock(
      session.usage,
      estimateInputTokens(body),
      { output: Math.max(emittedOutput, 1), thinking: emittedThinking },
    )

  return new ReadableStream({
    async start(controller) {
      const send = (event, data) => controller.enqueue(encoder.encode(sseEvent(event, data)))

      const closeBlock = () => {
        if (!open) return
        if (open.type === "text") {
          content.push({ type: "text", text: open.text })
        } else {
          const signature = thinkingSignature(session.sessionId, open.text)
          send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "signature_delta", signature },
          })
          content.push({ type: "thinking", thinking: open.text, signature })
        }
        send("content_block_stop", { type: "content_block_stop", index: blockIndex })
        blockIndex++
        open = null
      }

      const emitDelta = (type, value) => {
        if (!value) return
        if (open?.type !== type) {
          closeBlock()
          send("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block:
              type === "text"
                ? { type: "text", text: "" }
                : { type: "thinking", thinking: "" },
          })
          open = { type, text: "" }
        }
        open.text += value
        if (type === "text") emittedOutput += value.length
        else emittedThinking += value.length
        send("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta:
            type === "text"
              ? { type: "text_delta", text: value }
              : { type: "thinking_delta", thinking: value },
        })
      }

      const emitToolUse = (call) => {
        closeBlock()
        send("content_block_start", {
          type: "content_block_start",
          index: blockIndex,
          content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
        })
        send("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args ?? {}) },
        })
        send("content_block_stop", { type: "content_block_stop", index: blockIndex })
        blockIndex++
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args ?? {} })
      }

      const stop = (stopReason, final) => {
        closeBlock()
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: usage(),
        })
        send("message_stop", { type: "message_stop" })
        session.history = [...session.history, { role: "assistant", content }]
        if (final) turn.bridge.finishTurn(turn)
        turn.bridge.pool.release(session)
      }

      const detach = () => {
        finished = true
        turn.streaming = false
        if (pingTimer) clearInterval(pingTimer)
        pingTimer = null
        if (abortHandler) signal?.removeEventListener("abort", abortHandler)
        abortHandler = null
      }

      const abort = () => {
        if (finished) return
        detach()
        void turn.bridge.retireTurn(turn).catch(() => {})
        try {
          controller.error(signal?.reason ?? new Error("request aborted"))
        } catch {}
      }
      abortHandler = abort
      signal?.addEventListener("abort", abort, { once: true })
      if (signal?.aborted) return abort()

      try {
        send("message_start", {
          type: "message_start",
          message: {
            id: msgId,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        })
        pingTimer = setInterval(() => {
          try {
            send("ping", { type: "ping" })
          } catch {}
        }, PING_INTERVAL_MS)

        for (;;) {
          if (finished) return
          const event = await session.next(envNumber("CODEBUDDY_BRIDGE_TURN_IDLE_MS", TURN_IDLE_TIMEOUT_MS), signal)
          if (finished) return
          if (!event) {
            // No output for the whole idle budget: the CLI is wedged.
            session.cancel()
            throw new Error("CodeBuddy produced no output for too long")
          }
          if (event.type === "text") {
            emitDelta("text", event.text)
            continue
          }
          if (event.type === "thinking") {
            // CodeBuddy's thought stream, which is what makes the wait visible.
            //
            // Whether a client sees it is Magpie's decision, not this bridge's:
            // Magpie holds reasoning back from clients that did not ask and shows
            // it to the ones that did. The bridge cannot make that call — Magpie
            // strips `thinking` and the reasoning effort from an OpenAI-shaped
            // request before it arrives here — so the thought text always goes to
            // the thinking channel. It must never go out as the answer: that mixes
            // reasoning into the reply, which is what this bridge used to do.
            if (body.thinking?.type === "disabled") continue
            // Older Magpie (0.1.3492) held untrusted reasoning until ordinary
            // content began and released that hold on a whitespace text block.
            // Current Magpie (0.1.7656) classifies a whitespace delta as blank
            // (eventBlank) and keeps holding, while a Responses/Codex client
            // turns the text block into an empty assistant message that closes
            // the open reasoning item and splits one thought stream in two.
            // The lead is therefore opt-in for old Magpie only.
            //
            // When enabled, the thought chunk goes out before the lead: clients
            // that keep a single text part per message attach the later answer
            // to whichever text part opened first, so a lead sent ahead of this
            // thought would render the answer above it.
            if (event.text && !open && content.length === 0 && body.stream !== false &&
                process.env.CODEBUDDY_BRIDGE_THINKING_LEAD === "1") {
              emitDelta("thinking", event.text)
              emitDelta("text", STREAM_THINKING_LEAD)
              closeBlock() // keep the lead out of the answer block
              emittedOutput -= STREAM_THINKING_LEAD.length // not model output
              continue
            }
            emitDelta("thinking", event.text)
            continue
          }
          if (event.type === "usage") continue
          if (event.type === "builtin-tool") {
            const text = builtinTools ? builtinTools(event) : ""
            if (text) emitDelta("text", text)
            continue
          }
          if (event.type === "tool-call") {
            const call = event.call
            if (call.clientSeen) continue
            call.clientSeen = true
            emitToolUse(call)
            // The response ends while the prompt waits for a tool result. The
            // unfinished turn keeps its process reserved until it is continued.
            stop("tool_use", false)
            detach()
            turn.bridge.waitForTools(turn)
            controller.close()
            return
          }
          if (event.type === "turn-end") {
            const stopReason = STOP_REASON_MAP[event.stopReason] ?? "end_turn"
            stop(stopReason, true)
            detach()
            controller.close()
            return
          }
          if (event.type === "turn-error") {
            closeBlock()
            send("error", {
              type: "error",
              error: { type: "api_error", message: String(event.error?.message ?? event.error) },
            })
            void turn.bridge.retireTurn(turn).catch(() => {})
            detach()
            controller.close()
            return
          }
        }
      } catch (error) {
        if (finished) return
        void turn.bridge.retireTurn(turn).catch(() => {})
        detach()
        try {
          closeBlock()
          send("error", {
            type: "error",
            error: { type: "api_error", message: String(error?.message ?? error) },
          })
          controller.close()
        } catch {
          try {
            controller.error(error)
          } catch {}
        }
      }
    },
    cancel() {
      if (finished) return
      abortHandler?.()
    },
  })
}

// ---- one turn ------------------------------------------------------------

/**
 * Start a turn on a session: send the prompt and let it stream into the queue.
 *
 * The prompt request is not awaited here; promptSession resolves in the
 * background and pushes turn-end or turn-error when it does.
 */
function trackPrompt(turn, promise) {
  turn.prompt = promise
  void promise.then(({ stopReason, partial }) => {
    if (turn.finished || turn.prompt !== promise) return
    // Commit history only after the stream consumes this marker. A queued late
    // tool-result prompt supersedes this marker, but not the original output.
    turn.session.push({ type: "turn-end", stopReason, partial })
  }).catch((error) => {
    if (turn.finished || turn.prompt !== promise) return
    turn.session.push({ type: "turn-error", error })
    void turn.bridge.retireTurn(turn).catch(() => {})
  })
}

function startTurn(session, convKey, body, { history, turn: lastMessage }, bridge) {
  const turn = {
    convKey,
    session,
    bridge,
    finished: false,
    streaming: false,
    toolTimer: null,
  }
  // Whatever the previous turn left behind belongs to it, not this one: a
  // turn-end the old stream never read would otherwise end this turn at once,
  // and its text would be replayed as if it were the answer to this request.
  //
  // A turn that ended in a tool call is the exception: CodeBuddy is still holding
  // its prompt open, and the events it produces when the result arrives belong to
  // that turn, not to this one. Such a turn is never replaced while it is open.
  session.events.length = 0
  session.turn = turn
  session.busy = true
  // Usage is per turn: CodeBuddy reports each internal model call, and the
  // accumulated counts must not carry over from the previous turn.
  session.usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, credits: 0, contextUsed: 0, contextSize: 0 }

  // CodeBuddy keeps the conversation in its own session, so only the first turn
  // of a process carries the transcript. A later turn on the same process sends
  // just the new message.
  const parts = []
  const fresh = !session.seenInstructions
  if (fresh) {
    const rendered = renderHistory(history)
    if (rendered) {
      parts.push({
        type: "text",
        text: `The following is the conversation so far, for context. Continue it as the assistant.\n\n${rendered}\n\n---\n\n`,
      })
    }
    const instruction = systemText(canonicalBody(body))
    if (instruction) {
      parts.push({ type: "text", text: `Instructions from the client:\n\n${instruction}\n\n---\n\n` })
    }
    session.seenInstructions = true
  }
  parts.push(...turnParts(lastMessage))
  if (!parts.length) parts.push({ type: "text", text: "" })

  trackPrompt(turn, promptSession(session, parts))
  return turn
}

/**
 * Continue a turn whose tool results just arrived: resolve the held MCP calls so
 * CodeBuddy carries on inside the same prompt, and stream what it produces next.
 */
function continueTurn(session, turn, results) {
  if (results.some(({ call }) => !call || call.session !== session || call.turn !== turn)) return false
  turn.bridge.resumeTurn(turn)
  const late = []
  for (const { block, call } of results) {
    const value = toolResultValue(block)
    call.delivered = true
    clearTimeout(call.deadline)
    if (!call.settled) {
      call.settled = true
      call.resolve(value)
    } else {
      late.push(`[the result of the tool call ${call.name} you asked for earlier]\n${value}\n[end of tool result]`)
    }
  }
  if (late.length) {
    // The placeholder may have finished the old prompt while nobody was reading.
    // Wait for it before the follow-up; its stale end must not truncate the real
    // result's reply. Only the final prompt in this chain emits turn-end.
    session.events = session.events.filter((event) => event.type !== "turn-end")
    trackPrompt(turn, turn.prompt.then(() => promptSession(session, [{ type: "text", text: late.join("\n\n") }])))
  }
  return true
}

/** A tool_result block as the text the model sees. */
function toolResultValue(block) {
  const content = block?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part)
      continue
    }
    if (part?.type === "text") {
      parts.push(String(part.text ?? ""))
      continue
    }
    if (part?.type === "image") parts.push("[an image was returned by the tool]")
  }
  const text = parts.join("\n")
  return block?.is_error ? `[the tool reported an error]\n${text}` : text
}

/** The tool_result blocks of a request whose last message is a tool round. */
function toolResultsOf(body, bridge) {
  const { turn } = splitRequest(canonicalBody(body))
  if (!turn || turn.role !== "user" || !Array.isArray(turn.content)) return []
  const results = []
  for (const block of turn.content) {
    if (block?.type !== "tool_result") continue
    const id = String(block.tool_use_id ?? "")
    // A result whose call this bridge already answered is not a live round: the
    // model has seen it, so the request is an ordinary turn, not a continuation.
    const call = bridge.heldCalls.get(id) ?? null
    if (call && call.delivered) {
      bridge.heldCalls.delete(id)
      continue
    }
    results.push({ block, call })
  }
  return results
}

// ---- the HTTP surface ----------------------------------------------------

function jsonError(status, message, code, extra, extraHeaders) {
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: status === 400 ? "invalid_request_error" : "api_error",
        ...(code ? { code } : {}),
        message: String(message || "unknown error"),
        ...(extra ?? {}),
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        // SDKs that honour this stop retrying a request that cannot succeed.
        ...([400, 401, 409].includes(status) ? { "x-should-retry": "false" } : {}),
        ...(extraHeaders ?? {}),
      },
    },
  )
}

const MODEL_POOL_LIMIT = /该模型已(到达|达到)使用限额|reached its usage limit|usage limit of this model/i

// A per-model token/pool refusal (business code 14024, category quota) is a
// model-level rate limit, not a rejected account: Magpie must rest the model
// until the reset instead of signing the account in again.
function isModelPoolRefusal(error) {
  if (!error) return false
  if (Number(error.bizCode) === 14024) return true
  if (String(error.category ?? "").toLowerCase() === "quota") return true
  return MODEL_POOL_LIMIT.test(String(error.message ?? ""))
}

// Reset instants may arrive as unix seconds (or milliseconds) or an ISO-ish
// string. NaN when the value is not one of those.
function instantOf(value) {
  if (value === undefined || value === null || value === "") return NaN
  if (typeof value === "number") return Number.isFinite(value) ? (value > 1e11 ? value : value * 1000) : NaN
  if (typeof value === "string") {
    const numeric = Number(value)
    if (value.trim() !== "" && Number.isFinite(numeric)) return numeric > 1e11 ? numeric : numeric * 1000
    return Date.parse(value)
  }
  return NaN
}

function utcOffsetMinutes(source) {
  const match = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(source ?? ""))
  if (!match) return null
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0)
  if (minutes > 14 * 60) return null
  return match[1] === "-" ? -minutes : minutes
}

// The instant a vendor refusal names in its message. An offset must be spelled
// out there; guessing one puts the reset hours away from the real instant.
function resetFromMessage(message) {
  const source = String(message ?? "")
  const at =
    /reset at\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(source) ||
    /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(source)
  if (!at) return NaN
  const offset = utcOffsetMinutes(source)
  if (offset === null) return NaN
  return Date.UTC(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]) - offset * 60000
}

function retryAfterOf(error, now = Date.now()) {
  const quota = error?.quotaExceed && typeof error.quotaExceed === "object" ? error.quotaExceed : {}
  const reset =
    [instantOf(error?.resetAt), instantOf(quota.cycleEnd), resetFromMessage(error?.message)]
      .find((value) => Number.isFinite(value)) ?? NaN
  if (!Number.isFinite(reset)) return 0
  const seconds = Math.ceil((reset - now) / 1000)
  return seconds > 0 ? seconds : 0
}

function turnErrorResponse(error, rejectedMessage) {
  if (isModelPoolRefusal(error)) {
    const retryAfter = retryAfterOf(error)
    return jsonError(
      429,
      String(error?.message ?? error ?? "CodeBuddy request failed"),
      undefined,
      undefined,
      retryAfter ? { "Retry-After": String(retryAfter) } : undefined,
    )
  }
  const status = error?.status === 401 || error?.status === 403 ? 401 : error?.status || 502
  const message = status === 401
    ? rejectedMessage
    : String(error?.message ?? error ?? "CodeBuddy request failed")
  return jsonError(status, message)
}

async function handleCountTokens(body) {
  return new Response(JSON.stringify({ input_tokens: estimateInputTokens(body) }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

// ---- the session's working directory ------------------------------------

// Magpie adds this header to every request it forwards to a provider, and it
// survives the OpenAI → Anthropic body conversion, where `metadata` does not.
const WORK_DIR_HEADER = "x-magpie-work-dir"

// One header of a request, from a `Headers` instance or a plain field map. The
// loader sees both: a `Request` carries `Headers`, a plain `init` an object.
function headerValue(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === "function") return headers.get(name) ?? undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value.join(", ") : String(value)
  }
  return undefined
}

/**
 * The directory the CLI session works in.
 *
 * Magpie runs the plugin host under its own cwd — `/` when the app was started
 * from Finder — so the CLI's native tools would work there instead of in the
 * client's project. Two channels name one: `metadata.cwd`, which survives only
 * the Anthropic entry, and `x-magpie-work-dir`, a header Magpie puts on every
 * request it forwards, OpenAI chat included. `CODEBUDDY_BRIDGE_CWD` is the
 * default. An unusable directory fails the request: falling back to the host's
 * cwd would quietly read and write in the wrong tree.
 */
function resolveCwd(body, headers) {
  const override = body?.metadata?.cwd
  const fromBody = override !== undefined && override !== null && override !== ""
  const header = fromBody ? undefined : headerValue(headers, WORK_DIR_HEADER)
  const fromHeader = header !== undefined && header !== ""
  const status = fromBody || fromHeader ? 400 : 500
  const name = fromBody ? "metadata.cwd" : fromHeader ? WORK_DIR_HEADER : "CODEBUDDY_BRIDGE_CWD"
  const failed = (reason) => Object.assign(
    new Error(`the CLI session directory is unusable: ${reason}`),
    { statusCode: status },
  )
  const raw = fromBody ? override : fromHeader ? header : process.env.CODEBUDDY_BRIDGE_CWD
  if (raw === undefined || raw === null || raw === "") return process.cwd()
  let path = raw
  if (fromHeader) {
    try {
      path = decodeURIComponent(raw)
    } catch {
      throw failed(`${name} is not a percent-encoded path, got ${JSON.stringify(raw)}`)
    }
  }
  if (typeof path !== "string" || !isAbsolute(path)) throw failed(`${name} must be an absolute path, got ${JSON.stringify(path)}`)
  let stat
  try {
    stat = fs.statSync(path)
  } catch {
    throw failed(`${name} points at ${path}, which does not exist`)
  }
  if (!stat.isDirectory()) throw failed(`${name} points at ${path}, which is not a directory`)
  return resolve(path)
}

// What a live process must match to be reused. The cwd belongs here: CodeBuddy
// takes a directory when the process starts and keeps it for its whole life, so
// a request for another directory needs its own process, not the one open here.
function sessionConfiguration({ tools, allowNative, skipPermissions, cwd, settings, system }) {
  return createHash("sha256").update(JSON.stringify({
    tools, allowNative, skipPermissions, cwd, cli: launchKey(), settings, system,
  })).digest("hex")
}

/**
 * Answer one Anthropic Messages request.
 *
 * Three shapes arrive here: a new turn (send a prompt), the continuation of a
 * turn whose tools just ran (resolve them, keep streaming), and a request whose
 * history no longer matches the live session (start a fresh one).
 */
async function handleMessages(body, signal, bridge, authToken, headers) {
  validateBody(body)
  const canonical = canonicalBody(body)

  // The model list of the account this request runs under, so a route that
  // picked an account resolves the model against that account's own catalog.
  const models = authToken ? await catalogFor(authToken, bridge.pool) : await currentCatalog({ pool: bridge.pool })
  const requested = String(body.model ?? "")
  const model = resolveModel(models, requested)
  const modelId = model?.id ?? (requested.includes("/") ? requested.split("/").pop() : requested)

  // The effort the client's picker selected, passed to CodeBuddy as `--effort`.
  const wantedEffort = requestedEffort(body)
  const levels = (model?.efforts ?? []).filter((level) => EFFORT_LEVELS.includes(level))
  const rank = EFFORT_LEVELS.indexOf(wantedEffort)
  const effort = wantedEffort && levels.length
    ? [...levels].sort((a, b) => Math.abs(EFFORT_LEVELS.indexOf(a) - rank) - Math.abs(EFFORT_LEVELS.indexOf(b) - rank)
        || EFFORT_LEVELS.indexOf(b) - EFFORT_LEVELS.indexOf(a))[0]
    : wantedEffort

  // One conversation per account: Magpie routes a request to an account, and a
  // CodeBuddy process runs under exactly one account's token. Sharing a process
  // across accounts would answer as the wrong one, so the account is part of the
  // key that finds a live session.
  //
  // The effort is part of the key too: CodeBuddy takes it when the process starts
  // and keeps it for its whole life, so a turn asked for at another level needs
  // its own process rather than the one running at the previous level.
  const normalized = { ...canonical, model: modelId }
  const tools = normalizeTools(normalized)
  const allowNative = process.env.CODEBUDDY_BRIDGE_NATIVE_TOOLS !== "0"
  const skipPermissions = process.env.CODEBUDDY_BRIDGE_SKIP_PERMISSIONS === "1"
  // The directory the CLI works in: the request's override, the env default, or
  // the host's own cwd. Part of `configuration` below, so it selects a process.
  const cwd = resolveCwd(body, headers)
  // `allow` leaves native tools entirely to the CLI. The default hands a native
  // tool over to the client's own tool of the same intent, where one exists, so
  // the client sees and approves the call instead of the host running it unseen.
  // Windows has no `printf`, and this hook is a shell command.
  const settings = process.platform === "win32" || process.env.CODEBUDDY_BRIDGE_NATIVE_TOOLS === "allow"
    ? ""
    : nativeToolSettings(nativeToolShadow(tools))
  const configuration = sessionConfiguration({
    tools, allowNative, skipPermissions, cwd, settings, system: systemText(normalized),
  })
  const account = accountKeyOf(authToken)
  const spareKey = [account, modelId, effort || "-", configuration].join("\u0000")
  const convKey = spareKey + "\u0000" + conversationKey(canonical)
  const msgId = "msg_" + randomBytes(12).toString("hex")
  const { history, turn: lastMessage } = splitRequest(normalized)
  const sameHistory = (session) => Array.isArray(session.history)
    && session.history.length === history.length && historyExtends(history, session.history)

  const live = bridge.pool.peek(convKey)
  let results = toolResultsOf(normalized, bridge)

  // A held tool result whose call belongs to another live session cannot be
  // continued on `live`. That happens when the client changes the tool schema,
  // system prompt, effort or account before the tool round finishes — most
  // notably context compaction, which sends the pending tool_result under a
  // summarizer system prompt and a different tool list (so `convKey` differs and
  // `live` is null). Settle those abandoned turns so their CLI prompts unblock,
  // and replay them as transcript text on a fresh process instead of failing
  // with a 409 that compaction retries can never get past.
  const foreignResults = results.filter(({ call }) => call && call.session !== live)
  if (foreignResults.length) {
    log("tool result belongs to another live session configuration; replaying on a fresh CodeBuddy process")
    const foreignTurns = new Set(foreignResults.map(({ call }) => call.turn).filter(Boolean))
    for (const turn of foreignTurns) {
      void bridge.retireTurn(turn).catch(() => {})
    }
    results = results.filter(({ call }) => !call || call.session === live)
  }

  // A tool round for a turn that is still open on a live session.
  //
  // This is checked before the history test: the request that carries a tool
  // result also carries the assistant turn that asked for it, so its history is
  // necessarily longer than what the session was left with. The held call is the
  // authority on whether it belongs here, not the transcript.
  // A tool round whose transcript the client rewrote (context compression,
  // pruned tool output) cannot be resumed on the live process: CodeBuddy still
  // holds the call against its own copy of the history. That is a changed
  // transcript, not a different conversation, so retire the turn and let the
  // code below replay the whole history on a fresh process instead of failing
  // the request with a 409 (which gateways treat as non-retryable).
  if (results.length && live?.turn && !live.turn.finished && !live.turn.streaming && !sameHistory(live)) {
    log("tool result arrived on a rewritten history; replaying on a fresh CodeBuddy process")
    bridge.finishTurn(live.turn)
  }
  if (results.length && live?.turn && !live.turn.finished) {
    if (live.turn.streaming || !sameHistory(live)) {
      return jsonError(409, "this tool result does not match the completed response history")
    }
    const ok = continueTurn(live, live.turn, results)
    if (!ok) return jsonError(409, "this tool result does not match the active CodeBuddy turn")
    live.busy = true
    live.history = [...history, lastMessage]
    return new Response(anthropicStream(live, live.turn, normalized, msgId, signal, headers), {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
    })
  }
  // Resolve and validate everything that can fail before claiming a process.
  // A missing CLI or invalid tool schema must not leave an idle session busy.
  // A pinned CODEBUDDY_PATH that is unusable throws rather than falling back to
  // another install, so the message says what is wrong instead of "not found".
  let launch
  try {
    launch = await launchOf()
  } catch (error) {
    return jsonError(503, `the configured CodeBuddy CLI could not be used: ${error?.message ?? error}`)
  }
  if (!launch) {
    return jsonError(
      503,
      "the codebuddy CLI was not found on this machine. Install it with `npm install -g @tencent-ai/codebuddy-code`, or set CODEBUDDY_PATH to the CLI entry.",
    )
  }

  const factory = async () => {
    const { bridge: toolBridge, attach } = bridge.toolBridgeFor()
    toolBridge.setTools(tools)
    await toolBridge.start()
    let session
    try {
      session = await openCodeBuddySession({
        launch,
        argv: codebuddyLaunchArgs({
          model: modelId,
          // The effort the picker selected. CodeBuddy takes it per process, so a
          // session started at another level is not reused (see the effort check
          // below).
          effort,
          sessionPersistence: false,
          // `default` leaves each decision to this bridge (see decidePermission);
          // `dontAsk` would make the CLI refuse its own DeferExecuteTool before
          // the client's tool is ever reached.
          permissionMode: "default",
          skipPermissions,
          settings,
        }),
        cwd,
        env: childEnv(authToken),
        mcpServers: toolBridge.port ? [toolBridge.serverEntry] : [],
        startTimeoutMs: envNumber("CODEBUDDY_BRIDGE_START_TIMEOUT_MS", START_TIMEOUT_MS),
      })
    } catch (error) {
      await toolBridge.close().catch(() => {})
      throw error
    }
    // From here on, a tool call from this process finds its own session.
    attach(session)
    session.toolBridge = toolBridge
    // Client tools run on the client through DeferExecuteTool. Native tools run
    // in this session's cwd; one the client has a tool for is refused by the hook
    // in `settings` above, so the work goes to the client instead. =0 disables
    // them all.
    session.setPermissionDecider((request) => decidePermission(request, { allowNative }))
    const stop = session.stop.bind(session)
    session.stop = async () => {
      await toolBridge.close().catch(() => {})
      await stop()
    }
    return session
  }

  let session
  const deadline = Date.now() + envNumber("CODEBUDDY_BRIDGE_QUEUE_MS", 300_000)
  try {
    for (;;) {
      if (signal?.aborted) throw new AcpCancelledError()
      const existing = bridge.pool.peek(convKey)
      try {
        const acquired = await bridge.pool.acquire({
          convKey, history, factory, spareKey,
          forceNew: Boolean(existing) && !sameHistory(existing),
        })
        session = acquired.session
        break
      } catch (error) {
        const current = bridge.pool.peek(convKey)
        if (error?.statusCode !== 503) throw error
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw error
        // A response can finish (or another waiter retire it) between acquire's
        // rejection and this handler. Retry the claim instead of reporting busy.
        if (!current) {
          if (error.code === "conversation_busy") continue
          throw error
        }
        if (!current.busy && (!current.turn || current.turn.finished)) continue
        const waited = await bridge.pool.awaitTurn(convKey, remaining, signal)
        if (signal?.aborted) {
          if (waited) bridge.pool.release(waited)
          throw new AcpCancelledError()
        }
        if (!waited) {
          if (Date.now() >= deadline) throw Object.assign(new Error("CodeBuddy is still answering an earlier request for this conversation; try again"), { statusCode: 503 })
          // Another queued request may have retired the old process to replay its
          // own history. Join acquisition again rather than treating that as timeout.
          continue
        }
        // The previous stream has now committed its assistant message. Compare
        // again: a retry with older history must replay on a fresh process.
        if (sameHistory(waited)) {
          session = waited
          break
        }
        bridge.pool.release(waited)
      }
    }
  } catch (error) {
    if (error instanceof AcpCancelledError) throw error
    return jsonError(error?.statusCode ?? 502, error?.message ?? "unable to start CodeBuddy")
  }

  // Keep the request transcript before starting: stop() below commits the exact
  // assistant content delivered by this stream, including tool-use responses.
  session.history = [...history, lastMessage]
  try {
    startTurn(session, convKey, normalized, { history, turn: lastMessage }, bridge)
  } catch (error) {
    await bridge.retireTurn(session.turn).catch(() => {})
    throw error
  }
  if (prewarmEnabled()) void bridge.pool.prewarm(factory, spareKey)

  // A turn that fails before producing anything (a refused account, say) must
  // answer with a real HTTP status, which a stream that has already started
  // cannot do. Give it a short window to report that failure, then stream.
  //
  // The window must stay short: while it runs the client has received nothing at
  // all, and an agent shows that as its own spinner with no progress. A refused
  // account answers at once, so a couple of seconds is enough to catch it.
  try {
    const first = await session.peekNext(envNumber("CODEBUDDY_BRIDGE_FIRST_EVENT_MS", 2500), signal)
    if (first?.type === "turn-error") {
      await bridge.retireTurn(session.turn).catch(() => {})
      return turnErrorResponse(
        first.error,
        "CodeBuddy rejected the account. Sign in to this account again in Magpie's Providers page.",
      )
    }
  } catch (error) {
    await bridge.retireTurn(session.turn).catch(() => {})
    if (signal?.aborted) throw new AcpCancelledError()
    throw error
  }

  return new Response(anthropicStream(session, session.turn, normalized, msgId, signal, headers), {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  })
}

/** A non-streaming request answered from the stream. */
async function collectJson(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const content = []
  const usage = { input_tokens: 0, output_tokens: 0 }
  let stopReason = null
  let model = ""
  let id = ""
  let index = -1
  const blocks = new Map()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const split = buffer.indexOf("\n\n")
        if (split < 0) break
        const raw = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        const line = raw.split("\n").find((entry) => entry.startsWith("data: "))
        if (!line) continue
        let event
        try {
          event = JSON.parse(line.slice(6))
        } catch {
          continue
        }
        if (event.type === "message_start") {
          id = event.message?.id ?? id
          model = event.message?.model ?? model
        } else if (event.type === "content_block_start") {
          index = event.index
          blocks.set(index, { ...event.content_block })
        } else if (event.type === "content_block_delta") {
          const block = blocks.get(event.index)
          if (!block) continue
          const delta = event.delta ?? {}
          if (delta.type === "text_delta") block.text = (block.text ?? "") + delta.text
          else if (delta.type === "thinking_delta") block.thinking = (block.thinking ?? "") + delta.thinking
          else if (delta.type === "signature_delta") block.signature = delta.signature
          else if (delta.type === "input_json_delta") block.__json = (block.__json ?? "") + delta.partial_json
        } else if (event.type === "content_block_stop") {
          const block = blocks.get(index)
          if (block?.__json) {
            try {
              block.input = JSON.parse(block.__json)
            } catch {
              block.input = {}
            }
            delete block.__json
          }
        } else if (event.type === "message_delta") {
          stopReason = event.delta?.stop_reason ?? stopReason
          if (event.usage) Object.assign(usage, event.usage)
        } else if (event.type === "error") {
          throw new Error(event.error?.message ?? "CodeBuddy request failed")
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
  for (const block of blocks.values()) {
    delete block.__json
    content.push(block)
  }
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason ?? "end_turn",
    stop_sequence: null,
    usage,
  }
}

// ---- the plugin ----------------------------------------------------------

export const CodeBuddyCliPlugin = async () => {
  // A host that was killed leaves its CLI children behind; clear them before
  // this host starts adding more.
  void reapOrphanedAcpChildren()
  const bridge = new Bridge()
  const signIn = new CodeBuddySignIn()

  // The token each account's requests run under. Magpie scopes every call to one
  // account and hands the loader that account's credential; `getAuth()` reads it
  // again per call, so an account switched or renewed mid-conversation is picked
  // up without a restart.
  const tokenOf = async (getAuth) => {
    if (typeof getAuth === "function") {
      try {
        const auth = await getAuth()
        const stored = validToken(auth?.access ?? auth?.key)
        if (stored) return stored
      } catch {
        // A scoped account must never turn into the machine's default identity.
      }
      throw Object.assign(new Error("cannot read this CodeBuddy account's authorization; sign in to this account again"), { statusCode: 401 })
    }
    return readToken()
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER_ID] ??= {}
      Object.assign(config.provider[PROVIDER_ID], { name: BRAND.name, npm: NPM_ANTHROPIC, api: VIRTUAL_BASE })
    },
    auth: {
      provider: PROVIDER_ID,
      icon: BRAND.icon,
      // Several accounts, one per CodeBuddy sign-in: Magpie keeps each under its
      // own key and routes across them (smart, order, rotate, …). Not `single`.
      methods: [
        {
          type: "oauth",
          label: "Sign in with CodeBuddy",
          // The browser sign-in CodeBuddy's own CLI and desktop app use. Each
          // completed sign-in becomes another account.
          authorize: async () => {
            const started = await signIn.start().catch((error) => {
              throw error instanceof SignInError ? error : new SignInError(String(error?.message ?? error))
            })
            return {
              url: started.url,
              instructions:
                "Sign in to CodeBuddy in the browser that opens. This page keeps waiting; nothing needs to be pasted.",
              method: "auto",
              callback: async () => {
                // Magpie calls this once and waits; poll until CodeBuddy hands
                // over the account's token or the flow expires.
                const deadline = Date.now() + started.expiresIn * 1000
                for (;;) {
                  const got = await signIn.poll(started.state)
                  if (got) {
                    const { token, identity } = got
                    // Magpie stores this as the account's credential. The token
                    // is the account; the id and name are how Magpie tells two
                    // accounts apart and labels them.
                    return {
                      type: "success",
                      access: token,
                      refresh: "",
                      expires: identity.expires,
                      ...(identity.uid ? { uid: identity.uid } : {}),
                      ...(identity.name ? { accountId: identity.name } : {}),
                      ...(identity.email ? { metadata: { email: identity.email } } : {}),
                    }
                  }
                  if (Date.now() >= deadline) {
                    signIn.cancel(started.state)
                    return { type: "failed", error: "the CodeBuddy sign-in expired; start it again" }
                  }
                  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_S * 1000))
                }
              },
            }
          },
        },
        {
          // A token copied from a CodeBuddy session, for an account the browser
          // flow cannot reach (an enterprise deployment, a headless machine).
          type: "api",
          label: "Paste an access token",
          placeholder: "eyJhbGciOi…",
          async authorize(inputs) {
            const token = validToken(inputs?.key ?? inputs?.token ?? inputs?.accessToken)
            if (!token) return { type: "failed", error: "that is not a CodeBuddy access token" }
            const identity = tokenIdentity(token)
            return {
              type: "success",
              key: token,
              ...(identity.uid || identity.name ? { metadata: { uid: identity.uid, name: identity.name, email: identity.email } } : {}),
            }
          },
        },
      ],
      // Magpie scopes this callback to the account being refreshed. Never fall
      // back to the machine's login when a configured account lacks credentials.
      async usage(getAuth) {
        try {
          const auth = typeof getAuth === "function" ? await getAuth() : undefined
          const token = validToken(auth?.access ?? auth?.key ?? (typeof getAuth === "function" ? "" : readToken()))
          const usage = await creditUsage(token, { uid: auth?.uid ?? auth?.metadata?.uid })
          return await withModelPoolWindows(usage, auth, token)
        } catch {
          return { error: "无法读取此 CodeBuddy 账号的授权，请重新授权。", signIn: "kept" }
        }
      },
      loader: async (getAuth) => ({
        baseURL: VIRTUAL_BASE,
        apiKey: "codebuddy-cli",
        fetch: async (input, init = {}) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input?.url ?? String(input)
          const rawBody =
            typeof init.body === "string"
              ? init.body
              : init.body
                ? new TextDecoder().decode(init.body)
                : typeof input?.text === "function"
                  ? await input.text()
                  : ""
          let body
          try {
            body = rawBody ? JSON.parse(rawBody) : {}
          } catch {
            return jsonError(400, "the request body is not valid JSON")
          }
          if (/\/count[_-]tokens(?:$|[/?#])/i.test(url)) {
            if (!Array.isArray(body?.messages)) return jsonError(400, "invalid count_tokens request")
            return handleCountTokens(body)
          }
          // The directory header survives the entry's body conversion, so it is
          // read from whichever shape carries the headers here.
          const headers = init.headers ?? input?.headers
          // This request's account, read per call: the same loader serves every
          // account, and Magpie routes between them.
          try {
            const token = await tokenOf(getAuth)
            const response = await handleMessages(body, init.signal, bridge, token, headers)
            if (body.stream === false && response.ok) {
              return new Response(JSON.stringify(await collectJson(response.body)), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            }
            return response
          } catch (error) {
            if (error instanceof UnsupportedContent) return jsonError(400, error.message)
            if (error instanceof AcpCancelledError) return jsonError(499, "the request was cancelled")
            if (error instanceof AcpTurnError) {
              return turnErrorResponse(
                error,
                "CodeBuddy rejected this account. Sign in to it again from Magpie's Providers page, or run `codebuddy` in a terminal and use /login.",
              )
            }
            return jsonError(error?.statusCode ?? 502, error?.message ?? "CodeBuddy request failed")
          }
        },
      }),
    },
    provider: {
      id: PROVIDER_ID,
      npm: NPM_ANTHROPIC,
      // Magpie asks this once per account with that account's credential, so the
      // list is what the account can actually serve.
      models: async (_provider, context = {}) => {
        const token = validToken(context?.auth?.access ?? context?.auth?.key)
        if (context.auth != null && !token) throw new Error("this CodeBuddy account has no valid authorization")
        const models = token ? await catalogFor(token, bridge.pool) : await currentCatalog({ pool: bridge.pool })
        const out = {}
        for (const model of models) {
          out[model.id] = {
            id: model.id,
            name: model.name,
            npm: NPM_ANTHROPIC,
            api: { id: model.id, url: VIRTUAL_BASE, npm: NPM_ANTHROPIC },
            limit: {
              context: model.context ?? 128000,
              // Anthropic clients share this allowance between thought and text.
              // 8192 clips DSH's high budget (16384) to 7168, which Magpie reads
              // as medium. ACP has no max_tokens knob; avoid inventing that cap.
              output: model.output ?? (model.reasoning ? 32768 : 8192),
            },
            capabilities: {
              ...(model.images ? { attachment: true, input: { text: true, image: true }, output: { text: true } } : {}),
              ...(model.reasoning ? { reasoning: true } : {}),
            },
            ...(model.reasoning && model.efforts?.length
              ? {
                  variants: Object.fromEntries(
                    // The variant carries the effort as `reasoningEffort`, which is
                    // how magpie tells the provider what the picker selected; an
                    // empty settings object would select nothing.
                    model.efforts.map((effort) => [effort, { reasoningEffort: effort }]),
                  ),
                }
              : {}),
          }
        }
        return out
      },
    },
    // Magpie's own hook; OpenCode ignores it.
    usage: async () => ({
      provider: PROVIDER_ID,
      ...(catalogError ? { error: catalogError } : {}),
    }),
    dispose: async () => {
      signIn.cancel()
      await bridge.close()
    },
  }
}

export default { id: PROVIDER_ID, server: CodeBuddyCliPlugin }

// Kept for the tests, which drive the same translation the plugin does.
export const _internal = {
  PROVIDER_ID,
  VIRTUAL_BASE,
  childEnv,
  usageAccountOf,
  modelsFromSession,
  resolveModel,
  handleMessages,
  resolveCwd,
  sessionConfiguration,
  anthropicStream,
  toolResultsOf,
  toolResultValue,
  startTurn,
  continueTurn,
  fallbackCatalog,
  catalogCachePath,
  catalogCacheKey,
  readCatalogCache,
  writeCatalogCache,
}
