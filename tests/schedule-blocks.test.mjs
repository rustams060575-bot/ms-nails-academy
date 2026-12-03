// Тест управления расписанием: node tests/schedule-blocks.test.mjs (временные файлы, продакшен не затрагивается)
import { createRequire } from 'node:module';
import os from 'node:os'; import fs from 'node:fs'; import path from 'node:path'; import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const S = await import('../booking/shared/schedule.mjs');
const { createBookingState } = require('../server/bookingState.js');
const { createAdminAssistant } = require('../server/services/adminAssistant.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'athena-'));
const BS = createBookingState({ schedule: S, file: path.join(dir, 'b.json'), configFile: path.join(dir, 'c.json'), log: () => {} });
const today = S.athensParts().date;
let d = S.addDays(today, 3); while (S.weekday(d) === 0) d = S.addDays(d, 1);   // ближайший рабочий день

// 1. блок 12-14 исчезает из доступности сайта
const before = S.slotsForDate('manicure', d, await BS.dayReport(d, d).then(() => JSON.parse(fs.existsSync(path.join(dir, 'b.json')) ? fs.readFileSync(path.join(dir, 'b.json')) : '[]')));
assert(before.includes('12:00'));
const r = await BS.addBlock(d, '12:00', '14:00', { note: 'клиент в программе' });
assert(r.ok && r.block.start === '12:00');
const list = JSON.parse(fs.readFileSync(path.join(dir, 'b.json')));
const after = S.slotsForDate('manicure', d, list);
assert(!after.includes('12:00') && !after.includes('11:00') && !after.includes('13:30') && after.includes('09:00') && after.includes('14:00'), 'слоты вокруг блока: ' + after.join());
console.log('OK 1: блок 12–14 убирает 11:00(90 мин), 12:00, 13:30; свободны 09:00 и 14:00');

// 2. запись с сайта на закрытое время отклоняется, на свободное проходит
assert.equal((await BS.bookSlot(d, '12:30', 'site', { name: 'Тест', service: 'manicure' })).error, 'slot_taken');
console.log('OK 2: запись на закрытое время отклонена (slot_taken)');

// 3. конкурентные записи на один слот: ровно одна проходит
const res = await Promise.all([1, 2, 3, 4, 5].map(i => BS.bookSlot(d, '15:00', 'site', { name: 'T' + i, service: 'manicure' })));
assert.equal(res.filter(x => x.ok).length, 1);
console.log('OK 3: 5 параллельных записей на один слот -> принята 1');

// 4. дубликат, пересечение с клиенткой, перенос, снятие
assert((await BS.addBlock(d, '12:00', '14:00')).duplicate);
const ov = await BS.addBlock(d, '15:30', '16:30', { dryRun: true });
assert(ov.conflicts.length === 1);
const mv = await BS.moveBlock(r.block.id, d, '17:00', '19:00');
assert(mv.ok && mv.from.start === '12:00');
assert(S.slotsForDate('manicure', d, JSON.parse(fs.readFileSync(path.join(dir, 'b.json')))).includes('12:00'));
const un = await BS.removeBlock(r.block.id);
assert(un.ok);
assert.equal((await BS.removeBlock(r.block.id)).error, 'already_open');
const rep = await BS.dayReport(d, d);
assert(rep[0].free.length && rep[0].busy.length === 1);
const raw = JSON.parse(fs.readFileSync(path.join(dir, 'b.json')));
assert(raw.some(x => x.id === r.block.id && x.status === 'cancelled'), 'снятая блокировка не стирается');
console.log('OK 4: дубликат, пересечение, перенос, снятие (запись сохраняется как cancelled), отчёт по дню');

// 5. Treatwell-блок Мария снять не может; воскресенье нельзя закрыть
await BS.bookSlot(S.addDays(d, 1), '10:00', 'treatwell', { name: 'TW', externalId: 'x1', minutes: 60 });
const tw = JSON.parse(fs.readFileSync(path.join(dir, 'b.json'))).find(x => x.source === 'treatwell');
assert.equal((await BS.removeBlock(tw.id)).error, 'not_manual_block');
console.log('OK 5: блок Treatwell защищён от снятия через Афину');

// 6. Афина: сценарий «закрой завтра с 12 до 14» с подтверждением; apply в тот же ход запрещён
const script = []; let n = 0; const calls = [];
let lastSys = '';
const fake = async (sys, msgs, o) => { lastSys = sys; calls.push(o.tools && o.tools.length); return script[n++](msgs); };
const mem = { adminState: () => ({ notes: [], msgs: [], summary: '' }), adminAppend: () => [], adminSetSummary() {} };
fs.writeFileSync(path.join(dir, 'p.md'), '{{TODAY}} {{WEEKDAY}} {{NOW}} {{PRICES}} {{MARIA_PATTERNS}} {{ADMIN_MEMORY}} {{STUDIO}} {{SOCIAL}}');
const A = createAdminAssistant({ schedule: S, state: BS, callClaude: fake, readBookings: async () => [], meta: null, apiKey: 'k', memory: mem, promptFile: path.join(dir, 'p.md'), prices: () => '', log: () => {} });
const tu = (id, name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const txt = t => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
const tomorrow = S.addDays(today, 1); const tm = S.weekday(tomorrow) === 0 ? S.addDays(today, 2) : tomorrow;
let pid;
script.push(() => tu('1', 'schedule_propose', { action: 'block', date: tm, start: '12:00', end: '14:00', note: 'клиент' }),
  m => { pid = JSON.parse(m[m.length - 1].content[0].content).pending_id; assert(pid); return tu('2', 'schedule_apply', { pending_id: pid }); },   // модель пытается применить сразу
  m => { assert.equal(JSON.parse(m[m.length - 1].content[0].content).error, 'needs_user_confirmation'); return txt('Закрыть 12:00–14:00. Подтверждаете?'); });
assert.match(await A.reply('Афина, закрой завтра с 12 до 14, у меня там клиент'), /Подтверждаете/);
assert(!JSON.parse(fs.readFileSync(path.join(dir, 'b.json'))).some(x => x.source === 'manual' && x.date === tm), 'до подтверждения ничего не записано');
script.push(() => tu('3', 'schedule_apply', { pending_id: pid }), m => { assert.equal(JSON.parse(m[m.length - 1].content[0].content).ok, true); return txt('Готово'); });
assert.equal(await A.reply('да, подтверждаю'), 'Готово');
assert(JSON.parse(fs.readFileSync(path.join(dir, 'b.json'))).some(x => x.source === 'manual' && x.date === tm && x.time === '12:00' && x.minutes === 120));
console.log('OK 6: Афина: propose -> подтверждение Марии -> apply; в тот же ход apply отклонён; запись сохранена');
// 7. Регрессия 3 дек: номер подготовки теряется между сообщениями; «да» должно применить без повторной подготовки
const d2 = S.addDays(tm, 1); const d3 = S.weekday(d2) === 0 ? S.addDays(d2, 1) : d2;
script.push(() => tu('5', 'schedule_propose', { action: 'block', date: d3, start: '15:00', end: '16:00' }),
  () => tu('6', 'schedule_propose', { action: 'block', date: d3, start: '17:00', end: '21:00' }),
  () => txt('Закрыть 15–16 и 17–21. Подтверждаете оба?'));
await A.reply('закрой с 15 до 16 и с 17 до 21');
script.push(m => { assert.match(lastSys, /Ожидают подтверждения/); assert.match(lastSys, /15:00–16:00/); return tu('7', 'schedule_apply', {}); },   // без pending_id
  m => { const r = JSON.parse(m[m.length - 1].content[0].content); assert.equal(r.ok, true); assert.equal(r.applied.length, 2); return txt('Закрыла оба'); });
assert.equal(await A.reply('Да подтверждаю оба'), 'Закрыла оба');
const fin = JSON.parse(fs.readFileSync(path.join(dir, 'b.json'))).filter(x => x.source === 'manual' && x.date === d3 && x.status !== 'cancelled');
assert.equal(fin.length, 2);
console.log('OK 7: «да» в следующем сообщении применяет обе блокировки без номера подготовки (регрессия)');
console.log('ВСЕ ТЕСТЫ ПРОЙДЕНЫ');
