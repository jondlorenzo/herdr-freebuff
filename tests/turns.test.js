'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createTurns } = require('../scripts/watcher/turns')

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const log = path.join(dir, 'log.jsonl')
  const file = path.join(dir, 'chat-messages.json')
  const states = []
  const reads = []
  const turns = createTurns({
    binding: { owns: (pid) => pid === 123 },
    emit: (state) => states.push(state),
    readPaneText: (callback) => reads.push(callback),
    screenFallbackMs: 0,
  })
  const checkpoint = (...messages) => fs.writeFileSync(file, JSON.stringify(messages))
  const append = (msg) => fs.appendFileSync(log, JSON.stringify({ pid: 123, msg }) + '\n')
  checkpoint()
  turns.bind(dir)
  turns.tick()
  return { log, file, states, reads, tick: turns.tick, checkpoint, append }
}

const popup = '╭── Some questions for you ───────╮'
const request = { type: 'tool', toolName: 'ask_user' }
const start = '[send-message] Sending message'

test('a broken checkpoint keeps using the screen until the question disappears', (t) => {
  const { file, tick, states, reads } = setup(t)
  fs.writeFileSync(file, '[{')
  tick()
  tick()
  assert.equal(reads.length, 1)
  reads.shift()(true, popup)
  tick()
  reads.shift()(true, 'Example: Some questions for you')
  assert.deepEqual(states, ['idle', 'blocked', 'idle'])
})

test('a quiet turn can be waiting for input even with a readable checkpoint', (t) => {
  t.mock.method(Date, 'now', () => 1000)
  const { append, tick, reads, states } = setup(t)
  append(start)
  tick()
  Date.now.mock.mockImplementation(() => 2500)
  tick()
  reads.shift()(true, popup)
  tick()
  append('Main prompt finished')
  tick()
  reads.shift()(true, popup)
  assert.deepEqual(states, ['idle', 'working', 'blocked', 'idle'])
})

test('nested questions block; an answer, skip or new prompt retires older questions', (t) => {
  const { append, tick, states, checkpoint } = setup(t)
  const question = { variant: 'ai', blocks: [{ type: 'agent', blocks: [request] }] }
  checkpoint(question)
  tick()
  checkpoint({ variant: 'ai', blocks: [{ type: 'ask-user', skipped: true }] })
  tick()
  append(start)
  checkpoint(question, { variant: 'user', content: 'continue' })
  tick()
  assert.deepEqual(states, ['idle', 'blocked', 'idle', 'working'])
})

test('a previous interruption cannot end the next prompt', (t) => {
  const { append, tick, states, checkpoint } = setup(t)
  const interrupted = { variant: 'ai', blocks: [{ type: 'text', content: '[response interrupted]' }] }
  append(start)
  tick()
  checkpoint(interrupted)
  tick()
  append(start)
  checkpoint(interrupted, { variant: 'user', content: 'new' })
  tick()
  checkpoint({ variant: 'ai', blocks: [{ type: 'tool', input: '[response interrupted]' }] })
  tick()
  assert.deepEqual(states, ['idle', 'working', 'idle', 'working'])
})

test('a split line and equal-size log replacement each take effect once', (t) => {
  const { log, tick, states } = setup(t)
  const line = JSON.stringify({ pid: 123, msg: start }) + '\n'
  fs.writeFileSync(log, line.slice(0, -1))
  tick()
  fs.appendFileSync(log, '\n')
  tick()
  const next = JSON.stringify({ pid: 123, msg: 'Main prompt finished' })
  fs.writeFileSync(log + '.new', next.padEnd(line.length - 1) + '\n')
  fs.renameSync(log + '.new', log)
  tick()
  tick()
  assert.deepEqual(states, ['idle', 'working', 'idle'])
})

test('a malformed line, null and unrelated messages leave the next event readable', (t) => {
  const { log, append, tick, states } = setup(t)
  fs.writeFileSync(log, '{\nnull\n{"pid":123,"msg":{}}\n')
  append(start)
  tick()
  append('[send-message] Ignoring error after abort')
  tick()
  assert.deepEqual(states, ['idle', 'working', 'idle'])
})

test('a fast first turn during discovery is visible without replaying older history', (t) => {
  const { log, states } = setup(t)
  const turns = createTurns({ binding: { owns: () => true }, emit: (state) => states.push(state) })
  for (const timestamp of [new Date(0), new Date()]) {
    for (const msg of [start, 'Main prompt finished']) {
      fs.appendFileSync(log, JSON.stringify({ pid: 123, msg, timestamp }) + '\n')
    }
  }
  turns.bind(path.dirname(log))
  turns.tick()
  assert.deepEqual(states, ['idle', 'working', 'idle'])
})
