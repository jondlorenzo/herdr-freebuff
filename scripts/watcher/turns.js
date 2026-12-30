'use strict'

// What this pane is doing: idle, working, or blocked.
//
// Freebuff writes two files. `log.jsonl` records turn start and end and is
// written synchronously. `chat-messages.json` is the checkpoint that carries
// ask_user blocks and the interruption marker, and it is authoritative for
// blocked state. An active turn can wait for an answer without updating the
// checkpoint, so also check the visible question header during a quiet turn.
//
// The caller uses `bind(dir)` when the binding names a chat and `tick()` on
// file changes and periodic polls. Emitted reports go
// through `emit`, so this module never learns how a state reaches Herdr.

const fs = require('fs')
const path = require('path')

const CHECKPOINT_TAIL_BYTES = 24 * 1024 * 1024
const INITIAL_LOG_TAIL_BYTES = 1024 * 1024

function readTail(file, maxBytes) {
  const stat = fs.statSync(file)
  const start = Math.max(0, stat.size - maxBytes)
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(stat.size - start)
    fs.readSync(fd, buffer, 0, buffer.length, start)
    return buffer.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

function createTurns({ binding, readPaneText, screenFallbackMs = 5000, emit }) {
  const started = Date.now()
  let chatDir = ''
  let reportedState = ''
  let turnActive = false
  let openAskUser = false
  let interrupted = false

  let checkpointKey = ''
  let checkpointValid = false
  let checkpointRevision = 0
  let lastScreenFallback = 0
  let readingScreen = false
  let screenBlocked = false
  let lastActivity = 0

  let tailer
  let boundLogExisted = false
  let boundLogSize = 0

  /* ------------------------------- State --------------------------------- */

  function deriveState() {
    if (!chatDir) return 'unknown'
    if (openAskUser && !interrupted) return 'blocked'
    if (turnActive) return 'working'
    return 'idle'
  }

  function deriveAndReport(message) {
    const next = deriveState()
    if (next === reportedState) return
    reportedState = next
    emit(next, message || null)
  }

  function blocksHaveOpenAskUser(blocks) {
    const remaining = [...blocks]
    while (remaining.length) {
      const block = remaining.pop()
      if (!block) continue
      if (block.type === 'ask-user') {
        if (block.answers === undefined && block.skipped !== true) return true
        continue
      }
      if (block.type === 'tool' && block.toolName === 'ask_user') return true
      if (block.type === 'agent' && Array.isArray(block.blocks)) {
        for (const child of block.blocks) remaining.push(child)
      }
    }
    return false
  }

  function readCheckpoint(dir) {
    const file = path.join(dir, 'chat-messages.json')
    let text
    try {
      text = readTail(file, CHECKPOINT_TAIL_BYTES)
    } catch {
      return null
    }

    let messages
    try {
      messages = JSON.parse(text)
    } catch {
      return null
    }
    if (!Array.isArray(messages)) return null

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (message?.variant === 'user') break
      if (message?.variant !== 'ai') continue
      const blocks = Array.isArray(message.blocks) ? message.blocks : []
      return {
        openAskUser: blocksHaveOpenAskUser(blocks),
        interrupted: blocks.some((block) => block?.type === 'text' &&
          String(block.content).includes('[response interrupted]')),
      }
    }
    return { openAskUser: false, interrupted: false }
  }

  function screenShowsAskUser(text) {
    return /^[ \t╭─│┌]*Some questions for you[ \t─╮│┐]*$/m.test(text)
  }

  function screenFallback() {
    const now = Date.now()
    if (readingScreen || now - lastScreenFallback < screenFallbackMs) return
    readingScreen = true
    lastScreenFallback = now
    const revision = checkpointRevision
    readPaneText((ok, text) => {
      readingScreen = false
      if (!ok) return
      // A checkpoint that arrived while the pane was being read is newer and
      // authoritative; do not let the stale screen result overwrite it.
      if (revision !== checkpointRevision) return
      screenBlocked = openAskUser = screenShowsAskUser(text)
      deriveAndReport(openAskUser ? 'Waiting for ask_user' : null)
    })
  }

  function evaluateCheckpoint(dir) {
    const file = path.join(dir, 'chat-messages.json')
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      checkpointKey = ''
      checkpointValid = false
      if (turnActive || openAskUser || !lastScreenFallback) screenFallback()
      return
    }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    if (key === checkpointKey) {
      if ((!checkpointValid && (turnActive || openAskUser)) || screenBlocked || (turnActive && !openAskUser &&
          Date.now() - lastActivity >= 1000)) screenFallback()
      return
    }
    checkpointKey = key
    checkpointRevision += 1

    const checkpoint = stat.size <= CHECKPOINT_TAIL_BYTES && readCheckpoint(dir)
    checkpointValid = Boolean(checkpoint)
    if (!checkpoint) {
      screenFallback()
      return
    }

    openAskUser = checkpoint.openAskUser
    screenBlocked = false
    interrupted = checkpoint.interrupted
    if (interrupted) turnActive = false
    deriveAndReport(openAskUser && !interrupted ? 'Waiting for ask_user' : null)
  }

  /* ------------------------------ Log tailing ----------------------------- */

  function tailLog(dir) {
    const file = path.join(dir, 'log.jsonl')
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return
    }

    if (tailer && tailer.ino !== stat.ino) {
      tailer = null
      boundLogExisted = false
    }
    if (!tailer) {
      const replay = boundLogExisted && boundLogSize > 0
      const start = replay ? Math.max(0, stat.size - INITIAL_LOG_TAIL_BYTES) : 0
      tailer = {
        ino: stat.ino,
        offset: start,
        lineBuffer: '',
        initial: replay,
        skipPartial: start > 0,
      }
    }

    if (stat.size < tailer.offset) {
      tailer.offset = 0
      tailer.lineBuffer = ''
      tailer.initial = false
      tailer.skipPartial = false
    }
    if (stat.size === tailer.offset) {
      // An empty log has no history to replay. Mark it live now so a fast first
      // turn still emits working before idle.
      if (tailer.initial) tailer.initial = false
      return
    }

    let buffer
    try {
      const fd = fs.openSync(file, 'r')
      try {
        buffer = Buffer.alloc(Math.min(stat.size - tailer.offset, INITIAL_LOG_TAIL_BYTES))
        const read = fs.readSync(fd, buffer, 0, buffer.length, tailer.offset)
        buffer = buffer.subarray(0, read)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return
    }

    tailer.offset += buffer.length
    let chunk = tailer.lineBuffer + buffer.toString('utf8')

    if (tailer.skipPartial) {
      const newline = chunk.indexOf('\n')
      if (newline < 0) {
        return
      }
      chunk = chunk.slice(newline + 1)
      tailer.skipPartial = false
    }

    const lines = chunk.split('\n')
    tailer.lineBuffer = lines.pop() || ''
    if (tailer.lineBuffer.length > INITIAL_LOG_TAIL_BYTES) {
      tailer.lineBuffer = ''
      tailer.skipPartial = true
    }

    for (const line of lines) {
      if (!line.trim()) continue
      const changed = handleLogLine(line, tailer.initial)
      if (changed) {
        checkpointRevision += 1
        lastActivity = Date.now()
        screenBlocked = false
        if (!tailer.initial) deriveAndReport()
      }
    }

    if (tailer.initial) {
      tailer.initial = false
      deriveAndReport()
    }
  }

  function handleLogLine(line, replay) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      return false
    }

    const pid = entry?.pid
    if (!Number.isInteger(pid) || pid <= 0 || typeof entry.msg !== 'string') return false

    // A short first turn can start and finish before process discovery.
    // Report it in order, while keeping older history quiet on restore.
    if (replay && Date.parse(entry.timestamp) >= started && binding.owns(pid)) tailer.initial = false

    // The log can contain lines from older processes and other panes.
    const message = entry.msg
    if (message.startsWith('[send-message] Sending message') || /^Start agent .+ step \d+/.test(message)) {
      if (!binding.owns(pid)) return false
      turnActive = true
      openAskUser = false
      interrupted = false
      return true
    }
    if (
      message === 'Main prompt finished' ||
      message === '[send-message] Ignoring error after abort' ||
      message === '[send-message] Chain still in progress after try/catch, forcing reset'
    ) {
      if (!binding.owns(pid)) return false
      turnActive = false
      openAskUser = false
      return true
    }
    // An individual agent ending its step can leave the parent running.
    if (message === '[response interrupted]' && binding.owns(pid)) {
      turnActive = false
      interrupted = true
      return true
    }
    return false
  }

  /* -------------------------------- Moves -------------------------------- */

  function bind(next) {
    chatDir = next
    turnActive = false
    openAskUser = false
    interrupted = false
    checkpointKey = ''
    checkpointValid = false
    checkpointRevision += 1
    lastScreenFallback = 0
    screenBlocked = false
    tailer = null
    if (!next) return

    // If the log is created or first written after binding, those lines are
    // live events, not replay history. Without this distinction a fast first
    // turn can collapse to idle before it is ever reported as working.
    try {
      boundLogExisted = true
      boundLogSize = fs.statSync(path.join(next, 'log.jsonl')).size
    } catch {
      boundLogExisted = false
      boundLogSize = 0
    }
  }

  function tick() {
    if (chatDir) {
      // The log cursor is established by bind(), so a turn that starts
      // immediately after pane creation is not mistaken for replay history.
      tailLog(chatDir)
      evaluateCheckpoint(chatDir)
    }
    deriveAndReport()
  }

  return {
    bind,
    tick,
    get chatDir() {
      return chatDir
    },
  }
}

module.exports = { createTurns }
