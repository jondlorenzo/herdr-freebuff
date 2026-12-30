'use strict'

// Every call this plugin makes into Herdr about its pane: state reports, the
// session report that carries the resume argv, releasing the agent on exit, and
// reading the visible screen.
//
// Herdr may be an executable or a script shim depending on how it was
// installed, so each call resolves through the seam's invocation. Nothing here
// throws at the caller: a failed report is a debug line, because a pane that
// cannot be described is still a pane the user is typing in.

const { execFile, execFileSync } = require('child_process')

const SCREEN_LINES = 60

function safeResumeArg(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\u0000-\u001f']/.test(value)
  )
}

function createHerdr({ platform, bin, paneId, env, pluginRoot, debug = () => {} }) {
  let seq = 0

  function nextSeq() {
    seq = Math.max(seq + 1, Date.now() * 1000)
    return seq
  }

  function execHerdr(args, options, callback) {
    const command = platform.invocation(bin, args)
    return execFile(
      command.file,
      command.args,
      { timeout: 2000, ...options, ...command.options },
      callback,
    )
  }

  function execHerdrSync(args, options) {
    const command = platform.invocation(bin, args)
    return execFileSync(command.file, command.args, {
      ...options,
      ...command.options,
    })
  }

  function reportArgs(state, message) {
    const args = [
      'pane', 'report-agent', paneId,
      '--source', 'freebuff',
      '--agent', 'freebuff',
      '--state', state,
      '--seq', String(nextSeq()),
    ]
    if (message) args.push('--message', message.slice(0, 500))
    return args
  }

  // Herdr shares a sequence counter across state and session updates.
  // Sending two commands concurrently can silently discard the earlier one.
  const states = []
  let session
  let busy = false
  let retryState
  let retrySession
  let backoff = 250

  function flush() {
    if (busy || retryState || (!states.length && (!session || retrySession))) return
    const state = states.shift()
    const pending = state || session
    if (!state) session = null
    busy = true
    execHerdr(pending(), {}, (err) => {
      busy = false
      if (err) {
        debug('Herdr report failed:', err.message)
        // Retry the latest value only. A newer transition supersedes it.
        if (state && !states.length) states.push(state)
        if (!state && !session) session = pending
        const timer = setTimeout(() => {
          if (state) retryState = null
          else retrySession = null
          flush()
        }, backoff)
        if (state) retryState = timer
        else retrySession = timer
        backoff = Math.min(5000, backoff * 2)
        flush()
      } else {
        backoff = 250
        flush()
      }
    })
  }

  function report(state, message) {
    if (!env || !paneId) return
    if (retryState || states.length >= 8) states.length = 0
    states.push(() => reportArgs(state, message))
    flush()
  }

  function resumeArgv(chatId) {
    const argv = platform.launchArgv(pluginRoot, 'resume-named', chatId)
    return argv.every(safeResumeArg) ? argv : []
  }

  function reportSession(chatId, chatDir, startSource, first) {
    if (!env || !paneId) return
    session = () => [
      'pane', 'report-agent-session', paneId,
      '--source', 'freebuff',
      '--agent', 'freebuff',
      '--seq', String(nextSeq()),
      '--agent-session-id', chatId,
      '--agent-session-path', chatDir,
      '--session-start-source', first ? startSource : 'resume',
      ...resumeArgv(chatId),
    ]
    flush()
  }

  function release() {
    if (!env || !paneId) return
    try {
      execHerdrSync(
        [
          'pane', 'release-agent', paneId,
          '--source', 'freebuff',
          '--agent', 'freebuff',
          '--seq', String(nextSeq()),
        ],
        { timeout: 2000, stdio: 'ignore' },
      )
    } catch (err) {
      debug('release-agent failed:', err.message)
    }
  }

  function readPaneText(callback) {
    if (!env || !paneId) return callback(false, '')
    execHerdr(
      ['pane', 'read', paneId, '--source', 'detection', '--lines', String(SCREEN_LINES), '--format', 'text'],
      { maxBuffer: 1024 * 1024 },
      (err, stdout) => callback(!err, err ? '' : String(stdout || '')),
    )
  }

  return {
    report,
    reportSession,
    release,
    readPaneText,
    resumeArgv,
  }
}

module.exports = { createHerdr }
