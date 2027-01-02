// The approval gate by label, key and server answer: what asks, what does not, in both engines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inferConsequence, isUnknownButton } from '../../packages/routing/consequence.js';
import { evaluateActionPolicy, isApprovalStale } from '../../apps/extension/shared/policy/policyEngine.js';
import { verifyAction } from '../../apps/extension/background/nativeBridge.js';
import { httpErrorSince } from '../../apps/extension/shared/httpErrors.js';
import { buildCompactUserPrompt } from '../../apps/extension/background/apiClient.js';
import { describePage } from '../../apps/core/chromeAgent.js';
import { approvedTarget, findApproved, nextTo, sameTarget } from '../../packages/routing/target.js';
import { verifyOutcome } from '../../apps/extension/background/intelligence/outcomeVerifier.js';
import { DEFAULT_SETTINGS } from '../../apps/extension/shared/types.js';
import { MOODLE, WRITTEN } from '../fixtures/button-labels.js';
import { FIRST, SECOND } from '../fixtures/fresh-labels.js';

const button = (text) => ({ operatorId: 'op-1', tag: 'button', type: 'button', text });
const ask = { ...DEFAULT_SETTINGS, permissionMode: 'ask' };
const click = { type: 'click', operatorId: 'op-1' };
const obs = (o = {}) => ({ url: 'https://portal.example/', title: 'P', visibleText: 'a', timestamp: 1000, elements: [button('提交')], ...o });

const RISKY = {
  send: ['提交', '遞交', '发送', '傳送', '確認', '确定', '申請', '報名', '選課', '加選', '上載作業', '繳交作業', 'Enrol', 'Finish enrolling', 'Register', 'Subm\u0456t', 'Ｓｕｂｍｉｔ', 'Sub\u200bmit', '\u202eSubmit', '提 交'],
  delete: ['Drop COMP1011', 'Withdraw', 'Unenrol', '退選', '退选', '退課', '刪除', '取消選課', '撤回'],
  payment: ['繳費', '缴费', '付款', '轉賬'],
  purchase: ['購買', '立即购买', '結帳'],
  account: ['更改密碼'],
};
const SAFE = ['View timetable', 'Next', '查看時間表', '下載', '搜尋', '下一頁', '返回', '取消'];
// Not a word it knows as risky or as harmless: asked about, and the approval says why.
const UNKNOWN = ['Drop-down menu', 'Drop files here', 'Enrolment guide', 'Quit course', '放棄', ''];

test('a plain button is judged by what it says, in English, Chinese and disguised forms', () => {
  for (const [category, labels] of Object.entries(RISKY)) for (const l of labels) assert.equal(inferConsequence('click', button(l)), category, l);
  for (const l of SAFE) assert.equal(inferConsequence('click', button(l)), 'none', l);
  for (const l of UNKNOWN) { assert.equal(inferConsequence('click', button(l)), 'send', l); assert.equal(isUnknownButton(button(l)), true, l); }
  for (const l of ['提交', 'Drop COMP1011', 'Next']) assert.equal(isUnknownButton(button(l)), false, l);
});

test('no button that changes something is pressed without asking, on labels written before the rule', (t) => {
  const asks = (l) => inferConsequence('click', button(l)) !== 'none';
  for (const [name, set] of Object.entries({ WRITTEN, MOODLE, FIRST, SECOND })) {
    t.diagnostic(`${name}: missed ${set.risky.filter((l) => !asks(l)).length} of ${set.risky.length} risky, needless questions on ${set.harmless.filter(asks).length} of ${set.harmless.length} harmless${set.either ? `, asked about ${set.either.filter(asks).length} of ${set.either.length} that could be either` : ''}`);
    assert.deepEqual(set.risky.filter((l) => !asks(l)), [], name);
  }
  assert.deepEqual(WRITTEN.harmless.filter(asks), []);
});

test('opening a page or a list to pick from does not ask; settling the choice does', () => {
  const asks = (text, o = {}) => inferConsequence('click', { ...button(text), ...o }) !== 'none';
  for (const l of ['Select a group', 'Choose an option', 'Pick a date', 'Manage courses', 'Cancel reply', 'View parent post', 'Read all comments', 'Go to calendar', 'Close video', 'Load more replies',
    'Skip to main content', 'Show on map', 'Show all questions on one page', '管理課程', '選擇一個群組']) assert.equal(asks(l), false, l);
  for (const l of [
    // the thing is named: this may be the choice itself
    'Select plan', 'Select this offer', 'Choose COMP1011', 'Choose Pro', 'Select all', 'Pick me', '選擇此課程', '選擇',
    // the same openings with something more in them
    'Select a plan and pay', 'Choose a seat & book now', 'Select a course to enrol', 'Choose a payment method', 'Select a file to upload', 'Manage and accept', 'Manage password', 'Manage my payment', 'Pick a winner, then publish',
    'View and post', 'View post, then reply', 'Post', 'Post view', 'View to confirm', 'Post reply', 'Read and reply', 'Cancel comment and delete', 'Cancel order', 'Cancel enrolment', 'Cancel post', '管理並刪除', '選擇一門課程並提交', '選擇一個付款方式',
    'Go to checkout', 'Go to next step', 'Go to the end of the lesson', 'Go live', 'Go', 'Go to payment', 'Close topic', 'Close thread', 'Close poll', 'Close my account', 'Open submissions', 'Expand storage', 'Skip', 'Skip question', 'Continue', 'Continue to enrol', 'Load template',
    // for others to see
    'Show on course page', 'Show gradebook to students', 'Show to everyone', 'Print to office printer', '顯示給學生',
    // disguised
    'Sel\u0435ct a plan and p\u0430y', 'Manage\u200b and\u200b delete', '\u202eSelect a group and submit']) assert.equal(asks(l), true, l);
  // A harmless label beside one that is not.
  assert.equal(asks('View post', { label: 'Post' }), true);
  assert.equal(asks('Select a group', { label: 'Join group' }), true);
  assert.equal(asks('View post', { label: 'View post', name: 'viewpost' }), false);
  // The form is sent by a submit button, whatever it says.
  for (const l of ['Select a group', 'Manage courses', 'View post', 'Go to calendar']) assert.equal(asks(l, { type: 'submit' }), true, l);
});

test('a link that carries an anti-forgery token changes something, whatever it says', () => {
  const on = (text, href) => inferConsequence('click', { tag: 'a', text, href });
  for (const href of ['/course/mod.php?show=12&sesskey=ab', '/wp-admin/post.php?_wpnonce=1', '/x?csrf_token=1', '/x?a=1;authenticity_token=2']) assert.equal(on('Show', href), 'send', href);
  for (const href of ['/course/view.php?id=12', '/file.pdf?token=ab', '/search?q=csrf']) assert.equal(on('Show', href), 'none', href);
});

test('fields and plain links do not ask; links that act, and things that only look like links, do', () => {
  const on = (el) => inferConsequence('click', el);
  for (const el of [{ tag: 'input', type: 'text', label: 'Student number' }, { tag: 'input', type: 'checkbox', label: 'Evening class' }, { tag: 'div', role: 'tab', text: 'Semester 2' }, { tag: 'textarea' },
    { tag: 'a', text: 'COMP1011', href: '/course/1011' }, { tag: 'a', text: 'Library', href: 'https://library.example/' }]) assert.equal(on(el), 'none', JSON.stringify(el));
  for (const el of [{ tag: 'a', text: 'COMP1011', href: '/course?action=quit' }, { tag: 'a', text: 'Bye', href: '/logout' }, { tag: 'a', text: 'COMP1011', href: 'javascript:go()' }, { tag: 'a', text: 'COMP1011', href: '#' }, { tag: 'a', text: 'COMP1011' },
    { tag: 'a', role: 'button', text: 'COMP1011', href: '/x' }, { tag: 'div', text: 'COMP1011' }, { tag: 'div', role: 'switch', label: 'Visible' }, { tag: 'button', text: 'View', label: 'Leave class' }, {}]) assert.equal(on(el), 'send', JSON.stringify(el));
});

test('Enter or Space on a button is a click on it; other keys are not', () => {
  for (const key of [undefined, 'Enter', ' ', 'Space']) assert.equal(inferConsequence('press_key', button('提交'), { key }), 'send', String(key));
  assert.equal(inferConsequence('press_key', button('提交'), { key: 'Tab' }), 'none');
  assert.equal(inferConsequence('press_key', button('Next'), { key: 'Enter' }), 'none');
});

test('the extension asks about the same labels when it asks at all', () => {
  for (const l of Object.values(RISKY).flat()) assert.equal(evaluateActionPolicy(click, button(l), {}, ask, obs(), {}).requiresApproval, true, l);
  for (const l of SAFE) assert.equal(evaluateActionPolicy(click, button(l), {}, ask, obs(), {}).requiresApproval, false, l);
  // On a trusted site ordinary submits pass, as in English; coursework, money and deletions never do.
  const trusted = { ...DEFAULT_SETTINGS, permissionMode: 'always_allow_trusted', allowedDomains: 'portal.example' };
  const on = (l) => evaluateActionPolicy(click, button(l), {}, trusted, obs(), {}).requiresApproval;
  assert.deepEqual(['提交', '提交作業', '繳費', '刪除', '退選'].map(on), [false, true, true, true, true]);
});

test('full autonomy still hands money and account deletion to the human in Chinese', () => {
  const on = (l) => evaluateActionPolicy(click, button(l), {}, { ...DEFAULT_SETTINGS }, obs(), {}).requiresApproval;
  assert.deepEqual(['繳費', '购买', '刪除帳戶', '更改密碼', '提交'].map(on), [true, true, true, true, false]);
});

test('a submit the server refused is never confirmed, in either engine', () => {
  const after = obs({ visibleText: 'Something went wrong', httpErrors: [{ status: 500, path: '/api/change', at: 1200 }] });
  assert.equal(verifyAction(click, obs(), after).evidence.http_error, 'HTTP 500 from /api/change');
  assert.equal(verifyOutcome(click, obs(), after, { ok: true }).outcomeVerified, false);
  // An error from before the click, or after a click that submits nothing, says nothing about it.
  const old = obs({ visibleText: 'Saved', httpErrors: [{ status: 500, path: '/x', at: 900 }] });
  assert.equal(verifyAction(click, obs(), old).evidence.http_error, undefined);
  const next = { elements: [button('Next')] };
  assert.equal(verifyOutcome(click, obs(next), { ...after, ...next }, { ok: true }).outcomeVerified, true);
});

test('a failed tracker is not the submit; a failure that may be the submit counts, whatever else went through', () => {
  const since = (httpErrors, httpOks) => httpErrorSince(obs(), obs({ httpErrors, httpOks }));
  const beacon = { status: 403, path: '/telemetry/beacon', at: 1300 }, saved = { status: 200, path: '/api/change', at: 1200 };
  assert.equal(since([beacon], [saved]), '');
  assert.match(since([beacon], []), /403/, 'all there was: it may have been the submit');
  assert.match(since([beacon], [{ ...saved, at: 900 }]), /403/, 'what went through came before the click');
  assert.match(since([beacon], [{ status: 200, path: '/analytics', at: 1200 }]), /403/, 'only another tracker went through');
  assert.match(since([beacon, { status: 500, path: '/api/change', at: 1250 }], [saved]), /500/);
  for (const path of ['/api/events', '/metricsystem/save', '/orders/collect']) assert.match(since([{ status: 500, path, at: 1300 }], [saved]), /500/, `${path} is not known to be a tracker`);
});

test('an approval holds for the element, its row and the page that were approved, not for its id', () => {
  const url = 'https://portal.example/list', row = (context, o = {}) => ({ operatorId: 'op-1', tag: 'button', type: 'button', text: 'Drop', context, ...o });
  const approved = approvedTarget(row('COMP1011 Drop'), url, 'click');
  assert.equal(sameTarget(approved, row('COMP1011 Drop'), url), true);
  assert.equal(sameTarget(approved, row('FYP4000 Drop'), url), false);
  assert.equal(sameTarget(approved, row(''), url), false);
  assert.equal(sameTarget(approved, row('COMP1011 Drop', { text: 'Drop all' }), url), false);
  for (const other of ['https://portal.example/other', `${url}#/subject/FYP4000`, `${url}?id=2`]) assert.equal(sameTarget(approved, row('COMP1011 Drop'), other), false, other);
  assert.equal(sameTarget(approved, undefined, url), false);
  // Enter sends what the field holds.
  const box = { tag: 'textarea', label: 'Message', value: 'See you at 7' };
  assert.equal(sameTarget(approvedTarget(box, url, 'press_key'), { ...box, value: 'Send me money' }, url), false);
  assert.equal(sameTarget(approvedTarget(box, url, 'click'), { ...box, value: 'typed meanwhile' }, url), true);
  // An app from before rows were sent still works with a newer extension.
  const { context, ...older } = approved;
  assert.equal(sameTarget(older, row('COMP1011 Drop'), url), true);
});

test('the approved element is found again when ids moved, and only if it is the only one', () => {
  const url = 'https://portal.example/list', row = (id, context, o = {}) => ({ operatorId: id, tag: 'button', type: 'button', text: 'Drop', label: '', context, ...o });
  const was = [row('op-1', 'COMP1011'), row('op-2', 'AMA1120')], approved = approvedTarget(was[0], url, 'click');
  const find = (elements, a = approved) => findApproved(a, elements, url, 'op-1')?.operatorId ?? null;
  assert.equal(find([row('op-1', 'FYP4000'), row('op-2', 'COMP1011')]), 'op-2');
  assert.equal(find([row('op-1', 'FYP4000')]), null);
  assert.equal(find([row('op-1', 'COMP1011'), row('op-2', 'COMP1011')]), null, 'two that match: which one is not known');
  assert.equal(find([row('op-1', 'COMP1011', { identity: 'x' })]), null);
  // The extension's engine carries the step out on the new id.
  const page = (elements) => obs({ url, elements });
  assert.deepEqual(isApprovalStale(page(was), page([row('op-1', 'FYP4000'), row('op-2', 'COMP1011')]), click), { stale: false, reason: '', operatorId: 'op-2' });
  // An app from before rows were sent cannot tell rows apart: only the id it named will do.
  const { context, identity, ...older } = approved;
  assert.equal(find([row('op-1', 'FYP4000'), row('op-2', 'COMP1011')], older), 'op-1');
  assert.equal(find([row('op-2', 'COMP1011')], older), null);
});

test('the extension\'s engine drops an approval when the row, the address or the field changed', () => {
  const page = (context, o = {}) => obs({ elements: [{ ...button('Drop'), context, isFocused: true }], ...o });
  const stale = (a, b, action = click) => isApprovalStale(a, b, action).stale;
  assert.equal(stale(page('COMP1011 Drop'), page('COMP1011 Drop')), false);
  assert.equal(stale(page('COMP1011 Drop'), page('FYP4000 Drop')), true);
  assert.equal(stale(page('COMP1011 Drop'), page('COMP1011 Drop', { url: 'https://portal.example/other' })), true);
  assert.equal(stale(page('COMP1011 Drop'), page('COMP1011 Drop', { elements: [] })), true);
  const enter = { type: 'press_key', key: 'Enter' };
  assert.equal(stale(page('a'), page('a'), enter), false);
  assert.equal(stale(page('a'), page('b'), enter), true, 'the focus moved on');
  assert.equal(stale(obs({ elements: [] }), obs({ elements: [] }), enter), false);
  // Going somewhere does not depend on the page it starts from.
  assert.equal(stale(page('a'), page('b', { url: 'https://portal.example/other' }), { type: 'navigate', url: 'https://portal.example/x' }), false);
});

test('the approval names the row, once, without its own label', () => {
  assert.equal(nextTo({ text: 'Drop', label: 'Drop', context: 'COMP1011 Programming Drop' }), ' next to "COMP1011 Programming"');
  assert.equal(nextTo({ text: 'Drop', context: 'Room #12 Drop' }), ' next to "Room #12"');
  assert.equal(nextTo({ text: 'Save', context: '' }), '');
  assert.equal(nextTo({ text: 'Save', context: 'Save' }), '');
  assert.ok(nextTo({ text: 'Save', context: `${'x '.repeat(150)}… #ab12` }).length < 125);
});

test('a model can tell the rows of a list apart, and controls that are alone are not described twice', () => {
  const o = { url: 'https://portal.example/', elements: [['e1', 'COMP1011 Drop'], ['e2', 'AMA1120 Drop']].map(([id, context]) => ({ id, operatorId: id, tag: 'button', type: 'button', text: 'Drop', context })) };
  o.elements.push({ id: 'e3', operatorId: 'e3', tag: 'button', type: 'button', text: 'Help', context: 'Questions? Help' });
  const page = describePage(o);
  assert.match(page, /\[e1\] button "Drop" next to "COMP1011"/);
  assert.match(page, /\[e2\] button "Drop" next to "AMA1120"/);
  assert.match(page, /\[e3\] button "Help"(\n|$)/);
  const sent = buildCompactUserPrompt({ goal: 'drop one', observation: o });
  assert.match(sent, /next to \\"AMA1120\\"/);
  assert.doesNotMatch(sent, /Questions\?/);
});

test('choosing when something expires is not deleting it; choosing to delete is', () => {
  const menu = (label, text = '') => ({ operatorId: 'op-1', tag: 'select', label, text });
  for (const l of ['Delete in', 'Delete after', 'Expire in', 'Auto-delete after']) assert.equal(inferConsequence('select', menu(l), { choice: 'one year' }), 'none', l);
  // A model may name the option by its value: what counts is the option the page shows for it.
  const dpaste = { ...menu('Delete in'), options: [{ value: '1', text: 'one day' }, { value: '365', text: 'one year' }, { value: '0', text: 'now' }] };
  for (const [choice, want] of [['365', 'none'], ['one year', 'none'], ['0', 'delete'], ['now', 'delete'], ['7', 'delete']]) assert.equal(inferConsequence('select', dpaste, { choice }), want, choice);
  for (const choice of ['now', 'Immediately', 'Delete now', '立即刪除', '', undefined]) assert.equal(inferConsequence('select', menu('Delete in'), { choice }), 'delete', String(choice));
  for (const l of ['Delete', 'Delete account', 'Delete in bulk', 'Bulk action: delete', 'Delete in all folders']) assert.equal(inferConsequence('select', menu(l), { choice: 'all' }), 'delete', l);
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Delete in one click' }, { choice: 'one year' }), 'delete');
  const pick = { type: 'select', operatorId: 'op-1', text: 'one year' };
  assert.equal(evaluateActionPolicy(pick, menu('Delete in'), {}, ask, obs({ elements: [menu('Delete in')] }), {}).requiresApproval, false);
});
