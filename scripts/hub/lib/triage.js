'use strict';
// A recommendation from observable evidence, never a claim about root cause.
function recommend(defect, developers = {}) {
  const text = `${defect.title || ''} ${defect.actual || ''}`;
  const server = /\b(?:HTTP\s*5\d\d|status\s*5\d\d|server error|database error|API (?:returned|failed)|request (?:failed|timed out)|response (?:failed|timed out))\b/i.test(text);
  const visual = /\b(?:layout|alignment|colour|color|font|label|copy|text|modal|responsive|RTL|overlap|not visible|displayed incorrectly)\b/i.test(text);
  const layer = server ? 'backend' : visual ? 'frontend' : 'unknown';
  return {
    layer,
    confidence: server ? 'high' : visual ? 'medium' : 'low',
    reason: server ? 'The finding reports a server or API failure.' : visual ? 'The finding describes a visual or interface behavior.' : 'The evidence does not isolate a layer.',
    assignee: layer === 'unknown' ? '' : String(developers[layer] || '').trim(),
  };
}
module.exports = { recommend };
