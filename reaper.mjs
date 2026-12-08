// A CodeBuddy ACP child outlives its plugin host unless the host gets to run
// dispose(): the CLI keeps running after stdin closes, so a host that is killed
// (plugin reload, crash, SIGKILL) leaves `codebuddy --acp` processes reparented
// to init, each holding a few hundred megabytes. Track every child we spawn so a
// normal exit can reap them synchronously, and clear the leftovers of earlier
// hosts when this one starts.
import { execFile } from "node:child_process"
import fs from "node:fs"
import process from "node:process"

const live = new Set()
let exitReaperInstalled = false
let reapOnce = null

export function trackAcpChild(pid) {
  if (Number.isInteger(pid) && pid > 1) live.add(pid)
}

export function untrackAcpChild(pid) {
  live.delete(pid)
}

export function trackedAcpChildren() {
  return [...live]
}

function killPid(pid) {
  // The CLI is spawned detached, so it leads its own process group: kill the
  // group to take any tools it started with it.
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
}

export function killTrackedAcpChildren() {
  for (const pid of live) killPid(pid)
  live.clear()
}

export function installAcpExitReaper() {
  if (exitReaperInstalled) return
  exitReaperInstalled = true
  process.on("exit", killTrackedAcpChildren)
  const onSignal = (code) => {
    killTrackedAcpChildren()
    process.exit(code)
  }
  process.once("SIGTERM", () => onSignal(143))
  process.once("SIGINT", () => onSignal(130))
}

// The process table, one `pid ppid command` line per process.
//
// `-ww` is load-bearing on macOS: BSD ps truncates `command` to the terminal
// width (80 columns when there is no tty), which can cut a long install path
// before its `--acp` argument and make the sweep below skip a live orphan.
// GNU ps does not truncate through a pipe, so the flag is a no-op there. `-A`
// selects every process on both implementations.
export const PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,command="]

// A process is an orphan when its parent is gone. On macOS and a plain Linux
// session that means PID 1, but systemd marks its user manager a child
// subreaper: under `magpie-gateway.service` a plugin host killed on reload
// leaves its CLI children to `systemd --user`, not init. Callers pass the pids
// that adopt orphans here (see `adopterPids`); 1 is always included.
export function parseOrphanPids(text, adopters = new Set([1])) {
  const pids = []
  for (const line of String(text ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const [, pid, ppid, command] = match
    const parent = Number(ppid)
    if (parent !== 1 && !adopters.has(parent)) continue
    if (!/codebuddy/i.test(command) || !/--acp\b/.test(command)) continue
    pids.push(Number(pid))
  }
  return pids
}

// The processes that would adopt this one's children if it died: PID 1, and a
// systemd user manager, which is a child subreaper (`systemd --user` keeps the
// CLI children of a killed plugin host instead of handing them to init). Other
// ancestors are alive and own their children, so they are not adopters.
//
// Only Linux has /proc and subreapers; macOS hands every orphan to launchd
// (PID 1), so the probe is skipped there instead of relying on readFileSync to
// fail. `readFileSync` is injectable so the no-/proc path can be tested on a
// machine that has /proc.
export function adopterPids(
  pid = process.pid,
  { platform = process.platform, readFileSync = fs.readFileSync } = {},
) {
  const pids = new Set([1])
  if (platform !== "linux") return pids
  let current = pid
  for (let hops = 0; hops < 64; hops++) {
    let ppid
    try {
      const stat = readFileSync(`/proc/${current}/stat`, "utf8")
      ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    } catch {
      break
    }
    if (!Number.isInteger(ppid) || ppid <= 0 || ppid === 1) break
    let comm = ""
    let cmdline = ""
    try {
      comm = readFileSync(`/proc/${ppid}/comm`, "utf8").trim()
      cmdline = readFileSync(`/proc/${ppid}/cmdline`, "utf8")
    } catch {
      break
    }
    if (comm === "systemd" && cmdline.includes("--user")) {
      pids.add(ppid)
      break
    }
    current = ppid
  }
  return pids
}

// The table can exceed execFile's 1 MiB default on a busy host with long
// command lines; a silently truncated table would hide orphans.
export function readProcessTable() {
  return new Promise((resolve, reject) => {
    execFile("ps", PS_ARGS, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/**
 * Kill `codebuddy --acp` processes whose parent is gone. Only processes
 * reparented to init (or to a systemd user manager) are touched, so a live
 * host's children are never at risk. Runs at most once per process; never
 * rejects.
 */
export function reapOrphanedAcpChildren({ ps = readProcessTable } = {}) {
  if (process.platform === "win32") return Promise.resolve([])
  if (!reapOnce) {
    reapOnce = ps()
      .then((text) => {
        const pids = parseOrphanPids(text, adopterPids()).filter((pid) => pid !== process.pid)
        for (const pid of pids) killPid(pid)
        return pids
      })
      .catch(() => [])
  }
  return reapOnce
}
