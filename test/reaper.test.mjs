import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import test from "node:test"

import {
  installAcpExitReaper,
  killTrackedAcpChildren,
  parseOrphanPids,
  trackAcpChild,
  trackedAcpChildren,
  untrackAcpChild,
} from "../reaper.mjs"

test("only reparented codebuddy ACP processes are reaped", () => {
  const sample = [
    "  123     1 /usr/local/bin/codebuddy --acp --acp-transport stdio",
    "  124   456 /usr/local/bin/codebuddy --acp --acp-transport stdio",
    "  125     1 /usr/local/bin/codebuddy --version",
    "  126     1 /usr/local/bin/node server.js --acp",
    "  127     1 /Applications/CodeBuddy.app/Contents/MacOS/codebuddy --acp --tools default",
  ].join("\n")
  assert.deepEqual(parseOrphanPids(sample), [123, 127])
})

test("an orphan adopted by the user manager is still reaped", () => {
  const sample = [
    "  201  1144 /home/ubuntu/.npm-global/bin/codebuddy --acp --acp-transport stdio",
    "  202  9999 /home/ubuntu/.npm-global/bin/codebuddy --acp --acp-transport stdio",
  ].join("\n")
  assert.deepEqual(parseOrphanPids(sample, new Set([1, 1144])), [201])
})

test("a tracked child is untracked without being killed", () => {
  trackAcpChild(4242)
  assert.deepEqual(trackedAcpChildren(), [4242])
  untrackAcpChild(4242)
  assert.deepEqual(trackedAcpChildren(), [])
})

test("tracked children are killed when the host exits", async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  })
  await once(child, "spawn")
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {}
  })
  trackAcpChild(child.pid)
  assert.deepEqual(trackedAcpChildren(), [child.pid])
  killTrackedAcpChildren()
  await once(child, "exit")
  assert.equal(child.signalCode, "SIGKILL")
  assert.deepEqual(trackedAcpChildren(), [])
})

test("the exit reaper installs only once", () => {
  const before = process.listenerCount("exit")
  installAcpExitReaper()
  installAcpExitReaper()
  assert.equal(process.listenerCount("exit"), before + 1)
})
