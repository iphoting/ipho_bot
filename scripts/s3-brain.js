// Description:
//   S3 brain persistence: loads the Hubot brain from S3 at startup and writes
//   it back to S3 when it changes, using AWS SDK v3. This is the bot's only
//   brain store.
//
// Configuration:
//   HUBOT_S3_BRAIN_ACCESS_KEY_ID     - AWS access key (required)
//   HUBOT_S3_BRAIN_SECRET_ACCESS_KEY - AWS secret key (required)
//   HUBOT_S3_BRAIN_BUCKET            - S3 bucket name (required)
//   HUBOT_S3_BRAIN_KEY               - S3 object key (default: hubot-brain.json)
//   HUBOT_S3_BRAIN_REGION            - AWS region (default: us-east-1)
//   HUBOT_S3_BRAIN_SAVE_INTERVAL     - Seconds between S3 writes while the
//                                      brain is changing (default: 60)
//
// Notes:
//   Writes are throttled, not debounced: Hubot emits 'save' every 5 seconds,
//   so a timer that is reset on every 'save' would never fire. At most one
//   write happens per interval, and only when the brain has changed.
//   Saving is held back until the S3 load has finished, so an empty brain
//   never overwrites the stored one. A final write runs on shutdown,
//   including SIGTERM from Dokku when it replaces the container.
//
// Author:
//   iphoting

const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3')

const LOAD_ATTEMPTS = 5
const SHUTDOWN_TIMEOUT_MS = 8000

module.exports = (robot, deps = {}) => {
  const bucket          = process.env.HUBOT_S3_BRAIN_BUCKET
  const accessKeyId     = process.env.HUBOT_S3_BRAIN_ACCESS_KEY_ID
  const secretAccessKey = process.env.HUBOT_S3_BRAIN_SECRET_ACCESS_KEY
  const key    = process.env.HUBOT_S3_BRAIN_KEY    || 'hubot-brain.json'
  const region = process.env.HUBOT_S3_BRAIN_REGION || 'us-east-1'
  const saveIntervalMs = (parseInt(process.env.HUBOT_S3_BRAIN_SAVE_INTERVAL, 10) || 60) * 1000

  if (!bucket || !accessKeyId || !secretAccessKey) {
    robot.logger.warn('s3-brain: required env vars not set, brain will not persist.')
    return
  }

  const s3 = deps.s3 || new S3Client({ region, credentials: { accessKeyId, secretAccessKey } })
  const retryDelayMs = deps.retryDelayMs ?? 2000

  let loaded = false
  let lastSaved = null
  let saveTimer = null
  let writing = Promise.resolve()

  // Nothing may be written until the stored brain has been read.
  robot.brain.setAutoSave(false)

  const writeToS3 = () => {
    writing = writing.then(async () => {
      if (!loaded) return
      const body = JSON.stringify(robot.brain.data)
      if (body === lastSaved) return
      try {
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
        }))
        lastSaved = body
        robot.logger.debug(`s3-brain: saved to s3://${bucket}/${key}`)
      } catch (err) {
        robot.logger.error(`s3-brain: save failed: ${err}`)
      }
    })
    return writing
  }

  const loadFromS3 = async () => {
    for (let attempt = 1; attempt <= LOAD_ATTEMPTS; attempt++) {
      try {
        const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        const chunks = []
        for await (const chunk of res.Body) chunks.push(chunk)
        const body = Buffer.concat(chunks).toString('utf8')
        robot.brain.mergeData(JSON.parse(body))
        lastSaved = body
        robot.logger.info(`s3-brain: loaded from s3://${bucket}/${key}`)
        return true
      } catch (err) {
        if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
          robot.logger.info(`s3-brain: no brain at s3://${bucket}/${key}, starting fresh.`)
          robot.brain.mergeData({})
          return true
        }
        robot.logger.error(`s3-brain: load attempt ${attempt} failed: ${err}`)
        if (attempt < LOAD_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
        }
      }
    }
    return false
  }

  robot.brain.on('save', () => {
    if (!loaded || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      writeToS3()
    }, saveIntervalMs)
  })

  const flush = () => {
    clearTimeout(saveTimer)
    saveTimer = null
    return writeToS3()
  }

  robot.brain.on('close', () => { flush() })

  const onSignal = (signal) => {
    robot.logger.info(`s3-brain: ${signal} received, saving brain before exit.`)
    const timeout = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS))
    Promise.race([flush(), timeout]).finally(() => process.exit(0))
  }
  if (!deps.noSignalHandlers) {
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
  }

  const ready = loadFromS3().then((ok) => {
    if (!ok) {
      robot.logger.error('s3-brain: could not read the stored brain; saving stays off so it is not overwritten.')
      return
    }
    loaded = true
    robot.brain.setAutoSave(true)
  })

  return { ready, flush }
}
