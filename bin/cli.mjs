#!/usr/bin/env node
// 命令行入口：设备接入、进料/扫描上报、预留、放行、重扫、交接与查询。
// 用法示例：
//   node bin/cli.mjs register-device --id L --capacity 4 --raw
//   node bin/cli.mjs feed --card K --run k1 --direction forward --reference 0
//   node bin/cli.mjs raw --device L --run k1 --span 3,7
//   node bin/cli.mjs reserve --card K --run k1 --device R --span 5,8 --purpose audit --mode fetch --tick 9
//   node bin/cli.mjs scenario inputs/case.json
//
// 全局参数：--store <file> 指定持久化文件（默认 .data/state.json）。

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../src/store.mjs';
import { App } from '../src/app.mjs';
import { runScenario } from '../src/scenario.mjs';

const options = {
  store: { type: 'string', default: '.data/state.json' },
  // 场景级调度参数（用于覆盖竞争评估）。
  'next-feed': { type: 'string' },
  'read-takes': { type: 'string' },
  schedule: { type: 'string' }, // JSON 字符串或 @file
  id: { type: 'string' },
  device: { type: 'string' },
  capacity: { type: 'string' },
  raw: { type: 'string' },
  grid: { type: 'string' },
  description: { type: 'string' },
  card: { type: 'string' },
  span: { type: 'string' },
  must: { type: 'string' },
  direction: { type: 'string' },
  run: { type: 'string' },
  'new-run': { type: 'string' },
  reference: { type: 'string' },
  tick: { type: 'string' },
  payload: { type: 'string' },
  features: { type: 'string' },
  'raw-required': { type: 'string' },
  mode: { type: 'string' },
  purpose: { type: 'string' },
  receiver: { type: 'string' },
  project: { type: 'string' },
  note: { type: 'string' },
};

const commands = {
  'register-device': registerDevice,
  'register-card': registerCard,
  feed,
  'on-tape': onTape,
  raw: pushRaw,
  summary: pushSummary,
  evaluate,
  assess: assess,
  reserve,
  confirm: confirmReservation,
  'cancel-reservation': cancelReservation,
  release,
  rescan,
  handover,
  vouchers,
  verify,
  scenario,
  state,
};

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === '--help' || command === '-h') {
    usage();
    return;
  }
  const handler = commands[command];
  if (!handler) throw new Error('未知命令: ' + command);

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    options,
    allowPositionals: true,
  });
  const storeFile = resolve(values.store);
  await mkdir(dirname(storeFile), { recursive: true });
  const store = await Store.load(storeFile);
  const streams = {
    nextFeed: values['next-feed'] ? Number(values['next-feed']) : null,
    readTakes: values['read-takes'] ? Number(values['read-takes']) : 0,
    cursorSchedule: values.schedule ? await loadJson(values.schedule) : [],
  };  const app = new App(store, { streams });
  const result = await handler(app, values, positionals);
  await store.persist();
  if (result !== undefined) print(result);
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function loadJson(value) {
  const text = value.startsWith('@') ? await readFile(resolve(value.slice(1)), 'utf8') : value;
  return JSON.parse(text);
}

function parseSpan(text) {
  const parts = String(text).split(',').map((item) => Number(item.trim()));
  if (parts.length !== 2 || parts.some(Number.isNaN)) {
    throw new Error('跨度应为 lo,hi 形式: ' + text);
  }
  return parts;
}

async function registerDevice(app, v) {
  return app.registerDevice({
    deviceId: required(v, 'id'),
    capacity: v.capacity ? Number(v.capacity) : undefined,
    raw: v.raw === 'true' || v.raw === true || String(v.raw) === '1',
    grid: v.grid ? Number(v.grid) : 1,
    description: v.description ?? '',
  });
}

async function registerCard(app, v) {
  return app.registerCard({
    cardId: required(v, 'card'),
    span: parseSpan(required(v, 'span')),
    must: (v.must ? String(v.must).split(';') : []).map(parseSpan),
    direction: v.direction ?? 'forward',
  });
}

async function feed(app, v) {
  return app.feed({
    cardId: required(v, 'card'),
    runId: required(v, 'run'),
    direction: v.direction ?? 'forward',
    reference: v.reference ? Number(v.reference) : 0,
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function onTape(app, v) {
  return app.onTape(required(v, 'card'), required(v, 'run'), numberOr(v.tick, app.store.clock()));
}

async function pushRaw(app, v) {
  return app.pushRaw({
    deviceId: required(v, 'device'),
    runId: required(v, 'run'),
    span: parseSpan(required(v, 'span')),
    payload: v.payload ? JSON.parse(v.payload) : {},
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function pushSummary(app, v) {
  return app.pushSummary({
    deviceId: required(v, 'device'),
    runId: required(v, 'run'),
    span: parseSpan(required(v, 'span')),
    features: v.features ? JSON.parse(v.features) : {},
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function evaluate(app, v) {
  return app.evaluate({ runId: required(v, 'run'), rawRequired: flag(v, 'raw-required') });
}

async function assess(app, v) {
  return app.assessFetchRequest({
    deviceId: required(v, 'device'),
    runId: required(v, 'run'),
    span: parseSpan(required(v, 'span')),
    tick: Number(required(v, 'tick')),
  });
}

async function reserve(app, v) {
  return app.reserve(
    { id: 'order-' + required(v, 'run'), cardId: required(v, 'card') },
    {
      mode: v.mode ?? 'fetch',
      purpose: v.purpose ?? 'classify',
      deviceId: v.device,
      span: v.span ? parseSpan(v.span) : null,
      runId: required(v, 'run'),
      tick: Number(required(v, 'tick')),
    },
  );
}

async function confirmReservation(app, v) {
  return app.confirmReservation(required(v, 'id'), {
    deviceId: required(v, 'device'),
    runId: required(v, 'run'),
    span: parseSpan(required(v, 'span')),
    raw: flag(v, 'raw'),
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function cancelReservation(app, v) {
  return app.cancelReservation(required(v, 'id'), { reason: v.note ?? 'cancelled' });
}

async function release(app, v) {
  return app.release({
    cardId: required(v, 'card'),
    runId: required(v, 'run'),
    tick: numberOr(v.tick, app.store.clock()),
    project: v.project ?? 'default-project',
    note: v.note ?? '',
  });
}

async function rescan(app, v) {
  return app.rescan({
    cardId: required(v, 'card'),
    oldRunId: required(v, 'run'),
    newRunId: required(v, 'new-run'),
    deviceId: required(v, 'device'),
    direction: v.direction ?? 'reverse',
    reference: v.reference ? Number(v.reference) : 0,
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function handover(app, v) {
  return app.handover({
    cardId: required(v, 'card'),
    runId: required(v, 'run'),
    receiver: required(v, 'receiver'),
    project: v.project ?? 'default-project',
    tick: numberOr(v.tick, app.store.clock()),
  });
}

async function vouchers(app, v) {
  return app.queryVouchers({
    project: v.project,
    receiver: v.receiver,
    cardId: v.card,
  });
}

async function verify(app, v) {
  return app.verifyVoucher(required(v, 'id'));
}

async function scenario(app, v, positionals) {
  const file = resolve(positionals[0] ?? 'inputs/case.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  return runScenario(data).report();
}

async function state(app) {
  return app.store.toJSON();
}

function required(v, key) {
  if (v[key] === undefined) throw new Error('缺少参数 --' + key);
  return v[key];
}

function numberOr(value, fallback) {
  return value === undefined ? fallback : Number(value);
}

function flag(v, key) {
  return v[key] === 'true' || v[key] === true || v[key] === '1' || v[key] === '';
}

function usage() {
  process.stdout.write(
    [
      '流动检具设备接入与取证交领工具',
      '',
      '命令：',
      '  register-device   登记设备（--id --capacity --raw true|false [--grid]）',
      '  register-card     登记卡（--card --span 0,8 --must 0,3;5,8）',
      '  feed              送卡（--card --run --direction forward|reverse [--reference]）',
      '  on-tape           标记原件到出口（--card --run）',
      '  raw               上报原段扫描（--device --run --span lo,hi）',
      '  summary           上报摘要（--device --run --span lo,hi）',
      '  evaluate          覆盖与用途评估（--run [--raw-required]）',
      '  assess            取回可行性（--device --run --span --tick）',
      '  reserve           预留（--card --run [--device --span] --mode fetch|rescan --purpose classify|audit --tick）',
      '  confirm           确认实际片保留（--id --device --run --span --raw）',
      '  release           放行登记（--card --run [--project]）',
      '  rescan            现场重扫（--card --run --new-run --device）',
      '  handover          原件交接（--card --run --receiver [--project]）',
      '  vouchers          查询已领凭证（[--project --receiver --card]）',
      '  verify            校验凭证完整性（--id）',
      '  scenario <file>   回放案例并输出判定报告',
      '  state             输出当前持久化状态',
      '',
    ].join('\n'),
  );
}

main().catch((error) => {
  process.stderr.write('错误：' + error.message + '\n');
  process.exitCode = 1;
});
