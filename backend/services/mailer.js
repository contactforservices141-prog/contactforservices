const RESEND_EMAIL_ENDPOINT = 'https://api.resend.com/emails';
const RESEND_FROM = 'contactforservices <onboarding@resend.dev>';

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

async function sendEmail({ to, subject, html, attachments = [] }) {
  if (!process.env.RESEND_API_KEY) {
    const error = new Error('Email is not configured.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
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
        from: RESEND_FROM,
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
        <p>We have received your technical report order. Research and preparation are handled manually by our team; no AI report generation or automatic web research is used.</p>
        <p><strong>Topic:</strong> ${topic}<br><strong>Order ID:</strong> ${safeOrderId}<br><strong>Price:</strong> ₹30</p>
        <p>This email is only an order confirmation. No report is attached or sent to you.</p>
      </div>
    `,
  });
}

async function sendManualReportOrderToAdmin(order, orderId, emailSender = sendEmail) {
  assertAdminEmail();
  const safeOrderId = escapeHtml(orderId);
  const safeTopic = String(order.topic).replace(/[\r\n]+/g, ' ').slice(0, 100);
  const attachments = order.files.map((file) => ({
    filename: file.name,
    content: file.content,
  }));

  return emailSender({
    to: process.env.ADMIN_EMAIL,
    messageId: `<manual-report-${orderId}@contactforservices>`,
    subject: `Manual report order ${safeOrderId}: ${safeTopic}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#1a1a2e;">
        <h1>New manual report order</h1>
        <p><strong>Manual report preparation is required.</strong> No AI drafting or automatic internet research was performed.</p>
        <p><strong>Order ID:</strong> ${safeOrderId}<br>
        <strong>Customer:</strong> ${escapeHtml(order.name)}<br>
        <strong>Email:</strong> ${escapeHtml(order.email)}<br>
        <strong>Phone:</strong> ${escapeHtml(order.phone)}<br>
        <strong>Service:</strong> ${escapeHtml(order.service)}<br>
        <strong>Topic:</strong> ${escapeHtml(order.topic)}<br>
        <strong>Price:</strong> ₹30</p>
        <h2>Project description</h2>
        <p style="white-space:pre-line;">${escapeHtml(order.description)}</p>
        <p>${attachments.length ? `${attachments.length} reference file(s) are attached for manual review.` : 'No reference files were attached.'}</p>
      </div>
    `,
    attachments,
  });
}

module.exports = {
  assertAdminEmail,
  escapeHtml,
  sendEmail,
  sendManualReportOrderToAdmin,
  sendReportOrderConfirmation,
};
