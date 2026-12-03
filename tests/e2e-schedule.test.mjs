// Сквозной тест: Мария закрывает окно через Афину -> сайт и клиентская Афина его не отдают.
// Запуск: node tests/e2e-schedule.test.mjs. Работает на КОПИИ проекта во временной папке; модель подставная (mock), данные и ключи продакшена не используются.
import { createRequire } from 'node:module';
import os from 'node:os'; import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import { spawn } from 'node:child_process'; import crypto from 'node:crypto'; import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'athena-e2e-'));
for (const f of ['index.html', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
for (const d of ['booking', 'server']) fs.cpSync(path.join(ROOT, d), path.join(tmp, d), { recursive: true, filter: s => !/[\\/]data([\\/]|$)|\.env$/.test(s) });
fs.mkdirSync(path.join(tmp, 'booking/agent/data'), { recursive: true });
const DATA = path.join(tmp, 'booking/agent/data/bookings.json');

const S = await import(new URL('file:///' + path.join(tmp, 'booking/shared/schedule.mjs').replace(/\\/g, '/')).href);
const { createBookingState } = require(path.join(tmp, 'server/bookingState.js'));
const { createAdminAssistant } = require(path.join(tmp, 'server/services/adminAssistant.js'));

// ---- подставная Anthropic: сценарий задаёт тест ----
let script = [], seen = [];
const mock = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { const j = JSON.parse(b); seen.push(j); const out = script.shift()(j); r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(out)); }); }).listen(9912);
const tu = (id, name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const txt = t => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
const lastResult = j => JSON.parse(j.messages[j.messages.length - 1].content[0].content);

const PORT = 8802;
const srv = spawn(process.execPath, [path.join(tmp, 'booking/agent/server.js')], { cwd: tmp, env: { PATH: process.env.PATH, PORT: String(PORT), ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: 'http://localhost:9912', ATHENA_MODEL: 'test-model' }, stdio: 'ignore' });
const get = async p => (await fetch('http://localhost:' + PORT + p)).json();
const post = async (p, body) => { const r = await fetch('http://localhost:' + PORT + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
try {
  for (let i = 0; i < 40; i++) { try { await get('/healthz'); break; } catch { await new Promise(r => setTimeout(r, 250)); } }

  const today = S.athensParts().date; let d = S.addDays(today, 1); while (S.weekday(d) === 0) d = S.addDays(d, 1);
  const hasSlot = (slots, t) => slots.includes(t);
  const site = async () => (await get('/availability')).services.manicure.find(x => x.date === d).slots;
  assert(hasSlot(await site(), '16:00'), 'до блокировки 16:00 свободно');

  // ---- Мария: «завтра на 4 часа закрой, клиентка записалась, освободится в 6» ----
  const BS = createBookingState({ schedule: S, file: DATA, configFile: path.join(tmp, 'c.json'), log: () => {} });
  fs.writeFileSync(path.join(tmp, 'p.md'), '{{TODAY}} {{WEEKDAY}} {{NOW}} {{PRICES}} {{MARIA_PATTERNS}} {{ADMIN_MEMORY}} {{STUDIO}} {{SOCIAL}}');
  const mem = { adminState: () => ({ notes: [], msgs: [], summary: '' }), adminAppend: () => [], adminSetSummary() {} };
  const fakeModel = async (sys, msgs) => script.shift()(msgs, sys);
  const A = createAdminAssistant({ schedule: S, state: BS, callClaude: fakeModel, readBookings: async () => [], meta: null, apiKey: 'k', memory: mem, promptFile: path.join(tmp, 'p.md'), prices: () => '', log: () => {} });
  let sys2 = '';
  script = [() => tu('a', 'schedule_propose', { action: 'block', date: d, start: '16:00', end: '18:00', note: 'клиентка по знакомству' }), () => txt('Закрыть завтра 16:00–18:00. Подтверждаете?')];
  assert.match(await A.reply('Афина, на завтра с 4 до 6 закрой окно, клиентка записалась'), /Подтверждаете/);
  assert(hasSlot(await site(), '16:00'), 'до подтверждения Марии время остаётся свободным');
  script = [(m, s) => { sys2 = s; return tu('b', 'schedule_apply', {}); }, m => { assert.equal(JSON.parse(m[m.length - 1].content[0].content).ok, true); return txt('Готово, закрыла'); }];
  assert.equal(await A.reply('да'), 'Готово, закрыла');
  console.log('OK 1: Мария -> Афина: propose, «да», блок 16:00–18:00 записан в то же хранилище, что читает сервер');

  // ---- сайт ----
  const s1 = await site();
  for (const t of ['15:30', '16:00', '16:30', '17:00', '17:30']) assert(!hasSlot(s1, t), t + ' должно быть недоступно (90-мин маникюр пересекает блок)');
  assert(hasSlot(s1, '14:30') && hasSlot(s1, '18:00'), 'соседние окна остаются');
  console.log('OK 2: сайт /availability: 15:30–17:30 недоступны, 14:30 и 18:00 свободны');
  const [st, bk] = await post('/book', { service: 'manicure', date: d, time: '16:30', name: 'Тест', phone: '+306900000000', lang: 'ru' });
  assert.equal(st, 409, JSON.stringify(bk));
  console.log('OK 3: запись с сайта на закрытое время отклонена (409 slot_taken)');

  // ---- клиентская Афина: просят 16:00 ----
  const cid = crypto.randomUUID(); seen = [];
  script = [
    () => tu('g1', 'get_availability', { service: 'manicure', from_date: d, days: 1 }),
    j => { const r = lastResult(j); const slots = r.days[0].slots; assert(!slots.includes('16:00') && !slots.includes('17:00'), 'Афина-гостья не видит 16:00/17:00: ' + slots.join()); assert(slots.includes('14:30') && slots.includes('18:00')); return tu('g2', 'create_booking', { service: 'manicure', date: d, time: '16:00', name: 'Анна', lang: 'ru' }); },
    j => { const r = lastResult(j); assert.equal(r.ok, false); assert.equal(r.error, 'slot_taken'); return txt('Это время занято. Могу предложить 14:30 или 18:00.'); }
  ];
  const [cs, cr] = await post('/agent/chat', { clientId: cid, lang: 'ru', message: 'Хочу на завтра на 16:00' });
  assert.equal(cs, 200); assert.match(cr.reply, /занято/);
  console.log('OK 4: клиентка просит 16:00: Афина не видит слота, прямая попытка записи отклонена (slot_taken), предложены 14:30/18:00');

  // ---- допускается соседнее время ----
  script = [() => tu('g3', 'create_booking', { service: 'manicure', date: d, time: '18:00', name: 'Анна', phone: '+306900000001', lang: 'ru' }), j => { assert.equal(lastResult(j).ok, true); return txt('Записала на 18:00'); }];
  assert.match((await post('/agent/chat', { clientId: cid, lang: 'ru', message: 'Давайте на 18:00' }))[1].reply, /18:00/);
  assert(JSON.parse(fs.readFileSync(DATA)).some(b => b.date === d && b.time === '18:00' && b.source !== 'manual'));
  console.log('OK 5: запись на свободное 18:00 проходит');

  // ---- Мария открывает окно: слот возвращается ----
  const blk = JSON.parse(fs.readFileSync(DATA)).find(b => b.source === 'manual');
  script = [() => tu('u1', 'schedule_propose', { action: 'unblock', block_id: blk.id }), () => txt('Открыть 16:00–18:00. Подтверждаете?')];
  await A.reply('Открой это окно обратно');
  script = [() => tu('u2', 'schedule_apply', {}), m => { assert.equal(JSON.parse(m[m.length - 1].content[0].content).ok, true); return txt('Открыла'); }];
  await A.reply('да');
  const s2 = await site();
  assert(hasSlot(s2, '16:00'), '16:00 снова свободно после снятия блока');
  console.log('OK 6: после «открой» 16:00 снова доступно на сайте');
  console.log('ВСЕ СКВОЗНЫЕ ТЕСТЫ ПРОЙДЕНЫ');
} finally { srv.kill(); mock.close(); setTimeout(() => process.exit(), 200); }
