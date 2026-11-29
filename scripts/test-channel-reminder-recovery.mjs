import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createChannelReminders } from '../src/core/channel-reminders.mjs';
import { encodeConversationKey } from '../src/core/identity.mjs';
import { openChannelInbox } from '../src/core/inbox-store.mjs';
import { openChannelOutbox } from '../src/core/outbox-store.mjs';
import { createLongMemory } from '../src/long-memory.js';
import { startChannelHost } from '../src/runtime/channel-host.mjs';

const ACCOUNT = { platform: 'telegram', accountId: '41', tenantId: null };
const SOURCE = {
  actor: { ...ACCOUNT, userId: '42' },
  conversation: { ...ACCOUNT, chatType: 'private', chatId: '42', threadId: null },
};

async function eventually(read, accept = Boolean) {
  const end = performance.now() + 5_000;
  do {
    const value = read();
    if (accept(value)) return value;
    await pause(10);
  } while (performance.now() < end);
  assert.fail('Cold reminder recovery did not reach the expected state');
}

async function fixture(t, {
  enabled = false, enableTextTools = false, quiet = [0, 0], mixedQueue = false, configReadFails = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'channel-reminder-recovery-'));
  const stateDir = join(dir, 'channels');
  mkdirSync(stateDir, { mode: 0o700 });
  const longMemory = createLongMemory({ stateDir: join(dir, 'memory') });
  const today = new Date();
  const now = today.setHours(12, 0, 0, 0);
  const proactive = { enabled: true, at: '00:00', quiet: [0, 0] };
  const accountPolicy = { ...ACCOUNT, enabled: true, allow: { private: ['42'] } };
  const memoryContext = { source: SOURCE, conversationKey: encodeConversationKey(SOURCE.conversation) };
  const saved = longMemory.channelMemory('remember', memoryContext, {
    cat: 'pending', text: 'Original appointment', due: '今天',
  });
  assert.equal(saved.status, 'ok');
  const due = saved.data.item.due;
  const store = openChannelOutbox(join(stateDir, 'outbox.sqlite'));
  if (mixedQueue) {
    assert.equal(store.enqueue({
      operationId: 'tool_legacy_fixture', authorizationId: 'revoked_grant',
      source: SOURCE, conversation: SOURCE.conversation, segments: ['Legacy tool row'],
    }).status, 'queued');
  }
  const reminders = createChannelReminders({
    longMemory, now: () => now,
    readPolicy: () => ({ policy: accountPolicy, proactive, bindingRevision: null }),
    getDeliveryStatus: store.getDeliveryStatus,
  });
  reminders.scan(ACCOUNT, proactive, (context, conversation, text) =>
    store.enqueue({ ...context, conversation, segments: [text] }));
  const seededStatus = reminders.getStatus(SOURCE, saved.data.item.id, due);
  assert.equal(seededStatus.status, 'pending');
  store.close();
  if (mixedQueue) {
    const inbox = openChannelInbox(join(stateDir, 'inbox.sqlite'), { archive: longMemory.channelArchive });
    try {
      const poller = inbox.bind(ACCOUNT, () => accountPolicy).startPolling();
      const result = poller.acceptBatch([{
        ...SOURCE, kind: 'message', senderType: 'human', trigger: 'directed',
        text: 'Legacy inbound row', occurredAt: now, deliveryRef: '1',
        message: { conversation: SOURCE.conversation, platformChatId: '42', messageId: '1' },
      }], poller.readCheckpoint());
      assert.equal(result.results[0].status, 'durableAccepted');
    } finally { inbox.close(); }
  }
  const channels = {
    textTools: enableTextTools,
    telegram: { enabled, allow: { private: ['42'] }, proactive: { ...proactive, quiet } },
  };
  const sent = [];
  const controls = { configReadFails };
  const unexpectedDsh = () => assert.fail('Reminder recovery cannot dispatch DSH turns');
  const host = await startChannelHost({
    stateDir, workspacePath: dir, longMemory, enableTextTools,
    api: { workspace: { create: unexpectedDsh }, sessions: { create: unexpectedDsh } },
    readConfig: () => {
      if (controls.configReadFails === 'null') return null;
      if (controls.configReadFails) throw new Error('Transient config read fixture');
      return { channels };
    }, canRunTurns: () => false,
    isSensitive: () => false, intervalMs: 10, reminderNow: () => now,
    // Keep the production cadence: configuration changes must reset this.
    reminderIntervalMs: 60_000,
  });
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const status = () => host.getPromiseReminderStatus(SOURCE, saved.data.item.id, due);
  function register(account = ACCOUNT) {
    return host.registerAccount(account, {
      adapter: {
        splitText: (text) => [text],
        async sendText(request) {
          sent.push(request);
          return { status: 'sent', platformMessageId: String(sent.length) };
        },
      },
    });
  }
  function pendingInbox() {
    const inbox = openChannelInbox(join(stateDir, 'inbox.sqlite'));
    try { return inbox.bind(ACCOUNT, () => accountPolicy).pending(); }
    finally { inbox.close(); }
  }
  return { host, channels, sent, status, register, longMemory, memoryContext, due, controls, pendingInbox };
}

for (const enableTextTools of [false, true]) {
  test('cold disabled platform cancels queued reminders without an adapter; text tools ' + enableTextTools, async (t) => {
    const f = await fixture(t, { enableTextTools });
    await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
    assert.deepEqual(f.sent, []);
  });
}

test('cold enabled platform preserves reminders until its adapter is verified', async (t) => {
  const f = await fixture(t, { enabled: true });
  await pause(80);
  assert.equal(f.host.platformState('telegram'), 'awaiting_adapter');
  assert.equal(f.status().status, 'pending');
  assert.deepEqual(f.sent, []);
  f.register();
  await eventually(f.status, (delivery) => delivery?.complete);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].conversation, SOURCE.conversation);
});

test('cold waiting platform cancels queued reminders when explicitly disabled', async (t) => {
  const f = await fixture(t, { enabled: true });
  await pause(60);
  assert.equal(f.status().status, 'pending');
  f.channels.telegram.enabled = false;
  f.host.reload();
  await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
  assert.deepEqual(f.sent, []);
});

test('verified replacement cancels the original account reminder without sending it', async (t) => {
  const f = await fixture(t, { enabled: true });
  await pause(60);
  assert.equal(f.status().status, 'pending');
  f.register({ ...ACCOUNT, accountId: '43' });
  await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
  assert.deepEqual(f.sent, []);
});

test('changing quiet settings in place resets the default reminder scan cooldown', async (t) => {
  const f = await fixture(t, { enabled: true, quiet: [11, 13] });
  // The seeded row is unrelated to this scan test and will cancel in quiet hours.
  f.register();
  await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
  const saved = f.longMemory.channelMemory('remember', f.memoryContext, {
    cat: 'pending', text: 'Appointment created after the first scan', due: f.due,
  });
  assert.equal(saved.status, 'ok');
  await pause(40);
  assert.deepEqual(f.sent, []);
  f.channels.telegram.proactive.quiet[0] = 0;
  f.channels.telegram.proactive.quiet[1] = 0;
  f.host.reload();
  await eventually(() => f.sent.length === 1);
  assert.match(f.sent[0].text, /Appointment created after the first scan/);
});

test('cold disabled mixed queue preserves the legacy tool row when text tools are hosted', async (t) => {
  const f = await fixture(t, { enableTextTools: true, mixedQueue: true });
  await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
  assert.equal(f.host.getDeliveryStatus(ACCOUNT, 'tool_legacy_fixture').status, 'pending');
  assert.equal(f.pendingInbox().length, 1);
  assert.deepEqual(f.sent, []);
});

for (const configReadFails of [true, 'null']) {
  test('cold reminder recovery waits for unreadable config: ' + configReadFails, async (t) => {
    const f = await fixture(t, { configReadFails });
    await pause(70);
    assert.equal(f.status().status, 'pending');
    f.controls.configReadFails = false;
    f.host.reload();
    await eventually(f.status, (delivery) => delivery?.status === 'cancelled');
    assert.deepEqual(f.sent, []);
  });
}
