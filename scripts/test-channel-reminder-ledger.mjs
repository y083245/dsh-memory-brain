import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getChannelReminder, listChannelDueReminders } from '../src/core/channel-ledger.mjs';
import { encodeConversationKey } from '../src/core/identity.mjs';
import { createLongMemory } from '../src/long-memory.js';

const account = { platform: 'telegram', accountId: '41', tenantId: null };
const source = {
  conversation: { ...account, chatType: 'private', chatId: '42', threadId: null },
  actor: { ...account, userId: '42' },
};
const range = { from: '2024-01-01', through: '2027-12-31' };

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'reminder-ledger-review-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const memory = createLongMemory({ stateDir, redact: (text) => text.replace('secret', '[redacted]') });
  const result = memory.channelMemory('remember', { source, conversationKey: encodeConversationKey(source.conversation) },
    { cat: 'pending', text: 'original secret commitment', due: '今天' });
  assert.equal(result.status, 'ok');
  // Seed a historical leap date directly: the ordinary writer deliberately
  // restricts new due dates to its current one-year window.
  const db = new DatabaseSync(join(stateDir, 'channel-people', 'people.sqlite'));
  try {
    const row = db.prepare('SELECT ledger FROM channel_people').get();
    const person = JSON.parse(row.ledger);
    person.items[0].due = '2024-02-29';
    db.prepare('UPDATE channel_people SET ledger = ?').run(JSON.stringify(person));
  } finally { db.close(); }
  return { stateDir, file: join(stateDir, 'channel-people', 'people.sqlite'), id: result.data.item.id, memory };
}

test('reminder queries accept real leap dates and reject impossible stored dates and ranges', (t) => {
  const { stateDir, file, id } = fixture(t);
  assert.equal(getChannelReminder(stateDir, source, id).due, '2024-02-29');
  assert.deepEqual(listChannelDueReminders(stateDir, account, { from: '2026-02-31', through: range.through }), []);
  assert.deepEqual(listChannelDueReminders(stateDir, account, { from: range.from, through: '2026-02-29' }), []);
  const db = new DatabaseSync(file);
  try {
    const row = db.prepare('SELECT conversation_key, person_key, ledger FROM channel_people').get();
    const person = JSON.parse(row.ledger);
    for (const due of ['2026-02-29', '2026-02-31', '2026-13-01', '2026-04-31', 'tomorrow']) {
      person.items[0].due = due;
      db.prepare('UPDATE channel_people SET ledger = ? WHERE conversation_key = ? AND person_key = ?')
        .run(JSON.stringify(person), row.conversation_key, row.person_key);
      assert.equal(getChannelReminder(stateDir, source, id), null);
      assert.deepEqual(listChannelDueReminders(stateDir, account, range), []);
    }
  } finally { db.close(); }
});

test('reminder rechecks read fresh committed edits and deletion while preserving stored redaction', (t) => {
  const { stateDir, file, id, memory } = fixture(t);
  const original = readFileSync(file);
  assert.equal(getChannelReminder(stateDir, source, id).text, 'original [redacted] commitment');
  assert.deepEqual(readFileSync(file), original);
  const ctx = { source, conversationKey: encodeConversationKey(source.conversation) };
  assert.equal(memory.channelMemory('update', ctx, { itemId: id, text: 'changed' }).status, 'ok');
  assert.equal(getChannelReminder(stateDir, source, id).text, 'changed');
  assert.equal(memory.channelMemory('forget', ctx, { itemId: id }).status, 'ok');
  assert.equal(getChannelReminder(stateDir, source, id), null);
});

test('reminder lookup opens an existing ledger read-only and missing ledgers stay absent', (t) => {
  const { stateDir, file, id } = fixture(t);
  const missing = mkdtempSync(join(tmpdir(), 'reminder-ledger-missing-'));
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  assert.deepEqual(listChannelDueReminders(missing, account, range), []);
  assert.equal(getChannelReminder(missing, source, id), null);
  assert.equal(existsSync(join(missing, 'channel-people')), false);
  // POSIX mode checks prove the lookup needs no write access; Windows exercises
  // the same lookup and byte-preservation assertion without POSIX permissions.
  const dir = join(stateDir, 'channel-people');
  try {
    if (process.platform !== 'win32') {
      chmodSync(file, 0o400);
      chmodSync(dir, 0o500);
    }
    const before = readFileSync(file);
    assert.equal(getChannelReminder(stateDir, source, id).id, id);
    assert.equal(listChannelDueReminders(stateDir, account, range).length, 1);
    assert.deepEqual(readFileSync(file), before);
  } finally {
    if (process.platform !== 'win32') {
      chmodSync(dir, 0o700);
      chmodSync(file, 0o600);
    }
  }
});
