// The life modules. Each one reads the same persistent layer (items, tasks, the world
// model, objectives, problems) through a Context and writes back only through the daemon, so a
// course found by one module is the course another one plans around.
import capabilities from './capabilities.js';
import career from './career.js';
import communication from './communication.js';
import decision from './decision.js';
import development from './development.js';
import discovery from './discovery.js';
import finance from './finance.js';
import maintenance from './maintenance.js';
import opportunity from './opportunity.js';
import retrieval from './retrieval.js';
import schedule from './schedule.js';
import travel from './travel.js';
import university from './university.js';
import workflow from './workflow.js';

export const MODULES = [university, career, communication, schedule, finance, travel, development, maintenance, retrieval, opportunity, decision, workflow, capabilities, discovery];

/** The modules switched on in config (all of them unless `intelligence.modules` names some). */
export function enabledModules(config = {}) {
  const off = new Set(config.disabled || []);
  const only = Array.isArray(config.modules) && config.modules.length ? new Set(config.modules) : null;
  return MODULES.filter((m) => !off.has(m.name) && (!only || only.has(m.name)));
}

export const byName = (name) => MODULES.find((m) => m.name === name) || null;
