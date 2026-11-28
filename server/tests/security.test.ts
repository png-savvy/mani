import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated database for this test run.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mani-sec-'));
process.env.DATA_DIR = dir;

const { loginThrottleMs, recordLoginFailure, clearLoginFailures, verifyPassword, hashPassword, setPassword, setupCode, setupCodeMatches, isSetUp, checkLoginPassword, LoginBusyError, isAuthed } =
  await import('../security.ts');
const totp = await import('../totp.ts');
const { getSetting, setSetting } = await import('../db.ts');

test('password hashing round-trips and rejects wrong passwords', async () => {
  const stored = await hashPassword('correct horse');
  assert.equal(await verifyPassword('correct horse', stored), true);
  assert.equal(await verifyPassword('wrong', stored), false);
  assert.equal(await verifyPassword('x', 'scrypt$broken'), false, 'a damaged stored hash is a mismatch, not a crash');
});

test('the first password needs the setup code, which stops working afterwards', async () => {
  assert.equal(isSetUp(), false);
  const code = setupCode()!;
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(setupCode(), code, 'the same code survives a restart (it is read back from the data folder)');
  assert.equal(setupCodeMatches(''), false);
  assert.equal(setupCodeMatches('AAAA-AAAA-AAAA'), false);
  assert.equal(setupCodeMatches(code.toLowerCase().replace(/-/g, ' ')), true, 'typing style does not matter');
  await setPassword('correct horse');
  assert.equal(setupCode(), null);
  assert.equal(setupCodeMatches(code), false);
  assert.equal(fs.existsSync(path.join(dir, 'setup-code.txt')), false);
});

test('password checks run one at a time and a full line turns newcomers away', async () => {
  let running = 0;
  let peak = 0;
  const timer = setInterval(() => {}, 1); // keeps the event loop observable while hashes run off-thread
  const checks = Array.from({ length: 8 }, (_, i) =>
    (async () => {
      const p = checkLoginPassword(i === 3 ? 'correct horse' : 'nope');
      running++;
      peak = Math.max(peak, running);
      const r = await p;
      running--;
      return r;
    })(),
  );
  await assert.rejects(checkLoginPassword('nope'), LoginBusyError, 'ninth simultaneous attempt is refused');
  const results = await Promise.all(checks);
  clearInterval(timer);
  assert.deepEqual(results, [false, false, false, true, false, false, false, false]);
  assert.equal(await checkLoginPassword('correct horse'), true, 'the line frees up again');
});

test('a malformed cookie means "not signed in", not a server error', () => {
  assert.equal(isAuthed({ headers: { cookie: 'mani_sid=%E0%A4%A; other=%' } } as never), false);
});

test('wrong two-step codes lock out for longer each time, and the lock survives a restart', () => {
  const { secret } = totp.beginSetup();
  const now = Math.floor(Date.now() / 30000);
  assert.ok(totp.confirmSetup(totp.totpCode(secret, now)));
  const wrong = () => totp.verifySecondFactor('zzzzz-zzzzz').ok;

  for (let i = 0; i < 4; i++) assert.equal(wrong(), false);
  assert.equal(totp.codeAttemptsBlocked(), false, 'four mistakes are allowed');
  wrong();
  assert.equal(totp.codeAttemptsBlocked(), true, 'the fifth locks');
  assert.ok(totp.codeLockMinutes() <= 15);
  assert.ok(getSetting('totp_fail_state'), 'kept in the database, not in memory');
  assert.equal(totp.verifySecondFactor(totp.totpCode(secret, now + 1)).ok, false, 'even a correct code is refused while locked');

  // Pretend the first lock ran out; the next one is twice as long.
  const expire = () => {
    const s = JSON.parse(getSetting('totp_fail_state')!);
    s.lockUntil = Date.now() - 1;
    setSetting('totp_fail_state', JSON.stringify(s));
  };
  expire();
  for (let i = 0; i < 5; i++) wrong();
  assert.ok(totp.codeLockMinutes() > 15 && totp.codeLockMinutes() <= 30);
  for (let n = 0; n < 12; n++) {
    expire();
    for (let i = 0; i < 5; i++) wrong();
  }
  assert.ok(totp.codeLockMinutes() <= 24 * 60, 'never longer than a day');

  // A correct code after the lock clears the record.
  expire();
  assert.equal(totp.verifySecondFactor(totp.totpCode(secret, now + 1)).ok, true);
  assert.equal(getSetting('totp_fail_state'), null);
  totp.disableTwoFactor();
});

test('global login throttle ramps with failures and ignores the apparent IP', () => {
  assert.equal(loginThrottleMs(), 0, 'no delay before any failures');

  // The first few failures stay instant (normal mistypes).
  for (let i = 0; i < 5; i++) recordLoginFailure('1.1.1.1');
  assert.equal(loginThrottleMs(), 0, 'first 5 failures are free');

  // Rotating the IP (as an X-Forwarded-For spoof would) must NOT reset the global counter.
  for (let i = 0; i < 10; i++) recordLoginFailure(`10.0.0.${i}`);
  const delay = loginThrottleMs();
  assert.ok(delay > 0, 'sustained guessing is throttled regardless of IP');

  // More failures => more delay, up to the ceiling.
  for (let i = 0; i < 50; i++) recordLoginFailure(`10.1.0.${i}`);
  assert.ok(loginThrottleMs() >= delay, 'delay grows with more failures');
  assert.ok(loginThrottleMs() <= 5000, 'delay is capped so a real login never stalls for long');
});

test('clearing one IP does not wipe the global attack record', () => {
  clearLoginFailures('1.1.1.1');
  assert.ok(loginThrottleMs() > 0, 'a successful login from one IP leaves the global window intact');
});
