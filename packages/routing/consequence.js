// What counts as consequential in a browser, from the element and the page, whatever a model
// says: shared by the app's Chrome agent and the extension's engine (copied into the extension
// by scripts/sync-packages.js), so the same click needs the same authorization in both.

const RISK = [
  ['payment', /\b(pay( now)?|payment|send money|transfer|tip)\b/i],
  ['purchase', /\b(buy|purchase|place (your )?order|checkout|check out|subscribe|book now|reserve|rent)\b/i],
  ['delete', /\b(drop(?![- ]?(down|files?|box|here|zone)\b)|withdraw|un-?enrol(l)?|de-?register|delete|remove|discard|trash|unsubscribe|cancel (my )?(account|subscription|order)|leave group|block)\b/i],
  ['account', /\b(password|two[- ]factor|2fa|security (key|settings)|sign out (of )?all|deactivate)\b/i],
  ['send', /\b(enrol(l|ling)?|register|swap|send|submit|post|publish|reply|comment|share|apply|turn in|hand in|upload|confirm|sign( and submit)?|save and submit|tweet|message)\b/i],
];

// The same rules for Chinese labels (Traditional and Simplified). Chinese has no word boundaries, so
// a label that only mentions one of these (提交記錄, "submission history") asks too: one extra
// question, never a missed submit.
const RISK_ZH = [
  ['payment', /付款|支付|繳費|缴费|繳款|缴款|繳交(?!作業|功課|報告)|缴交(?!作业|报告)|轉賬|轉帳|转账|匯款|汇款|充值|增值|提款|提現|提现/],
  ['purchase', /購買|购买|下單|下单|結帳|結賬|结账|結算|结算|訂購|订购|預訂|预订|租用/],
  ['delete', /刪除|删除|移除|清空|退選|退选|退課|退课|退科|退修|撤銷|撤销|撤回|註銷|注销|取消(選|选|訂|订|預|预|報|报|註|注|登|申|課|课)/],
  ['account', /密碼|密码|雙重(驗證|認證)|双重(验证|认证)|停用/],
  ['send', /提交|遞交|递交|繳交|缴交|呈交|送出|發送|发送|傳送|传送|寄出|發佈|發布|发布|發表|发表|回覆|回复|評論|评论|留言|分享|訂閱|订阅|申請|申请|報名|报名|註冊|注册|登記|登记|選課|选课|選科|选科|加選|加选|加入課程|加入课程|上載|上载|上傳|上传|確認|确认|確定|确定|簽署|签署|交(作業|作业|功課)/],
];

// Cyrillic and Greek letters that look like Latin ones ("Subm\u0456t").
const LOOKALIKE = Object.fromEntries([...'аеорсухіјѕһԁԛԝοανΑΒΕΗΙΚΜΝΟΡΤΥΧΖАВЕКМНОРСТУХІЈЅ'].map((c, i) => [c, 'aeopcyxijshdqwoavABEHIKMNOPTYXZABEKMHOPCTYXIJS'[i]]));

/** A label as a person reads it: full-width forms folded, invisible characters gone, look-alikes as Latin. */
export const readable = (s) => [...String(s ?? '').normalize('NFKC').replace(/[\p{Cf}\u034f\u115f\u1160\u3164]/gu, '')].map((c) => LOOKALIKE[c] ?? c).join('').replace(/\s+/g, ' ').trim();

/** The category of a Chinese label, or 'none'. */
export const chineseConsequence = (label) => { const s = readable(label).replace(/ /g, ''); return RISK_ZH.find(([, re]) => re.test(s))?.[0] || 'none'; };

const labelCategory = (label) => RISK.find(([, re]) => re.test(label))?.[0] || chineseConsequence(label);

// The only labels that run without asking. The whole label has to read as looking, moving around or
// backing out; anything else, and anything joined on ("View and accept"), is asked about.
// Not "thread", "poll" or "topic": closing one of those ends it for everybody.
const THING = '(the )?(menu|navigation|sidebar|side panel|panel|drawer|dialog|window|pop-?up|tooltip|dropdown|help|keyboard (help|shortcuts)|calendar|filters?|search|toolbar|table of contents|video|image|photo|gallery|player|preview|composer|map|minimap)';
const HARMLESS = new RegExp(`^(${[
  'next|previous|prev|back|go back|back to .+|cancel|close|dismiss|menu|home|help|faq|more|details|calendar|today|refresh|reload|zoom (in|out)|load (more|older|newer|previous)( .+)?',
  // A step of a wizard may save the one before it, so "Go to next step" asks.
  'go to (?!.*\\b(next|final|last|end|finish|step|live|sleep)\\b).+', 'skip (forward|back|backward|to (main )?(content|navigation|search))', 'continue (reading|watching|browsing|editing)',
  '(next|previous|prev) (page|week|month|day|year|section|slide|result|results|item)',
  `(open|close) ${THING}`, `(expand|collapse)( all| ${THING}| section)?`,
  '(view|see|show|search|browse|find|filter|sort|download|print|preview|read|learn)( .+)?',
  // Opens the page where something is managed, or the list to pick from: "a group" is none in
  // particular yet. "Select plan" and "Choose COMP1011" may settle it, so those ask.
  'manage .+', '(select|choose|pick) an? .+', 'cancel (the |this |my )?(reply|comment|edit|editing|search)',
].join('|')})$`, 'i');
const HARMLESS_ZH = /^((查看|檢視|检视|查閱|查阅|瀏覽|浏览|顯示|显示|搜尋|搜索|篩選|筛选|排序|下載|下载|列印|打印|預覽|预览).{0,10}|(下|上)一?(頁|页|週|周|月|天)|返回|關閉|关闭|取消|更多|展開|展开|收起|主頁|主页|首頁|首页|說明|说明|幫助|帮助|管理.{1,10}|(選擇|选择)一(個|个|項|项|位|種|种|門|门).{1,8})$/;
const JOINED = /[:;,&+|/]|\b(and|then|or|interest|support|public|publicly|everyone|install)\b/i;
const JOINED_ZH = /[並并和及後后再、，：；]|同意|接受|安裝|安装/;

// "Show on course page", "Show grades to students": that is for others to see, not for the owner.
const TO_OTHERS = /^(show|print|download) (.+ )?(to|on) (?!(the |a )?map$|one page$|me$|(the |my )?(screen|page)$)/i;
const TO_OTHERS_ZH = /^(顯示|显示)(給|给|於|于|在)/;

const harmlessLabel = (s) => {
  const t = s.replace(/[^\p{L}\p{N}\s:;,&+|/、，：；-]/gu, ' ').replace(/\s+/g, ' ').trim();
  const zh = t.replace(/ /g, '');
  return (HARMLESS.test(t) && !JOINED.test(t) && !TO_OTHERS.test(t) && t.split(' ').length <= 7) || (HARMLESS_ZH.test(zh) && !JOINED_ZH.test(zh) && !TO_OTHERS_ZH.test(zh));
};

// "View parent post", "Cancel reply": here the word names a thing that is there, and nothing is posted.
const NOT_POSTING = /^((view|see|read|find|search|preview|print|download) ((the|this|my|your|all|full|parent|original|previous|next|last|first|latest|new|unread) )*(posts?|repl(y|ies)|comments?|messages?)|cancel (the |this |my )?(reply|comment))$/i;
const categoryOf = (parts) => labelCategory(parts.map(readable).filter((s) => s && !NOT_POSTING.test(s)).join(' '));

// Where the click only puts the cursor somewhere, or sets a choice that a later button sends.
const FIELD_ROLE = /^(textbox|searchbox|combobox|listbox|option|tab|checkbox|radio|slider|spinbutton)$/;
const isField = (el) => ['textarea', 'select', 'option', 'label', 'summary'].includes(el.tag) || FIELD_ROLE.test(el.role || '') || (el.tag === 'input' && !/^(submit|image|button|reset)$/i.test(el.type || ''));

// A link to a page is for reading, unless its address names an action ("?action=quit", "/logout").
const ACTION_URL = /[/=_-](add|accept|approve|book|cancel|confirm|deactivate|delete|disable|drop|enable|enrol|enroll|join|leave|log-?out|sign-?out|pay|quit|register|remove|reset|save|submit|subscribe|unenrol|unenroll|unsubscribe|update|vote|withdraw)(?=$|[/?&#.])/i;
const isPlainLink = (el) => el.tag === 'a' && !/^(button|switch|menuitem)$/.test(el.role || '') && /^(https?:|[/.?]|[^:#]+$)/i.test(el.href || '') && !ACTION_URL.test(el.href);

// A site puts its anti-forgery token in a link when following it changes something (Moodle's
// "mod.php?show=12&sesskey=…" makes an activity visible to students), whatever the link says.
const CHANGES_BY_LINK = /[?&;](sesskey|_?csrf[\w-]*|authenticity_token|_wpnonce)=/i;

/** A control whose label does not say that pressing it is harmless: the owner is asked. */
export function isUnclear(el = {}) {
  if (el.tag === 'a' && CHANGES_BY_LINK.test(el.href || '')) return true;
  if (isField(el) || isPlainLink(el)) return false;
  const parts = [el.text, el.label, el.tag === 'input' ? el.value : ''].map(readable).filter((s) => /[\p{L}\p{N}]/u.test(s));
  return !parts.length || !parts.every(harmlessLabel);
}

/** Asked about only because the label is not one Operator knows: the approval says so. */
export const isUnknownButton = (el = {}) => isUnclear(el) && categoryOf([el.text, el.label, el.name]) === 'none'
  && !(/^(button|input)$/.test(el.tag) && /^(submit|image)$/i.test(el.type || ''));

/** Pressing Enter or Space on one of these is a click on it. */
const PRESSABLE = /^(button|link|menuitem|option|tab|switch|checkbox|radio)$/;
const isPressable = (el) => ['button', 'a', 'summary'].includes(el.tag) || PRESSABLE.test(el.role || '') || (el.tag === 'input' && /^(submit|image|button|reset|checkbox|radio)$/i.test(el.type || ''));
const ACTIVATES = /^(enter|return|numpadenter|space|spacebar| )$/i;

export const RANK = { none: 0, send: 1, delete: 2, account: 2, purchase: 3, payment: 3 };

// "Delete in: one year" chooses when something expires; the form's own button, which asks, is what
// does it. Only a menu with exactly such a label, and only a length of time as the choice.
const EXPIRY = /^(auto[- ]?)?(delete|remove|expire)s? (in|after):?$/i;
const A_WHILE = /^(in |after )?(an?|one|two|three|four|five|six|seven|eight|nine|ten|\d+) ?(hour|day|week|month|year)s?$/i;
/** What the page shows for a choice named by its value or its text, matched as content/actionExecutor.js picks it. */
function shown(options, choice) {
  if (!Array.isArray(options)) return choice;
  const want = String(choice ?? '').trim().toLowerCase(), is = (x) => String(x || '').trim().toLowerCase();
  return want ? (options.find((o) => is(o.value) === want) || options.find((o) => is(o.text) === want) || options.find((o) => is(o.text).includes(want)))?.text : '';
}
const setsExpiry = (el, choice) => el.tag === 'select' && EXPIRY.test(readable(el.label)) && A_WHILE.test(readable(shown(el.options, choice)));

/**
 * @param {string} type click | select | type | press_key | …
 * @param {{text?:string,label?:string,name?:string,value?:string,tag?:string,type?:string,role?:string}} [el]
 * @param {{url?:string, pressEnter?:boolean, game?:boolean, key?:string, choice?:string}} [o] `choice`: the option a menu is set to. `key`: the key pressed
 *   (Enter when not given). `game`: the engine recognised the
 *   field as a game's answer box, or the button as one of its moves (a Krillion round): that sends
 *   nothing to anyone. A risky word or a form's submit button is asked about all the same.
 */
export function inferConsequence(type, el = {}, { url = '', pressEnter = false, game = false, key = 'Enter', choice = '' } = {}) {
  if (type === 'select' && setsExpiry(el, choice)) return 'none';
  const parts = [el.text, el.label, el.name, el.value && el.tag === 'input' && /submit|button/.test(el.type || '') ? el.value : ''];
  const label = readable(parts.filter(Boolean).join(' '));
  if (type === 'press_key' && isPressable(el)) {
    if (!ACTIVATES.test(key || 'Enter')) return 'none';
    type = 'click';
  }
  if (type === 'click' || type === 'right_click' || type === 'select') {
    const cat = categoryOf(parts);
    if (cat !== 'none') return cat;
    if (el.tag === 'button' && String(el.type).toLowerCase() === 'submit') return 'send';
    if (el.tag === 'input' && /^(submit|image)$/i.test(el.type || '')) return 'send';
    return type === 'click' && !game && isUnclear(el) ? 'send' : 'none';
  }
  if ((type === 'press_key' || type === 'type') && (pressEnter || type === 'press_key')) {
    if (game && type === 'type') return 'none';
    // Enter in a composer or a form field submits it (WhatsApp, chats, search boxes in forms).
    const composer = el.tag === 'textarea' || el.role === 'textbox' || /message|reply|comment|compose/i.test(label) || /web\.whatsapp\.com/.test(url);
    if (composer) return 'send';
    if (el.tag === 'input' && !/search/i.test(`${el.type} ${label}`)) return 'send';
  }
  return 'none';
}

/** The more consequential of two categories. */
export const stricter = (a, b) => ((RANK[a] ?? 0) >= (RANK[b] ?? 0) ? a : b);
