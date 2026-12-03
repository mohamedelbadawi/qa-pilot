'use strict';

const { driversOfText } = require('../../../skills/test-execution/scripts/spec_drivers.js');

// Use the declared steps as the routing signal. Titles and quoted examples aren't actions.
const item = /^\s*(?:[-*+]\s+|\d+[.)]\s+|step\s*\d+\s*[:.)-]\s*)?/i;
function classify(block, header) {
  const body = block.text.replace(/<!--[\s\S]*?-->/g, '').replace(/```[\s\S]*?```/g, '');
  const lines = body.split('\n');
  const titleStep = lines.shift().replace(/^\d+\.\s+/, '');
  const steps = lines.map(s => s.replace(item, '').trim()).filter(Boolean);
  if (/^(?:api|db|ui-check)\s*:/i.test(titleStep)) steps.unshift(titleStep);
  const visual = steps.filter(s => /^ui-check\s*:/i.test(s));
  const drivers = driversOfText([...header, '## Scenarios', body].join('\n'));
  const seesImages = visual.length > 0 || drivers.includes('ui-check');
  if (seesImages) {
    const reference = visual.length > 0 && visual.every(s => /\bmode:\s*reference\b/i.test(s) && !/\bmode:\s*exact\b/i.test(s));
    return { phase: reference ? 'run' : 'uicheck', visual: true, drivers: [...new Set([...drivers, 'ui-check'])] };
  }
  // Only short, explicit catalog checks with a concrete expected result qualify.
  const simple = steps.length > 0 && steps.length <= 3 &&
    steps.every(s => /^(api|db):\s*\S.+(?:→|—\s*Expect:|\bexpect(?:ed)?\s*:).+$/i.test(s));
  return { phase: simple ? 'routine' : 'run', visual: false, drivers };
}

function routeSpec({ header, blocks, stateful }, settings, single) {
  const smart = settings.modelRouting === 'smart';
  const ranked = { routine: 0, run: 1, uicheck: 2 };
  const routes = blocks.map(block => {
    const route = classify(block, header);
    if (!smart) route.phase = route.visual ? 'uicheck' : 'run';
    return { ...route, block };
  });
  const groups = [];
  for (const route of routes) {
    const last = groups.at(-1);
    const profile = settings.models[route.phase];
    const previous = last && settings.models[last.phase];
    const sameProfile = previous && previous.model === profile.model && previous.effort === profile.effort;
    if (last && (stateful || (single && (!smart || sameProfile)))) {
      last.blocks.push(route.block);
      last.visual ||= route.visual;
      last.drivers = [...new Set([...last.drivers, ...route.drivers])];
      if (ranked[route.phase] > ranked[last.phase]) last.phase = route.phase;
    } else {
      groups.push({ blocks: [route.block], visual: route.visual, phase: route.phase, drivers: route.drivers });
    }
  }
  return groups;
}

module.exports = { routeSpec };
