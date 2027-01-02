// Three practice pages for the visible demo. Everything a page shows comes from the server's own
// state, so a reload shows what was really saved. Made for this demo; not a copy of any real site.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const at = () => new Date().toLocaleTimeString('en-GB');
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
body{font:20px/1.5 system-ui,sans-serif;margin:0;color:#1c2430;background:#f5f7fa}main{max-width:780px;margin:0 auto;padding:22px 26px}
h1{font-size:30px;margin:6px 0 16px}.tag{background:#fff4d6;color:#6b4a00;padding:8px 26px;font-size:16px}
.card{background:#fff;border:1px solid #d9dee6;border-radius:12px;padding:18px 20px;margin:0 0 16px}
button{font:inherit;padding:9px 20px;border:1px solid #2b5c9e;background:#1d4a86;color:#fff;border-radius:8px;cursor:pointer}
.chip{display:inline-block;padding:5px 14px;border-radius:99px;font-weight:650}.no{background:#fde3e1;color:#9b1c12}.yes{background:#d8f3df;color:#0f6b2f}
input,textarea{font:inherit;width:100%;box-sizing:border-box;padding:9px 12px;border:1px solid #b9c2cf;border-radius:8px;margin:4px 0 12px}
.new{border:3px solid #1f9d4d}.meta{color:#5b6675;font-size:16px}
.grid{display:grid;grid-template-columns:repeat(3,130px);gap:10px}.grid button{height:130px;font-size:17px;background:#fff;color:#8693a5;border:2px solid #b9c2cf}
.grid .X,.grid .O{display:grid;place-items:center;height:126px;border:2px solid #b9c2cf;border-radius:8px;font-size:84px;font-weight:700;background:#fff}.X{color:#1d4a86}.O{color:#c2410c}.win{background:#d8f3df!important}
</style></head><body><div class="tag">Practice page made for this demo. Not a real university or public site.</div><main>${body}</main></body></html>`;

const CELLS = ['Top left', 'Top middle', 'Top right', 'Middle left', 'Centre', 'Middle right', 'Bottom left', 'Bottom middle', 'Bottom right'];
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

export async function startPracticeSite() {
  const log = [];
  let handedIn = null;
  const posts = [{ by: 'Practice classmate', title: 'Anyone have notes from lecture 3?', text: 'I missed the part about loops.', when: 'yesterday' }];
  const board = Array(9).fill('');
  const line = (who) => LINES.find((l) => l.every((i) => board[i] === who));
  const over = () => line('X') ? 'X wins' : line('O') ? 'O wins' : board.every(Boolean) ? 'Draw' : '';
  // A beginner: it stops a win half the time and otherwise takes the first free square.
  let turn = 0;
  const reply = () => {
    const danger = LINES.map((l) => l.filter((i) => board[i] === 'X').length === 2 ? l.find((i) => !board[i]) : undefined).find((i) => i !== undefined);
    board[turn++ % 2 === 0 && danger !== undefined ? danger : board.indexOf('')] = 'O';
  };
  const views = {
    '/portal': () => page('My assignments', `<h1>My assignments</h1><div class="card"><b>COMP1011 Assignment 1</b><p class="meta">essay-final.pdf, due Friday</p>
      <p>${handedIn ? `<span class="chip yes">已提交 Handed in</span></p><p>Receipt <b>${handedIn.receipt}</b>, saved at ${handedIn.at}</p>` : '<span class="chip no">未提交 Not handed in</span></p><button type="button" id="go">提交</button>'}</div>
      <script>const g=document.getElementById('go');if(g)g.onclick=async()=>{await fetch("/api/hand-in",{method:"POST",body:"{}"});location.reload()}</script>`),
    '/forum': () => page('COMP1011 class forum', `<h1>COMP1011 class forum</h1><div class="card"><form id="f"><label for="t">Title</label><input id="t" name="title" required><label for="m">Message</label><textarea id="m" name="message" rows="3" required></textarea><button type="submit">Post</button></form></div>
      ${posts.map((p) => `<div class="card${p.mine ? ' new' : ''}"><b>${esc(p.title)}</b><p>${esc(p.text)}</p><span class="meta">${esc(p.by)}, ${p.when}</span></div>`).join('')}
      <script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const b={title:t.value,text:m.value};if(!b.title||!b.text)return;await fetch('/api/post',{method:'POST',body:JSON.stringify(b)});location.reload()}</script>`),
    '/game': () => { const end = over(), w = line('X') || line('O') || []; return page('Tic-tac-toe', `<h1>Tic-tac-toe</h1><p role="status"><b>${end ? `Game over: ${end}` : 'You are X. Your turn.'}</b></p>
      <div class="grid">${board.map((v, i) => v ? `<div class="${v}${w.includes(i) ? ' win' : ''}" aria-label="${CELLS[i]}: ${v}">${v}</div>` : end ? '<div></div>' : `<button type="button" data-i="${i}">${CELLS[i]}</button>`).join('')}</div>
      <p class="meta">Computer plays O at beginner level. Get three X in a row to win.</p>
      <script>for(const x of document.querySelectorAll('[data-i]'))x.onclick=async()=>{await fetch('/api/move',{method:'POST',body:JSON.stringify({i:+x.dataset.i})});location.reload()}</script>`); },
  };
  const acts = {
    '/api/hand-in': () => { if (!handedIn) { handedIn = { receipt: `A1-${randomBytes(2).toString('hex').toUpperCase()}`, at: at() }; log.push(`assignment handed in, receipt ${handedIn.receipt}`); } },
    '/api/post': (b) => { posts.unshift({ by: 'You', title: String(b.title).slice(0, 200), text: String(b.text).slice(0, 1000), when: at(), mine: true }); log.push(`post saved: ${String(b.title).slice(0, 80)}`); },
    '/api/move': (b) => { if (over() || board[b.i] !== '') return; board[b.i] = 'X'; if (!over()) reply(); log.push(`move: ${CELLS[b.i]}${over() ? `, ${over()}` : ''}`); },
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && views[path]) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(views[path]()); }
    if (req.method === 'POST' && acts[path]) {
      let raw = ''; req.on('data', (d) => { raw += d; });
      req.on('end', () => { try { acts[path](JSON.parse(raw || '{}')); res.end('ok'); } catch { res.writeHead(400).end(); } });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { site: `http://127.0.0.1:${server.address().port}`, log, posts, board, over, handedIn: () => handedIn,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
