'use strict';

// Story integrations are deliberately reduced to references and selected context.
// Uploaded documents are parsed in memory and are never written to the hub.
const swaggerModel = require('../../../skills/swagger-import/scripts/swagger_model.js');

const MAX_ITEMS = 200;
const MAX_TEXT = 500;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function fail(message) { const error = new Error(message); error.status = 400; throw error; }
function text(value, max = MAX_TEXT) { return String(value || '').trim().slice(0, max); }
function parseUpload(content) {
  if (typeof content === 'object' && content !== null) return content;
  try { return JSON.parse(String(content || '')); } catch { fail('uploaded integration must be valid JSON'); }
}

function figmaNodes(node, out = []) {
  if (!node || out.length >= MAX_ITEMS) return out;
  if (['FRAME', 'COMPONENT', 'INSTANCE', 'SECTION', 'GROUP'].includes(node.type)) {
    out.push({ id: text(node.id, 120), name: text(node.name, 160), type: text(node.type, 40), depth: out.length });
  }
  for (const child of Array.isArray(node.children) ? node.children : []) figmaNodes(child, out);
  return out;
}

function figmaUrlPreview(url) {
  const source = text(url, 1000);
  let parsed;
  try { parsed = new URL(source); } catch { fail('Figma frame URL must be a valid URL'); }
  if (parsed.protocol !== 'https:' || (parsed.hostname.toLowerCase() !== 'figma.com' && !parsed.hostname.toLowerCase().endsWith('.figma.com'))) fail('Figma frame URL must use HTTPS and point to figma.com');
  const nodeId = parsed.searchParams.get('node-id');
  if (!nodeId) fail('Figma frame URL must include a node-id');
  return { kind: 'figma', name: `Figma frame ${nodeId}`, url: source, selections: [{ id: nodeId, name: `Frame ${nodeId}`, type: 'FRAME' }], unresolved: [] };
}

function figmaPreview(document) {
  const nodes = figmaNodes(document.document || document);
  return { kind: 'figma', name: text(document.name || document.fileName || 'Figma file'), url: text(document.url || document.fileUrl),
    fileKey: text(document.fileKey || document.key, 120), selections: nodes,
    unresolved: nodes.length >= MAX_ITEMS ? ['more than 200 design nodes; narrow the selection before attaching'] : [] };
}

function apiPreview(document) {
  let model;
  try { model = swaggerModel.parseSpec(document, 'uploaded integration'); }
  catch (error) { fail(error.message); }
  const operations = swaggerModel.listOperations(model).slice(0, MAX_ITEMS).map((operation) => ({
    id: text(operation.id, 160), method: text(operation.method, 12).toUpperCase(), path: text(operation.path, 240),
    summary: text(operation.summary), operationId: text(operation.operationId, 160), needs: (operation.needs || []).slice(0, 30).map((need) => ({
      name: text(need.param || need.field, 120), in: text(need.in, 30), required: !!need.required,
    })), write: !!operation.write, destructive: !!operation.destructive,
  }));
  return { kind: 'openapi', name: text(document.info && document.info.title || 'OpenAPI document'), selections: operations,
    unresolved: operations.length >= MAX_ITEMS ? ['more than 200 operations; narrow the selection before attaching'] : [] };
}

function safeUrl(rawUrl) {
  const source = text(rawUrl, 500);
  try {
    const parsed = new URL(source);
    if (parsed.username || parsed.password) { parsed.username = ''; parsed.password = ''; }
    for (const key of parsed.searchParams.keys()) parsed.searchParams.set(key, '[redacted]');
    if (parsed.hash) parsed.hash = '#[redacted]';
    return parsed.toString();
  } catch { return source.replace(/(https?:\/\/)([^/?#\s]+):([^@/?#\s]+)@/i, '$1$2@').replace(/([?&][^=&#]+)=([^&#]*)/g, '$1=[redacted]').replace(/#.*$/, '#[redacted]'); }
}

function postmanItems(items, out = [], variables = new Set()) {
  for (const entry of Array.isArray(items) ? items : []) {
    if (out.length >= MAX_ITEMS) break;
    if (entry.item) { postmanItems(entry.item, out, variables); continue; }
    const request = entry.request || {};
    const method = text(request.method || 'GET', 12).toUpperCase();
    if (!METHODS.has(method)) continue;
    const urlObject = request.url && typeof request.url === 'object' ? request.url : null;
    const rawUrl = typeof request.url === 'string' ? request.url : urlObject && (urlObject.raw || [urlObject.protocol, ...(urlObject.host || []), ...(urlObject.path || [])].filter(Boolean).join('/'));
    const requestVariables = [...new Set(`${rawUrl || ''} ${JSON.stringify(request.header || [])}`.match(/\{\{[^}]+\}\}/g) || [])].map((variable) => variable.slice(2, -2));
    for (const variable of requestVariables) variables.add(variable);
    const url = safeUrl(rawUrl);
    out.push({ id: `request-${out.length + 1}`, name: text(entry.name, 160), method, url, variables: requestVariables,
      description: text(request.description), headers: (request.header || []).map((header) => ({ key: text(header.key, 100), value: '[redacted]' })).slice(0, 30) });
  }
  return { requests: out, variables: [...variables].sort() };
}

function postmanPreview(document) {
  const extracted = postmanItems(document.item);
  const declared = new Set((Array.isArray(document.variable) ? document.variable : []).map((entry) => text(entry.key, 160)).filter(Boolean));
  const unresolved = extracted.variables.filter((name) => !declared.has(name));
  return { kind: 'postman', name: text(document.info && document.info.name || 'Postman collection'), selections: extracted.requests,
    unresolved: unresolved.map((name) => `variable {{${name}}} is unresolved`) };
}

function preview(kind, content) {
  if (kind === 'figma-url') return figmaUrlPreview(content);
  const document = parseUpload(content);
  if (kind === 'figma') return figmaPreview(document);
  if (kind === 'openapi' || kind === 'swagger') return apiPreview(document);
  if (kind === 'postman') return postmanPreview(document);
  fail('integration kind must be figma, openapi, or postman');
}

function save(kind, previewResult, selected) {
  if (!previewResult || previewResult.kind !== (kind === 'swagger' ? 'openapi' : kind === 'figma-url' ? 'figma' : kind)) fail('integration preview is missing or has the wrong kind');
  if (!Array.isArray(selected)) fail('selected integration items must be a list');
  const ids = new Set(selected.map(String));
  const available = new Set(previewResult.selections.map((entry) => String(entry.id)));
  if ([...ids].some((id) => !available.has(id))) fail('selected integration item is not in the preview');
  const selections = previewResult.selections.filter((entry) => ids.has(String(entry.id)));
  if (!selections.length) fail('select at least one integration item');
  const unresolved = previewResult.kind === 'postman'
    ? [...new Set(selections.flatMap((entry) => entry.variables || []))].filter((name) => (previewResult.unresolved || []).some((item) => item === `variable {{${name}}} is unresolved`)).map((name) => `variable {{${name}}} is unresolved`)
    : previewResult.unresolved || [];
  return { kind: previewResult.kind, name: previewResult.name, ...(previewResult.url ? { url: previewResult.url } : {}), ...(previewResult.fileKey ? { fileKey: previewResult.fileKey } : {}), selections,
    unresolved, attachedAt: new Date().toISOString() };
}

function contextForPrompt(integrations) {
  const context = [];
  const budget = 16000;
  for (const entry of integrations) {
    const reference = { kind: entry.kind, name: entry.name, url: entry.url, selections: [] };
    for (const selection of entry.selections) {
      reference.selections.push(selection);
      if (JSON.stringify([...context, reference]).length > budget) {
        reference.selections.pop();
        if (reference.selections.length) context.push(reference);
        return context;
      }
    }
    if (reference.selections.length) context.push(reference);
  }
  return context;
}

module.exports = { preview, save, contextForPrompt };
