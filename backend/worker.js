require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const { Worker } = require('bullmq');
const IORedis = require('ioredis');
const { QUEUE_NAME } = require('./services/reportQueue');
const { sendCompletedReportToAdmin } = require('./services/mailer');
const { generateReport } = require('./services/reportGenerator');

if (!process.env.REDIS_URL) {
  throw new Error('Report worker cannot start: REDIS_URL is required.');
}

const connection = new IORedis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

const worker = new Worker(QUEUE_NAME, async (job) => {
  const { orderId } = job.data;
  let reportBuffer;
  let audit;

  if (job.data.generatedReport?.docxBase64) {
    reportBuffer = Buffer.from(job.data.generatedReport.docxBase64, 'base64');
    audit = job.data.generatedReport.audit;
  } else {
    const generated = await generateReport(job.data.order);
    reportBuffer = generated.reportBuffer;
    audit = generated.audit;
    await job.updateData({
      ...job.data,
      generatedReport: {
        docxBase64: reportBuffer.toString('base64'),
        audit,
      },
    });
  }

  await sendCompletedReportToAdmin({
    order: job.data.order,
    orderId,
    reportBuffer,
    audit,
  });

  await job.updateData({ orderId, status: 'delivered_to_admin' });
  console.log(JSON.stringify({ event: 'report_delivered_to_admin', orderId, needsReview: audit.needsReview }));
  return { orderId, needsReview: audit.needsReview, findings: audit.findings };
}, {
  connection,
  concurrency: 1,
  lockDuration: 180000,
});

worker.on('failed', (job, error) => {
  console.error(JSON.stringify({
    event: 'report_job_failed',
    orderId: job?.data?.orderId,
    attemptsMade: job?.attemptsMade,
    error: error.message,
  }));
});

worker.on('error', (error) => {
  console.error('Report worker connection error:', error.message);
});

async function shutdown() {
  await worker.close();
  await connection.quit();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

console.log('Report generation worker started.');
