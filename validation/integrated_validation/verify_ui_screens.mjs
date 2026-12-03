import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE_URL = 'http://127.0.0.1:3001';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCREENSHOT_DIR = path.resolve(import.meta.dirname, 'screenshots');

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (err) => reject(err.error || new Error('WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params || {});
      }
    });
  }
  async connect() { await this.openPromise; }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result ? res.result.value : undefined;
  }
  close() { this.ws.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 8000, stepMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-val18-ui-'));
  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let cdp;
  try {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const portText = await waitFor(() => {
      if (!fs.existsSync(portFile)) return null;
      const raw = fs.readFileSync(portFile, 'utf8').trim();
      return raw.includes('\n') ? raw : null;
    }, 10000);
    const port = Number.parseInt(portText.split(/\r?\n/)[0], 10);

    const targets = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ? list : null;
    }, 5000);

    cdp = new CdpClient(targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl).webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    const consoleErrors = [];
    const pageExceptions = [];
    const httpFailures = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    });
    cdp.on('Runtime.exceptionThrown', (p) => pageExceptions.push(p.exceptionDetails?.text || 'exception'));
    cdp.on('Network.responseReceived', (p) => {
      if (p.response.status >= 400) httpFailures.push({ url: p.response.url, status: p.response.status });
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${BASE_URL}/` });
    await waitFor(() => cdp.eval(`document.documentElement.classList.contains('console-ready')`));

    // 1. Orders live search (200 OK, canonical rows)
    await cdp.eval(`document.querySelector('#navigation a[href="#orders"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('[data-view="orders"]').hidden`));
    await cdp.eval(`document.querySelector('#search-orders').click()`);
    await waitFor(() => cdp.eval(`document.querySelectorAll('#order-rows tr').length === 25`));
    const ordersSummary = await cdp.eval(`({
      rowCount: document.querySelectorAll('#order-rows tr').length,
      firstId: document.querySelector('#order-rows tr td')?.textContent,
      statusTitle: document.querySelector('#order-status strong')?.textContent,
    })`);
    assert.equal(ordersSummary.rowCount, 25);
    fs.writeFileSync(
      path.join(SCREENSHOT_DIR, 'orders_live_search.png'),
      Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    );

    // 2. Reports live generation (Summary)
    await cdp.eval(`document.querySelector('#navigation a[href="#reports"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('[data-view="reports"]').hidden`));
    await cdp.eval(`document.querySelector('#report-form button[type="submit"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('#report-text').hidden && document.querySelector('#report-text').textContent.includes('Total logical orders: 20000')`));
    const reportStatus = await cdp.eval(`({
      title: document.querySelector('#report-status strong')?.textContent,
      hasTotal20k: document.querySelector('#report-text')?.textContent?.includes('Total logical orders: 20000'),
    })`);
    assert.equal(reportStatus.hasTotal20k, true);
    fs.writeFileSync(
      path.join(SCREENSHOT_DIR, 'reports_live_summary.png'),
      Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    );

    // 3. Node Status live health
    await cdp.eval(`document.querySelector('#navigation a[href="#node-status"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('#health-observation').hidden`));

    // 4. Concurrency screen
    await cdp.eval(`document.querySelector('#navigation a[href="#concurrency"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('[data-view="concurrency"]').hidden`));
    const concurrencyHeading = await cdp.eval(`document.querySelector('#concurrency-heading')?.textContent`);
    assert.equal(concurrencyHeading, 'Concurrency');

    // 5. Replication screen (GET /api/replication/events)
    await cdp.eval(`document.querySelector('#navigation a[href="#replication"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('[data-view="replication"]').hidden`));
    await sleep(300);
    const replicationDom = await cdp.eval(`({
      statusTitle: document.querySelector('#replication-status strong')?.textContent,
      rowCount: document.querySelectorAll('#replication-rows tr').length,
    })`);
    fs.writeFileSync(
      path.join(SCREENSHOT_DIR, 'replication_live.png'),
      Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    );

    // 6. Recovery screen (verify whether placeholder remains per Issue #16)
    await cdp.eval(`document.querySelector('#navigation a[href="#recovery"]').click()`);
    await waitFor(() => cdp.eval(`!document.querySelector('[data-view="recovery"]').hidden`));
    const recoveryDom = await cdp.eval(`({
      text: document.querySelector('[data-view="recovery"] .state strong')?.textContent,
    })`);
    fs.writeFileSync(
      path.join(SCREENSHOT_DIR, 'recovery_placeholder.png'),
      Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    );

    assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    assert.equal(pageExceptions.length, 0, `Page exceptions: ${JSON.stringify(pageExceptions)}`);
    assert.equal(httpFailures.length, 0, `Unexpected HTTP >= 400: ${JSON.stringify(httpFailures)}`);

    const summary = {
      status: 'PASS',
      testedAt: new Date().toISOString(),
      ordersSummary,
      reportStatus,
      concurrencyHeading,
      replicationDom,
      recoveryDom,
      consoleErrors: consoleErrors.length,
      pageExceptions: pageExceptions.length,
      httpFailures: httpFailures.length,
    };
    fs.writeFileSync(path.resolve(import.meta.dirname, 'ui_screens_smoke.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGTERM');
    await sleep(300);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
