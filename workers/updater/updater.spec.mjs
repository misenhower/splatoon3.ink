import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject, createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import worker from './src/index.mjs';
import { LANES } from './src/Scheduler.mjs';
import { LANE_SCHEDULES, nextSlot } from './src/schedule.mjs';
import { nextRefreshAt } from './src/RegionAuth.mjs';
import { LocalAuth } from '../../app/splatnet/auth.mjs';
import { setupRuntime } from './src/runtime.mjs';
import { PURGE_PENDING_KEY, purgeChangedData, verifyPublishedData } from './src/pipeline.mjs';

function scheduler() {
  return env.SCHEDULER.getByName(`test-${crypto.randomUUID()}`);
}

function regionAuth() {
  return env.REGION_AUTH.getByName(`test-${crypto.randomUUID()}`);
}

// Run a scheduler's alarm and wait for its work to finish (miniflare may also fire due alarms).
async function runAlarm(stub) {
  await runDurableObjectAlarm(stub);
  await vi.waitFor(async () => {
    let status = await stub.status();
    expect(status.running || !!status.pending).toBe(false);
  });

  return stub.status();
}

// For a run that leaves another queued: waits only for the run itself.
async function runAlarmLeavingQueued(stub) {
  await runDurableObjectAlarm(stub);
  await vi.waitFor(async () => expect((await stub.status()).running).toBe(false));

  return stub.status();
}

function request(path, { method = 'GET', token = 'test-run-token' } = {}) {
  return worker.fetch(new Request(`https://updater.test${path}`, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }), env);
}

beforeEach(() => {
  // Nothing in these tests may reach Nintendo, nxapi, or social networks, and no lane runs the
  // real pipeline unless a test says so (miniflare fires due alarms on its own).
  vi.stubGlobal('fetch', async input => {
    throw new Error(`Unexpected network request in a test: ${new Request(input).url}`);
  });
  vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true, unmocked: true });
  vi.spyOn(LANES.slow, 'run').mockResolvedValue({ ok: true, unmocked: true });
});

afterEach(async () => {
  await env.PRIVATE.delete(['locks/fast.json', 'locks/slow.json']);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Scheduler', () => {
  it('starts with automatic scheduling off and arms the next slot once enabled', async () => {
    let stub = scheduler();

    expect(await stub.ensureArmed({ lane: 'fast' })).toMatchObject({ enabled: false, alarmAt: null });

    let result = await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });

    expect(result).toMatchObject({ ok: true, enabled: true });
    expect(result.next).toEqual(nextSlot(LANE_SCHEDULES.fast, result.next.at - 1));
    expect((await stub.status()).alarmAt).toBe(result.next.at);

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
    expect((await stub.status()).alarmAt).toBeNull();
  });

  it('keeps one lane per instance', async () => {
    let stub = scheduler();
    await stub.ensureArmed({ lane: 'fast' });

    expect(await stub.ensureArmed({ lane: 'slow' })).toMatchObject({ ok: false, error: 'This scheduler owns the fast lane' });
  });

  it('runs the due slot with its options, records it, and moves to the next slot', async () => {
    let run = vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true, updaters: { ok: true, failed: [] } });
    let stub = scheduler();
    let { next } = await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(next.at + 50);

    let status = await runAlarm(stub);

    expect(run).toHaveBeenCalledExactlyOnceWith({ ...next.options, social: true });
    expect(status.lastRun).toMatchObject({ ok: true, trigger: 'scheduled', scheduledFor: next.at, ...next.options });
    expect(status.lastRun.driftMs).toBeGreaterThanOrEqual(50);
    expect(status.next).toEqual(nextSlot(LANE_SCHEDULES.fast, next.at + 50));
    expect(status.alarmAt).toBe(status.next.at);
    expect(status.history).toHaveLength(1);
  });

  it('does not retry a failed run: the next slot runs again', async () => {
    vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: false, error: 'SplatNet unavailable' });
    let stub = scheduler();
    await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });

    let slot = nextSlot(LANE_SCHEDULES.fast, Date.parse('2026-11-08T12:04:30Z'));
    await runInDurableObject(stub, async (instance, ctx) => {
      await ctx.storage.put('state', { enabled: true, next: slot });
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(slot.at);

    let status = await runAlarm(stub);
    expect(status.lastRun).toMatchObject({ ok: false, trigger: 'scheduled' });
    expect(status.next).toEqual(nextSlot(LANE_SCHEDULES.fast, slot.at));
    expect(status.pending).toBeNull();

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
  });

  it('runs a queued manual request without changing the schedule', async () => {
    let run = vi.spyOn(LANES.slow, 'run').mockResolvedValue({ ok: true });
    let stub = scheduler();

    let queued = await stub.startManual({ lane: 'slow', social: false });
    expect(queued).toMatchObject({ ok: true, run: { social: false, status: 'queued' } });
    expect(await stub.startManual({ lane: 'slow' })).toMatchObject({ ok: false, busy: true });

    let status = await runAlarm(stub);
    expect(run).toHaveBeenCalledExactlyOnceWith({ social: false });
    expect(status).toMatchObject({ pending: null, enabled: false, alarmAt: null });
    expect(status.lastRun).toMatchObject({ ok: true, trigger: 'manual', id: queued.run.id });
  });

  it('queues a continuation for an incomplete scheduled run', async () => {
    let run = vi.spyOn(LANES.slow, 'run')
      .mockResolvedValueOnce({ ok: true, incomplete: true })
      .mockResolvedValueOnce({ ok: true, incomplete: false });
    let stub = scheduler();
    let { next } = await stub.setAutomaticScheduling({ lane: 'slow', enabled: true });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(next.at);

    let status = await runAlarmLeavingQueued(stub);
    let first = status.history[0];

    expect(status.next.at).toBe(next.at + 3600_000);
    expect(status.pending).toMatchObject({ continuationOf: first.id, continuations: 1, social: true, notBefore: next.at + 60_000 });
    expect(status.alarmAt).toBe(next.at + 60_000);

    vi.setSystemTime(next.at + 60_000);
    status = await runAlarm(stub);

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toEqual({ social: true });
    expect(status.lastRun).toMatchObject({ trigger: 'continuation', continuationOf: first.id });
    expect(status.pending).toBeNull();
    expect(status.alarmAt).toBe(next.at + 3600_000);

    await stub.setAutomaticScheduling({ lane: 'slow', enabled: false });
  });

  it('runs a due slot before a queued run, then the queued run straight after', async () => {
    let run = vi.spyOn(LANES.slow, 'run').mockResolvedValue({ ok: true });
    let stub = scheduler();
    let { next } = await stub.setAutomaticScheduling({ lane: 'slow', enabled: true });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(next.at);

    let { run: queued } = await stub.startManual({ lane: 'slow', social: false });
    let status = await runAlarmLeavingQueued(stub);

    expect(run).toHaveBeenCalledTimes(1);
    expect(status.lastRun.trigger).toBe('scheduled');
    expect(status.pending).toMatchObject({ id: queued.id, status: 'queued' });
    expect(status.alarmAt).toBeLessThanOrEqual(Date.now());

    status = await runAlarm(stub);

    expect(run).toHaveBeenCalledTimes(2);
    expect(status.lastRun).toMatchObject({ trigger: 'manual', id: queued.id });
    expect(status.pending).toBeNull();

    await stub.setAutomaticScheduling({ lane: 'slow', enabled: false });
  });

  it('waits while another run holds the lane lock, then runs once it goes stale', async () => {
    let run = vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true });
    let stub = scheduler();
    let { next } = await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(next.at);

    // A run on a replaced instance, still going and still refreshing its lock.
    await env.PRIVATE.put('locks/fast.json', JSON.stringify({ id: 'old', trigger: 'scheduled', startedAt: next.at - 60_000, heartbeatAt: next.at - 5000 }));
    await runDurableObjectAlarm(stub);

    let status = await stub.status();
    expect(run).not.toHaveBeenCalled();
    expect(status.next).toEqual(next);
    expect(status.alarmAt).toBe(next.at + 15_000);

    // Its heartbeat has stopped: the slot runs, and the lock is gone afterwards.
    vi.setSystemTime(next.at + 50_000);
    status = await runAlarm(stub);

    expect(run).toHaveBeenCalledOnce();
    expect(status.lastRun).toMatchObject({ ok: true, trigger: 'scheduled', scheduledFor: next.at });
    expect(await env.PRIVATE.get('locks/fast.json')).toBeNull();

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
  });

  it('records a scheduled run that never saved its results as cut off, then runs its slot', async () => {
    let run = vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true });
    let stub = scheduler();
    let { next } = await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });

    await runInDurableObject(stub, async (instance, ctx) => {
      await ctx.storage.put('inflight', { id: 'cut', trigger: 'scheduled', scheduledFor: next.at, startedAt: next.at, translations: false, social: true });
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(next.at + 61_000);

    let status = await runAlarm(stub);
    let [latest, cutOff] = status.history;

    expect(run).toHaveBeenCalledOnce();
    expect(cutOff).toMatchObject({ id: 'cut', ok: false, interrupted: true, scheduledFor: next.at });
    expect(cutOff.error).toMatch(/^Cut off/);
    expect(latest).toMatchObject({ ok: true, trigger: 'scheduled', scheduledFor: next.at });
    expect(await runInDurableObject(stub, async (instance, ctx) => ctx.storage.get('inflight'))).toBeUndefined();

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
  });

  it('queues a follow-up for an incomplete manual run', async () => {
    let run = vi.spyOn(LANES.slow, 'run')
      .mockResolvedValueOnce({ ok: true, incomplete: true })
      .mockResolvedValueOnce({ ok: true });
    let stub = scheduler();

    let { run: first } = await stub.startManual({ lane: 'slow', social: false });
    let status = await runDurableObjectAlarm(stub).then(() => stub.status());

    expect(status.pending).toMatchObject({ continuationOf: first.id, continuations: 1, social: false, status: 'queued' });
    expect(status.pending.notBefore).toBeGreaterThan(Date.now() + 50_000);
    expect(status.alarmAt).toBe(status.pending.notBefore);

    // Not yet due: an early alarm leaves it queued.
    await runInDurableObject(stub, async (instance, ctx) => ctx.storage.setAlarm(Date.now()));
    await runDurableObjectAlarm(stub);
    expect(run).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(status.pending.notBefore);
    status = await runAlarm(stub);

    expect(run).toHaveBeenCalledTimes(2);
    expect(status.pending).toBeNull();
    expect(status.lastRun).toMatchObject({ ok: true, continuationOf: first.id });
  });

  it('reports an interrupted manual run instead of replaying it', async () => {
    let run = vi.spyOn(LANES.fast, 'run');
    let stub = scheduler();
    await stub.ensureArmed({ lane: 'fast' });
    await runInDurableObject(stub, async (instance, ctx) => {
      await ctx.storage.put('pending', { id: crypto.randomUUID(), translations: false, social: true, status: 'running' });
      await ctx.storage.setAlarm(Date.now());
    });

    await runAlarm(stub);

    expect(run).not.toHaveBeenCalled();
    expect((await stub.status()).lastRun).toMatchObject({ ok: false, error: expect.stringContaining('interrupted') });
  });

  it('runs a slot saved before run options existed with the defaults', async () => {
    let run = vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true });
    let stub = scheduler();
    await stub.ensureArmed({ lane: 'fast' });
    await runInDurableObject(stub, async (instance, ctx) => {
      await ctx.storage.put('state', { enabled: true, next: { at: Date.now() - 1000, mode: 'quick' } });
      await ctx.storage.setAlarm(Date.now());
    });

    let status = await runAlarm(stub);

    expect(run).toHaveBeenCalledExactlyOnceWith({ translations: true, social: true });
    expect(status.next.options).toBeDefined();

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
  });

  it('rejects invalid options, and arms nothing with scheduling off', async () => {
    let stub = scheduler();

    expect(await stub.startManual({ lane: 'fast', translations: 'sometimes' })).toMatchObject({ ok: false });
    expect(await stub.startManual({ lane: 'fast', translations: false, social: false }))
      .toMatchObject({ ok: true, run: { translations: false, social: false } });
    await runInDurableObject(stub, async (instance, ctx) => ctx.storage.delete('pending'));

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });

    expect((await stub.status()).alarmAt).toBeNull();
    expect(await stub.ensureArmed({ lane: 'fast' })).toMatchObject({ enabled: false, alarmAt: null });

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: true });
    expect((await stub.status()).alarmAt).not.toBeNull();

    await stub.setAutomaticScheduling({ lane: 'fast', enabled: false });
  });
});

describe('RegionAuth', () => {
  it('serves cached bullet tokens from private storage', async () => {
    await env.PRIVATE.put('cache/nso.12345678.bulletToken.json', JSON.stringify({
      expires: Date.now() + 3600_000,
      data: { bulletToken: 'cached-token' },
    }));

    expect(await regionAuth().bulletToken({ region: 'US' })).toEqual({ bulletToken: 'cached-token' });
  });

  it('arms its hourly refresh only for regions with a session token', async () => {
    let us = regionAuth();
    let eu = regionAuth();

    let armed = await us.ensureArmed({ region: 'US' });
    expect(armed).toMatchObject({ region: 'US', armed: true });
    expect(armed.alarmAt).toBe(nextRefreshAt('US', armed.alarmAt - 3600_000));

    expect(await eu.ensureArmed({ region: 'EU' })).toMatchObject({ armed: false, reason: 'no session token' });
  });

  it('stops renewing on a schedule while turned off, and picks up again when turned on', async () => {
    let refresh = vi.spyOn(LocalAuth.prototype, 'refresh').mockResolvedValue(true);
    let us = regionAuth();

    await us.ensureArmed({ region: 'US' });
    expect(await us.setScheduling({ region: 'US', enabled: false })).toMatchObject({ ok: true, enabled: false });
    expect(await us.status()).toMatchObject({ enabled: false, alarmAt: null });

    // The cron watchdog leaves it off, and an alarm set before it was turned off does nothing.
    expect(await us.ensureArmed({ region: 'US' })).toMatchObject({ armed: false, reason: 'scheduled renewals are off' });
    await runInDurableObject(us, instance => instance.alarm());
    expect(refresh).not.toHaveBeenCalled();
    expect(await us.status()).toMatchObject({ alarmAt: null });

    expect(await us.setScheduling({ region: 'US', enabled: true })).toMatchObject({ ok: true, enabled: true, armed: true });
    expect(await us.status()).toMatchObject({ enabled: true, alarmAt: expect.any(Number) });
  });

  it('counts a renewal that recovered from a failed step as renewed, with a warning', async () => {
    // console.error is left alone: replacing it would skip the renewal's log capture.
    vi.spyOn(LocalAuth.prototype, 'refresh').mockImplementation(async () => {
      console.error(new Error('[znca-api] f: 503 Service Unavailable'));

      return true;
    });
    let us = regionAuth();

    await us.refresh({ region: 'US', trigger: 'scheduled' });

    let [event] = (await us.status()).events;
    expect(event).toMatchObject({ ok: true, errors: [], warnings: ['[znca-api] f: 503 Service Unavailable'] });
  });

  it('caches an uploaded bullet token in place of the current one, and records the upload', async () => {
    await env.PRIVATE.put('cache/nso.12345678.bulletToken.json', JSON.stringify({
      expires: Date.now() + 3600_000,
      data: { bulletToken: 'cached-token' },
    }));
    let us = regionAuth();

    let { expires } = await us.storeUpload({ region: 'US', bulletToken: { bulletToken: 'ipad-token' } });

    expect(expires).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect(await us.bulletToken({ region: 'US' })).toEqual({ bulletToken: 'ipad-token' });

    let status = await us.status();
    expect(status.events[0]).toMatchObject({ ok: true, trigger: 'upload', errors: [], warnings: [] });
    // Uploads are not renewals.
    expect(status.lastRefreshAt).toBeNull();
    expect((await us.event({ at: status.events[0].at })).logs.lines[0].text).toMatch(/uploaded from the iPad/);
  });

  it('counts a renewal that ended without a new bullet token as failed', async () => {
    // console.error is left alone: replacing it would skip the renewal's log capture.
    vi.spyOn(LocalAuth.prototype, 'refresh').mockImplementation(async () => {
      console.error(new Error('[znca-api] f: 503 Service Unavailable'));

      return false;
    });
    let us = regionAuth();

    await us.refresh({ region: 'US', trigger: 'scheduled' });

    let [event] = (await us.status()).events;
    expect(event).toMatchObject({ ok: false, errors: ['[znca-api] f: 503 Service Unavailable'], warnings: [] });
  });
});

describe('bullet token uploads', () => {
  function upload(body, { method = 'PUT', token = 'test-upload-token' } = {}) {
    return worker.fetch(new Request('https://updater.test/bullet-token', {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }), env);
  }

  it('requires the upload token, which is not the run token', async () => {
    expect((await upload({ bulletToken: 'x' }, { token: null })).status).toBe(401);
    expect((await upload({ bulletToken: 'x' }, { token: 'test-run-token' })).status).toBe(401);
    expect((await request('/status', { token: 'test-upload-token' })).status).toBe(401);
  });

  it('rejects anything but a bullet token response', async () => {
    expect((await upload({ bulletToken: 'x' }, { method: 'POST' })).status).toBe(405);
    expect((await upload('not json')).status).toBe(400);
    expect((await upload({ token: 'x' })).status).toBe(400);
    expect((await upload({ bulletToken: '' })).status).toBe(400);
  });

  it('caches the token for the North America account', async () => {
    let body = { bulletToken: 'from-ipad', lang: 'en-US', is_noe_country: 'false' };
    let response = await upload(body);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, region: 'US', expires: expect.any(Number) });

    let cached = await env.PRIVATE.get('cache/nso.12345678.bulletToken.json').then(object => object.json());
    expect(cached).toMatchObject({ data: body, expires: expect.any(Number), cachedAt: expect.any(String) });

    let [event] = (await env.REGION_AUTH.getByName('US').status()).events;
    expect(event).toMatchObject({ trigger: 'upload', ok: true });
  });
});

describe('control endpoints', () => {
  it('requires the run token', async () => {
    expect((await request('/status', { token: null })).status).toBe(401);
    expect((await request('/status', { token: 'wrong' })).status).toBe(401);
  });

  it('reports both lanes and every region', async () => {
    let response = await request('/status');
    let body = await response.json();

    expect(response.status).toBe(200);
    expect(Object.keys(body.lanes)).toEqual(['fast', 'slow']);
    expect(Object.keys(body.auth)).toEqual(['US', 'EU', 'JP', 'AP']);
  });

  it('queues manual runs and validates their parameters', async () => {
    vi.spyOn(LANES.fast, 'run').mockResolvedValue({ ok: true });

    expect((await request('/run?lane=elsewhere', { method: 'POST' })).status).toBe(400);
    expect((await request('/run?lane=fast&translations=sometimes', { method: 'POST' })).status).toBe(400);

    let response = await request('/run?lane=fast&translations=false&social=false', { method: 'POST' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, run: { translations: false, social: false } });

    await runAlarm(env.SCHEDULER.getByName('fast'));
    expect(LANES.fast.run).toHaveBeenCalledExactlyOnceWith({ translations: false, social: false });
  });

  it('toggles automatic scheduling for both lanes', async () => {
    let response = await request('/schedule?lane=all&enabled=true', { method: 'POST' });
    let body = await response.json();

    expect(body.ok).toBe(true);
    expect(body.results.map(result => result.lane)).toEqual(['fast', 'slow']);

    await request('/schedule?lane=all&enabled=false', { method: 'POST' });
  });

  it('sends Sentry test events (none leave without SENTRY_DSN)', async () => {
    let response = await request('/sentry-test', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false });
  });

  it('re-arms everything from the cron watchdog', async () => {
    let log = vi.spyOn(console, 'info').mockImplementation(() => {});

    let ctx = createExecutionContext();

    await worker.scheduled(createScheduledController({ cron: '*/5 * * * *' }), env, ctx);
    await waitOnExecutionContext(ctx);

    let entry = JSON.parse(log.mock.calls.find(([line]) => line.includes('watchdog'))[0]);
    expect(entry.lanes.map(lane => lane.lane)).toEqual(['fast', 'slow']);
    expect(entry.auth.find(region => region.region === 'US')).toMatchObject({ armed: true });
  });
});

describe('verifyPublishedData', () => {
  beforeEach(() => setupRuntime(env));

  async function publish(key, data) {
    await env.ASSETS.put(key, JSON.stringify(data));
  }

  function serve(files) {
    vi.stubGlobal('fetch', async input => {
      let key = new URL(new Request(input).url).pathname.slice(1);

      return key in files ? Response.json(files[key]) : new Response('missing', { status: 404 });
    });
  }

  it('passes when the rendering site serves the published data', async () => {
    await publish('data/schedules.json', { a: 1 });
    await publish('data/locale/en-US.json', { b: 2 });
    serve({ 'data/schedules.json': { a: 1 }, 'data/locale/en-US.json': { b: 2 } });

    await expect(verifyPublishedData('https://site.test')).resolves.toBeUndefined();
  });

  it('fails while the site still serves older data', async () => {
    await publish('data/schedules.json', { a: 2 });
    serve({ 'data/schedules.json': { a: 1 } });

    await expect(verifyPublishedData('https://site.test')).rejects.toThrow('does not serve this Worker\'s data/schedules.json yet');
  });

  it('requires a rendering site', async () => {
    await expect(verifyPublishedData('')).rejects.toThrow('SITE_URL');
  });
});

describe('purgeChangedData', () => {
  const ZONE_ID = '0123456789abcdef0123456789abcdef';
  let purges;

  beforeEach(() => {
    setupRuntime(env);
    process.env.CLOUDFLARE_CACHE_PURGE_ZONE_ID = ZONE_ID;
    process.env.CLOUDFLARE_CACHE_PURGE_API_TOKEN = 'purge-token';
    process.env.CLOUDFLARE_CACHE_PURGE_HOSTS = 'site.test,assets.site.test';
    purges = [];
    respond(200);
  });

  afterEach(async () => {
    delete process.env.CLOUDFLARE_CACHE_PURGE_ZONE_ID;
    delete process.env.CLOUDFLARE_CACHE_PURGE_API_TOKEN;
    delete process.env.CLOUDFLARE_CACHE_PURGE_HOSTS;
    await env.PRIVATE.delete(PURGE_PENDING_KEY);
  });

  // The Cloudflare API answers purges with this status (403 fails at once, without retries).
  function respond(status) {
    vi.stubGlobal('fetch', async (input, init) => {
      let request = new Request(input, init);
      expect(request.url).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/purge_cache`);
      purges.push(await request.json());

      return Response.json({ success: status === 200 }, { status });
    });
  }

  function updaters(...results) {
    return { failed: results.filter(result => !result.ok), results };
  }

  const unchanged = { name: 'Schedules US', ok: true, changed: false, localesChanged: false };

  it('skips the purge when nothing changed', async () => {
    expect(await purgeChangedData(updaters(unchanged, { name: 'Gear US', ok: true }))).toBe(false);
    expect(purges).toEqual([]);
  });

  it('purges both hosts when data changed', async () => {
    expect(await purgeChangedData(updaters(unchanged, { ...unchanged, changed: true }))).toBe(true);
    expect(purges).toEqual([{ prefixes: ['site.test/data/', 'assets.site.test/data/'] }]);
  });

  it('purges when only a locale file changed', async () => {
    expect(await purgeChangedData(updaters({ ...unchanged, localesChanged: true }))).toBe(true);
    expect(purges).toHaveLength(1);
  });

  it('purges after a failed updater, which may have written some files', async () => {
    expect(await purgeChangedData(updaters(unchanged, { name: 'Gear US', ok: false, error: 'boom' }))).toBe(true);
    expect(purges).toHaveLength(1);
  });

  it('purges again on the next run after a purge fails', async () => {
    respond(403);
    await expect(purgeChangedData(updaters({ ...unchanged, changed: true }))).rejects.toThrow('purge failed');
    expect(await env.PRIVATE.get(PURGE_PENDING_KEY)).not.toBeNull();

    respond(200);
    expect(await purgeChangedData(updaters(unchanged))).toBe(true);
    expect(purges).toHaveLength(2);
    expect(await env.PRIVATE.get(PURGE_PENDING_KEY)).toBeNull();

    expect(await purgeChangedData(updaters(unchanged))).toBe(false);
  });

  it('does nothing when purging is not configured', async () => {
    delete process.env.CLOUDFLARE_CACHE_PURGE_ZONE_ID;
    delete process.env.CLOUDFLARE_CACHE_PURGE_API_TOKEN;

    expect(await purgeChangedData(updaters({ ...unchanged, changed: true }))).toBe(false);
    expect(purges).toEqual([]);
  });
});
