# Automated report order setup

Reports have a flat price of ₹30. Submitting the report form runs a deterministic document pipeline in the existing backend request: PDF/DOCX extraction, source-grounded DOCX assembly, and an automated gap audit. It does not use a queue, Redis, a separate worker, web search, or a paid AI service.

The output is an automatically structured draft based only on the customer description and uploaded references. It does not perform external research, reproduce experiments, validate claims, or invent results. The administrator must review the attached report and audit before treating it as publication-ready.

## Deployment configuration

The report route reuses the site's existing email delivery configuration:

| Variable | Required | Purpose |
| --- | --- | --- |
| `ADMIN_EMAIL` | Yes | Administrator inbox for order details, original references, generated DOCX, and audit summary |
| `RESEND_API_KEY` | Yes | Existing Resend integration used to hand off the administrator email and customer confirmation |
| `RESEND_FROM` | Yes | Sender in `Name <orders@your-verified-domain.example>` format; the domain must be verified in Resend |
| `OLLAMA_URL` | No | Optional self-hosted Ollama endpoint; unset means no model request and fully deterministic generation |
| `OLLAMA_MODEL` | No | Optional Ollama model name; defaults to `llama3.2` when `OLLAMA_URL` is configured |

No SMTP/Gmail, OpenAI, Brave Search, Redis, or worker credentials are required. The existing Resend email provider is the only external service used by this flow. Do not put credentials in the repository or send them in chat.

Do not use Resend's `onboarding@resend.dev` test sender for customer confirmations: Resend restricts test-sender recipients, which can make real customer deliveries fail with HTTP 403. Verify a domain you control in Resend, configure its DNS records there, and set `RESEND_FROM` to an address on that verified domain in Vercel Production. Report orders fail closed before generating if this sender configuration is missing or malformed. Non-report mail keeps the previous test-sender fallback when `RESEND_FROM` is unset.

When configured, the optional Ollama endpoint receives only the description for a prose-polish suggestion. The original description remains in the report, and the suggestion is marked for human verification. Ollama failures fall back to the deterministic report and emit a safe diagnostic. On Vercel, the function must be able to reach the configured endpoint within the request time limit; this setting is optional and is not needed for report generation.

## Processing and delivery

1. The server validates required customer fields, consent, PDF/DOCX extensions and signatures, attachment count, and size.
2. PDF.js and Mammoth extract text, section headings, tables, numeric values, and reference text locally. Extracted passages include their source filename and page/section location where available. Image-only or unreadable content is flagged for review.
3. A deterministic DOCX builder assembles the order metadata, customer-provided scope, extracted source material, numeric values, references, provenance, limitations, and audit flags. The report is clearly labeled as a source-grounded draft.
4. The administrator email contains the full order details, original attachments, generated DOCX, and audit summary. The customer receives the order ID and ₹30 confirmation without a report or uploaded files.
5. The endpoint returns success only after report generation and both email handoffs succeed. Generation or delivery failure returns an error; safe logs contain only the order ID, operation, and error code.

The existing request limits are up to 10 PDF/DOCX files, 10 MB per upload, and 4 MB combined for report references. PDF extraction supports up to 100 pages per file and up to 200,000 extracted characters per order; inputs exceeding those processing limits are rejected rather than silently truncated. Processing is synchronous so it does not depend on a Vercel background worker. Very large/complex PDFs may exceed the hosting function's request time limit and should be reduced or reviewed manually.

## Audit scope and human review

The audit checks for evaluation metrics, citation markers/reference sections, class-balance discussion, dataset split/leakage discussion, figure placeholders, and absolute claims. Missing or unresolved items appear as `[VERIFY: ...]` in the DOCX. These deterministic checks are review cues, not proof that a claim is true or that the document is complete.

External research, source verification, class distributions or split information absent from the inputs, and unprovided experimental results remain the administrator's responsibility. No citation, statistic, benchmark, or experimental result is synthesized from outside the supplied material.
