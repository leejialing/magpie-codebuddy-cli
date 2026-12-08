import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import test from "node:test"

import {
  adopterPids,
  installAcpExitReaper,
  killTrackedAcpChildren,
  parseOrphanPids,
  PS_ARGS,
  readProcessTable,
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

test("macOS has no subreaper, so only init is an adopter", () => {
  let reads = 0
  const pids = adopterPids(123, {
    platform: "darwin",
    readFileSync: () => {
      reads++
      throw new Error("ENOENT")
    },
  })
  assert.deepEqual([...pids], [1])
  assert.equal(reads, 0, "the /proc probe must not run off Linux")
})

test("a missing /proc falls back to init instead of failing", () => {
  const pids = adopterPids(process.pid, {
    platform: "linux",
    readFileSync: () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    },
  })
  assert.deepEqual([...pids], [1])
})

test("the process table is read untruncated", () => {
  // BSD ps cuts `command` to the window width without -ww; macOS install paths
  // are long enough for that to hide the --acp argument.
  assert.deepEqual(PS_ARGS, ["-A", "-ww", "-o", "pid=,ppid=,command="])
})

test("a long command line survives the process table", { skip: process.platform === "win32" }, async (t) => {
  const marker = `marker-${"f".repeat(120)}`
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", "codebuddy", "--acp", marker], {
    detached: true,
    stdio: "ignore",
  })
  await once(child, "spawn")
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {}
  })

  const table = await readProcessTable()
  const line = table.split("\n").find((entry) => new RegExp(`^\\s*${child.pid}\\s+`).test(entry))
  assert.ok(line, "the child should be in the table")
  assert.match(line, /--acp\b/)
  assert.ok(line.includes(marker), "the tail of a long command line must not be cut")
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
