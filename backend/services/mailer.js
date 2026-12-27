const RESEND_EMAIL_ENDPOINT = 'https://api.resend.com/emails';
const RESEND_FROM_DEFAULT = 'contactforservices <onboarding@resend.dev>';
const nodemailer = require('nodemailer');

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function getResendFrom(required = false) {
  const from = process.env.RESEND_FROM?.trim();
  if (!from && !required) return RESEND_FROM_DEFAULT;
  const address = from?.match(/<([^<>]+)>$/)?.[1] || from;
  if (!from || /[\r\n]/.test(from) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
    const error = new Error('Email sender is not configured with a valid address.');
    error.code = from ? 'INVALID_RESEND_FROM' : 'EMAIL_NOT_CONFIGURED';
    throw error;
  }
  return from;
}

function getSmtpCredentials() {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  if (!user && !pass) return null;
  if (!user || !pass || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user)) {
    const error = new Error('Gmail SMTP is not configured with a valid account.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }
  return { user, pass };
}

function getEmailTransport({ allowTestSender = false } = {}) {
  const configuredFrom = process.env.RESEND_FROM?.trim();
  if (configuredFrom) {
    const from = getResendFrom(true);
    if (process.env.RESEND_API_KEY?.trim()) return { type: 'resend', from };
  }

  const smtp = getSmtpCredentials();
  if (smtp) return { type: 'smtp', ...smtp };

  if (allowTestSender && process.env.RESEND_API_KEY?.trim()) {
    return { type: 'resend', from: RESEND_FROM_DEFAULT };
  }

  const error = new Error('No supported email sender is configured.');
  error.code = 'EMAIL_NOT_CONFIGURED';
  throw error;
}

function createSmtpTransporter(credentials) {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: credentials,
  });
}

function createSmtpError(error, operation) {
  const providerCode = typeof error?.code === 'string' && /^[A-Z0-9_-]{1,24}$/i.test(error.code)
    ? error.code.toUpperCase()
    : 'FAILED';
  const safeError = new Error(`Gmail SMTP ${operation} failed.`);
  safeError.code = `SMTP_${providerCode}`;
  return safeError;
}

async function assertEmailConfiguration() {
  if (!process.env.ADMIN_EMAIL?.trim()) {
    const error = new Error('Administrator email is not configured.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }

  const transport = getEmailTransport();
  if (transport.type === 'smtp') {
    try {
      await createSmtpTransporter({ user: transport.user, pass: transport.pass }).verify();
    } catch (error) {
      throw createSmtpError(error, 'verification');
    }
  }
}

async function sendEmail({ to, subject, html, attachments = [] }) {
  const transport = getEmailTransport({ allowTestSender: true });
  if (transport.type === 'smtp') {
    try {
      return await createSmtpTransporter({ user: transport.user, pass: transport.pass }).sendMail({
        from: `contactforservices <${transport.user}>`,
        to,
        subject,
        html,
        attachments,
      });
    } catch (error) {
      throw createSmtpError(error, 'send');
    }
  }

  let response;
  try {
    response = await fetch(RESEND_EMAIL_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: transport.from,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
        ...(attachments.length
          ? {
            attachments: attachments.map((attachment) => ({
              filename: attachment.filename,
              content: attachment.content.toString('base64'),
            })),
          }
          : {}),
      }),
    });
  } catch {
    const error = new Error('Email provider request failed.');
    error.code = 'RESEND_NETWORK_ERROR';
    throw error;
  }

  if (!response.ok) {
    const error = new Error('Email provider rejected the message.');
    error.code = `RESEND_HTTP_${response.status}`;
    throw error;
  }
}

function assertAdminEmail() {
  if (!process.env.ADMIN_EMAIL) {
    throw new Error('Email is not configured: ADMIN_EMAIL is required.');
  }
}

async function sendReportOrderConfirmation(order, orderId, emailSender = sendEmail) {
  const name = escapeHtml(order.name);
  const topic = escapeHtml(order.topic);
  const safeOrderId = escapeHtml(orderId);

  return emailSender({
    to: order.email,
    subject: 'Order received — contactforservices',
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a2e;">
        <h1>Order received</h1>
        <p>Hello ${name},</p>
        <p>We have received your ${escapeHtml(order.price)} report order. An automatically structured, source-grounded draft is being prepared from your submitted description and files. External research and verification of experimental results are not included.</p>
        <p><strong>Topic:</strong> ${topic}<br><strong>Order ID:</strong> ${safeOrderId}<br><strong>Price:</strong> ${escapeHtml(order.price)}</p>
        <p>This email is only an order confirmation. The generated report is sent to the administrator for review; no report is attached or sent to you.</p>
      </div>
    `,
  });
}

async function sendAutomatedReportOrderToAdmin(order, orderId, report, emailSender = sendEmail) {
  assertAdminEmail();
  const safeOrderId = escapeHtml(orderId);
  const safeTopic = String(order.topic).replace(/[\r\n]+/g, ' ').slice(0, 100);
  const attachments = order.files.map((file) => ({
    filename: file.name,
    content: file.content,
  }));
  attachments.push({
    filename: `report-${orderId}.docx`,
    content: report.buffer,
  });

  return emailSender({
    to: process.env.ADMIN_EMAIL,
    messageId: `<report-${orderId}@contactforservices>`,
    subject: `Automated report order ${safeOrderId}: ${safeTopic}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#1a1a2e;">
        <h1>New automated report order</h1>
        <p>A deterministic, source-grounded DOCX draft and audit summary are attached. External web research, independent verification, and any unprovided experimental results still require human review.</p>
        <p><strong>Order ID:</strong> ${safeOrderId}<br>
        <strong>Customer:</strong> ${escapeHtml(order.name)}<br>
        <strong>Email:</strong> ${escapeHtml(order.email)}<br>
        <strong>Phone:</strong> ${escapeHtml(order.phone)}<br>
        <strong>Service:</strong> ${escapeHtml(order.service)}<br>
        <strong>Topic:</strong> ${escapeHtml(order.topic)}<br>
        <strong>Price:</strong> ${escapeHtml(order.price)}</p>
        <h2>Project description</h2>
        <p style="white-space:pre-line;">${escapeHtml(order.description)}</p>
        <p>${order.files.length ? `${order.files.length} original reference file(s) are attached.` : 'No reference files were attached.'}</p>
        <h2>Automated audit summary</h2>
        <p style="white-space:pre-line;">${escapeHtml(report.auditSummary || 'No audit flags were generated.')}</p>
      </div>
    `,
    attachments,
  });
}

module.exports = {
  assertEmailConfiguration,
  assertAdminEmail,
  escapeHtml,
  sendEmail,
  sendAutomatedReportOrderToAdmin,
  sendReportOrderConfirmation,
};
