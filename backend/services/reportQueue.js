const { Queue } = require('bullmq');
const IORedis = require('ioredis');

const QUEUE_NAME = 'report-generation';
let queue;

function getReportQueue() {
  if (!process.env.REDIS_URL) {
    throw new Error('Report processing is not configured: REDIS_URL is required.');
  }

  if (!queue) {
    const connection = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    queue = new Queue(QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
  }

  return queue;
}

module.exports = { QUEUE_NAME, getReportQueue };
