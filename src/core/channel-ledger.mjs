import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeIdentityKey, encodeConversationKey, encodePersonKey, readAccountRef, readConversationRef, readPersonRef, sameAccount,
} from './identity.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS channel_people (
    conversation_key TEXT NOT NULL,
    person_key TEXT NOT NULL,
    ledger TEXT NOT NULL,
    PRIMARY KEY (conversation_key, person_key)
  ) WITHOUT ROWID;
`;

function stat(file) {
  try { return lstatSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function checkedDirectory(dir) {
  const state = stat(dir);
  if (state && !state.isDirectory()) throw new Error('Unsafe channel ledger directory');
  return state;
}

function checkedFile(file) {
  const state = stat(file);
  if (state && (!state.isFile() || state.nlink !== 1)) throw new Error('Unsafe channel ledger file');
  return state;
}

function readLedgerScope(source) {
  const conversation = readConversationRef(source.conversation);
  const actor = readPersonRef(source.actor);
  if (conversation.platform === 'qq' || !sameAccount(actor, conversation) ||
      (conversation.platform === 'telegram' && conversation.chatType === 'private' && actor.userId !== conversation.chatId)) {
    throw new TypeError('Invalid channel ledger scope');
  }
  return {
    source: { conversation, actor },
    conversationKey: encodeConversationKey(conversation),
    personKey: encodePersonKey(actor),
  };
}

export function readChannelReminderSource(source) {
  const scope = readLedgerScope(source);
  const { conversation, actor } = scope.source;
  if (conversation.chatType !== 'private' || conversation.threadId !== null ||
      (conversation.platform === 'telegram' && actor.userId === conversation.accountId)) {
    throw new TypeError('Invalid channel reminder target');
  }
  return scope;
}

function channelLedgerFile(stateDir, write) {
  const dir = join(stateDir, 'channel-people');
  const file = join(dir, 'people.sqlite');
  if (!checkedDirectory(stateDir)) throw new Error('Missing channel ledger parent directory');
  if (!checkedDirectory(dir) && write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = checkedDirectory(dir);
  if (directory && process.platform !== 'win32' && (directory.mode & 0o077) !== 0) {
    throw new Error('Channel ledger directory must be private');
  }
  for (const suffix of ['-journal', '-wal', '-shm']) checkedFile(file + suffix);
  const current = checkedFile(file);
  if (!current && !write) return null;
  if (!current) {
    try { closeSync(openSync(file, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    checkedFile(file);
  }

  return file;
}

function hasLedgerTable(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'channel_people'").get();
}

function readStoredPerson(value, conversationKey) {
  const person = JSON.parse(value);
  if (!Array.isArray(person?.items) || person.items.some((item) =>
    item?.scope !== 'private' || item.sourceKey !== conversationKey)) throw new Error('Invalid channel ledger row');
  return person;
}

// Each transaction owns one scoped ledger. All writes load the current row
// under a SQLite lock so independently opened services cannot lose updates.
export function withChannelLedger(stateDir, { conversationKey, source }, write, run) {
  const scope = readLedgerScope(source);
  if (scope.conversationKey !== conversationKey) throw new TypeError('Invalid channel ledger scope');
  const { personKey } = scope;
  const people = Object.create(null);
  const file = channelLedgerFile(stateDir, write);
  if (!file) return run({ personKey, people });

  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA synchronous = EXTRA; PRAGMA secure_delete = ON;');
    if (write) db.exec('BEGIN IMMEDIATE');
    // A first writer may have created the file before committing its schema.
    // Until then reads should treat it as an empty ledger.
    if (write) db.exec(SCHEMA);
    const stored = hasLedgerTable(db) && db.prepare('SELECT ledger FROM channel_people WHERE conversation_key = ? AND person_key = ?')
      .get(conversationKey, personKey);
    if (stored) people[personKey] = readStoredPerson(stored.ledger, conversationKey);
    const save = () => {
      const person = people[personKey];
      if (!person?.items.length) {
        db.prepare('DELETE FROM channel_people WHERE conversation_key = ? AND person_key = ?').run(conversationKey, personKey);
      } else {
        // Reminders resolve the original channel and topic even if
        // the actor's private binding or active DSH session changes later.
        for (const item of person.items) {
          if (item.cat === 'pending') item.targetConversationKey = conversationKey;
          else delete item.targetConversationKey;
        }
        db.prepare(`INSERT INTO channel_people (conversation_key, person_key, ledger) VALUES (?, ?, ?)
          ON CONFLICT (conversation_key, person_key) DO UPDATE SET ledger = excluded.ledger`)
          .run(conversationKey, personKey, JSON.stringify(person));
      }
    };
    const result = run({ personKey, people, save });
    if (write) db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

const ITEM_ID = /^[a-f0-9]{32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isReminderDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function reminderItem(scope, item) {
  if (!item || item.cat !== 'pending' || (item.status ?? 'open') !== 'open' ||
      item.archivedAt || item.outdatedAt || item.targetConversationKey !== scope.conversationKey ||
      typeof item.id !== 'string' || !ITEM_ID.test(item.id) || !isReminderDate(item.due) ||
      typeof item.text !== 'string' || !item.text.trim()) return null;
  const { id, due, text } = item;
  return { ...scope, id, due, text };
}

export function getChannelReminder(stateDir, source, itemId) {
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null;
  const scope = readChannelReminderSource(source);
  const file = channelLedgerFile(stateDir, false);
  if (!file) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500');
    if (!hasLedgerTable(db)) return null;
    const row = db.prepare('SELECT ledger FROM channel_people WHERE conversation_key = ? AND person_key = ?')
      .get(scope.conversationKey, scope.personKey);
    if (!row) return null;
    const person = readStoredPerson(row.ledger, scope.conversationKey);
    return reminderItem(scope, person.items.find((item) => item.id === itemId));
  } finally {
    db.close();
  }
}

export function listChannelDueReminders(stateDir, accountInput, { from, through }) {
  const account = readAccountRef(accountInput);
  if (account.platform === 'qq' || !isReminderDate(from) || !isReminderDate(through) || from > through) return [];
  const file = channelLedgerFile(stateDir, false);
  if (!file) return [];

  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500');
    if (!hasLedgerTable(db)) return [];
    const reminders = [];
    for (const row of db.prepare('SELECT conversation_key, person_key, ledger FROM channel_people ORDER BY conversation_key, person_key').iterate()) {
      let scope, person;
      try {
        const conversation = decodeIdentityKey(row.conversation_key);
        if (conversation.chatType !== 'private' || !sameAccount(account, conversation)) continue;
        const actor = decodeIdentityKey(row.person_key);
        scope = readChannelReminderSource({ conversation, actor });
        if (scope.conversationKey !== row.conversation_key || scope.personKey !== row.person_key) continue;
        person = readStoredPerson(row.ledger, scope.conversationKey);
      } catch {
        // Ignore an unusable row without trusting any part of its target or content.
        continue;
      }
      for (const item of person.items) {
        const candidate = reminderItem(scope, item);
        if (candidate && candidate.due >= from && candidate.due <= through) reminders.push(candidate);
      }
    }
    return reminders.sort((a, b) => a.due.localeCompare(b.due));
  } finally {
    db.close();
  }
}
