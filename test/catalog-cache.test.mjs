// Cold-start catalog persistence tests: verifies that the plugin persists the
// last successful ACP model catalog per account and serves it instead of the
// 3-model FALLBACK_MODELS when a cold-start probe exceeds CATALOG_WAIT_MS.

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { waitFor } from "./testkit.mjs"

const FAKE_ACP_URL = new URL("./fake-acp.mjs", import.meta.url).href

let importSeq = 0
const loadFreshPlugin = () => import(`../index.mjs?catalog-cache=${Date.now()}-${++importSeq}`)

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  return `${header}.${payload}.sig`
}

function acpModel(modelId, name, { maxInputTokens = 1000000, maxOutputTokens = 32768, reasoning = true, images = true, efforts = ["low", "high"] } = {}) {
  return {
    modelId,
    name,
    _meta: {
      maxInputTokens,
      maxOutputTokens,
      supportsReasoning: reasoning,
      supportsImages: images,
      effortOptions: efforts.map((value) => ({ value, name: value })),
    },
  }
}

function makeLauncher({ models, delayMs = 0, hang = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cbc-cat-launch-"))
  const launcher = join(dir, "codebuddy")
  if (hang) {
    // Stay alive without answering ACP initialize until killed or stdin closes.
    writeFileSync(
      launcher,
      `#!/usr/bin/env node
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
setTimeout(() => process.exit(0), 10000)
`,
    )
    return { dir, launcher }
  }
  const scenarioPath = join(dir, "scenario.json")
  writeFileSync(scenarioPath, JSON.stringify({ models }))
  const delayLine = delayMs > 0 ? `await new Promise((r) => setTimeout(r, ${Number(delayMs)}))\n` : ""
  writeFileSync(
    launcher,
    `#!/usr/bin/env node
${delayLine}process.env.FAKE_ACP_SCENARIO_FILE = ${JSON.stringify(scenarioPath)}
await import(${JSON.stringify(FAKE_ACP_URL)})
`,
  )
  return { dir, launcher }
}

function withEnv(t, overrides) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

const FULL_CATALOG_V1 = [
  acpModel("hy3", "Hy3", { maxInputTokens: 192000 }),
  acpModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
  acpModel("glm-5.3", "GLM 5.3"),
  acpModel("glm-5.3-flashx", "GLM 5.3 FlashX", { efforts: ["low", "medium", "high"] }),
  acpModel("deepseek-v4-pro", "DeepSeek V4 Pro", { maxOutputTokens: 65536, efforts: ["medium", "high", "xhigh"] }),
]

const FULL_CATALOG_V2 = [
  ...FULL_CATALOG_V1,
  acpModel("hy4-pro", "Hy4 Pro", { maxInputTokens: 512000 }),
]

const ACCOUNT_B_CATALOG = [
  acpModel("hy3", "Hy3", { maxInputTokens: 192000 }),
  acpModel("glm-5.3-flashx", "GLM 5.3 FlashX"),
  acpModel("account-b-only", "Account B Only"),
]

test("cold start with persisted catalog and hanging probe returns persisted full list", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "cbc-cat-cache-"))
  const cacheFile = join(cacheDir, "catalog-cache.json")
  const fast = makeLauncher({ models: FULL_CATALOG_V1 })
  const slow = makeLauncher({ hang: true })
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(fast.dir, { recursive: true, force: true })
    rmSync(slow.dir, { recursive: true, force: true })
  })

  withEnv(t, {
    CODEBUDDY_BRIDGE_CATALOG_CACHE: cacheFile,
    CODEBUDDY_BRIDGE_CATALOG_WAIT_MS: "5000",
    CODEBUDDY_BRIDGE_START_TIMEOUT_MS: "5000",
    CODEBUDDY_PATH: fast.launcher,
  })

  // Warm run: probe succeeds and persists the 5-model catalog.
  const firstMod = await loadFreshPlugin()
  const firstHooks = await firstMod.CodeBuddyCliPlugin()
  t.after(() => firstHooks.dispose())
  const warmModels = await firstHooks.provider.models()
  assert.deepEqual(Object.keys(warmModels).sort(), FULL_CATALOG_V1.map((m) => m.modelId).sort())
  assert.ok(existsSync(cacheFile), "successful probe must write disk cache")

  // Cold start: fresh module state + hanging probe must serve persisted catalog.
  process.env.CODEBUDDY_PATH = slow.launcher
  process.env.CODEBUDDY_BRIDGE_CATALOG_WAIT_MS = "80"
  process.env.CODEBUDDY_BRIDGE_START_TIMEOUT_MS = "400"
  const coldMod = await loadFreshPlugin()
  const coldHooks = await coldMod.CodeBuddyCliPlugin()
  t.after(() => coldHooks.dispose())
  const coldModels = await coldHooks.provider.models()

  assert.deepEqual(Object.keys(coldModels).sort(), FULL_CATALOG_V1.map((m) => m.modelId).sort())
  assert.equal(coldModels["glm-5.3-flashx"].variants.medium.reasoningEffort, "medium")
  assert.equal(coldModels["deepseek-v4-pro"].limit.output, 65536)
})

test("cold start with no cache and hanging probe falls back to FALLBACK_MODELS", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "cbc-cat-nocache-"))
  const cacheFile = join(cacheDir, "catalog-cache.json")
  const slow = makeLauncher({ hang: true })
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(slow.dir, { recursive: true, force: true })
  })

  withEnv(t, {
    CODEBUDDY_BRIDGE_CATALOG_CACHE: cacheFile,
    CODEBUDDY_BRIDGE_CATALOG_WAIT_MS: "80",
    CODEBUDDY_BRIDGE_START_TIMEOUT_MS: "400",
    CODEBUDDY_PATH: slow.launcher,
  })

  const mod = await loadFreshPlugin()
  const hooks = await mod.CodeBuddyCliPlugin()
  t.after(() => hooks.dispose())
  const models = await hooks.provider.models()

  const fallbackIds = mod._internal.fallbackCatalog().map((m) => m.id).sort()
  assert.deepEqual(Object.keys(models).sort(), fallbackIds)
  assert.equal(existsSync(cacheFile), false, "fallback must not be persisted to disk")
})

test("persisted catalog is scoped per account and survives JWT refresh", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "cbc-cat-acct-"))
  const cacheFile = join(cacheDir, "catalog-cache.json")
  const launchA = makeLauncher({ models: FULL_CATALOG_V1 })
  const launchB = makeLauncher({ models: ACCOUNT_B_CATALOG })
  const slow = makeLauncher({ hang: true })
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(launchA.dir, { recursive: true, force: true })
    rmSync(launchB.dir, { recursive: true, force: true })
    rmSync(slow.dir, { recursive: true, force: true })
  })

  const tokenB1 = makeJwt({ sub: "user-h30hc8", jti: "token-v1" })
  const tokenB2 = makeJwt({ sub: "user-h30hc8", jti: "token-v2-refreshed" })
  const tokenC = makeJwt({ sub: "user-never-probed", jti: "token-c" })

  withEnv(t, {
    CODEBUDDY_BRIDGE_CATALOG_CACHE: cacheFile,
    CODEBUDDY_BRIDGE_CATALOG_WAIT_MS: "5000",
    CODEBUDDY_BRIDGE_START_TIMEOUT_MS: "5000",
    CODEBUDDY_PATH: launchA.launcher,
  })

  // Probe default account ("cli") with catalog A.
  const warmA = await loadFreshPlugin()
  const hooksA = await warmA.CodeBuddyCliPlugin()
  t.after(() => hooksA.dispose())
  await hooksA.provider.models()

  // Probe tokened account B with catalog B.
  process.env.CODEBUDDY_PATH = launchB.launcher
  const warmB = await loadFreshPlugin()
  const hooksB = await warmB.CodeBuddyCliPlugin()
  t.after(() => hooksB.dispose())
  await hooksB.provider.models(undefined, { auth: { access: tokenB1 } })

  // Cache file must not contain raw tokens or raw uids.
  const rawCache = readFileSync(cacheFile, "utf8")
  assert.equal(rawCache.includes(tokenB1), false)
  assert.equal(rawCache.includes("user-h30hc8"), false)

  // Cold start with hanging probe: each account gets only its own catalog.
  process.env.CODEBUDDY_PATH = slow.launcher
  process.env.CODEBUDDY_BRIDGE_CATALOG_WAIT_MS = "80"
  process.env.CODEBUDDY_BRIDGE_START_TIMEOUT_MS = "400"
  const coldMod = await loadFreshPlugin()
  const coldHooks = await coldMod.CodeBuddyCliPlugin()
  t.after(() => coldHooks.dispose())

  const defaultModels = await coldHooks.provider.models()
  assert.deepEqual(Object.keys(defaultModels).sort(), FULL_CATALOG_V1.map((m) => m.modelId).sort())

  const acctBModels = await coldHooks.provider.models(undefined, { auth: { access: tokenB2 } })
  assert.deepEqual(Object.keys(acctBModels).sort(), ACCOUNT_B_CATALOG.map((m) => m.modelId).sort())

  const acctCModels = await coldHooks.provider.models(undefined, { auth: { access: tokenC } })
  const fallbackIds = coldMod._internal.fallbackCatalog().map((m) => m.id).sort()
  assert.deepEqual(Object.keys(acctCModels).sort(), fallbackIds)
})

test("later successful probe refreshes and replaces the persisted cache", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "cbc-cat-refresh-"))
  const cacheFile = join(cacheDir, "catalog-cache.json")
  const launchV1 = makeLauncher({ models: FULL_CATALOG_V1 })
  const launchV2Slow = makeLauncher({ models: FULL_CATALOG_V2, delayMs: 200 })
  const slow = makeLauncher({ hang: true })
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(launchV1.dir, { recursive: true, force: true })
    rmSync(launchV2Slow.dir, { recursive: true, force: true })
    rmSync(slow.dir, { recursive: true, force: true })
  })

  withEnv(t, {
    CODEBUDDY_BRIDGE_CATALOG_CACHE: cacheFile,
    CODEBUDDY_BRIDGE_CATALOG_WAIT_MS: "5000",
    CODEBUDDY_BRIDGE_START_TIMEOUT_MS: "5000",
    CODEBUDDY_PATH: launchV1.launcher,
  })

  // Seed cache with V1.
  const mod1 = await loadFreshPlugin()
  const hooks1 = await mod1.CodeBuddyCliPlugin()
  t.after(() => hooks1.dispose())
  await hooks1.provider.models()

  // Cold start with slow V2 probe: first answer uses persisted V1, then background probe writes V2.
  process.env.CODEBUDDY_PATH = launchV2Slow.launcher
  process.env.CODEBUDDY_BRIDGE_CATALOG_WAIT_MS = "80"
  const mod2 = await loadFreshPlugin()
  const hooks2 = await mod2.CodeBuddyCliPlugin()
  t.after(() => hooks2.dispose())
  const immediate = await hooks2.provider.models()
  assert.deepEqual(Object.keys(immediate).sort(), FULL_CATALOG_V1.map((m) => m.modelId).sort())

  await waitFor(() => {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8"))
      return parsed?.accounts?.cli?.models?.some((m) => m.id === "hy4-pro")
    } catch {
      return false
    }
  }, { timeoutMs: 5000 })

  // Next cold start with a hanging probe serves V2 from disk.
  process.env.CODEBUDDY_PATH = slow.launcher
  process.env.CODEBUDDY_BRIDGE_START_TIMEOUT_MS = "400"
  const mod3 = await loadFreshPlugin()
  const hooks3 = await mod3.CodeBuddyCliPlugin()
  t.after(() => hooks3.dispose())
  const afterRestart = await hooks3.provider.models()
  assert.deepEqual(Object.keys(afterRestart).sort(), FULL_CATALOG_V2.map((m) => m.modelId).sort())
})

test("malformed or invalid cache file is tolerated and repaired on next successful probe", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "cbc-cat-corrupt-"))
  const cacheFile = join(cacheDir, "catalog-cache.json")
  const slow = makeLauncher({ hang: true })
  const fast = makeLauncher({ models: FULL_CATALOG_V1 })
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(slow.dir, { recursive: true, force: true })
    rmSync(fast.dir, { recursive: true, force: true })
  })

  withEnv(t, {
    CODEBUDDY_BRIDGE_CATALOG_CACHE: cacheFile,
    CODEBUDDY_BRIDGE_CATALOG_WAIT_MS: "80",
    CODEBUDDY_BRIDGE_START_TIMEOUT_MS: "400",
    CODEBUDDY_PATH: slow.launcher,
  })

  for (const payload of [
    "{not valid json",
    JSON.stringify({ version: 99, accounts: {} }),
    JSON.stringify({ version: 1, accounts: { cli: { models: [{ name: "missing-id" }] } } }),
  ]) {
    writeFileSync(cacheFile, payload, "utf8")
    const mod = await loadFreshPlugin()
    const hooks = await mod.CodeBuddyCliPlugin()
    t.after(() => hooks.dispose())
    const models = await hooks.provider.models()
    const fallbackIds = mod._internal.fallbackCatalog().map((m) => m.id).sort()
    assert.deepEqual(Object.keys(models).sort(), fallbackIds)
  }

  // Next successful probe repairs the corrupt file.
  writeFileSync(cacheFile, "{truncated", "utf8")
  process.env.CODEBUDDY_PATH = fast.launcher
  process.env.CODEBUDDY_BRIDGE_CATALOG_WAIT_MS = "5000"
  process.env.CODEBUDDY_BRIDGE_START_TIMEOUT_MS = "5000"
  const mod = await loadFreshPlugin()
  const hooks = await mod.CodeBuddyCliPlugin()
  t.after(() => hooks.dispose())
  const repaired = await hooks.provider.models()
  assert.deepEqual(Object.keys(repaired).sort(), FULL_CATALOG_V1.map((m) => m.modelId).sort())

  const parsed = JSON.parse(readFileSync(cacheFile, "utf8"))
  assert.equal(parsed.version, 1)
  assert.equal(parsed.accounts.cli.models.length, FULL_CATALOG_V1.length)
})
