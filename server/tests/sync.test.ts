import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated database for this test run; Plaid is replaced by a scripted fake.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mani-sync-test-'));
process.env.DATA_DIR = dir;
process.env.PLAID_CLIENT_ID = 'test';
process.env.PLAID_SECRET = 'test';

const { db } = await import('../db.ts');
const { encrypt } = await import('../security.ts');
const { createAccount } = await import('../accounts.ts');
const { syncConnection, connectionsToRetrySoon } = await import('../banks.ts');
const { accountBalances, saveTransaction } = await import('../txns.ts');
const { addDays, todayISO } = await import('../../shared/util.ts');

const today = todayISO();
const connId = Number(
  db.prepare(`INSERT INTO connections (provider, institution, item_id, secret_enc, cursor) VALUES ('plaid', 'Test Bank', 'item1', ?, 'c0')`).run(encrypt('access-token'))
    .lastInsertRowid,
);
db.prepare(`INSERT INTO external_accounts (connection_id, external_id, name) VALUES (?, 'ext1', 'Card')`).run(connId);
const acct = createAccount({ name: 'Card', type: 'checking', balance: 0, connectionId: connId, externalId: 'ext1', importStart: addDays(today, -60) });
// The one-time re-read that fills in bank details has its own test below; keep it out of the others.
const { setSetting: setFlag } = await import('../db.ts');
setFlag(`plaid_details_filled_${connId}`, 'test');

type Page = { added?: any[]; modified?: any[]; removed?: any[]; has_more?: boolean; next_cursor: string; transactions_update_status?: string };
let script: (Page | { status: number; body: any } | Error)[] = [];
const cursorsSeen: (string | undefined)[] = [];
globalThis.fetch = (async (url: string, init: any) => {
  if (String(url).endsWith('/accounts/get')) return new Response(JSON.stringify({ accounts: [] }));
  cursorsSeen.push(JSON.parse(init.body).cursor);
  const next = script.shift();
  if (!next) throw new Error('unexpected Plaid call');
  if (next instanceof Error) throw next;
  if ('status' in next) return new Response(JSON.stringify(next.body), { status: next.status });
  return new Response(JSON.stringify({ added: [], modified: [], removed: [], has_more: false, transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE', ...next }));
}) as any;

const txn = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
  transaction_id: id,
  account_id: 'ext1',
  date: addDays(today, -2),
  amount,
  name: 'Shop ' + id,
  pending: false,
  ...extra,
});
const imported = () => (db.prepare(`SELECT import_id FROM transactions WHERE import_id IS NOT NULL ORDER BY import_id`).all() as { import_id: string }[]).map((r) => r.import_id);
const cursor = () => (db.prepare(`SELECT cursor FROM connections WHERE id = ?`).get(connId) as { cursor: string | null }).cursor;

test('imports every posted transaction across pages and skips pending ones', async () => {
  script = [
    { added: [txn('a', 10), txn('p', 5, { pending: true })], has_more: true, next_cursor: 'c1' },
    { added: [txn('b', 20)], next_cursor: 'c2' },
  ];
  const r = await syncConnection(connId);
  assert.equal(r.imported, 2);
  assert.deepEqual(imported(), ['plaid:a', 'plaid:b']);
  assert.equal(cursor(), 'c2');
});

test('a "modified" transaction we never had is imported, not dropped', async () => {
  script = [{ modified: [txn('m', 7), txn('a', 11)], next_cursor: 'c3' }];
  await syncConnection(connId);
  assert.deepEqual(imported(), ['plaid:a', 'plaid:b', 'plaid:m']);
  const a = db.prepare(`SELECT amount FROM transactions WHERE import_id = 'plaid:a'`).get() as { amount: number };
  assert.equal(a.amount, -1100);
});

test('re-reading the same data never duplicates', async () => {
  script = [{ added: [txn('a', 11), txn('b', 20), txn('m', 7)], next_cursor: 'c4' }];
  const r = await syncConnection(connId);
  assert.equal(r.imported, 0);
  assert.equal(imported().length, 3);
});

test('rides out a Plaid outage mid-sync without losing the page', async () => {
  script = [{ status: 500, body: { error_code: 'INTERNAL_SERVER_ERROR' } }, new Error('socket hang up'), { added: [txn('c', 3)], next_cursor: 'c5' }];
  const r = await syncConnection(connId);
  assert.equal(r.imported, 1);
  assert.equal(cursor(), 'c5');
});

test('a failed sync keeps the old cursor and is queued for an early retry', async () => {
  script = [{ status: 400, body: { error_code: 'INSTITUTION_DOWN', error_message: 'bank is down' } }];
  await assert.rejects(syncConnection(connId));
  assert.equal(cursor(), 'c5');
  assert.deepEqual(connectionsToRetrySoon(), [connId]);
  script = [{ added: [txn('d', 4)], next_cursor: 'c6' }];
  await syncConnection(connId);
  assert.deepEqual(connectionsToRetrySoon(), []);
  assert.ok(imported().includes('plaid:d'));
});

test('needing a new sign-in is flagged, not retried in a loop', async () => {
  script = [{ status: 400, body: { error_code: 'ITEM_LOGIN_REQUIRED', error_message: 'login required' } }];
  await assert.rejects(syncConnection(connId));
  assert.deepEqual(connectionsToRetrySoon(), []);
  assert.equal((db.prepare(`SELECT status FROM connections WHERE id = ?`).get(connId) as { status: string }).status, 'reauth');
});

test('a cursor Plaid rejects restarts from the beginning', async () => {
  cursorsSeen.length = 0;
  script = [
    { status: 400, body: { error_code: 'INVALID_FIELD', error_message: 'cursor not associated with access_token' } },
    { added: [txn('a', 11), txn('e', 9)], next_cursor: 'c7' },
  ];
  const r = await syncConnection(connId);
  assert.deepEqual(cursorsSeen, ['c6', undefined]);
  assert.equal(r.imported, 1);
  assert.equal(cursor(), 'c7');
});

test('unfinished bank history is checked again soon', async () => {
  script = [{ next_cursor: 'c8', transactions_update_status: 'INITIAL_UPDATE_COMPLETE' }];
  await syncConnection(connId);
  assert.deepEqual(connectionsToRetrySoon(), [connId]);
  script = [{ next_cursor: 'c9' }];
  await syncConnection(connId);
  assert.deepEqual(connectionsToRetrySoon(), []);
});

test('review count is unapproved plus uncategorized, counted once each', () => {
  const review = () => accountBalances().find((b) => b.id === acct.id)!.review;
  const n = imported().length; // all imported are unapproved (and uncategorized): each counts once
  assert.equal(review(), n);
  // An approved manual transaction with no category also needs review.
  saveTransaction({ accountId: acct.id, date: today, amount: -500, payeeName: 'Cash', categoryId: null, memo: '', cleared: 'cleared', approved: true } as any);
  assert.equal(review(), n + 1);
  db.prepare(`UPDATE transactions SET approved = 1 WHERE import_id IS NOT NULL`).run();
  assert.equal(review(), n + 1); // still uncategorized
  const cat = (db.prepare(`SELECT id FROM categories WHERE kind NOT IN ('cc_payment','income') LIMIT 1`).get() as { id: number }).id;
  db.prepare(`UPDATE transactions SET category_id = ? WHERE account_id = ?`).run(cat, acct.id);
  assert.equal(review(), 0);
});

// ---- the same transaction arriving from two sources (bank link + a file from the bank's website) ----

const { importTransactions } = await import('../txns.ts');
const rowsWith = (cents: number) => (db.prepare(`SELECT id, import_id, date FROM transactions WHERE account_id = ? AND amount = ? ORDER BY id`).all(acct.id, cents) as { id: number; import_id: string; date: string }[]);
const fileRow = (id: string, cents: number, daysAgo: number) => ({ importId: `csv:${id}`, date: addDays(today, -daysAgo), amount: cents, payeeName: 'FILE ' + id });

test('a file from the bank fills gaps without doubling what the bank link already brought in', async () => {
  script = [{ added: [txn('f1', 31.11, { date: addDays(today, -6) }), txn('f2', 42.22, { date: addDays(today, -4) })], next_cursor: 'f-1' }];
  await syncConnection(connId);

  // The file has both of those (one dated a day later) plus a third the bank link never delivered.
  const file = [fileRow('one', -3111, 5), fileRow('two', -4222, 4), fileRow('gap', -5333, 3)];
  const r = importTransactions(acct.id, file);
  assert.deepEqual([r.imported, r.paired, r.skipped], [1, 2, 0]);
  assert.equal(rowsWith(-3111).length, 1);
  assert.equal(rowsWith(-4222).length, 1);
  assert.deepEqual(rowsWith(-5333).map((x) => x.import_id), ['csv:gap']);

  const again = importTransactions(acct.id, file);
  assert.deepEqual([again.imported, again.paired, again.skipped], [0, 0, 3], 'the same file a second time changes nothing');
});

test('two equal charges in a file need two transactions: only one pairs with the single one already here', async () => {
  script = [{ added: [txn('eq1', 14.05, { date: addDays(today, -5) })], next_cursor: 'f-2' }];
  await syncConnection(connId);
  const r = importTransactions(acct.id, [fileRow('eq-a', -1405, 5), fileRow('eq-b', -1405, 6)]);
  assert.deepEqual([r.imported, r.paired], [1, 1]);
  assert.equal(rowsWith(-1405).length, 2);
});

test('when the bank link delivers late what a file already added, it is recognised, even on a full re-read', async () => {
  script = [{ added: [txn('late', 53.33, { date: addDays(today, -3) })], next_cursor: 'f-3' }];
  const r = await syncConnection(connId);
  assert.equal(r.imported, 0);
  assert.equal(rowsWith(-5333).length, 1, 'not added a second time');

  // A different, later charge of the same amount is a new transaction, not the same one again.
  script = [{ added: [txn('late', 53.33, { date: addDays(today, -3) }), txn('other', 53.33, { date: addDays(today, -1) })], next_cursor: 'f-4' }];
  const r2 = await syncConnection(connId);
  assert.equal(r2.imported, 1);
  assert.equal(rowsWith(-5333).length, 2);
});

test('same-source records never pair, and far-apart dates never pair', async () => {
  script = [{ added: [txn('s1', 9.99, { date: addDays(today, -3) }), txn('s2', 9.99, { date: addDays(today, -3) })], next_cursor: 'f-5' }];
  const r = await syncConnection(connId);
  assert.equal(r.imported, 2, 'two identical charges from the bank link are two transactions');
  const far = importTransactions(acct.id, [fileRow('far', -999, 20)]);
  assert.deepEqual([far.imported, far.paired], [1, 0]);
});

test('a transaction the bank link withdraws is kept when a file confirmed it', async () => {
  script = [{ added: [txn('w1', 61.01), txn('w2', 62.02)], next_cursor: 'f-6' }];
  await syncConnection(connId);
  importTransactions(acct.id, [fileRow('w1', -6101, 2)]); // only w1 is confirmed by the file
  script = [{ removed: [{ transaction_id: 'w1' }, { transaction_id: 'w2' }], next_cursor: 'f-7' }];
  await syncConnection(connId);
  assert.equal(rowsWith(-6101).length, 1, 'confirmed by the file: kept');
  assert.equal(rowsWith(-6202).length, 0, 'unconfirmed and unapproved: removed as before');
});

// ---- everything else the bank says about a transaction ----

const { plaidDetails } = await import('../banks.ts');
const detailsOf = (importId: string) => JSON.parse((db.prepare(`SELECT import_details d FROM transactions WHERE import_id = ?`).get(importId) as { d: string | null }).d ?? 'null');

test("the bank's own wording and extra details are kept, not just the tidied merchant name", async () => {
  const etsy = txn('etsy', 18.5, {
    name: 'Etsy.com*ThirdLayerCo',
    merchant_name: 'Thirdlayerco',
    original_description: 'ETSY.COM*THIRDLAYERCO 718-8557955 NY',
    counterparties: [{ name: 'Thirdlayerco', type: 'merchant' }, { name: 'Etsy', type: 'marketplace' }],
    personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES' },
    payment_channel: 'online',
    location: { city: 'Brooklyn', region: 'NY' },
    website: 'etsy.com',
    authorized_date: addDays(today, -3),
  });
  assert.deepEqual(plaidDetails(etsy), {
    description: 'ETSY.COM*THIRDLAYERCO 718-8557955 NY',
    merchant: 'Thirdlayerco',
    others: ['Etsy (Marketplace)'],
    category: 'General merchandise · Online marketplaces',
    channel: 'online',
    location: 'Brooklyn, NY',
    website: 'etsy.com',
    authorized: addDays(today, -3),
  });
  assert.deepEqual(plaidDetails(txn('bare', 1)), { description: 'Shop bare' }, 'nothing is invented when the bank says little');

  script = [{ added: [etsy], next_cursor: 'd-1' }];
  await syncConnection(connId);
  assert.equal(detailsOf('plaid:etsy').description, 'ETSY.COM*THIRDLAYERCO 718-8557955 NY');
  assert.deepEqual(detailsOf('plaid:etsy').others, ['Etsy (Marketplace)']);
});

test('older transactions get their details filled in once, and nothing else about them changes', async () => {
  db.prepare(`DELETE FROM settings WHERE key = ?`).run(`plaid_details_filled_${connId}`);
  db.prepare(`UPDATE transactions SET import_details = NULL WHERE import_id = 'plaid:a'`).run(); // as if imported before details were kept
  const before = db.prepare(`SELECT COUNT(*) n, SUM(amount) total FROM transactions`).get();
  script = [
    { next_cursor: 'd-2' }, // the normal sync: nothing new
    // the one-time re-read of everything: one we have, one the user has deleted since
    { added: [txn('a', 11, { original_description: 'SHOP A #123 AUSTIN TX' }), txn('gone-by-hand', 99)], next_cursor: 'ignored' },
  ];
  await syncConnection(connId);
  assert.equal(detailsOf('plaid:a').description, 'SHOP A #123 AUSTIN TX');
  assert.deepEqual(db.prepare(`SELECT COUNT(*) n, SUM(amount) total FROM transactions`).get(), before, 'nothing added back, nothing removed');
  assert.equal(cursor(), 'd-2', 'the re-read does not disturb where the next sync resumes');

  script = [{ next_cursor: 'd-3' }];
  await syncConnection(connId);
  assert.equal(script.length, 0, 'the re-read happens only once');
});
