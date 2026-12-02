// 极简 HTTP 接入层（仅用 node:http），把 App 的能力暴露为 JSON REST。
//
// 路由：
//   POST   /devices                 登记设备
//   GET    /devices                 列出设备
//   POST   /cards                   登记卡
//   POST   /feeds                   送卡
//   POST   /feeds/:run/on-tape      原件到出口
//   POST   /scans/raw               原段扫描上报
//   POST   /scans/summary           摘要上报
//   GET    /feeds/:run/evaluate     覆盖与用途评估
//   POST   /fetch/assess            取回可行性评估
//   POST   /reservations            受理预留
//   POST   /reservations/:id/confirm 确认实际片保留
//   POST   /releases                放行登记
//   POST   /rescans                 现场重扫
//   POST   /handovers               原件交接
//   GET    /vouchers                凭证查询
//   POST   /vouchers/:id/verify     凭证校验

import { createServer } from 'node:http';
import { App } from './app.mjs';
import { Store } from './store.mjs';

export function createAppServer(app) {
  return createServer((req, res) => {
    handle(req, res, app).catch((error) => {
      send(res, error.statusCode ?? 500, { error: error.message });
    });
  });
}

async function handle(req, res, app) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const method = req.method;
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readJson(req) : {};
  const query = Object.fromEntries(url.searchParams);

  const route = match(path);
  if (!route || route.method !== method) {
    return send(res, 404, { error: '未找到路由 ' + method + ' ' + path });
  }
  const result = await route.handler(app, body, query, route.params);
  return send(res, 200, result);
}

function match(path) {
  for (const route of routes) {
    const params = {};
    const patternParts = route.pattern.split('/');
    const pathParts = path.split('/');
    if (patternParts.length !== pathParts.length) continue;
    let ok = true;
    for (let i = 0; i < patternParts.length; i += 1) {
      if (patternParts[i].startsWith(':')) {
        params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
      } else if (patternParts[i] !== pathParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { ...route, params };
  }
  return null;
}

const routes = [
  { method: 'POST', pattern: '/devices', handler: (app, body) => app.registerDevice(body) },
  { method: 'GET', pattern: '/devices', handler: (app) => app.adapter.list() },
  { method: 'POST', pattern: '/cards', handler: (app, body) => app.registerCard(body) },
  { method: 'POST', pattern: '/feeds', handler: (app, body) => app.feed(body) },
  {
    method: 'POST',
    pattern: '/feeds/:run/on-tape',
    handler: (app, body, _q, params) =>
      app.onTape(body.cardId, params.run, body.tick ?? app.store.clock()),
  },
  { method: 'POST', pattern: '/scans/raw', handler: (app, body) => app.pushRaw(body) },
  { method: 'POST', pattern: '/scans/summary', handler: (app, body) => app.pushSummary(body) },
  {
    method: 'GET',
    pattern: '/feeds/:run/evaluate',
    handler: (app, body, query, params) =>
      app.evaluate({ runId: params.run, rawRequired: query.rawRequired === 'true' }),
  },
  { method: 'POST', pattern: '/fetch/assess', handler: (app, body) => app.assessFetchRequest(body) },
  {
    method: 'POST',
    pattern: '/reservations',
    handler: (app, body) => app.reserve(body.order, body.options),
  },
  {
    method: 'POST',
    pattern: '/reservations/:id/confirm',
    handler: (app, body, _q, params) => app.confirmReservation(params.id, body),
  },
  { method: 'POST', pattern: '/releases', handler: (app, body) => app.release(body) },
  { method: 'POST', pattern: '/rescans', handler: (app, body) => app.rescan(body) },
  { method: 'POST', pattern: '/handovers', handler: (app, body) => app.handover(body) },
  { method: 'GET', pattern: '/vouchers', handler: (app, body, query) => app.queryVouchers(query) },
  {
    method: 'POST',
    pattern: '/vouchers/:id/verify',
    handler: (app, body, _q, params) => app.verifyVoucher(params.id),
  },
];

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, value) {
  const json = JSON.stringify(value, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(json);
}

export async function startServer({ storeFile, port = 0, streams } = {}) {
  const store = await Store.load(storeFile ?? null);
  const app = new App(store, { streams });
  const server = createAppServer(app);
  await new Promise((resolve) => server.listen(port, resolve));
  return { server, app, port: server.address().port };
}

// 直接运行：node src/http-server.mjs [port] [storeFile]
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.argv[2] ?? 8080);
  const storeFile = process.argv[3] ?? null;
  const { server } = await startServer({ port, storeFile });
  process.stdout.write('HTTP 服务已启动: http://localhost:' + server.address().port + '\n');
}
