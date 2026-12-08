// The directory a CLI session works in: which channel carries it, what counts
// as a usable one, and that it is part of the session identity.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { _internal } from "../index.mjs"

const { resolveCwd, sessionConfiguration } = _internal

const withEnv = (value, fn) => {
  const saved = process.env.CODEBUDDY_BRIDGE_CWD
  if (value === undefined) delete process.env.CODEBUDDY_BRIDGE_CWD
  else process.env.CODEBUDDY_BRIDGE_CWD = value
  try {
    return fn()
  } finally {
    if (saved === undefined) delete process.env.CODEBUDDY_BRIDGE_CWD
    else process.env.CODEBUDDY_BRIDGE_CWD = saved
  }
}

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cwd-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const thrownStatus = (fn) => {
  try {
    fn()
  } catch (error) {
    return { status: error.statusCode, message: error.message }
  }
  return assert.fail("expected the call to throw")
}

test("no override and no env keeps the host's own directory", () => {
  withEnv(undefined, () => assert.equal(resolveCwd({ messages: [] }), process.cwd()))
})

test("CODEBUDDY_BRIDGE_CWD is the default for a request that names none", (t) => {
  const dir = tempDir(t)
  withEnv(dir, () => assert.equal(resolveCwd({ messages: [] }), dir))
})

test("the request's metadata.cwd wins over the env default", (t) => {
  const dir = tempDir(t)
  const other = tempDir(t)
  withEnv(other, () => assert.equal(resolveCwd({ metadata: { cwd: dir } }), dir))
})

test("a trailing separator resolves to the same directory", (t) => {
  const dir = tempDir(t)
  withEnv(undefined, () => assert.equal(resolveCwd({ metadata: { cwd: dir + "/" } }), dir))
})

test("a missing directory fails the request with 400 and names the field", (t) => {
  const dir = tempDir(t)
  const missing = join(dir, "nope")
  withEnv(undefined, () => {
    const { status, message } = thrownStatus(() => resolveCwd({ metadata: { cwd: missing } }))
    assert.equal(status, 400)
    assert.match(message, /metadata\.cwd/)
    assert.match(message, /does not exist/)
  })
})

test("a file is not a directory", (t) => {
  const dir = tempDir(t)
  const file = join(dir, "a.txt")
  writeFileSync(file, "x")
  withEnv(undefined, () => {
    const { status, message } = thrownStatus(() => resolveCwd({ metadata: { cwd: file } }))
    assert.equal(status, 400)
    assert.match(message, /not a directory/)
  })
})

test("a relative path fails instead of being resolved against the host", () => {
  withEnv(undefined, () => {
    const { status, message } = thrownStatus(() => resolveCwd({ metadata: { cwd: "." } }))
    assert.equal(status, 400)
    assert.match(message, /absolute/)
  })
})

test("a non-string override fails", () => {
  withEnv(undefined, () => {
    const { status } = thrownStatus(() => resolveCwd({ metadata: { cwd: 42 } }))
    assert.equal(status, 400)
  })
})

test("an unusable env default fails as a plugin fault", (t) => {
  const dir = tempDir(t)
  withEnv(join(dir, "gone"), () => {
    const { status, message } = thrownStatus(() => resolveCwd({ messages: [] }))
    assert.equal(status, 500)
    assert.match(message, /CODEBUDDY_BRIDGE_CWD/)
  })
})

test("the session configuration changes when the cwd changes", (t) => {
  const dir = tempDir(t)
  const other = tempDir(t)
  const base = { tools: [], allowNative: true, skipPermissions: false, settings: "", system: "" }
  const a = sessionConfiguration({ ...base, cwd: dir })
  assert.equal(sessionConfiguration({ ...base, cwd: dir }), a, "the same cwd must find the same process")
  assert.notEqual(sessionConfiguration({ ...base, cwd: other }), a)
})
