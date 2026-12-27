const mammoth = require('mammoth');
require('@napi-rs/canvas');
const { PDFParse } = require('pdf-parse');
const {
  AlignmentType,
  Document,
  HeadingLevel,
  PageBreak,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  WidthType,
} = require('docx');

const MAX_EXTRACTED_CHARACTERS = 200000;
const MAX_PDF_PAGES = 100;

function cleanText(value) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getText(node) {
  const text = [];
  const pending = [node];
  while (pending.length) {
    const current = pending.pop();
    if (current.nodeName === '#text') text.push(current.value);
    for (const child of current.childNodes || []) pending.push(child);
  }
  return cleanText(text.reverse().join(''));
}

function getDescendants(node, name) {
  const matches = [];
  const pending = [...(node.childNodes || [])];
  while (pending.length) {
    const current = pending.pop();
    if (current.nodeName === name) matches.push(current);
    pending.push(...(current.childNodes || []));
  }
  return matches.reverse();
}

function walkDocxBlocks(nodes, blocks) {
  for (const node of nodes) {
    if (!node.tagName) continue;

    if (node.tagName === 'table') {
      const rows = getDescendants(node, 'tr')
        .map((row) => (row.childNodes || [])
          .filter((cell) => ['td', 'th'].includes(cell.tagName))
          .map(getText))
        .filter((row) => row.length);
      if (rows.length) blocks.push({ type: 'table', rows, location: 'document table' });
      continue;
    }

    if (/^h[1-6]$/.test(node.tagName)) {
      const text = getText(node);
      if (text) blocks.push({ type: 'heading', text, location: 'document section' });
      continue;
    }
    if (node.tagName === 'p' || node.tagName === 'li') {
      const text = getText(node);
      if (text) blocks.push({ type: 'paragraph', text, location: 'document text' });
      continue;
    }

    walkDocxBlocks(node.childNodes || [], blocks);
  }
}

async function parseDocx(file) {
  let result;
  try {
    result = await mammoth.convertToHtml({ buffer: file.content });
  } catch {
    const error = new Error('DOCX could not be parsed.');
    error.code = 'INVALID_DOCUMENT';
    throw error;
  }
  const { parseFragment } = await import('parse5');
  const document = parseFragment(result.value);
  const blocks = [];
  walkDocxBlocks(document.childNodes, blocks);
  return { name: file.name, type: 'DOCX', blocks };
}

function looksLikeHeading(line) {
  return /^\d+(?:\.\d+)*[.)]?\s+[A-Z]/.test(line)
    || (line.length < 100 && /^[A-Z0-9][A-Z0-9\s:&()/-]{2,}$/.test(line));
}

function isNumericRow(row) {
  return row.some((cell) => /\d/.test(cell));
}

async function parsePdf(file) {
  const parser = new PDFParse({ data: file.content, verbosity: 0 });
  try {
    const info = await parser.getInfo();
    if (info.total > MAX_PDF_PAGES) {
      const error = new Error('PDF exceeds the supported page limit.');
      error.code = 'PDF_PAGE_LIMIT';
      throw error;
    }

    const textResult = await parser.getText();
    const tableResult = await parser.getTable();
    const tablesByPage = new Map((tableResult.pages || []).map((page) => [page.num, page.tables || []]));
    const blocks = [];

    for (const page of textResult.pages || []) {
      for (const line of String(page.text || '').split(/\r?\n/).map(cleanText).filter(Boolean)) {
        blocks.push({
          type: looksLikeHeading(line) ? 'heading' : 'paragraph',
          text: line,
          location: `page ${page.num}`,
        });
      }

      for (const rows of tablesByPage.get(page.num) || []) {
        const normalizedRows = rows.map((row) => row.map(cleanText)).filter((row) => row.some(Boolean));
        if (normalizedRows.length > 1 && normalizedRows.some(isNumericRow)) {
          blocks.push({ type: 'table', rows: normalizedRows, location: `page ${page.num}` });
        }
      }
    }

    return { name: file.name, type: 'PDF', blocks };
  } catch (cause) {
    if (cause?.code === 'PDF_PAGE_LIMIT') throw cause;
    const error = new Error('PDF could not be parsed.');
    error.code = 'INVALID_DOCUMENT';
    throw error;
  } finally {
    await parser.destroy();
  }
}

async function parseSources(files) {
  const sources = [];
  let extractedCharacters = 0;

  for (const file of files) {
    const isPdf = /\.pdf$/i.test(file.name);
    const signatureMatches = isPdf
      ? file.content.subarray(0, 5).toString('ascii') === '%PDF-'
      : file.content.subarray(0, 4).toString('ascii') === 'PK\u0003\u0004';
    if (!signatureMatches) {
      const error = new Error('An uploaded reference does not match its declared file type.');
      error.code = 'INVALID_DOCUMENT';
      throw error;
    }

    const source = isPdf ? await parsePdf(file) : await parseDocx(file);
    for (const block of source.blocks) {
      extractedCharacters += block.type === 'table'
        ? block.rows.flat().join(' ').length
        : block.text.length;
      if (extractedCharacters > MAX_EXTRACTED_CHARACTERS) {
        const error = new Error('Extracted reference text exceeds the supported limit.');
        error.code = 'EXTRACTED_TEXT_LIMIT';
        throw error;
      }
    }
    sources.push(source);
  }

  return sources;
}

function makeAudit(sources, description) {
  const blocks = sources.flatMap((source) => source.blocks);
  const evidenceText = [description, ...blocks.map((block) => block.type === 'table'
    ? block.rows.flat().join(' ')
    : block.text)].join('\n');
  const documentedAsMissing = (term) => new RegExp(
    `${term}.{0,80}\\b(?:not reported|not documented|not provided|not described|not addressed|unknown|unavailable)\\b`,
    'i',
  ).test(evidenceText);
  const flags = [
    '[VERIFY: external research and independent verification are not performed by this system.]',
  ];

  const metricPattern = /\b(accuracy|precision|recall|f1(?:-score)?|auc|roc|rmse|mae|latency|throughput|specificity)\b/i;
  const metricResultPattern = /\b(?:accuracy|precision|recall|f1(?:-score)?|auc|roc|rmse|mae|latency|throughput|specificity)\b.{0,50}\d|\b\d+(?:\.\d+)?%?\s*(?:accuracy|precision|recall|f1(?:-score)?|auc|roc|rmse|mae|latency|throughput|specificity)\b/i;
  if (!metricPattern.test(evidenceText) || !metricResultPattern.test(evidenceText)) {
    flags.push('[VERIFY: quantitative evaluation metrics or their reported values are missing from the supplied materials.]');
  }
  const hasReferenceSection = sources.some((source) => source.blocks.some((block) =>
    block.type === 'heading' && /\b(references|bibliography|works cited)\b/i.test(block.text)));
  if (!hasReferenceSection && !/\[\d{1,3}\]|\([A-Z][A-Za-z-]+,\s*(?:19|20)\d{2}\)/.test(evidenceText)) {
    flags.push('[VERIFY: no citation list or verifiable citation markers were extracted from the supplied files.]');
  }
  const classBalanceMentioned = /\b(class imbalance|imbalanced|class distribution|class balance)\b/i.test(evidenceText);
  const classIssueReported = /\b(class imbalance|imbalanced)\b/i.test(evidenceText);
  if (!classBalanceMentioned
      || documentedAsMissing('\\b(?:class imbalance|imbalanced|class distribution|class balance)\\b')) {
    flags.push('[VERIFY: class balance or class-imbalance analysis is not documented in the supplied files.]');
  } else if (classIssueReported) {
    flags.push('[VERIFY: class imbalance is reported in the supplied materials; review its impact and mitigation.]');
  }
  const splitMentioned = /\b(data leakage|leakage|train(?:ing)?[- ](?:test|validation)|test[- ]train|split strategy)\b/i.test(evidenceText);
  const leakageRiskReported = /\b(?:data leakage|leakage risk|potential leakage|leakage may|leakage can)\b/i.test(evidenceText)
    && !/\b(?:no|without|absence of)\s+(?:possible\s+)?(?:data\s+)?leakage\b/i.test(evidenceText);
  if (!splitMentioned
      || documentedAsMissing('\\b(?:data leakage|leakage|train(?:ing)?[- ](?:test|validation)|test[- ]train|split strategy)\\b')) {
    flags.push('[VERIFY: dataset split methodology and leakage controls are not documented in the supplied files.]');
  } else if (leakageRiskReported) {
    flags.push('[VERIFY: a split or data-leakage risk is reported in the supplied materials; review controls and impact.]');
  }
  if (sources.length && !sources.some((source) => source.blocks.length)) {
    flags.push('[VERIFY: no machine-readable text was extracted; inspect the original files manually.]');
  }

  const placeholders = evidenceText.match(/\b(?:figure|fig\.?)\s*(?:\d+|[x?])\s*(?:[:.-]\s*)?(?:insert|placeholder|to be added|pending|tbd)\b/gi) || [];
  for (const placeholder of [...new Set(placeholders)]) {
    flags.push(`[VERIFY: resolve figure placeholder "${cleanText(placeholder)}" in the supplied material.]`);
  }

  const unsupportedClaims = `${description}\n${evidenceText}`.match(/\b(?:state[- ]of[- ]the[- ]art|best[- ]in[- ]class|first[- ]ever|guarantee[sd]?|proves?)\b/gi) || [];
  if (unsupportedClaims.length) {
    flags.push('[VERIFY: absolute or priority claims require independent evidence before publication.]');
  }

  const descriptionSource = {
    name: 'customer description',
    blocks: [{ type: 'paragraph', text: String(description), location: 'order description' }],
  };
  const numericFacts = [];
  for (const source of [descriptionSource, ...sources]) {
    for (const block of source.blocks) {
      const text = block.type === 'table' ? block.rows.flat().join(' | ') : block.text;
      const values = text.match(/(?:₹|%|±)?\b\d+(?:,\d{3})*(?:\.\d+)?(?:\s?(?:%|ms|s|MB|GB|kHz|MHz|GHz|epochs?|samples?|records?|classes?|images?))?\b/g) || [];
      for (const value of values) {
        numericFacts.push({ value, source: source.name, location: block.location });
        if (numericFacts.length >= 250) break;
      }
      if (numericFacts.length >= 250) break;
    }
  }

  const references = [];
  for (const source of [descriptionSource, ...sources]) {
    let inReferences = false;
    for (const block of source.blocks) {
      if (block.type === 'heading') {
        inReferences = /\b(references|bibliography|works cited)\b/i.test(block.text);
        if (inReferences) continue;
      }
      if (inReferences && block.type !== 'table') {
        references.push({ text: block.text, source: source.name, location: block.location });
      }
      if (block.type !== 'heading'
          && /\[\d{1,3}\]|\([A-Z][A-Za-z-]+,\s*(?:19|20)\d{2}\)/.test(block.text)) {
        references.push({ text: block.text, source: source.name, location: block.location });
      }
    }
  }

  return { flags, numericFacts, references };
}

function bodyParagraph(text, options = {}) {
  return new Paragraph({
    text: cleanText(text),
    spacing: { after: 120 },
    ...options,
  });
}

function addSectionHeading(children, text, level = HeadingLevel.HEADING_1) {
  children.push(new Paragraph({ text, heading: level, keepNext: true }));
}

function addSourceBlocks(children, source, blocks = source.blocks) {
  for (const block of blocks) {
    if (block.type === 'heading') {
      addSectionHeading(children, block.text, HeadingLevel.HEADING_3);
    } else if (block.type === 'table') {
      const rows = block.rows.map((row) => new TableRow({
        children: row.map((cell) => new TableCell({
          children: [bodyParagraph(cell)],
        })),
      }));
      children.push(new Table({
        rows,
        width: { size: 100, type: WidthType.PERCENTAGE },
      }));
      children.push(bodyParagraph(`Source location: ${source.name}, ${block.location}.`));
    } else {
      children.push(bodyParagraph(block.text));
      children.push(bodyParagraph(`Source location: ${source.name}, ${block.location}.`));
    }
  }
}

function buildReportDocument(order, orderId, sources, audit, polishedDescription) {
  const children = [
    new Paragraph({
      text: 'TECHNICAL REPORT — SOURCE-GROUNDED DRAFT',
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
    }),
    bodyParagraph(`Order ID: ${orderId}`, { alignment: AlignmentType.CENTER }),
    bodyParagraph(`Topic: ${cleanText(order.topic)}`, { alignment: AlignmentType.CENTER }),
    bodyParagraph(`Flat price: ${cleanText(order.price)}`, { alignment: AlignmentType.CENTER }),
    bodyParagraph('Prepared automatically from customer-provided content. This document is not externally researched or publication-verified.', {
      alignment: AlignmentType.CENTER,
    }),
    new Paragraph({ children: [new PageBreak()] }),
  ];

  addSectionHeading(children, '1. Introduction and scope');
  children.push(bodyParagraph(`Customer-provided topic: ${cleanText(order.topic)}`));
  children.push(bodyParagraph('Customer project description (verbatim):'));
  for (const paragraph of String(order.description).split(/\r?\n/).map(cleanText).filter(Boolean)) {
    children.push(bodyParagraph(paragraph));
  }
  if (polishedDescription) {
    addSectionHeading(children, 'Optional local-model prose suggestion — requires verification', HeadingLevel.HEADING_2);
    children.push(bodyParagraph(polishedDescription));
    children.push(bodyParagraph('[VERIFY: this optional model-polished passage is an editorial suggestion and must be checked against the supplied evidence.]'));
  }
  children.push(bodyParagraph('Scope is limited to organizing the supplied description and references. No external sources or results were added.'));

  addSectionHeading(children, '2. Extracted methodology and key parameters');
  const methodologySources = sources.map((source) => {
    let inMethodologySection = false;
    const blocks = [];
    for (const block of source.blocks) {
      if (block.type === 'heading') {
        inMethodologySection = /method|data|experiment|parameter|model|evaluation|implementation/i.test(block.text);
        if (inMethodologySection) blocks.push(block);
      } else if (inMethodologySection) {
        blocks.push(block);
      }
    }
    return { ...source, blocks };
  }).filter((source) => source.blocks.length);
  if (methodologySources.length) {
    for (const source of methodologySources) {
      addSectionHeading(children, source.name, HeadingLevel.HEADING_2);
      addSourceBlocks(children, source);
    }
    children.push(bodyParagraph('The source excerpts below preserve surrounding context; extracted text is not an independent validation of the described methods.'));
  } else {
    children.push(bodyParagraph('[VERIFY: no clearly labeled methodology or parameter sections were found in the supplied files.]'));
  }

  addSectionHeading(children, '3. Structured findings and source excerpts');
  if (!sources.length) {
    children.push(bodyParagraph('[VERIFY: no reference files were supplied. Findings are limited to the customer description above.]'));
  }
  for (const source of sources) {
    addSectionHeading(children, `Source: ${source.name} (${source.type})`, HeadingLevel.HEADING_2);
    if (!source.blocks.length) {
      children.push(bodyParagraph(`[VERIFY: no machine-readable text was extracted from ${source.name}.]`));
    } else {
      addSourceBlocks(children, source);
    }
  }

  addSectionHeading(children, 'Extracted numeric values');
  if (!audit.numericFacts.length) {
    children.push(bodyParagraph('[VERIFY: no numeric values were extracted from supplied materials.]'));
  } else {
    for (const fact of audit.numericFacts) {
      children.push(bodyParagraph(`${fact.value} — ${fact.source}, ${fact.location}`));
    }
  }

  addSectionHeading(children, '4. Limitations and source provenance');
  children.push(bodyParagraph('Sources are limited to the customer description and the uploaded files listed below. Extraction may omit content that is image-only, malformed, or not represented as text. No web research, experiment reproduction, or independent factual verification was performed.'));
  if (!sources.length) children.push(bodyParagraph('No uploaded reference files.'));
  for (const source of sources) {
    children.push(bodyParagraph(`${source.name} (${source.type}); ${source.blocks.length} extracted structural block(s).`));
  }

  addSectionHeading(children, '5. References found in supplied inputs');
  if (!audit.references.length) {
    children.push(bodyParagraph('[VERIFY: no reference entries were reliably identified. No citations have been invented.]'));
  } else {
    audit.references.forEach((reference) => {
      children.push(bodyParagraph(`${reference.text} — ${reference.source}, ${reference.location}`));
    });
  }

  addSectionHeading(children, '6. Automated audit and gaps');
  children.push(bodyParagraph('This audit identifies omissions and review cues; it does not establish that a method or result is correct.'));
  audit.flags.forEach((flag) => children.push(bodyParagraph(flag)));

  return new Document({
    creator: 'contactforservices',
    title: `Report order ${orderId}`,
    subject: cleanText(order.topic),
    sections: [{ children }],
  });
}

async function generateReport(order, orderId) {
  const sources = await parseSources(order.files || []);
  const audit = makeAudit(sources, order.description);
  const polishedDescription = await polishWithOllama(order.description);
  if (polishedDescription) {
    audit.flags.push('[VERIFY: optional local-model prose suggestion requires human review against source evidence.]');
  }
  const document = buildReportDocument(order, orderId, sources, audit, polishedDescription);
  const buffer = await Packer.toBuffer(document);
  return {
    buffer,
    audit,
    auditSummary: audit.flags.join('\n'),
  };
}

async function polishWithOllama(description) {
  const configuredUrl = process.env.OLLAMA_URL;
  if (!configuredUrl) return null;

  try {
    const baseUrl = new URL(configuredUrl);
    if (!['http:', 'https:'].includes(baseUrl.protocol)) {
      const error = new Error('OLLAMA_URL must use HTTP or HTTPS.');
      error.code = 'OLLAMA_INVALID_URL';
      throw error;
    }
    const endpoint = /\/api\/generate\/?$/.test(baseUrl.pathname)
      ? baseUrl
      : new URL('/api/generate', baseUrl);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        model: process.env.OLLAMA_MODEL || 'llama3.2',
        stream: false,
        prompt: [
          'Polish the prose below for clarity and formal technical tone.',
          'Preserve its meaning exactly. Do not add facts, numbers, methods, citations, or results.',
          'Return only the polished text.',
          '',
          String(description).slice(0, 12000),
        ].join('\n'),
        options: { temperature: 0 },
      }),
    });
    if (!response.ok) {
      const error = new Error('Ollama rejected the optional polish request.');
      error.code = `OLLAMA_HTTP_${response.status}`;
      throw error;
    }
    const result = await response.json();
    const polished = cleanText(result.response);
    if (!polished || polished.length > 12000) {
      const error = new Error('Ollama returned an invalid optional polish result.');
      error.code = 'OLLAMA_INVALID_RESPONSE';
      throw error;
    }
    return polished;
  } catch (error) {
    const code = error?.code || error?.name;
    console.warn(JSON.stringify({
      event: 'ollama_polish_unavailable',
      code: typeof code === 'string' && /^[A-Z0-9_-]{1,40}$/i.test(code) ? code : 'UNSPECIFIED',
    }));
    return null;
  }
}

module.exports = {
  generateReport,
  parseSources,
};
