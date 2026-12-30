'use strict'

// Windows implementation of the platform seam.
//
// A CIM snapshot can take longer than a poll. Only request one when
// looking for a new writer, and bound retries on restricted hosts.

const path = require('path')
const { execFileSync } = require('child_process')

function childPids(root, rows) {
  const children = new Map()
  for (const line of rows.split(/\r?\n/)) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number)
    if (!pid || !parent || pid === process.pid) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(pid)
  }
  const found = new Set()
  const queue = [root]
  for (const parent of queue) {
    for (const pid of children.get(parent) || []) {
      if (pid === root || found.has(pid)) continue
      found.add(pid)
      queue.push(pid)
    }
  }
  return found
}

let retryAfter = 0
function descendants(root) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(root) || root <= 0) return new Set()
  if (Date.now() < retryAfter) return new Set()
  try {
    const rows = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
    ], { timeout: 3000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return childPids(root, rows)
  } catch {
    retryAfter = Date.now() + 30000
    return new Set()
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // A process owned by another user answers EPERM on Windows too. It exists.
    return err.code === 'EPERM'
  }
}

// npm installs a `.cmd` shim, and Node cannot execute one directly (EINVAL
// since CVE-2024-27980). `cmd.exe /d /s /c` is the documented escape; `/d`
// skips AutoRun and `/s` makes the quote handling predictable. The arguments
// this wraps are ours and carry no double quotes, which the `/c` line could not
// survive.
function invocation(file, args) {
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args }
  const line = [file, ...args].map((value) => `"${value}"`).join(' ')
  return {
    file: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  }
}

module.exports = {
  name: process.platform,
  seesOpenFiles: false,
  seesProcessTable: false,
  pidAlive,
  childPids,
  descendants,
  fdTargets() {
    return []
  },
  envOf() {
    return null
  },
  argvTable() {
    return []
  },
  pathExtensions() {
    const declared = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
    return declared
      .split(';')
      .filter(Boolean)
      .map((extension) => extension.toLowerCase())
  },
  invocation,
  launchArgv(pluginRoot, mode, chatId) {
    return [
      '--',
      'powershell',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(pluginRoot, 'scripts', 'windows', 'launch.ps1'),
      mode,
      chatId,
    ]
  },
}
