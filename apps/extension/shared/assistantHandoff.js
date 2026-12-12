const states = { idle: 'Not started', running: 'In progress', done: 'Reported complete by Operator', stopped: 'Stopped' };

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
