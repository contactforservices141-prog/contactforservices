const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const mammoth = require('mammoth');
const nodemailer = require('nodemailer');
const {
  Document,
  HeadingLevel,
  Paragraph,
  Packer,
  Table,
  TableCell,
  TableRow,
} = require('docx');
const { assertEmailConfiguration, sendEmail } = require('../services/mailer');
const orderRouter = require('../routes/order');
const { getPrice } = orderRouter;

const mailEnvironmentKeys = [
  'ADMIN_EMAIL',
  'RESEND_API_KEY',
  'RESEND_FROM',
  'SMTP_USER',
  'SMTP_PASS',
  'OLLAMA_URL',
  'OLLAMA_MODEL',
];

function withMailEnvironment(t) {
  const previous = Object.fromEntries(mailEnvironmentKeys.map((key) => [key, process.env[key]]));
  process.env.ADMIN_EMAIL = 'admin@example.com';
  process.env.RESEND_API_KEY = 'test-resend-key';
  process.env.RESEND_FROM = 'Contact for Services <orders@example.com>';
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.OLLAMA_URL;
  delete process.env.OLLAMA_MODEL;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function startOrderServer(t, dependencies) {
  const app = express();
  app.use('/api/order', orderRouter.createOrderRouter(dependencies));
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${server.address().port}/api/order`;
}

function createMockEmailSender(options = {}) {
  const events = [];
  const sendEmail = async (message) => {
    events.push({ type: 'email', message });
    if (options.failRecipient === message.to) {
      const error = new Error('private provider diagnostic containing customer data');
      error.code = 'RESEND_HTTP_503';
      throw error;
    }
    return { accepted: [message.to] };
  };
  return { events, sendEmail };
}

function orderForm({ service = 'Reports', consent = true, files = [] } = {}) {
  const form = new FormData();
  form.set('name', 'Test <User>');
  form.set('email', 'test@example.com');
  form.set('phone', '9876543210');
  form.set('service', service);
  form.set('deliveryTime', 'flat');
  form.set('topic', 'Test & topic');
  form.set('description', 'Prepare a report about the test project.');
  if (consent) form.set('researchConsent', 'yes');
  for (const file of files) {
    form.append('files', new Blob([file.content], { type: file.type }), file.name);
  }
  return form;
}

async function createDocxReference() {
  const document = new Document({
    sections: [{
      children: [
        new Paragraph({ text: 'Methodology', heading: HeadingLevel.HEADING_1 }),
        new Paragraph('The dataset contains 250 samples; reported accuracy is 91%. Class imbalance is reported; the random train/test split presents leakage risk.'),
        new Table({
          rows: [
            new TableRow({
              children: ['Metric', 'Value'].map((text) => new TableCell({ children: [new Paragraph(text)] })),
            }),
            new TableRow({
              children: ['Accuracy', '91%'].map((text) => new TableCell({ children: [new Paragraph(text)] })),
            }),
          ],
        }),
        new Paragraph({ text: 'References', heading: HeadingLevel.HEADING_1 }),
        new Paragraph('[1] Example Author, 2024.'),
      ],
    }],
  });
  return Packer.toBuffer(document);
}

function createPdfReference() {
  const content = [
    'BT',
    '/F1 12 Tf',
    '72 720 Td',
    '(Figure 2: insert final result) Tj',
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf);
}

test('report order generates source-grounded DOCX and emails it only to the admin', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });
  const docx = await createDocxReference();
  const form = orderForm({
    files: [
      { name: 'reference.pdf', type: 'application/pdf', content: createPdfReference() },
      {
        name: 'methodology.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        content: docx,
      },
    ],
  });

  const response = await fetch(endpoint, { method: 'POST', body: form });
  const result = await response.json();
  const emails = events.filter((event) => event.type === 'email').map((event) => event.message);

  assert.equal(response.status, 202);
  assert.equal(result.success, true);
  assert.match(result.orderId, /^[0-9a-f-]{36}$/i);
  assert.equal(getPrice('Reports', 'flat'), '₹30');
  assert.deepEqual(events.map((event) => event.type), ['email', 'email']);

  const [adminMessage, customerMessage] = emails;
  assert.equal(adminMessage.to, 'admin@example.com');
  assert.equal(adminMessage.attachments.length, 3);
  assert.equal(adminMessage.attachments[0].filename, 'reference.pdf');
  assert.deepEqual(adminMessage.attachments[0].content, createPdfReference());
  assert.equal(adminMessage.attachments[1].filename, 'methodology.docx');
  assert.deepEqual(adminMessage.attachments[1].content, docx);
  assert.match(adminMessage.attachments[2].filename, /^report-.*\.docx$/);
  assert.equal(adminMessage.attachments[2].content.subarray(0, 2).toString(), 'PK');
  const generatedText = await mammoth.extractRawText({ buffer: adminMessage.attachments[2].content });
  assert.match(generatedText.value, /TECHNICAL REPORT — SOURCE-GROUNDED DRAFT/);
  assert.match(generatedText.value, /Order ID:/);
  assert.match(generatedText.value, /Flat price: ₹30/);
  assert.match(generatedText.value, /The dataset contains 250 samples/);
  assert.match(generatedText.value, /Metric\s+Value/);
  assert.match(generatedText.value, /Accuracy\s+91%/);
  assert.match(generatedText.value, /Figure 2: insert final result/);
  assert.match(generatedText.value, /\[VERIFY: resolve figure placeholder/i);
  assert.match(generatedText.value, /\[VERIFY: class imbalance is reported/i);
  assert.match(generatedText.value, /\[VERIFY: a split or data-leakage risk is reported/i);
  assert.match(generatedText.value, /\[VERIFY: external research/);
  assert.match(generatedText.value, /\[1\] Example Author, 2024/);
  assert.doesNotMatch(generatedText.value, /\[VERIFY: quantitative evaluation metrics or their reported values/);
  assert.doesNotMatch(generatedText.value, /\[VERIFY: no citation list/);
  assert.match(adminMessage.html, /External web research, independent verification/);
  assert.match(adminMessage.html, /Automated audit summary/);
  assert.match(adminMessage.html, /<strong>Price:<\/strong> ₹30/);
  assert.match(adminMessage.html, /Test &amp; topic/);
  assert.match(adminMessage.html, /Test &lt;User&gt;/);
  assert.match(adminMessage.html, /Prepare a report about the test project/);
  assert.equal(adminMessage.cc, undefined);
  assert.equal(adminMessage.bcc, undefined);

  assert.equal(customerMessage.to, 'test@example.com');
  assert.equal(customerMessage.attachments, undefined);
  assert.match(customerMessage.html, new RegExp(result.orderId));
  assert.match(customerMessage.html, /₹30/);
  assert.match(customerMessage.html, /source-grounded draft/);
  assert.doesNotMatch(customerMessage.html, /reference\.pdf|project about the test project/);
});

test('report generation failure returns an error and sends neither email', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalConsoleError; });
  const endpoint = await startOrderServer(t, {
    sendEmail,
    generateReport: async () => {
      const error = new Error('private parser details');
      error.code = 'REPORT_GENERATION_FAILED';
      throw error;
    },
  });

  const response = await fetch(endpoint, { method: 'POST', body: orderForm() });
  const result = await response.json();

  assert.equal(response.status, 503);
  assert.equal(result.success, false);
  assert.match(result.message, /temporarily unavailable/);
  assert.equal(events.length, 0);
});

test('report without references flags missing metrics, citations, balance, and split evidence', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });

  const response = await fetch(endpoint, { method: 'POST', body: orderForm() });
  const result = await response.json();
  const [adminMessage, customerMessage] = events.map((event) => event.message);
  const report = adminMessage.attachments[0];
  const generatedText = await mammoth.extractRawText({ buffer: report.content });

  assert.equal(response.status, 202);
  assert.equal(result.success, true);
  assert.match(report.filename, /^report-.*\.docx$/);
  assert.match(generatedText.value, /\[VERIFY: quantitative evaluation metrics/);
  assert.match(generatedText.value, /\[VERIFY: no citation list/);
  assert.match(generatedText.value, /\[VERIFY: class balance or class-imbalance analysis/);
  assert.match(generatedText.value, /\[VERIFY: dataset split methodology and leakage controls/);
  assert.match(generatedText.value, /\[VERIFY: no reference entries were reliably identified/);
  assert.equal(customerMessage.attachments, undefined);
});

test('report order rejects missing consent and invalid email without sending mail', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });

  const noConsent = await fetch(endpoint, {
    method: 'POST',
    body: orderForm({ consent: false }),
  });
  assert.equal(noConsent.status, 400);
  assert.equal((await noConsent.json()).success, false);

  const invalidEmailForm = orderForm();
  invalidEmailForm.set('email', 'not-an-email');
  const invalidEmail = await fetch(endpoint, { method: 'POST', body: invalidEmailForm });
  assert.equal(invalidEmail.status, 400);
  assert.equal((await invalidEmail.json()).success, false);
  assert.equal(events.length, 0);
});

test('report order fails before generation when the Resend sender is not configured', async (t) => {
  withMailEnvironment(t);
  delete process.env.RESEND_FROM;
  const { events, sendEmail } = createMockEmailSender();
  let generated = false;
  const endpoint = await startOrderServer(t, {
    sendEmail,
    generateReport: async () => {
      generated = true;
      throw new Error('generation should not run');
    },
  });

  const response = await fetch(endpoint, { method: 'POST', body: orderForm() });
  const result = await response.json();

  assert.equal(response.status, 503);
  assert.equal(result.success, false);
  assert.match(result.message, /email delivery is not configured correctly/i);
  assert.equal(generated, false);
  assert.equal(events.length, 0);
});

test('Resend uses the configured verified sender address', async (t) => {
  withMailEnvironment(t);
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return { ok: true, status: 200 };
  };
  t.after(() => { global.fetch = originalFetch; });

  await sendEmail({ to: 'customer@example.com', subject: 'Test', html: '<p>Test</p>' });

  assert.equal(requestBody.from, 'Contact for Services <orders@example.com>');
  assert.deepEqual(requestBody.to, ['customer@example.com']);
});

test('existing Gmail SMTP settings are verified and used when no Resend sender is configured', async (t) => {
  withMailEnvironment(t);
  delete process.env.RESEND_FROM;
  process.env.SMTP_USER = 'contactforservices141@gmail.com';
  process.env.SMTP_PASS = 'test-app-password';

  const originalCreateTransport = nodemailer.createTransport;
  let transportOptions;
  let verificationCalls = 0;
  let sentMessage;
  nodemailer.createTransport = (options) => {
    transportOptions = options;
    return {
      verify: async () => { verificationCalls += 1; },
      sendMail: async (message) => {
        sentMessage = message;
        return { accepted: [message.to] };
      },
    };
  };
  t.after(() => { nodemailer.createTransport = originalCreateTransport; });

  await assertEmailConfiguration();
  await sendEmail({
    to: 'customer@example.com',
    subject: 'Test confirmation',
    html: '<p>Test</p>',
    attachments: [{ filename: 'report.docx', content: Buffer.from('test') }],
  });

  assert.equal(verificationCalls, 1);
  assert.deepEqual(transportOptions, {
    service: 'gmail',
    auth: { user: 'contactforservices141@gmail.com', pass: 'test-app-password' },
  });
  assert.equal(sentMessage.from, 'contactforservices <contactforservices141@gmail.com>');
  assert.equal(sentMessage.to, 'customer@example.com');
  assert.deepEqual(sentMessage.attachments, [{ filename: 'report.docx', content: Buffer.from('test') }]);
});

test('invalid Gmail SMTP credentials stop report generation with a safe error', async (t) => {
  withMailEnvironment(t);
  delete process.env.RESEND_FROM;
  process.env.SMTP_USER = 'contactforservices141@gmail.com';
  process.env.SMTP_PASS = 'test-app-password';
  const originalCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = () => ({
    verify: async () => {
      const error = new Error('private credentials must not be logged');
      error.code = 'EAUTH';
      throw error;
    },
  });
  t.after(() => { nodemailer.createTransport = originalCreateTransport; });

  const { events, sendEmail } = createMockEmailSender();
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args.join(' '));
  t.after(() => { console.error = originalConsoleError; });
  let generated = false;
  const endpoint = await startOrderServer(t, {
    sendEmail,
    generateReport: async () => {
      generated = true;
      throw new Error('generation should not run');
    },
  });

  const response = await fetch(endpoint, { method: 'POST', body: orderForm() });
  const result = await response.json();

  assert.equal(response.status, 503);
  assert.equal(result.success, false);
  assert.equal(generated, false);
  assert.equal(events.length, 0);
  assert.ok(diagnostics[0].includes('"code":"SMTP_EAUTH"'));
  assert.doesNotMatch(diagnostics[0], /private credentials|test-app-password/);
});

test('Resend retains the previous sender for existing services when no sender is configured', async (t) => {
  withMailEnvironment(t);
  delete process.env.RESEND_FROM;
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return { ok: true, status: 200 };
  };
  t.after(() => { global.fetch = originalFetch; });

  await sendEmail({ to: 'customer@example.com', subject: 'Test', html: '<p>Test</p>' });

  assert.equal(requestBody.from, 'contactforservices <onboarding@resend.dev>');
});

test('report order rejects unsupported and oversized references without sending mail', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });

  const unsupportedFile = await fetch(endpoint, {
    method: 'POST',
    body: orderForm({
      files: [{ name: 'notes.txt', type: 'text/plain', content: 'not a report reference' }],
    }),
  });
  assert.equal(unsupportedFile.status, 400);
  assert.match((await unsupportedFile.json()).message, /PDF or DOCX/);

  const malformedPdf = await fetch(endpoint, {
    method: 'POST',
    body: orderForm({
      files: [{ name: 'broken.pdf', type: 'application/pdf', content: 'not a PDF' }],
    }),
  });
  assert.equal(malformedPdf.status, 422);
  assert.equal((await malformedPdf.json()).success, false);

  const oversizedFiles = await fetch(endpoint, {
    method: 'POST',
    body: orderForm({
      files: [{
        name: 'large.pdf',
        type: 'application/pdf',
        content: Buffer.alloc(4 * 1024 * 1024 + 1),
      }],
    }),
  });
  assert.equal(oversizedFiles.status, 413);
  assert.match((await oversizedFiles.json()).message, /4 MB or smaller/);
  assert.equal(events.length, 0);
});

test('report order failure never returns success when either required email handoff fails', async (t) => {
  withMailEnvironment(t);
  const scenarios = [
    { failRecipient: 'admin@example.com', expectedOperation: 'administrator', expectedSent: 1 },
    { failRecipient: 'test@example.com', expectedOperation: 'customer_confirmation', expectedSent: 2 },
  ];
  const originalConsoleError = console.error;
  const diagnostics = [];
  console.error = (...args) => diagnostics.push(args.join(' '));
  t.after(() => { console.error = originalConsoleError; });

  for (const scenario of scenarios) {
    const { events, sendEmail } = createMockEmailSender(scenario);
    const endpoint = await startOrderServer(t, { sendEmail });
    const response = await fetch(endpoint, { method: 'POST', body: orderForm() });
    const result = await response.json();

    assert.equal(response.status, 502);
    assert.equal(result.success, false);
    assert.match(result.message, /report order|confirmation email/i);
    assert.equal(events.filter((event) => event.type === 'email').length, scenario.expectedSent);
    assert.equal(events.at(-1).message.to, scenario.failRecipient);
    assert.ok(diagnostics.at(-1).includes(`"operation":"${scenario.expectedOperation}"`));
    assert.doesNotMatch(diagnostics.at(-1), /private provider diagnostic|test@example\.com|Test &lt;User&gt;/);
  }
});

test('non-report orders retain the existing admin and customer email flow', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });

  const response = await fetch(endpoint, {
    method: 'POST',
    body: orderForm({ service: 'Abstract', consent: false }),
  });
  const result = await response.json();
  const emails = events.filter((event) => event.type === 'email').map((event) => event.message);

  assert.equal(response.status, 200);
  assert.equal(result.success, true);
  assert.deepEqual(events.map((event) => event.type), ['email', 'email']);
  assert.equal(emails[0].to, 'admin@example.com');
  assert.match(emails[0].subject, /New Order: Abstract/);
  assert.equal(emails[1].to, 'test@example.com');
  assert.match(emails[1].subject, /Order Confirmed/);
});
