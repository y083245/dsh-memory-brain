import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { encodeConversationKey } from '../src/core/identity.mjs';
import { createLongMemory } from '../src/long-memory.js';
import { startChannelHost } from '../src/runtime/channel-host.mjs';

const FEISHU = { platform: 'feishu', accountId: 'cli_fixture', tenantId: 'tenant_fixture' };
const TELEGRAM = { platform: 'telegram', accountId: '41', tenantId: null };
const ACCOUNTS = [FEISHU, TELEGRAM];
const proactive = { enabled: true, at: '00:00', quiet: [0, 0] };
const privateSource = (account) => ({
  actor: { ...account, userId: account === FEISHU ? 'ou_fixture' : '42' },
  conversation: {
    ...account, chatType: 'private', chatId: account === FEISHU ? 'oc_fixture' : '42', threadId: null,
  },
});

async function eventually(read, accepts = Boolean) {
  const end = performance.now() + 5_000;
  do {
    const value = read();
    if (accepts(value)) return value;
    await pause(10);
  } while (performance.now() < end);
  assert.fail('Reminder fixture did not reach the expected state');
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'channel-reminder-runtime-'));
  const stateDir = join(dir, 'channels');
  const memoryDir = join(dir, 'memory');
  let longMemory = createLongMemory({ stateDir: memoryDir });
  const channels = {
    textTools: false,
    feishu: { enabled: true, allow: { private: ['ou_fixture'] }, proactive: { ...proactive } },
    telegram: { enabled: true, allow: { private: ['42'] }, proactive: { ...proactive } },
  };
  const today = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const due = [today.getFullYear(), pad(today.getMonth() + 1), pad(today.getDate())].join('-');
  const noon = today.setHours(12, 0, 0, 0);
  const clock = { now: noon };
  const contacts = { feishu: privateSource(FEISHU), telegram: privateSource(TELEGRAM) };
  const sent = [];
  const multipart = new Set();
  const afterSend = new Map();
  const gated = [];
  let host;

  const unexpectedDsh = () => assert.fail('Reminders must not dispatch a DSH turn');
  const api = {
    workspace: { create: unexpectedDsh },
    sessions: { create: unexpectedDsh, prompt: unexpectedDsh },
  };

  t.after(async () => {
    for (const release of gated) release();
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function launch({ enableTextTools = false } = {}) {
    const restarting = !!host;
    if (restarting) {
      await host.close();
      longMemory = createLongMemory({ stateDir: memoryDir });
    }
    channels.textTools = enableTextTools;
    host = await startChannelHost({
      api, stateDir, workspacePath: dir, longMemory, enableTextTools,
      readConfig: () => ({ channels }), canRunTurns: () => false,
      isSensitive: () => false, intervalMs: 15,
      reminderNow: () => clock.now, reminderIntervalMs: 15,
    });
    assert.equal(typeof host.getPromiseReminderStatus, 'function');
    for (const account of ACCOUNTS) {
      const registration = host.registerAccount(account, {
        adapter: {
          splitText(text) {
            if (!multipart.has(account.platform)) return [text];
            const split = Math.floor(text.length / 2);
            return [text.slice(0, split), text.slice(split)];
          },
          async sendText(request) {
            const index = sent.push(request);
            const result = await afterSend.get(account.platform)?.(request);
            return result ?? { status: 'sent', platformMessageId: account === FEISHU ? `om_fixture_${index}` : String(index) };
          },
        },
      });
      if (!restarting) {
        const source = contacts[account.platform];
        const messageId = account === FEISHU ? 'om_fixture_inbound' : '1';
        const event = {
          ...source, kind: 'message', senderType: 'human', trigger: 'directed', text: 'Hi',
          occurredAt: clock.now, deliveryRef: account === FEISHU ? 'evt_fixture' : '1',
          message: { conversation: source.conversation, platformChatId: source.conversation.chatId, messageId },
        };
        if (account === FEISHU) {
          assert.equal(registration.accept(event).status, 'durableAccepted');
        } else {
          const poller = registration.startPolling();
          assert.equal(poller.acceptBatch([event], poller.readCheckpoint()).results[0].status, 'durableAccepted');
        }
      }
    }
    return host;
  }

  function remember(source, text) {
    const context = { conversationKey: encodeConversationKey(source.conversation), source };
    const saved = longMemory.channelMemory('remember', context, { cat: 'pending', text, due });
    assert.equal(saved.status, 'ok');
    return saved.data.item;
  }

  function update(source, itemId, args) {
    const context = { conversationKey: encodeConversationKey(source.conversation), source };
    assert.equal(longMemory.channelMemory('update', context, { itemId, ...args }).status, 'ok');
  }

  function status(source, item) {
    return host.getPromiseReminderStatus(source, item.id, due);
  }

  function blockNextReceipt() {
    return new Promise((resolve) => gated.push(resolve));
  }

  return { launch, channels, clock, contacts, sent, multipart, afterSend, remember, update, status, blockNextReceipt, gated };
}

test('private reminders go to the original chat and require every receipt across restart', async (t) => {
  const { launch, contacts, sent, multipart, afterSend, remember, status, blockNextReceipt, gated } = fixture(t);
  const { feishu, telegram } = contacts;
  multipart.add('feishu');
  const pendingReceipt = blockNextReceipt();
  let feishuCalls = 0;
  afterSend.set('feishu', () => {
    if (++feishuCalls === 2) return pendingReceipt;
  });
  const visit = remember(feishu, 'Visit the library');
  const meeting = remember(telegram, 'Confirm the meeting');

  const firstHost = await launch();
  assert.equal(firstHost.toolCredentials, null);
  const endpoints = [feishu, telegram].map((source) => ({
    ...source, bindingRevision: firstHost.privateBindings.resolve(source).bindingRevision,
  }));
  assert.equal(firstHost.privateBindings.link(endpoints).status, 'linked');

  await eventually(() => feishuCalls === 2);
  const partial = status(feishu, visit);
  assert.equal(partial.confirmedCount, 1);
  assert.equal(partial.complete, false);
  assert.equal(status(telegram, visit), null);

  const feishuRequests = sent.filter(({ conversation }) => conversation.platform === 'feishu');
  assert.equal(feishuRequests.length, 2);
  assert.match(feishuRequests.map(({ text }) => text).join(''), /Visit the library/);
  assert.ok(feishuRequests.every(({ conversation, replyToMessageId }) =>
    conversation.chatId === feishu.conversation.chatId && replyToMessageId === null));
  assert.notEqual(feishuRequests[0].sendId, feishuRequests[1].sendId);

  gated[0]();
  await eventually(() => status(feishu, visit), (delivery) => delivery?.complete);
  await eventually(() => status(telegram, meeting), (delivery) => delivery?.complete);
  assert.equal(status(feishu, visit).confirmedCount, 2);
  assert.deepEqual(sent.find(({ conversation }) => conversation.platform === 'telegram').conversation, telegram.conversation);

  const sentBeforeRestart = sent.length;
  const restarted = await launch({ enableTextTools: true });
  assert.ok(restarted.toolCredentials);
  const next = remember(telegram, 'Bring the document');
  await eventually(() => status(telegram, next), (delivery) => delivery?.complete);
  assert.equal(status(feishu, visit).complete, true);
  assert.equal(status(telegram, meeting).complete, true);
  assert.equal(sent.length, sentBeforeRestart + 1);
  assert.match(sent.at(-1).text, /Bring the document/);
});

for (const [change, invalidate] of [
  ['editing an in-flight promise', ({ update }, source, item) => {
    update(source, item.id, { text: 'Call at the new number' });
  }],
  ['revoking access to an in-flight promise', ({ channels }, source) => {
    channels.feishu.deny = { private: [source.actor.userId] };
  }],
]) {
  test(`${change} stops the queued remainder`, async (t) => {
    const f = fixture(t);
    const { feishu } = f.contacts;
    f.multipart.add('feishu');
    const item = f.remember(feishu, 'Call at the old number');
    f.afterSend.set('feishu', () => invalidate(f, feishu, item));
    await f.launch();

    const incomplete = await eventually(() => f.status(feishu, item), (delivery) => delivery?.status === 'cancelled');
    assert.equal(incomplete.confirmedCount, 1);
    assert.equal(incomplete.complete, false);
    assert.equal(f.sent.length, 1);
  });
}

test('a partial unknown delivery survives restart without replay', async (t) => {
  const { launch, contacts, multipart, sent, afterSend, remember, status } = fixture(t);
  const { telegram } = contacts;
  multipart.add('telegram');
  let attempts = 0;
  afterSend.set('telegram', () => {
    if (++attempts === 2) return { status: 'unknown' };
  });
  const item = remember(telegram, 'Follow up with the organizer');
  await launch();

  const unknown = await eventually(() => status(telegram, item), (delivery) => delivery?.status === 'unknown');
  assert.equal(unknown.confirmedCount, 1);
  assert.equal(unknown.complete, false);
  assert.equal(sent.length, 2);

  await launch();
  multipart.delete('telegram');
  const next = remember(telegram, 'Reserve a seat');
  await eventually(() => status(telegram, next), (delivery) => delivery?.complete);
  assert.deepEqual(status(telegram, item), unknown);
  assert.equal(sent.length, 3);
  assert.match(sent.at(-1).text, /Reserve a seat/);
});

test('live opt-in and quiet hours apply independently to each channel', async (t) => {
  const { launch, channels, clock, contacts, sent, remember, status } = fixture(t);
  const { feishu, telegram } = contacts;
  delete channels.feishu.proactive;
  delete channels.telegram.proactive;
  const first = remember(feishu, 'Check Feishu notes');
  const second = remember(telegram, 'Check Telegram notes');
  const host = await launch();

  channels.telegram.proactive = { ...proactive };
  host.reload();
  await eventually(() => status(telegram, second), (delivery) => delivery?.complete);
  assert.equal(status(feishu, first), null);
  assert.equal(sent.length, 1);

  channels.feishu.proactive = { ...proactive, quiet: [11, 13] };
  host.reload();
  const sentinel = remember(telegram, 'Check the agenda');
  await eventually(() => status(telegram, sentinel), (delivery) => delivery?.complete);
  assert.equal(status(feishu, first), null);

  clock.now += 2 * 60 * 60 * 1_000;
  await eventually(() => status(feishu, first), (delivery) => delivery?.complete);
  assert.equal(sent.length, 3);
});
