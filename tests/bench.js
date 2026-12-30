'use strict'

// Unix: node tests/bench.js [path/to/checkout]. No server or account needed.
// Time a real watcher against a shell recorder. Hold the log open like Freebuff.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { once } = require('node:events')

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pane-bench-')))
  const chat = path.join(root, 'projects', 'demo', 'chats', 'sample')
  fs.mkdirSync(chat, { recursive: true })
  fs.writeFileSync(path.join(chat, 'chat-messages.json'), '[]')
  const log = fs.openSync(path.join(chat, 'log.jsonl'), 'a')
  const stub = path.join(root, 'herdr')
  fs.writeFileSync(stub, `#!/bin/sh
case "$2" in
  report-agent) echo "$9" >> states ;;
  report-agent-session) touch ready ;;
esac
`, { mode: 0o755 })
  fs.writeFileSync(path.join(root, 'states'), '')
  const repo = process.argv[2] || path.join(__dirname, '..')
  const meter = path.join(root, 'meter.js')
  fs.writeFileSync(meter, `
const fs = require('node:fs')
let scans = 0
const list = fs.readdirSync
fs.readdirSync = function (dir, ...args) {
  if (dir === '/proc/${process.pid}/fd') scans++
  return list.call(fs, dir, ...args)
}
process.on('message', () => process.send(scans))
`)
  const watcher = spawn(process.execPath, ['-r', meter, path.resolve(repo, 'scripts/status-watcher.js'), process.pid, 'sample'], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      PATH: process.env.PATH, HERDR_ENV: '1', HERDR_BIN_PATH: stub,
      FREEBUFF_CONFIG_DIR: root, FREEBUFF_PROJECT_NAME: 'demo',
    },
  })
  async function wait(check) {
    const start = performance.now()
    while (!check()) {
      if (performance.now() - start > 10000) throw Error('Timed out waiting for watcher')
      await delay(2)
    }
  }
  const states = () => fs.readFileSync(path.join(root, 'states'), 'utf8').trim().split('\n')
  try {
    await wait(() => fs.existsSync(path.join(root, 'ready')) && states().at(-1) === 'idle')
    const times = []
    for (let i = 0; i < 24; i++) {
      // Sample different offsets in the 500 ms polling interval.
      await delay((i * 137 + 61) % 500)
      const msg = i % 2 ? 'Main prompt finished' : '[send-message] Sending message'
      const start = performance.now()
      fs.writeSync(log, JSON.stringify({ pid: process.pid, msg }) + '\n')
      await wait(() => states().at(-1) === (i % 2 ? 'idle' : 'working'))
      times.push(Math.round(performance.now() - start))
    }
    assert.deepEqual(states(), Array.from({ length: 25 }, (_, i) => i % 2 ? 'working' : 'idle'))
    times.sort((a, b) => a - b)
    console.log({ transitions: times.length, reportsIncludingStartup: states().length,
      medianMs: (times[11] + times[12]) / 2, p95Ms: times[22], maxMs: times[23] })
    if (process.platform === 'linux') {
      const scans = async () => {
        watcher.send('count')
        return (await once(watcher, 'message'))[0]
      }
      const before = await scans()
      await delay(5000)
      console.log({ idleLauncherFdScansIn5s: await scans() - before })
    }
  } finally {
    if (watcher.exitCode === null && watcher.signalCode === null) {
      const exited = once(watcher, 'exit')
      watcher.kill()
      await exited
    }
    fs.closeSync(log)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
