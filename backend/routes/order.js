// dotenv is loaded by server.js — no need to load again here
const express    = require('express');
const multer     = require('multer');
const path       = require('path');
const { randomUUID } = require('crypto');
const {
  assertEmailConfiguration,
  assertAdminEmail,
  escapeHtml,
  sendAutomatedReportOrderToAdmin,
  sendReportOrderConfirmation,
  sendEmail,
} = require('../services/mailer');
const { generateReport: buildReport } = require('../services/reportGenerator');

// ── Multer Memory Storage (Vercel-compatible) ─────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB per file
});

function safeErrorCode(error) {
  const code = error?.code || error?.name;
  return typeof code === 'string' && /^[A-Z0-9_-]{1,40}$/i.test(code) ? code : 'UNSPECIFIED';
}

function uploadFiles(req, res, next) {
  upload.array('files', 10)(req, res, (error) => {
    if (!error) return next();

    const isSizeLimit = error.code === 'LIMIT_FILE_SIZE';
    const isCountLimit = error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE';
    console.warn(JSON.stringify({ event: 'order_upload_rejected', code: safeErrorCode(error) }));
    return res.status(isSizeLimit ? 413 : 400).json({
      success: false,
      message: isSizeLimit
        ? 'Each attachment must be 10 MB or smaller.'
        : isCountLimit
          ? 'You can attach up to 10 files per order.'
          : 'We could not process the uploaded files. Please try again.',
    });
  });
}

// ── Helper: Price Labels ───────────────────────────────────────────────────────
const PRICE_TABLE = {
  'reports':             { flat: '₹30' },
  'ppt':                 { '2day': '₹100', '1day': '₹150', halfday: '₹200', '1hour': '₹250', '30min': '₹300' },
  'abstract':            { flat: '₹59' },
  'ece projects':        { basic: '₹300', medium: '₹450', complex: '₹600' },
  'plagiarism checking': { flat: '₹20' },
};

function getPrice(service, deliveryTime) {
  const key = typeof service === 'string' ? service.toLowerCase().trim() : '';
  if (!Object.hasOwn(PRICE_TABLE, key)) return 'As discussed';
  const svc = PRICE_TABLE[key];
  const delivery = typeof deliveryTime === 'string' ? deliveryTime : '';
  return (Object.hasOwn(svc, delivery) && svc[delivery]) || svc.flat || 'As discussed';
}

function createOrderRouter(dependencies = {}) {
  const router = express.Router();
  const emailSender = dependencies.sendEmail || sendEmail;
  const reportAdminSender = dependencies.sendAutomatedReportOrderToAdmin || sendAutomatedReportOrderToAdmin;
  const confirmationSender = dependencies.sendReportOrderConfirmation || sendReportOrderConfirmation;
  const generateReport = dependencies.generateReport || buildReport;

  // ── POST /api/order ────────────────────────────────────────────────────────────
  router.post('/', uploadFiles, async (req, res) => {
  const { name, email, phone, service, deliveryTime, topic, description } = req.body;
  const files = req.files || [];
  const price = getPrice(service, deliveryTime);

  if (typeof service === 'string' && service.toLowerCase().trim() === 'reports') {
    if (req.body.researchConsent !== 'yes') {
      return res.status(400).json({
        success: false,
        message: 'Please acknowledge the automated source-grounded report draft and human-review notice.',
      });
    }

    if ([name, email, phone, topic, description].some((value) => typeof value !== 'string' || !value.trim())) {
      return res.status(400).json({ success: false, message: 'Name, email, phone, topic, and project description are required.' });
    }
    if (name.length > 200 || email.length > 254 || phone.trim().length < 10 || phone.length > 40 || topic.length > 200 || description.length > 12000
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Please check the length and format of your order details.' });
    }

    const unsupportedFile = files.find((file) => !/\.(pdf|docx)$/i.test(file.originalname));
    if (unsupportedFile) {
      return res.status(400).json({ success: false, message: 'Report references must be PDF or DOCX files.' });
    }

    const totalFileBytes = files.reduce((total, file) => total + file.size, 0);
    if (totalFileBytes > 4 * 1024 * 1024) {
      return res.status(413).json({ success: false, message: 'Report reference files must be 4 MB or smaller in total.' });
    }

    const orderId = randomUUID();
    const reportOrder = {
      name: name.trim(),
      email: email.trim(),
      phone: phone?.trim() || '',
      service: 'Reports',
      price: getPrice('Reports', 'flat'),
      topic: topic.trim(),
      description: description.trim(),
      files: files.map((file) => ({
        name: path.basename(file.originalname.replace(/\\/g, '/')),
        content: file.buffer,
      })),
    };

    try {
      await assertEmailConfiguration();
    } catch (error) {
      console.error(JSON.stringify({
        event: 'automated_report_order_failed',
        orderId,
        operation: 'configuration',
        code: safeErrorCode(error),
      }));
      return res.status(503).json({
        success: false,
        message: 'Report orders are temporarily unavailable because email delivery is not configured correctly. Please try again later.',
      });
    }

    let report;
    try {
      report = await generateReport(reportOrder, orderId);
    } catch (error) {
      console.error(JSON.stringify({
        event: 'automated_report_order_failed',
        orderId,
        operation: 'generation',
        code: safeErrorCode(error),
      }));
      const isInvalidInput = ['INVALID_DOCUMENT', 'PDF_PAGE_LIMIT', 'EXTRACTED_TEXT_LIMIT'].includes(error?.code);
      return res.status(isInvalidInput ? 422 : 503).json({
        success: false,
        message: isInvalidInput
          ? 'We could not read one of the reference files. Please check the file and try again.'
          : 'Automated report preparation is temporarily unavailable. Please try again later.',
      });
    }

    try {
      assertAdminEmail();
      await reportAdminSender(reportOrder, orderId, report, emailSender);
    } catch (error) {
      console.error(JSON.stringify({
        event: 'automated_report_order_failed',
        orderId,
        operation: 'administrator',
        code: safeErrorCode(error),
      }));
      return res.status(502).json({
        success: false,
        message: 'We could not accept your report order because our team did not receive it. Please try again later.',
      });
    }

    try {
      await confirmationSender(reportOrder, orderId, emailSender);
      return res.status(202).json({
        success: true,
        orderId,
        message: 'Your ₹30 report order was received and a source-grounded draft was sent to our administrator for review. External research and validation require human review.',
      });
    } catch (error) {
      console.error(JSON.stringify({
        event: 'automated_report_order_failed',
        orderId,
        operation: 'customer_confirmation',
        code: safeErrorCode(error),
      }));
      return res.status(502).json({
        success: false,
        orderId,
        message: `Our team received your report order, but we could not send the confirmation email. Please contact us and mention order ${orderId}.`,
      });
    }
  }

  const attachments = files.map((f) => ({
    filename: f.originalname,
    content:  f.buffer,
  }));

  const deliveryLabel = {
    '2day': '2 Days', '1day': '1 Day', halfday: '12 Hours', '1hour': '1 Hour', '30min': '30 Minutes',
    flat: 'Standard', basic: 'Basic Complexity', medium: 'Medium Complexity', complex: 'High Complexity',
  }[deliveryTime] || deliveryTime;

  // ── Admin Email HTML ──────────────────────────────────────────────────────────
  const adminHtml = `
    <div style="font-family:Inter,sans-serif;max-width:600px;margin:0 auto;background:#fffdf5;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
      <div style="background:linear-gradient(135deg,#f5c518 0%,#e8a800 100%);padding:28px 32px;">
        <h1 style="margin:0;color:#1a1a2e;font-size:22px;font-weight:700;">📋 New Order — contactforservices</h1>
        <p style="margin:6px 0 0;color:#1a1a2e;opacity:0.75;font-size:14px;">Received on ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</p>
      </div>
      <div style="padding:28px 32px;">
        <table style="width:100%;border-collapse:collapse;font-size:15px;color:#1a1a2e;">
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;width:160px;">Customer Name</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;">${escapeHtml(name)}</td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Email</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;"><a href="mailto:${escapeHtml(email)}" style="color:#e63946;">${escapeHtml(email)}</a></td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Phone</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;">${escapeHtml(phone)}</td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Service</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;">${escapeHtml(service)}</td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Delivery</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;">${escapeHtml(deliveryLabel)}</td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Price</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;color:#e63946;font-weight:700;font-size:17px;">${escapeHtml(price)}</td></tr>
          <tr><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;font-weight:600;">Topic</td><td style="padding:10px 0;border-bottom:1px solid #f0e8cc;">${escapeHtml(topic)}</td></tr>
          <tr><td style="padding:10px 0;font-weight:600;vertical-align:top;">Description</td><td style="padding:10px 0;white-space:pre-line;">${escapeHtml(description)}</td></tr>
        </table>
        ${files.length > 0
          ? `<p style="margin-top:20px;font-weight:600;">📎 Attached (${files.length}):</p><ul style="margin:8px 0;padding-left:20px;color:#555;">${files.map(f => `<li>${escapeHtml(f.originalname)}</li>`).join('')}</ul>`
          : '<p style="margin-top:20px;color:#888;font-style:italic;">No files attached.</p>'}
      </div>
      <div style="background:#f5c518;padding:16px 32px;text-align:center;">
        <p style="margin:0;color:#1a1a2e;font-size:13px;">contactforservices — Admin Notification</p>
      </div>
    </div>
  `;

  // ── User Confirmation HTML ────────────────────────────────────────────────────
  const userHtml = `
    <div style="font-family:Inter,sans-serif;max-width:600px;margin:0 auto;background:#fffdf5;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
      <div style="background:linear-gradient(135deg,#f5c518 0%,#e8a800 100%);padding:28px 32px;">
        <h1 style="margin:0;color:#1a1a2e;font-size:22px;font-weight:700;">✅ Order Confirmed — contactforservices</h1>
        <p style="margin:6px 0 0;color:#1a1a2e;opacity:0.75;font-size:14px;">Thank you for choosing us!</p>
      </div>
      <div style="padding:28px 32px;color:#1a1a2e;">
        <p style="font-size:16px;">Hi <strong>${escapeHtml(name)}</strong>,</p>
        <p style="font-size:15px;line-height:1.6;">Your order is confirmed! Here's a summary:</p>
        <div style="background:#fff8e7;border-radius:10px;padding:20px;margin:20px 0;border-left:4px solid #f5c518;">
          <p style="margin:0 0 8px;"><strong>Service:</strong> ${escapeHtml(service)}</p>
          <p style="margin:0 0 8px;"><strong>Topic:</strong> ${escapeHtml(topic)}</p>
          <p style="margin:0 0 8px;"><strong>Delivery:</strong> ${escapeHtml(deliveryLabel)}</p>
          <p style="margin:0;"><strong>Price:</strong> <span style="color:#e63946;font-weight:700;font-size:18px;">${escapeHtml(price)}</span></p>
        </div>
        <p style="font-size:15px;line-height:1.6;">We'll contact you at <strong>${escapeHtml(email)}</strong> or <strong>${escapeHtml(phone)}</strong> shortly.</p>
      </div>
      <div style="background:#f5c518;padding:16px 32px;text-align:center;">
        <p style="margin:0;color:#1a1a2e;font-size:13px;">contactforservices | Chill the College Life. We Handle the Work.</p>
      </div>
    </div>
  `;

  try {
    // Send admin notification
    await emailSender({
      to:          process.env.ADMIN_EMAIL,
      subject:     `🆕 New Order: ${String(service).replace(/[\r\n]+/g, ' ')} — ${String(name).replace(/[\r\n]+/g, ' ')}`,
      html:        adminHtml,
      attachments,
    });

    // Send user confirmation
    await emailSender({
      to:      email,
      subject: '✅ Order Confirmed — contactforservices',
      html:    userHtml,
    });

    res.json({ success: true, message: 'Order placed! Check your email for confirmation.' });

  } catch (err) {
    console.error('Email error:', err.message);
    res.status(500).json({
      success: false,
      message: `Order received but email failed: ${err.message}`,
    });
  }
  });

  return router;
}

const orderRouter = createOrderRouter();
orderRouter.createOrderRouter = createOrderRouter;
orderRouter.getPrice = getPrice;
module.exports = orderRouter;
