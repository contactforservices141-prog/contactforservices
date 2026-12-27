# Report pipeline deployment

The Reports order costs ₹30 flat. After an order is accepted into Redis, the customer receives an order-confirmation email immediately. A separate worker extracts the supplied project brief and optional PDF/DOCX files, searches Brave's indexed web results, drafts and audits a DOCX with OpenAI, and emails that DOCX plus its audit findings to `ADMIN_EMAIL`. The report is never sent to the customer.

## Required configuration

Set these variables for both the Vercel API deployment and the worker service:

| Variable | Purpose |
| --- | --- |
| `REDIS_URL` | TLS-enabled Redis connection string used by BullMQ |
| `BRAVE_SEARCH_API_KEY` | Brave Search API key for indexed web search |
| `OPENAI_API_KEY` | OpenAI API key for outline, drafting, and audit passes |
| `SMTP_USER` | Gmail account used to send order and report emails |
| `SMTP_PASS` | Gmail app password for `SMTP_USER` |
| `ADMIN_EMAIL` | Only recipient of completed report documents |
| `OPENAI_REPORT_MODEL` | Optional model override; defaults to `gpt-4o-mini` |

Do not put credentials in the repository. Configure them as deployment secrets. `ADMIN_EMAIL`, search, drafting, Redis, and SMTP configuration are checked before a report order can be accepted.

## Deploy the worker

The Vercel deployment serves the website and accepts report orders; it does not run a persistent queue consumer. Deploy `backend/worker.js` as a separate always-on Node service using the same repository and environment variables. Its start command is `npm run worker` with `backend` as the working directory. Start one worker initially; it processes one report at a time. The queue retries provider or email errors three times with exponential backoff. After retries are exhausted, the failed job payload is removed; monitor worker logs by order ID for failures.

After successfully emailing the administrator, the worker clears source documents from the queue job before it is removed. Redis must be private, TLS-enabled, and configured with access controls. The report API rejects orders if the required queue or provider settings are absent.

## Input handling and privacy

The report form accepts PDF and DOCX reference files, up to 10 files and 4 MB combined. This keeps multipart uploads below the current Vercel function request-size ceiling. PDF extraction is capped at 40 pages; scanned/image-only PDFs and incomplete extraction are flagged for administrator review. DOCX headings and text blocks are retained. The project description and extracted document text are sent to OpenAI for report preparation. Topic and sanitized project keywords are sent to Brave Search; the customer's name, email, and phone number are excluded from search queries. The form requires explicit consent before submitting this data to those providers.

Brave is queried three times per order and returns up to 15 indexed search results with snippets; it cannot search every page on the internet, and the worker does not fetch full webpages. Reports cite supplied source IDs and returned web URLs. The automated audit checks source IDs, claims, numeric citations, unresolved `[VERIFY: ...]` fields, extraction warnings, and model-identified caveats. Any finding marks the administrator email as needing review. This is a review gate, not a guarantee of zero errors.

## Failure behavior

An order is confirmed only after Redis accepts it. The customer confirmation is attempted immediately after queueing and contains no report attachment. If that email fails, the API still reports the successfully queued order and explicitly reports that the confirmation message was not delivered. The worker retries processing and admin-mail delivery; failures are logged with the order ID and retained as failed queue jobs. The worker sends no report to the customer.
