# Manual report order setup

Reports cost ₹30 flat and are researched and prepared manually by the service team. The application does not perform automatic web research or AI report generation and does not use a Redis queue or background worker.

## Email configuration

Report orders reuse the existing Resend email integration used by the website's other orders:

| Variable | Purpose |
| --- | --- |
| `RESEND_API_KEY` | Existing Resend API key configured for the website |
| `ADMIN_EMAIL` | Administrator inbox that receives report order details and references |

No additional deployment secrets are needed for report processing. Gmail/SMTP credentials are not used. Do not put credentials in the repository or send them in chat. If the existing email configuration is missing or cannot connect, the report order returns an error instead of showing success.

## Order flow

The customer submits name, email, phone, topic, description, explicit consent to manual preparation, and optional PDF/DOCX references. The backend emails the complete order details and supplied references to `ADMIN_EMAIL`, then sends the customer an order-ID and ₹30 confirmation without attachments. The API reports success only after both messages have been accepted by the existing mail transport. If either handoff fails, it reports an error and logs only a generated order ID, operation, and safe error code.

Administrator email acceptance is the durable order handoff; this application does not keep a separate database or queue. A failure while sending the customer confirmation can occur after the administrator email has been accepted, so the error response includes the order ID for follow-up.

## Input limits and preparation

Name, email, phone, topic, and description are required. Email format and field lengths are checked. Up to 10 optional PDF/DOCX files are accepted, with a 10 MB per-file transport limit and 4 MB combined report limit. The administrator receives the uploaded files and must research and prepare the report manually. The customer confirmation never contains uploaded files or a report.
