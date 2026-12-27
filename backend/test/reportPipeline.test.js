const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { Document, HeadingLevel, Packer, Paragraph } = require('docx');
const {
  auditDraft,
  buildResearchQueries,
  extractSource,
  generateReport,
  htmlToStructuredText,
} = require('../services/reportGenerator');
const orderRouter = require('../routes/order');
const { sendCompletedReportToAdmin } = require('../services/mailer');

function makePdfFixture() {
  const stream = 'BT /F1 12 Tf 72 720 Td (Recognized PDF source text.) Tj ET';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${object}\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf);
}

test('research queries omit contact details and use project terms', () => {
  const queries = buildResearchQueries(
    'Asha Rao Edge AI for crop disease detection',
    'Contact Asha Rao at asha@example.com, phone +91 9876543210. Compare lightweight models.',
    ['Asha Rao', 'asha@example.com', '+91 9876543210'],
  );

  assert.ok(queries.length > 0);
  assert.ok(queries.every((query) => !/asha|example\.com|9876543210/i.test(query)));
  assert.ok(queries.some((query) => /lightweight/.test(query)));
});

test('DOCX normalization preserves headings and table content', () => {
  const text = htmlToStructuredText(
    '<h1>Methods</h1><p>We used a sensor.</p><table><tr><th>Metric</th></tr><tr><td>Accuracy</td></tr></table>',
  );

  assert.match(text, /# Methods/);
  assert.match(text, /We used a sensor/);
  assert.match(text, /Metric/);
  assert.match(text, /Accuracy/);
});

test('source audit flags unknown citations, ungrounded numbers, and verification markers', () => {
  const audit = auditDraft({
    markdown: 'The model achieved 92% accuracy [S9]. [VERIFY: dataset split]',
    claims: [{ claim: 'The model achieved 92% accuracy', sourceIds: ['S9'] }],
  }, [{ id: 'S1', type: 'user_input' }], { findings: [] });

  assert.equal(audit.needsReview, true);
  assert.ok(audit.findings.some((finding) => finding.includes('unknown source citation')));
  assert.ok(audit.findings.some((finding) => finding.includes('Numeric statement')));
  assert.ok(audit.findings.some((finding) => finding.includes('[VERIFY')));
});

test('uploaded DOCX source text is extracted with structure', async () => {
  const sourceDoc = new Document({
    sections: [{
      properties: {},
      children: [
        new Paragraph({ text: 'Experiment', heading: HeadingLevel.HEADING_1 }),
        new Paragraph({ text: 'The supplied project tested three prototypes.' }),
      ],
    }],
  });
  const buffer = await Packer.toBuffer(sourceDoc);
  const source = await extractSource({
    name: 'project.docx',
    contentBase64: buffer.toString('base64'),
  }, 2);

  assert.equal(source.id, 'S2');
  assert.match(source.text, /Experiment/);
  assert.match(source.text, /three prototypes/);
});

test('uploaded PDF source text retains page provenance', async () => {
  const source = await extractSource({
    name: 'paper.pdf',
    contentBase64: makePdfFixture().toString('base64'),
  }, 2);

  assert.equal(source.id, 'S2');
  assert.match(source.text, /\[Page 1\]/);
  assert.match(source.text, /Recognized PDF source text/);
});

test('report generation searches the web, drafts, audits, and returns a DOCX with references', async (t) => {
  const originalFetch = global.fetch;
  const originalEnvironment = {
    BRAVE_SEARCH_API_KEY: process.env.BRAVE_SEARCH_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  process.env.BRAVE_SEARCH_API_KEY = 'test-brave-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const modelResponses = [
    {
      sections: [{ title: 'Approach', purpose: 'Describe the approach', evidenceIds: ['S1', 'W1'] }],
      evidenceMap: [{ claim: 'The brief identifies a candidate method', sourceIds: ['S1'], location: 'project description' }],
    },
    {
      markdown: '## Approach\nThe brief identifies a candidate method [S1]. Indexed research describes a related method [W1].',
      claims: [
        { claim: 'The brief identifies a candidate method', sourceIds: ['S1'] },
        { claim: 'Indexed research describes a related method', sourceIds: ['W1'] },
      ],
    },
    { findings: [] },
  ];
  const requests = [];
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    requests.push(url.hostname);
    if (url.hostname === 'api.search.brave.com') {
      return {
        ok: true,
        json: async () => ({
          web: {
            results: [{
              title: 'Related method study',
              url: 'https://research.example.org/method',
              description: 'A related method is described in the source.',
            }],
          },
        }),
      };
    }
    if (url.hostname === 'api.openai.com') {
      const body = JSON.parse(options.body);
      assert.equal(body.response_format.type, 'json_object');
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: JSON.stringify(modelResponses.shift()) } }] }),
      };
    }
    throw new Error(`Unexpected external provider: ${url.hostname}`);
  };
  t.after(() => { global.fetch = originalFetch; });

  const generated = await generateReport({
    name: 'Test User',
    email: 'test@example.com',
    phone: '9876543210',
    topic: 'Test method',
    description: 'Evaluate a test method.',
    files: [],
  });

  assert.ok(generated.reportBuffer.subarray(0, 2).equals(Buffer.from('PK')));
  assert.match(generated.markdown, /https:\/\/research\.example\.org\/method/);
  assert.match(generated.markdown, /\[1\]/);
  assert.match(generated.markdown, /\[2\] Related method study/);
  assert.doesNotMatch(generated.markdown, /\[W1\]/);
  assert.equal(generated.audit.needsReview, false);
  assert.equal(requests.filter((hostname) => hostname === 'api.search.brave.com').length, 3);
  assert.equal(requests.filter((hostname) => hostname === 'api.openai.com').length, 3);
});

test('report order queues first, emails the customer, and gives the report only to the worker', async (t) => {
  const originalEnvironment = Object.fromEntries(
    ['ADMIN_EMAIL', 'SMTP_USER', 'SMTP_PASS', 'REDIS_URL', 'BRAVE_SEARCH_API_KEY', 'OPENAI_API_KEY']
      .map((key) => [key, process.env[key]]),
  );
  for (const key of Object.keys(originalEnvironment)) process.env[key] = `test-${key}`;
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const events = [];
  const router = orderRouter.createOrderRouter({
    getReportQueue: () => ({
      add: async (name, data) => {
        events.push({ type: 'queued', name, data });
      },
    }),
    sendReportOrderConfirmation: async (order) => {
      events.push({ type: 'customer-confirmation', order });
    },
  });
  const app = express();
  app.use('/api/order', router);
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));

  const form = new FormData();
  form.set('name', 'Test User');
  form.set('email', 'test@example.com');
  form.set('phone', '9876543210');
  form.set('service', 'Reports');
  form.set('deliveryTime', 'flat');
  form.set('topic', 'Test report topic');
  form.set('description', 'A test project description.');
  form.append('files', new Blob([makePdfFixture()], { type: 'application/pdf' }), 'reference.pdf');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/order`;
  const missingConsent = await fetch(endpoint, {
    method: 'POST',
    body: form,
  });
  assert.equal(missingConsent.status, 400);
  assert.equal(events.length, 0);

  form.set('researchConsent', 'yes');
  const response = await fetch(endpoint, {
    method: 'POST',
    body: form,
  });
  const result = await response.json();

  assert.equal(response.status, 202);
  assert.equal(result.success, true);
  assert.equal(orderRouter.getPrice('Reports', 'flat'), '₹30');
  assert.deepEqual(events.map((event) => event.type), ['queued', 'customer-confirmation']);
  assert.equal(events[0].name, 'generate-report');
  assert.equal(events[0].data.order.files[0].name, 'reference.pdf');
  assert.equal(Buffer.from(events[0].data.order.files[0].contentBase64, 'base64').subarray(0, 5).toString(), '%PDF-');
  assert.match(result.message, /only to our team/);
});

test('completed report email is addressed only to the administrator and attaches the DOCX', async (t) => {
  const originalEnvironment = {
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    SMTP_USER: process.env.SMTP_USER,
  };
  process.env.ADMIN_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'sender@example.com';
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let message;
  await sendCompletedReportToAdmin({
    order: { name: 'Customer', email: 'customer@example.com', phone: '1234567890', topic: 'Grounded report' },
    orderId: 'order-123',
    reportBuffer: Buffer.from('docx-bytes'),
    audit: { needsReview: true, findings: ['Needs reviewer attention.'] },
    transporter: { sendMail: async (outgoingMessage) => { message = outgoingMessage; } },
  });

  assert.equal(message.to, 'admin@example.com');
  assert.equal(message.cc, undefined);
  assert.equal(message.bcc, undefined);
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].filename, 'report-order-123.docx');
  assert.match(message.html, /has not been sent to the customer/);
});
