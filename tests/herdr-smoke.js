'use strict'

// Linux: run the installed Herdr CLI in a disposable home. The pane runs a
// synthetic writer, so the test needs neither a Freebuff account nor a model.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')

async function main() {
  assert.equal(process.platform, 'linux', 'This check requires Linux home and socket paths')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-demo-'))
  const cwd = path.join(home, 'demo')
  fs.mkdirSync(cwd)
  const env = {
    HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: process.env.PATH,
    USER: 'demo', SHELL: '/bin/sh', LANG: 'C.UTF-8', TERM: 'xterm-256color',
  }
  const options = { cwd, env, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }
  const cli = (...args) => JSON.parse(execFileSync('herdr', args, options)).result
  const writer = path.join(home, 'freebuff')
  fs.writeFileSync(writer, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const dir = path.join(process.env.HOME, '.config/manicode/projects/demo/chats', String(process.pid))
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(dir + '/chat-messages.json', '[]')
fs.openSync(dir + '/log.jsonl', 'a')
fs.writeFileSync(path.join(process.env.HOME, process.env.HERDR_PANE_ID), dir)
const timer = setInterval(() => {
  if (!fs.existsSync(dir + '/question')) return
  console.log('╭── Some questions for you ─────╮')
  clearInterval(timer)
  setInterval(() => {}, 1000)
}, 50)
`, { mode: 0o755 })
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      if (check()) return
      await delay(50)
    }
    throw Error('Timed out: ' + check)
  }
  let server
  try {
    cli('plugin', 'link', path.resolve(__dirname, '..'), '--enabled')
    server = spawn('herdr', ['server'], { cwd, env, stdio: 'ignore' })
    await until(() => {
      try { return cli('workspace', 'list') } catch { return false }
    })
    cli('workspace', 'create', '--cwd', cwd, '--label', 'demo', '--focus')
    const open = () => cli('plugin', 'pane', 'open', '--plugin', 'jondlorenzo.freebuff',
      '--entrypoint', 'task', '--placement', 'tab', '--focus', '--cwd', cwd,
      '--env', `FREEBUFF_BIN_PATH=${writer}`).plugin_pane.pane.pane_id
    const other = open()
    const pane = open()
    const status = (id) => cli('agent', 'list').agents.find((entry) => entry.pane_id === id)?.agent_status
    await until(() => status(pane) === 'idle' && status(other) === 'idle')
    const dir = fs.readFileSync(path.join(home, pane), 'utf8')
    const pid = Number(path.basename(dir))
    const observed = [status(pane)]
    for (const [state, msg] of [
      ['working', '[send-message] Sending message'],
      ['blocked', ''],
      ['working', 'Start agent base3 step 2'],
      ['idle', 'Main prompt finished'],
    ]) {
      const messages = state === 'blocked'
        ? [{ variant: 'ai', blocks: [{ type: 'tool', toolName: 'ask_user' }] }]
        : []
      if (msg) fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ pid, msg }) + '\n')
      fs.writeFileSync(path.join(dir, 'chat-messages.json'), JSON.stringify(messages))
      const result = cli('agent', 'wait', pane, '--until', state, '--timeout', '4000')
      assert.equal(result.agent.agent_status, state)
      assert.equal(status(other), 'idle')
      observed.push(result.agent.agent_status)
    }
    console.log(observed.join(' → '))
    fs.writeFileSync(path.join(dir, 'question'), '')
    await until(() => cliText().includes('Some questions for you'))
    function cliText() {
      return execFileSync('herdr', ['pane', 'read', pane, '--source', 'detection', '--format', 'text'], options)
    }
    fs.unlinkSync(path.join(dir, 'chat-messages.json'))
    const fallback = cli('agent', 'wait', pane, '--until', 'blocked', '--timeout', '7000')
    assert.equal(fallback.agent.agent_status, 'blocked')
    assert.equal(status(other), 'idle')
    console.log('Missing checkpoint: question detected in terminal')
  } finally {
    if (server?.pid && server.exitCode === null) {
      try { cli('server', 'stop') } catch { server.kill() }
      await until(() => server.exitCode !== null || server.signalCode !== null)
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
