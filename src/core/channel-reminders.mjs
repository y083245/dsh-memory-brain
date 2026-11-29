import { createHash } from 'node:crypto';
import { readChannelReminderSource } from './channel-ledger.mjs';
import { encodeConversationKey, readAccountRef, sameAccount } from './identity.mjs';

const HOUR_MS = 60 * 60 * 1000;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ITEM_ID = /^[a-f0-9]{32}$/;
const OPERATION = /^reminder_[a-f0-9]{64}$/;
const AUTHORIZATION = /^reminder_([a-f0-9]{32})_(\d{4}-\d{2}-\d{2})_[a-f0-9]{64}$/;

export function readChannelReminderPolicy(proactive) {
  if (!proactive || typeof proactive !== 'object' || Array.isArray(proactive) || proactive.enabled !== true) return null;
  const { at = '10:00', quiet = [3, 8], maxAgeHours = 24, maxPerScan = 5 } = proactive;
  if (typeof at !== 'string' || !CLOCK.test(at) ||
      !Array.isArray(quiet) || quiet.length !== 2 ||
      ![...quiet].every((hour) => Number.isFinite(hour) && hour >= 0 && hour <= 24) ||
      !Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || maxAgeHours * HOUR_MS > Number.MAX_SAFE_INTEGER ||
      !Number.isSafeInteger(maxPerScan) || maxPerScan < 1) return null;
  return { at, quiet: [...quiet], maxAgeHours, maxPerScan };
}

function hash(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function operationId({ conversationKey, personKey }, id, due) {
  return 'reminder_' + hash([conversationKey, personKey, id, due]);
}

function authorizationId({ id, due, text: storedText }, operation, bindingRevision, text) {
  return 'reminder_' + [id, due, hash([operation, bindingRevision, storedText, text])].join('_');
}

function dueDate(due) {
  if (typeof due !== 'string' || !DATE.test(due)) return null;
  const [year, month, day] = due.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

function localDay(timestamp) {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function withinQuietHours({ quiet: [from, through] }, timestamp) {
  const date = new Date(timestamp);
  const hour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  return from <= through ? hour >= from && hour < through : hour >= from || hour < through;
}

function withinDueWindow(due, setting, timestamp) {
  const date = dueDate(due);
  if (!date || withinQuietHours(setting, timestamp)) return false;
  const [hour, minute] = setting.at.split(':').map(Number);
  const age = timestamp - date.setHours(hour, minute, 0, 0);
  return age >= 0 && age < setting.maxAgeHours * HOUR_MS;
}

function reminderText(item) {
  const plain = item.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim().toWellFormed();
  return plain ? '到期约定\n' + plain : '';
}

export function createChannelReminders({ longMemory, readPolicy, getDeliveryStatus, now = Date.now }) {
  if (![longMemory?.listChannelDueReminders, longMemory?.getChannelReminder, readPolicy, getDeliveryStatus, now]
    .every((fn) => typeof fn === 'function')) throw new TypeError('Invalid channel reminder dependencies');
  // Keep one cursor per account, not a growing set of rejected commitments.
  const scanAfter = new Map();

  function scan(accountInput, proactive, submitText) {
    const setting = readChannelReminderPolicy(proactive);
    if (!setting) return;
    const account = readAccountRef(accountInput);
    if (account.platform === 'qq') return;
    const timestamp = now();
    if (!Number.isFinite(timestamp) || withinQuietHours(setting, timestamp)) return;

    const range = {
      from: localDay(Math.max(0, timestamp - setting.maxAgeHours * HOUR_MS)),
      through: localDay(timestamp),
    };
    const items = longMemory.listChannelDueReminders(account, range);
    const accountKey = JSON.stringify(account);
    const after = scanAfter.get(accountKey);
    const start = after ? items.findIndex((item) => operationId(item, item.id, item.due) === after) + 1 : 0;
    let submitted = 0;
    for (let offset = 0; offset < items.length; offset += 1) {
      const item = items[(start + offset) % items.length];
      if (!withinDueWindow(item.due, setting, timestamp) || !sameAccount(account, item.source.conversation)) continue;
      const id = operationId(item, item.id, item.due);
      if (getDeliveryStatus(account, id)) continue;
      const current = readPolicy(item.source);
      const latestSetting = readChannelReminderPolicy(current?.proactive);
      if (!current?.policy || !latestSetting || !withinDueWindow(item.due, latestSetting, timestamp)) continue;

      const text = reminderText(item);
      if (!text) continue;
      submitted += 1;
      scanAfter.set(accountKey, id);
      const result = submitText({
        operationId: id, source: item.source,
        authorizationId: authorizationId(item, id, current.bindingRevision, text),
      }, item.source.conversation, text);
      if (result?.status === 'full') return;
      if (submitted >= setting.maxPerScan) return;
    }
  }

  function authorize(context, conversation, { phase, replyTo } = {}) {
    if (phase !== 'submit' && phase !== 'deliver' || replyTo != null ||
        typeof context?.operationId !== 'string' || !OPERATION.test(context.operationId) ||
        typeof context.authorizationId !== 'string') return null;
    const authorization = AUTHORIZATION.exec(context.authorizationId);
    if (!authorization) return null;
    try {
      const [, id, due] = authorization;
      const scope = readChannelReminderSource(context.source);
      if (scope.conversationKey !== encodeConversationKey(conversation) ||
          context.operationId !== operationId(scope, id, due)) return null;

      const current = readPolicy(scope.source);
      const setting = readChannelReminderPolicy(current?.proactive);
      if (!current?.policy || !setting || !withinDueWindow(due, setting, now())) return null;
      const item = longMemory.getChannelReminder(scope.source, id);
      if (!item || item.due !== due) return null;
      const text = reminderText(item);
      return text && context.authorizationId === authorizationId(item, context.operationId, current.bindingRevision, text)
        ? current.policy : null;
    } catch {
      return null;
    }
  }

  function getStatus(source, id, due) {
    if (typeof id !== 'string' || !ITEM_ID.test(id) || !dueDate(due)) return null;
    try {
      const scope = readChannelReminderSource(source);
      return getDeliveryStatus(readAccountRef(scope.source.conversation), operationId(scope, id, due));
    } catch {
      return null;
    }
  }

  return { scan, authorize, getStatus };
}
