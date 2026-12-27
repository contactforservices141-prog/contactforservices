const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const orderRouter = require('../routes/order');
const { getPrice } = orderRouter;

const mailEnvironmentKeys = ['ADMIN_EMAIL', 'RESEND_API_KEY'];

function withMailEnvironment(t) {
  const previous = Object.fromEntries(mailEnvironmentKeys.map((key) => [key, process.env[key]]));
  process.env.ADMIN_EMAIL = 'admin@example.com';
  process.env.RESEND_API_KEY = 'test-resend-key';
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

test('report order emails full details and references to admin before a clean customer confirmation', async (t) => {
  withMailEnvironment(t);
  const { events, sendEmail } = createMockEmailSender();
  const endpoint = await startOrderServer(t, { sendEmail });
  const form = orderForm({
    files: [{ name: 'reference.pdf', type: 'application/pdf', content: '%PDF-test reference' }],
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
  assert.equal(adminMessage.attachments.length, 1);
  assert.equal(adminMessage.attachments[0].filename, 'reference.pdf');
  assert.equal(adminMessage.attachments[0].content.toString(), '%PDF-test reference');
  assert.match(adminMessage.html, /Manual report preparation is required/);
  assert.match(adminMessage.html, /No AI drafting or automatic internet research/);
  assert.match(adminMessage.html, /Test &amp; topic/);
  assert.match(adminMessage.html, /Test &lt;User&gt;/);
  assert.match(adminMessage.html, /Prepare a report about the test project/);
  assert.equal(adminMessage.cc, undefined);
  assert.equal(adminMessage.bcc, undefined);

  assert.equal(customerMessage.to, 'test@example.com');
  assert.equal(customerMessage.attachments, undefined);
  assert.match(customerMessage.html, new RegExp(result.orderId));
  assert.match(customerMessage.html, /₹30/);
  assert.match(customerMessage.html, /handled manually/);
  assert.doesNotMatch(customerMessage.html, /reference\.pdf|project about the test project/);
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
