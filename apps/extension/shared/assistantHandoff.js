const states = {
  idle: 'Not started',
  running: 'In progress',
  done: 'Completed and independently verified by Operator',
  unverified: 'Operator said it finished, but the result could not be confirmed. Please check it',
  needs_owner: 'Operator stopped before finishing and needs me',
  stopped: 'Stopped',
};

export function buildAssistantBrief({ goal, phase } = {}) {
  const task = typeof goal === 'string' ? goal.trim().slice(0, 2000) : '';
  const state = Object.hasOwn(states, phase) ? states[phase] : states.idle;
  return [
    'Help me with this task from Operator.',
    '',
    'Goal: ' + (task || '[Describe the task]'),
    'Operator status: ' + state,
    '',
    'Where I’m stuck or what I want next: ',
  ].join('\n');
}
