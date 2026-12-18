#!/usr/bin/env node
/**
 * Tests scripts/s3-brain.js against Hubot's real Brain with an in-memory S3
 * stub. Checks that:
 *   - the stored brain is loaded and merged at startup
 *   - nothing is written before the load finishes
 *   - frequent 'save' events produce at most one write per interval
 *   - unchanged data is not written again
 *   - shutdown (brain.close) writes the latest data
 *   - a missing object starts a fresh brain
 *   - a failing load keeps saving off so the stored brain is not overwritten
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { Brain } from '../node_modules/hubot/index.mjs'

const require = createRequire(import.meta.url)
const s3Brain = require('../scripts/s3-brain.js')

process.env.HUBOT_S3_BRAIN_BUCKET = 'test-bucket'
process.env.HUBOT_S3_BRAIN_ACCESS_KEY_ID = 'test'
process.env.HUBOT_S3_BRAIN_SECRET_ACCESS_KEY = 'test'
process.env.HUBOT_S3_BRAIN_SAVE_INTERVAL = '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const quietLogger = { info () {}, debug () {}, warn () {}, error () {} }

function makeRobot () {
  const robot = new EventEmitter()
  robot.logger = quietLogger
  robot.brain = new Brain(robot)
  return robot
}

function makeS3 ({ stored = null, failGets = 0 } = {}) {
  const s3 = { puts: [], stored, gets: 0 }
  s3.send = async (cmd) => {
    const name = cmd.constructor.name
    if (name === 'GetObjectCommand') {
      s3.gets++
      if (s3.gets <= failGets) throw Object.assign(new Error('network down'), { name: 'TimeoutError' })
      if (s3.stored == null) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' })
      return { Body: Readable.from([Buffer.from(s3.stored)]) }
    }
    if (name === 'PutObjectCommand') {
      s3.puts.push(cmd.input.Body)
      s3.stored = cmd.input.Body
      return {}
    }
    throw new Error(`unexpected command ${name}`)
  }
  return s3
}

// 1. Load, throttle, skip unchanged, flush on close.
{
  const robot = makeRobot()
  const s3 = makeS3({ stored: JSON.stringify({ users: {}, _private: { llm_history_1: ['hi'] } }) })
  const { ready } = s3Brain(robot, { s3, noSignalHandlers: true, retryDelayMs: 1 })

  robot.brain.save() // before load: must not write
  await ready
  assert.deepEqual(robot.brain.get('llm_history_1'), ['hi'], 'stored brain is loaded')
  assert.equal(robot.brain.autoSave, true, 'autosave is on after load')

  robot.brain.set('llm_history_1', ['hi', 'there'])
  for (let i = 0; i < 10; i++) robot.brain.save()
  assert.equal(s3.puts.length, 0, 'no write before the interval')
  await sleep(1200)
  assert.equal(s3.puts.length, 1, 'one write per interval')
  assert.deepEqual(JSON.parse(s3.stored)._private.llm_history_1, ['hi', 'there'])

  robot.brain.save()
  await sleep(1200)
  assert.equal(s3.puts.length, 1, 'unchanged data is not written again')

  robot.brain.set('llm_history_1', ['latest'])
  robot.brain.close()
  await sleep(50)
  assert.equal(s3.puts.length, 2, 'close writes the latest data')
  assert.deepEqual(JSON.parse(s3.stored)._private.llm_history_1, ['latest'])
}

// 2. Missing object starts fresh and saves.
{
  const robot = makeRobot()
  const s3 = makeS3()
  const { ready, flush } = s3Brain(robot, { s3, noSignalHandlers: true, retryDelayMs: 1 })
  await ready
  robot.brain.set('k', 'v')
  await flush()
  assert.equal(JSON.parse(s3.stored)._private.k, 'v', 'fresh brain is saved')
}

// 3. Load keeps failing: never overwrite the stored brain.
{
  const robot = makeRobot()
  const original = JSON.stringify({ users: {}, _private: { keep: true } })
  const s3 = makeS3({ stored: original, failGets: 99 })
  const { ready, flush } = s3Brain(robot, { s3, noSignalHandlers: true, retryDelayMs: 1 })
  await ready
  robot.brain.set('k', 'v')
  robot.brain.save()
  await flush()
  assert.equal(s3.puts.length, 0, 'no write after a failed load')
  assert.equal(s3.stored, original)
}

// 4. A transient load failure is retried.
{
  const robot = makeRobot()
  const s3 = makeS3({ stored: JSON.stringify({ users: {}, _private: { a: 1 } }), failGets: 2 })
  const { ready } = s3Brain(robot, { s3, noSignalHandlers: true, retryDelayMs: 1 })
  await ready
  assert.equal(robot.brain.get('a'), 1, 'load succeeds after retries')
}

console.log('s3-brain test passed')
process.exit(0)
