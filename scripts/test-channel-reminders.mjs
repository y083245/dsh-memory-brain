import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChannelReminders, readChannelReminderPolicy } from '../src/core/channel-reminders.mjs';
import { createChannelTextSender } from '../src/core/channel-text-sender.mjs';
import { encodeConversationKey, encodePersonKey } from '../src/core/identity.mjs';
import { openChannelOutbox } from '../src/core/outbox-store.mjs';
import { createLongMemory, normalizeDueDate } from '../src/long-memory.js';

const telegram = { platform: 'telegram', accountId: '41', tenantId: null };
const feishu = { platform: 'feishu', accountId: 'cli_fixture', tenantId: 'tenant_fixture' };
const telegramSource = {
  conversation: { ...telegram, chatType: 'private', chatId: '42', threadId: null },
  actor: { ...telegram, userId: '42' },
};
const feishuSource = {
  conversation: { ...feishu, chatType: 'private', chatId: 'oc_fixture', threadId: null },
  actor: { ...feishu, userId: 'ou_fixture' },
};

function fixture(t, { splitText = (text) => [text], respond } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'channel-reminders-'));
  const today = new Date();
  const yesterday = normalizeDueDate('今天', new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1));
  const dateAt = (hours, minutes = 0) => new Date(
    today.getFullYear(), today.getMonth(), today.getDate(), hours, minutes,
  ).getTime();
  let clock = dateAt(10);
  let proactive = { enabled: true };
  let bindingRevision = null;
  let allowed = true;
  let store;
  let longMemory;
  let reminders;
  let sender;
  const sent = [];
  t.after(() => {
    store?.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function restart() {
    store?.close();
    store = openChannelOutbox(join(stateDir, 'outbox.sqlite'), { now: () => clock });
    longMemory = createLongMemory({ stateDir });
    reminders = createChannelReminders({
      longMemory, now: () => clock, getDeliveryStatus: store.getDeliveryStatus,
      readPolicy({ actor }) {
        return allowed ? { proactive, bindingRevision, policy: { ...actor, enabled: true, allow: { private: [actor.userId] } } } : null;
      },
    });
    sender = createChannelTextSender({
      store, authorize: reminders.authorize, isSensitive: () => false,
      adapterFor: () => ({
        splitText, sendText(input) {
          sent.push(input);
          return respond?.(sent.length) ?? {
            status: 'sent',
            platformMessageId: input.conversation.platform === 'feishu' ? 'om_fixture_' + sent.length : String(sent.length),
          };
        },
      }),
    });
  }
  restart();
  function memory(action, source, args) {
    const result = longMemory.channelMemory(action, { source, conversationKey: encodeConversationKey(source.conversation) }, args);
    assert.equal(result.status, 'ok');
    return result.data.item;
  }
  return {
    promise: (source, text, fields = {}) => memory('remember', source, { text, cat: 'pending', due: '今天', ...fields }),
    edit: (source, itemId, fields) => memory('update', source, { itemId, ...fields }),
    forget: (source, itemId) => memory('forget', source, { itemId }),
    scan(account = telegram) { reminders.scan(account, proactive, sender.submitText); },
    deliver: (account = telegram) => sender.deliverNext(account),
    status: (source, item) => reminders.getStatus(source, item.id, item.due),
    authorize: (...args) => reminders.authorize(...args),
    pending(account = telegram) { return store.claim(account); },
    list(account = telegram) {
      return longMemory.listChannelDueReminders(account, {
        from: yesterday, through: normalizeDueDate('今天', today),
      });
    },
    sent, restart, yesterday,
    setTime: (hours, minutes) => { clock = dateAt(hours, minutes); },
    setPolicy: (config) => { proactive = config; },
    setBinding: (revision) => { bindingRevision = revision; },
    revoke: () => { allowed = false; },
  };
}

test('only an explicitly enabled valid channel reminder policy is usable', () => {
  assert.deepEqual(readChannelReminderPolicy({ enabled: true }), {
    at: '10:00', quiet: [3, 8], maxAgeHours: 24, maxPerScan: 5,
  });
  for (const invalid of [null, [], {}, { enabled: 'true' }, { enabled: true, at: '24:00' },
    { enabled: true, quiet: [2, 25] }, { enabled: true, quiet: [null, 8] },
    { enabled: true, maxAgeHours: 0 }, { enabled: true, maxPerScan: 0 }]) {
    assert.equal(readChannelReminderPolicy(invalid), null);
  }
});

test('due discovery only reads active promises for the account and original private conversation', async (t) => {
  const f = fixture(t);
  const tg = f.promise(telegramSource, 'Telegram private due');
  const fs = f.promise(feishuSource, 'Feishu private due');
  for (const [index, fields] of [{ status: 'done' }, { archived: true }, { outdated: true }].entries()) {
    const item = f.promise(telegramSource, 'excluded ' + index);
    f.edit(telegramSource, item.id, fields);
  }
  f.promise(telegramSource, 'future', { due: '明天' });
  f.promise(telegramSource, 'missing due', { due: null });
  const forgotten = f.promise(telegramSource, 'forgotten');
  f.forget(telegramSource, forgotten.id);
  f.promise({ ...telegramSource, conversation: { ...telegramSource.conversation, chatType: 'group', chatId: '-100123' } }, 'group due');
  f.promise({ ...telegramSource, conversation: { ...telegramSource.conversation, threadId: '7' } }, 'private thread due');
  f.promise({
    conversation: { ...telegramSource.conversation, chatId: telegram.accountId },
    actor: { ...telegramSource.actor, userId: telegram.accountId },
  }, 'bot self due');

  assert.deepEqual(f.list().map(({ id }) => id), [tg.id]);
  assert.deepEqual(f.list(feishu).map(({ id }) => id), [fs.id]);
  f.scan();
  f.scan(feishu);
  await f.deliver();
  await f.deliver(feishu);
  assert.deepEqual(f.sent.map(({ conversation }) => conversation), [telegramSource.conversation, feishuSource.conversation]);
  assert.ok(f.sent[0].text.includes(tg.text));
  assert.ok(f.sent[1].text.includes(fs.text));
});

test('restart, partial and ambiguous outcomes retain one operation without premature completion', async (t) => {
  const f = fixture(t, { splitText: (text) => [text.slice(0, 2), text.slice(2)] });
  const original = f.promise(telegramSource, 'first reminder');
  f.scan();
  f.scan();
  assert.equal(f.status(telegramSource, original).confirmedCount, 0);
  assert.equal(f.status(telegramSource, original).complete, false);
  await f.deliver();
  assert.equal(f.status(telegramSource, original).confirmedCount, 1);
  assert.equal(f.status(telegramSource, original).complete, false);
  f.restart();
  f.scan();
  await f.deliver();
  f.scan();
  assert.equal(await f.deliver(), null);
  assert.equal(f.status(telegramSource, original).complete, true);
  assert.equal(f.sent.length, 2);
  f.edit(telegramSource, original.id, { text: 'edited after completion' });
  f.scan();
  assert.equal(await f.deliver(), null);
  assert.equal(f.status(telegramSource, original).complete, true);

  const ambiguous = f.promise(telegramSource, 'second reminder');
  f.scan();
  const claimed = f.pending();
  assert.ok(claimed.sendId);
  f.restart();
  f.setTime(11);
  f.scan();
  await f.deliver();
  assert.equal(f.status(telegramSource, ambiguous).status, 'unknown');
  assert.equal(f.status(telegramSource, ambiguous).complete, false);
  f.scan();
  assert.equal(await f.deliver(), null);
});

test('the delivery grant rejects stale text, changed binding, wrong source and quotes', async (t) => {
  const f = fixture(t);
  const original = f.promise(telegramSource, 'original');
  f.scan();
  const grant = f.pending();
  assert.match(grant.operationId, /^reminder_[0-9a-f]{64}$/);
  assert.equal(grant.source.actor.userId, telegramSource.actor.userId);
  assert.ok(f.authorize(grant, telegramSource.conversation, { phase: 'deliver', replyTo: null }));
  assert.equal(f.authorize(grant, telegramSource.conversation, { phase: 'deliver', replyTo: {} }), null);
  assert.equal(f.authorize(grant, feishuSource.conversation, { phase: 'deliver', replyTo: null }), null);
  f.setBinding('new-revision');
  assert.equal(f.authorize(grant, telegramSource.conversation, { phase: 'deliver', replyTo: null }), null);
  f.setBinding(null);
  f.edit(telegramSource, original.id, { text: 'changed' });
  assert.equal(f.authorize(grant, telegramSource.conversation, { phase: 'deliver', replyTo: null }), null);
  f.edit(telegramSource, original.id, { text: 'original' });
  f.revoke();
  assert.equal(f.authorize(grant, telegramSource.conversation, { phase: 'deliver', replyTo: null }), null);
});

test('the due window, wrapping quiet hours and per-scan cap are enforced', async (t) => {
  const f = fixture(t);
  const records = [
    f.promise(telegramSource, 'one'), f.promise(telegramSource, 'two'),
    f.promise(telegramSource, 'expired', { due: f.yesterday }),
  ];
  f.setPolicy({ enabled: true, quiet: [22, 11], maxAgeHours: 4, maxPerScan: 1 });
  f.setTime(10, 59);
  f.scan();
  assert.deepEqual(records.map((item) => f.status(telegramSource, item)), [null, null, null]);
  f.setTime(11);
  f.scan();
  assert.equal(records.filter((item) => f.status(telegramSource, item)).length, 1);
  f.scan();
  assert.equal(records.filter((item) => f.status(telegramSource, item)).length, 2);
  assert.equal(f.status(telegramSource, records[2]), null);
  f.setTime(14);
  await f.deliver();
  assert.equal(f.sent.length, 0);
  assert.ok(records.some((item) => f.status(telegramSource, item)?.status === 'cancelled'));
});

function policyFixture({ count = 1, seen = () => null } = {}) {
  const items = Array.from({ length: count }, (_, index) => ({
    source: telegramSource,
    conversationKey: encodeConversationKey(telegramSource.conversation),
    personKey: encodePersonKey(telegramSource.actor),
    id: index.toString(16).padStart(32, '0'), due: '2026-11-29', text: 'original',
  }));
  const reminders = createChannelReminders({
    longMemory: {
      listChannelDueReminders: () => items,
      getChannelReminder: (_, id) => items.find((item) => item.id === id),
    },
    now: () => new Date(2026, 10, 29, 10).getTime(),
    getDeliveryStatus: seen,
    readPolicy: () => ({
      proactive: { enabled: true }, bindingRevision: null,
      policy: { ...telegram, enabled: true, allow: { private: ['42'] } },
    }),
  });
  return { reminders, items };
}

test('rejected submissions consume the round cap while retained operations do not', () => {
  const retained = ['sent', 'unknown', 'pending'];
  let inspected = 0;
  const { reminders, items } = policyFixture({
    count: 10,
    seen: () => inspected < retained.length ? { status: retained[inspected++] } : null,
  });
  const attempts = [];
  const rejected = ['sensitive', 'invalid', 'denied', 'unavailable', 'conflict'];
  reminders.scan(telegram, { enabled: true }, (context) => {
    attempts.push(context);
    return { status: rejected[attempts.length - 1] };
  });
  assert.equal(attempts.length, 5);
  assert.deepEqual(attempts.map(({ source }) => source), Array(5).fill(telegramSource));
  assert.deepEqual(attempts.map(({ authorizationId }) => authorizationId.split('_')[1]),
    items.slice(3, 8).map(({ id }) => id));

  let fullAttempts = 0;
  reminders.scan(telegram, { enabled: true }, () => { fullAttempts += 1; return { status: 'full' }; });
  assert.equal(fullAttempts, 1);
});

test('delivery authorization binds exact stored text even when rendered text is identical', () => {
  const { reminders, items } = policyFixture();
  let context, rendered;
  reminders.scan(telegram, { enabled: true }, (input, _, text) => {
    context = input;
    rendered = text;
    return { status: 'queued' };
  });
  const options = { phase: 'deliver', replyTo: null };
  assert.ok(reminders.authorize(context, telegramSource.conversation, options));
  items[0].text = 'original ';
  assert.equal(reminders.authorize(context, telegramSource.conversation, options), null);
  let editedContext;
  reminders.scan(telegram, { enabled: true }, (input, _, text) => {
    editedContext = input;
    assert.equal(text, rendered);
    return { status: 'queued' };
  });
  assert.equal(editedContext.operationId, context.operationId);
  assert.notEqual(editedContext.authorizationId, context.authorizationId);
  assert.ok(reminders.authorize(editedContext, telegramSource.conversation, options));
});


test('subsequent rounds reach later commitments and wrap past persistently rejected rows', () => {
  const statuses = new Map();
  const { reminders, items } = policyFixture({
    count: 7, seen: (_, operationId) => statuses.get(operationId) ?? null,
  });
  const rounds = [];
  const accepted = [];
  function scan() {
    const attempts = [];
    reminders.scan(telegram, { enabled: true }, (context) => {
      const id = context.authorizationId.split('_')[1];
      attempts.push(id);
      if (items.slice(0, 5).some((item) => item.id === id)) return { status: 'sensitive' };
      statuses.set(context.operationId, { status: 'pending' });
      accepted.push(id);
      return { status: 'queued' };
    });
    rounds.push(attempts);
  }
  scan();
  assert.deepEqual(rounds[0], items.slice(0, 5).map(({ id }) => id));
  assert.deepEqual(accepted, []);
  scan();
  assert.deepEqual(accepted, items.slice(5).map(({ id }) => id));
  assert.deepEqual(rounds[1], [5, 6, 0, 1, 2].map((index) => items[index].id));
  scan();
  assert.deepEqual(rounds[2], [3, 4, 0, 1, 2].map((index) => items[index].id));
  assert.equal(accepted.length, 2);
});
