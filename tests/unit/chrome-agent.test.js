// What the Chrome agent's harness decides on its own, whatever the model says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inferConsequence, describePage, chromeTools, CHROME_TOOLS } from '../../apps/core/chromeAgent.js';

test('sending, buying, paying and deleting are recognised from the page', () => {
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Submit answer', type: 'submit' }), 'send');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Turn in' }), 'send');
  assert.equal(inferConsequence('click', { tag: 'button', label: 'Send' }), 'send');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Place your order' }), 'purchase');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Pay now' }), 'payment');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Delete conversation' }), 'delete');
  assert.equal(inferConsequence('click', { tag: 'a', text: 'Change password' }), 'account');
  assert.equal(inferConsequence('click', { tag: 'button', type: 'submit', text: 'Go' }), 'send', 'any submit button');
  assert.equal(inferConsequence('click', { tag: 'a', text: 'Assignments', href: '/assignments' }), 'none');
  assert.equal(inferConsequence('click', { tag: 'a', text: 'Assignments', href: '#' }), 'send', 'a link to nowhere is a button');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Next page' }), 'none');
  // Enter in a composer sends; typing alone does not.
  assert.equal(inferConsequence('press_key', { tag: 'div', role: 'textbox', label: 'Type a message' }, { url: 'https://web.whatsapp.com/' }), 'send');
  assert.equal(inferConsequence('type', { tag: 'div', role: 'textbox', label: 'Type a message' }, { url: 'https://web.whatsapp.com/' }), 'none');
  assert.equal(inferConsequence('type', { tag: 'textarea', label: 'Reply' }, { pressEnter: true }), 'send');
  assert.equal(inferConsequence('type', { tag: 'input', type: 'search', label: 'Search courses' }, { pressEnter: true }), 'none');
});

test('pages are described with element ids, sign-in screens flagged, sensitive values hidden', () => {
  const text = describePage({ url: 'https://lms.example.edu/login', title: 'Log in', text: 'Please log in', login_required: true,
    elements: [{ id: 'op-1', tag: 'input', type: 'password', label: 'Password', sensitive: true }, { id: 'op-2', tag: 'button', text: 'Log in' }] });
  assert.match(text, /SIGNED OUT/);
  assert.match(text, /\[op-1\] input "Password" \(password, sensitive\)/);
  assert.match(text, /\[op-2\] button "Log in"/);
});

test('the Chrome agent has no shell, files or raw HTTP', () => {
  const names = chromeTools().map((t) => t.name);
  for (const n of ['run_command', 'write_file', 'read_file', 'http_request']) assert.ok(!names.includes(n), n);
  for (const t of CHROME_TOOLS) assert.equal(t.input_schema.additionalProperties, false, t.name);
  assert.ok(names.includes('task_complete') && names.includes('remember'));
});
