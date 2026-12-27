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

function createTransporter() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    throw new Error('Email is not configured: SMTP_USER and SMTP_PASS are required.');
  }

  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function assertAdminEmail() {
  if (!process.env.ADMIN_EMAIL) {
    throw new Error('Email is not configured: ADMIN_EMAIL is required.');
  }
}

async function sendReportOrderConfirmation(order, orderId) {
  const transporter = createTransporter();
  const name = escapeHtml(order.name);
  const topic = escapeHtml(order.topic);
  const safeOrderId = escapeHtml(orderId);

  return transporter.sendMail({
    from: `"contactforservices" <${process.env.SMTP_USER}>`,
    to: order.email,
    subject: 'Order received — contactforservices',
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a2e;">
        <h1>Order received</h1>
        <p>Hello ${name},</p>
        <p>Your technical report order has been placed successfully. We are beginning research and report preparation.</p>
        <p><strong>Topic:</strong> ${topic}<br><strong>Order ID:</strong> ${safeOrderId}<br><strong>Price:</strong> ₹30</p>
        <p>The completed report is sent to our team for review and is not attached to this confirmation.</p>
      </div>
    `,
  });
}

async function sendCompletedReportToAdmin({ order, orderId, reportBuffer, audit, transporter: suppliedTransporter }) {
  assertAdminEmail();
  const transporter = suppliedTransporter || createTransporter();
  const findings = audit.findings.length
    ? `<ul>${audit.findings.map((finding) => `<li>${escapeHtml(finding)}</li>`).join('')}</ul>`
    : '<p>No findings surfaced in the configured automated checks. Human review is still required before publication.</p>';
  const ledger = audit.claimLedger?.length
    ? `<ol>${audit.claimLedger.map((claim) => `<li>${escapeHtml(claim.claim)} — ${escapeHtml(claim.sourceIds.join(', ') || 'unlinked')}${claim.location ? ` (${escapeHtml(claim.location)})` : ''}</li>`).join('')}</ol>`
    : '<p>No claim ledger was returned by the drafting pass.</p>';
  const sources = audit.sources?.length
    ? `<ul>${audit.sources.map((source) => {
      const title = `${source.id}: ${source.title}${source.locatorHint ? ` — ${source.locatorHint}` : ''}`;
      return source.url
        ? `<li><a href="${escapeHtml(source.url)}">${escapeHtml(title)}</a></li>`
        : `<li>${escapeHtml(title)}</li>`;
    }).join('')}</ul>`
    : '<p>No source registry was returned.</p>';

  return transporter.sendMail({
    from: `"contactforservices" <${process.env.SMTP_USER}>`,
    to: process.env.ADMIN_EMAIL,
    messageId: `<report-${orderId}@contactforservices>`,
    subject: `Report ready for review: ${String(order.topic).replace(/[\r\n]+/g, ' ').slice(0, 100)}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#1a1a2e;">
        <h1>Completed report order</h1>
        <p><strong>Order ID:</strong> ${escapeHtml(orderId)}<br>
        <strong>Customer:</strong> ${escapeHtml(order.name)}<br>
        <strong>Email:</strong> ${escapeHtml(order.email)}<br>
        <strong>Phone:</strong> ${escapeHtml(order.phone)}<br>
        <strong>Topic:</strong> ${escapeHtml(order.topic)}<br>
        <strong>Price:</strong> ₹30</p>
        <h2>Automated audit</h2>
        <p>Status: <strong>${audit.needsReview ? 'Needs review' : 'Automated checks passed; human review required'}</strong></p>
        ${findings}
        <h2>Claim-to-source ledger</h2>
        ${ledger}
        <h2>Source registry</h2>
        ${sources}
        <p>The attached DOCX is for administrator review. It has not been sent to the customer.</p>
      </div>
    `,
    attachments: [{
      filename: `report-${orderId}.docx`,
      content: reportBuffer,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }],
  });
}

module.exports = {
  assertAdminEmail,
  createTransporter,
  escapeHtml,
  sendCompletedReportToAdmin,
  sendReportOrderConfirmation,
};
