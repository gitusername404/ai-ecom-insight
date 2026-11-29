/**
 * 用 Chrome DevTools Protocol 打开页面，等指标渲染完成后再截图。
 * 用法：node scripts/shot.js <url> <输出png> [等待选择器]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL_ARG = process.argv[2] || 'http://127.0.0.1:8123/';
const OUT = process.argv[3] || path.join(os.tmpdir(), 'shot.png');
const WAIT_SELECTOR = process.argv[4] || '.kpi';
const MIN_COUNT = 6;
const PORT = 9333;

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-'));

const chrome = spawn(CHROME, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--window-size=1440,2400',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const r = await fetch(url);
  return r.json();
}

async function main() {
  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  if (!target) throw new Error('Chrome 未启动');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  const logs = [];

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
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      logs.push('[异常] ' + (d.exception && d.exception.description || d.text));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      logs.push('[控制台] ' + msg.params.args.map((a) => a.value || a.description).join(' '));
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 2400, deviceScaleFactor: 1, mobile: false
  });

  const t0 = Date.now();
  await send('Page.navigate', { url: URL_ARG });

  let count = 0;
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    const r = await send('Runtime.evaluate', {
      expression: `document.querySelectorAll('${WAIT_SELECTOR}').length`,
      returnByValue: true
    });
    count = r.result.value || 0;
    if (count >= MIN_COUNT) break;
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  let canvases = 0;
  for (let i = 0; i < 60; i++) {
    const r = await send('Runtime.evaluate', {
      expression: `document.querySelectorAll('.chart canvas').length`,
      returnByValue: true
    });
    canvases = r.result.value || 0;
    if (canvases >= 6) break;
    await sleep(500);
  }
  const elapsedCharts = ((Date.now() - t0) / 1000).toFixed(1);

  const info = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      title: (document.getElementById('heroTitle')||{}).textContent,
      kpi: [...document.querySelectorAll('.kpi-value')].map(n=>n.textContent),
      insights: [...document.querySelectorAll('.insight-title')].map(n=>n.textContent),
      charts: [...document.querySelectorAll('.chart')].map(n=>n.querySelector('canvas')?1:0)
    })`,
    returnByValue: true
  });

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true
  });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));

  console.log('文字指标 ' + elapsed + 's，图表完成 ' + elapsedCharts + 's（' + canvases + '/6）');
  console.log(info.result.value);
  if (logs.length) console.log('页面错误：\n' + logs.join('\n'));
  console.log('截图：' + OUT);

  ws.close();
  chrome.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error('失败：' + e.message);
  try { chrome.kill(); } catch (_) {}
  process.exit(1);
});
