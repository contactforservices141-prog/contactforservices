// dotenv is loaded by server.js — no need to load again here
const express    = require('express');
const multer     = require('multer');
const path       = require('path');
const { randomUUID } = require('crypto');
const {
  assertAdminEmail,
  createTransporter,
  escapeHtml,
  sendReportOrderConfirmation,
} = require('../services/mailer');
const { getReportQueue } = require('../services/reportQueue');

// ── Multer Memory Storage (Vercel-compatible) ─────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB per file
});

// ── Create Gmail transporter ───────────────────────────────────────────────────
// Created fresh per-request so env vars are always read at runtime
function makeTransporter() {
  return createTransporter();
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
  const reportQueueProvider = dependencies.getReportQueue || getReportQueue;
  const confirmationSender = dependencies.sendReportOrderConfirmation || sendReportOrderConfirmation;

  // ── POST /api/order ────────────────────────────────────────────────────────────
  router.post('/', upload.array('files', 10), async (req, res) => {
  const { name, email, phone, service, deliveryTime, topic, description } = req.body;
  const files = req.files || [];
  const price = getPrice(service, deliveryTime);

  if (typeof service === 'string' && service.toLowerCase().trim() === 'reports') {
    const requiredConfig = [
      'ADMIN_EMAIL',
      'SMTP_USER',
      'SMTP_PASS',
      'REDIS_URL',
      'BRAVE_SEARCH_API_KEY',
      'OPENAI_API_KEY',
    ];
    const missingConfig = requiredConfig.filter((key) => !process.env[key]);
    if (missingConfig.length) {
      return res.status(503).json({
        success: false,
        message: 'Automated report processing is temporarily unavailable. Please contact us before submitting.',
      });
    }

    if (req.body.researchConsent !== 'yes') {
      return res.status(400).json({
        success: false,
        message: 'Please confirm that project materials will be processed by the research providers.',
      });
    }

    if ([name, email, phone, topic, description].some((value) => typeof value !== 'string' || !value.trim())) {
      return res.status(400).json({ success: false, message: 'Name, email, topic, and project description are required.' });
    }
    if (name.length > 200 || email.length > 254 || phone.length > 40 || topic.length > 200 || description.length > 12000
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
      topic: topic.trim(),
      description: description.trim(),
      files: files.map((file) => ({
        name: path.basename(file.originalname.replace(/\\/g, '/')),
        contentBase64: file.buffer.toString('base64'),
      })),
    };

    try {
      await reportQueueProvider().add('generate-report', {
        orderId,
        order: reportOrder,
        createdAt: new Date().toISOString(),
      }, { jobId: orderId });
    } catch (err) {
      console.error('Report queue error:', err.message);
      return res.status(503).json({
        success: false,
        message: 'We could not securely queue your report order. Please try again in a few minutes.',
      });
    }

    try {
      assertAdminEmail();
      await confirmationSender(reportOrder, orderId);
      return res.status(202).json({
        success: true,
        orderId,
        message: 'Your ₹30 report order is placed. We have emailed your confirmation; the completed report will be sent only to our team.',
      });
    } catch (err) {
      console.error(`Customer confirmation email failed for order ${orderId}:`, err.message);
      return res.status(202).json({
        success: true,
        orderId,
        message: 'Your report order is safely queued, but the confirmation email could not be delivered. Please contact us if you need confirmation.',
        confirmationSent: false,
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
    const transporter = makeTransporter();

    // Verify connection first (catches wrong credentials immediately)
    await transporter.verify();

    // Send admin notification
    await transporter.sendMail({
      from:        `"contactforservices" <${process.env.SMTP_USER}>`,
      to:          process.env.ADMIN_EMAIL,
      subject:     `🆕 New Order: ${String(service).replace(/[\r\n]+/g, ' ')} — ${String(name).replace(/[\r\n]+/g, ' ')}`,
      html:        adminHtml,
      attachments,
    });

    // Send user confirmation
    await transporter.sendMail({
      from:    `"contactforservices" <${process.env.SMTP_USER}>`,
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
