/**
 * 把页面算出来的指标导出成 data/summary.json，供线上首屏直接使用。
 * 用法：node scripts/dump_summary.js [页面地址] [输出路径]
 *
 * 这样做的好处：预聚合结果由页面自身的计算逻辑产出，不存在「Python 版」和「JS 版」两套口径。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL_ARG = process.argv[2] || 'http://127.0.0.1:8123/';
const OUT = process.argv[3] || path.join(__dirname, '..', 'data', 'summary.json');
const PORT = 9334;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-'));

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) { /* 等待启动 */ }
    await sleep(300);
  }
  if (!target) throw new Error('Chrome 未启动');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: URL_ARG });

  let ok = false;
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    const r = await send('Runtime.evaluate', {
      expression: `document.querySelectorAll('.kpi').length`,
      returnByValue: true
    });
    if ((r.result.value || 0) >= 6) { ok = true; break; }
  }
  if (!ok) throw new Error('页面未在预期时间内完成渲染');

  const expr = `JSON.stringify({
    metrics: window.__metrics,
    preview: window.__rows ? Array.from({length: Math.min(100, window.__rows.len)}, function(_, i){
      var d = window.__rows;
      return [d.uid[i], d.iid[i], d.cid[i], d.beh[i], d.ts[i]];
    }) : []
  })`;

  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  const text = res.result.value;
  if (!text) throw new Error('未取到指标数据');

  const parsed = JSON.parse(text);
  const out = {
    generated_at: new Date().toISOString(),
    source: '淘宝用户行为数据集（天池 649）抽样 5,000 名用户',
    metrics: parsed.metrics,
    preview: parsed.preview
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));

  const size = fs.statSync(OUT).size;
  console.log('已写出 ' + OUT);
  console.log('体积 ' + (size / 1024).toFixed(1) + ' KB，预览行数 ' + parsed.preview.length);
  console.log('指标：' + parsed.metrics.rows + ' 行 / ' + parsed.metrics.users + ' 用户 / ' +
    parsed.metrics.nDays + ' 天');

  ws.close();
  chrome.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error('失败：' + e.message);
  try { chrome.kill(); } catch (_) {}
  process.exit(1);
});
