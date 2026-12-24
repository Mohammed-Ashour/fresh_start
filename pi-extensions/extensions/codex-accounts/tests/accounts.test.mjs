import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const packageDir = process.env.PI_PACKAGE_DIR ?? join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@earendil-works/pi-coding-agent');
const requirePi = createRequire(join(packageDir, 'package.json'));
const { createJiti } = requirePi('jiti');
const ai = join(packageDir, 'node_modules/@earendil-works/pi-ai/dist');
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
    '@earendil-works/pi-ai/providers/all': join(ai, 'providers/all.js'),
    '@earendil-works/pi-ai': join(ai, 'compat.js'),
    '@earendil-works/pi-coding-agent': join(packageDir, 'dist/index.js'),
} });
const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { AccountStore, CORE, credentialAccount } = await jiti.import(join(dir, 'store.ts'));
const { Accounts } = await jiti.import(join(dir, 'accounts.ts'));
const { rotateStream } = await jiti.import(join(dir, 'rotation.ts'));
const usage = await jiti.import(join(dir, 'usage.ts'));
const ui = await jiti.import(join(dir, 'ui.ts'));
const { ModelRuntime } = await import(pathToFileURL(join(packageDir, 'dist/index.js')));
const { createAssistantMessageEventStream } = await import(pathToFileURL(join(ai, 'compat.js')));
const extension = (await jiti.import(join(dir, 'index.ts'))).default;

const model = { id: 'test-codex', name: 'Test', provider: CORE, api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api',
    input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000, reasoning: true };
const token = (id, expires = Date.now() + 3600_000) => ({ type: 'oauth', access: 'header.' + Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: 'plus' },
    'https://api.openai.com/profile': { email: `${id}@test.invalid` } })).toString('base64url') + '.signature',
    refresh: `fake-refresh-${id}`, accountId: id, expires });
const interaction = { signal: new AbortController().signal, notify() {}, prompt: async () => 'browser' };

async function fixture(t, initial = {}) {
    const root = mkdtempSync(join(tmpdir(), 'codex-accounts-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new AccountStore(root);
    writeFileSync(store.authPath, JSON.stringify(initial), { mode: 0o600 });
    const runtime = await ModelRuntime.create({ authPath: store.authPath, modelsPath: null, modelsStorePath: join(root, 'models-store.json'), refreshOnCreate: false });
    let login = token('a'); let refreshes = 0;
    const builtin = { id: CORE, name: 'Fake Codex', getModels: () => [model],
        auth: { oauth: { name: 'ChatGPT', isSubscription: true, login: async () => login,
            refresh: async c => { refreshes++; await new Promise(r => setTimeout(r, 20)); return { ...c, refresh: c.refresh + '-rotated', expires: Date.now() + 3600_000 }; },
            toAuth: async c => ({ apiKey: c.access }) } },
        stream: () => { throw new Error('Unexpected network call'); }, streamSimple: () => { throw new Error('Unexpected network call'); } };
    runtime.registerNativeProvider(builtin);
    const accounts = new Accounts(store, runtime, builtin);
    return { root, store, runtime, builtin, accounts, setLogin(c) { login = c; }, refreshes: () => refreshes };
}

function message(text = '', stopReason = 'stop', errorMessage) {
    return { role: 'assistant', content: text ? [{ type: 'text', text }] : [], api: model.api, provider: CORE, model: model.id,
        stopReason, errorMessage, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function events(list) { const s = createAssistantMessageEventStream(); for (const event of list) s.push(event); s.end(); return s; }
async function collect(s) { const result = []; for await (const event of s) result.push(event); return result; }
const success = () => { const m = message('ok'); return events([{ type: 'start', partial: m }, { type: 'done', reason: 'stop', message: m }]); };
const quota = () => { const m = message('', 'error', 'You have hit your ChatGPT usage limit. Try again in ~3 min.'); return events([{ type: 'start', partial: m }, { type: 'error', reason: 'error', error: m }]); };

// Credential and core compatibility tests use Pi's real locked credential runtime, with fake OAuth only.
test('loading restores a legacy missing core login once, never changes other credentials or settings', async t => {
    const f = await fixture(t, { 'codex-a': token('a'), anthropic: { type: 'api_key', key: 'unrelated' } });
    const settingsPath = join(f.root, 'settings.json'); writeFileSync(settingsPath, '{"defaultProvider":"openai-codex","defaultModel":"test-codex"}');
    const before = readFileSync(settingsPath, 'utf8');
    await f.accounts.migrate();
    assert.equal(f.store.credential(CORE).accountId, 'a');
    assert.equal(f.store.credential('codex-a'), undefined);
    assert.equal(JSON.parse(readFileSync(f.store.authPath)).anthropic.key, 'unrelated');
    assert.equal(readFileSync(settingsPath, 'utf8'), before);
    assert.equal(f.store.state().migrated, true);
    await f.runtime.logout(CORE);
    await f.accounts.migrate(); // A deliberate logout is not undone on reload.
    assert.equal(f.store.credential(CORE), undefined);
    assert.equal(statSync(f.store.statePath).mode & 0o777, 0o600);
});

test('valid core login and configured non-OAuth credential are never overwritten during migration', async t => {
    const f = await fixture(t, { [CORE]: token('b'), 'codex-a': token('a') });
    await f.accounts.migrate();
    assert.equal(f.store.credential(CORE).accountId, 'b');
    assert.equal(f.store.accounts().length, 2);
    assert.equal(f.store.credential('codex-account-a').accountId, 'a');
    const g = await fixture(t, { [CORE]: { type: 'api_key', key: 'keep' }, 'codex-a': token('a') });
    await g.accounts.migrate();
    assert.equal(JSON.parse(readFileSync(g.store.authPath))[CORE].key, 'keep');
});

test('native login hook and /codex add share account archiving, cancellation and deduplication', async t => {
    const f = await fixture(t, { [CORE]: token('a') }); await f.accounts.migrate();
    f.setLogin(token('b'));
    const returned = await f.accounts.login(interaction); // same hook called by the native /login provider
    await f.accounts.save(CORE, returned); // native Pi persists the return value
    await f.accounts.sync();
    assert.deepEqual(f.store.accounts().map(a => a.accountId).sort(), ['a', 'b']);
    assert.equal(f.store.credential('codex-account-a').accountId, 'a');
    assert.equal(f.store.credential(CORE).accountId, 'b');
    await f.accounts.add(interaction); // re-login B, no duplicate
    assert.equal(f.store.accounts().length, 2);
    const before = readFileSync(f.store.authPath, 'utf8');
    f.builtin.auth.oauth.login = async () => { throw new Error('cancelled'); };
    await assert.rejects(f.accounts.add(interaction), /cancelled/);
    assert.equal(readFileSync(f.store.authPath, 'utf8'), before);
});

test('concurrent OAuth refresh uses Pi locking and preserves rotated token and unrelated provider', async t => {
    const f = await fixture(t, { [CORE]: token('a', 1), anthropic: { type: 'api_key', key: 'keep' } });
    const account = f.store.accounts()[0];
    await Promise.all([f.accounts.auth(account), f.accounts.auth(account)]);
    assert.equal(f.refreshes(), 1);
    assert.equal(f.store.credential(CORE).refresh, 'fake-refresh-a-rotated');
    assert.equal(JSON.parse(readFileSync(f.store.authPath)).anthropic.key, 'keep');
});

test('a held metadata lock makes an update fail, leaves the state unchanged and is not taken over', t => {
    const root = mkdtempSync(join(tmpdir(), 'codex-accounts-lock-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new AccountStore(root);
    writeFileSync(store.statePath, '{"migrated":false}');
    mkdirSync(`${store.statePath}.lock`);
    let mutated = false;
    assert.throws(() => store.update(() => { mutated = true; }), /locked by another process/);
    assert.equal(mutated, false);
    assert.equal(readFileSync(store.statePath, 'utf8'), '{"migrated":false}');
    assert.ok(statSync(`${store.statePath}.lock`).isDirectory());
});

test('corrupt auth/state fails closed without dropping credentials', async t => {
    const f = await fixture(t, { [CORE]: token('a') });
    writeFileSync(f.store.statePath, '{broken');
    assert.throws(() => f.store.update(() => {}), /Invalid JSON/);
    assert.equal(readFileSync(f.store.statePath, 'utf8'), '{broken');
    writeFileSync(f.store.authPath, '{broken');
    assert.throws(() => f.store.accounts(), /Invalid JSON/);
    assert.equal(readFileSync(f.store.authPath, 'utf8'), '{broken');
});

test('weekly exhaustion blocks selection, expired reset stays unknown, and display uses remaining quota', () => {
    const now = Date.now();
    const snapshot = usage.snapshotFromPayload({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: (now + 3600_000) / 1000 },
        secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: (now + 86400_000) / 1000 } } }, now);
    assert.equal(usage.availability({ usage: snapshot }, now), 'exhausted');
    assert.match(ui.quotaSummary({ usage: snapshot }, now), /5h 80% left/);
    assert.match(ui.quotaSummary({ usage: snapshot }, now), /wk 0% left/);
    const reset = { usage: { ...snapshot, primary: { ...snapshot.primary, resetAt: now - 1 }, secondary: null } };
    assert.equal(usage.availability(reset, now), 'unknown');
    assert.match(ui.quotaSummary(reset, now), /unverified/);
    assert.equal(usage.snapshotFromPayload({ rate_limit: { primary_window: { used_percent: null } } }), undefined);
    assert.equal(usage.isUsageLimitError('HTTP 429 too many requests'), false);
});

test('default selection, explicit switch, continuation and all-exhausted behavior', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') }); await f.accounts.migrate();
    f.store.update(s => { s.default = 'codex-b'; });
    assert.equal(f.accounts.candidates()[0].accountId, 'b');
    f.accounts.next = 'codex-a'; assert.equal(f.accounts.candidates()[0].accountId, 'a');
    f.accounts.selected(f.accounts.candidates()[0]); assert.equal(f.accounts.next, undefined);
    assert.equal(f.accounts.candidates()[0].accountId, 'a');
    f.accounts.block(f.store.accounts().find(a => a.accountId === 'a'), 'ChatGPT usage limit');
    assert.equal(f.accounts.candidates()[0].accountId, 'b');
    f.accounts.next = 'codex-a'; f.accounts.selected(f.accounts.candidates()[0]);
    assert.equal(f.accounts.next, undefined); // a skipped, exhausted preference does not hijack later continuations
    f.accounts.block(f.store.accounts().find(a => a.accountId === 'b'), 'ChatGPT usage limit');
    const result = await rotateStream(model, { messages: [] }, {}, f.accounts, () => { throw new Error('must not send'); }, () => {}).result();
    assert.match(result.errorMessage, /No Codex accounts with available quota/);
});

test('quota before content retries another account once, and exhausting every account gives one terminal error', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') }); await f.accounts.migrate();
    const calls = [], hook = [];
    const send = (m, c, o) => {
        const id = credentialAccount({ ...token('a'), accountId: undefined, access: o.apiKey }, CORE)?.accountId;
        calls.push([id, m.id]); assert.equal(o.onPayload, payloadHook); assert.equal(o.signal, signal);
        void o.onResponse({ status: 200, headers: { 'x-codex-primary-used-percent': '20' } }, m);
        return calls.length === 1 ? quota() : success();
    };
    const signal = new AbortController().signal, payloadHook = () => {};
    const result = await collect(rotateStream(model, { messages: [] }, { signal, onPayload: payloadHook, onResponse: () => { hook.push(true); } }, f.accounts, send, () => {}));
    assert.deepEqual(calls, [['a', 'test-codex'], ['b', 'test-codex']]);
    assert.equal(result.filter(e => e.type === 'start').length, 1);
    assert.equal(result.filter(e => e.type === 'done').length, 1);
    assert.equal(result.filter(e => e.type === 'error').length, 0);
    assert.equal(hook.length, 2);

    // Every account exhausted: bounded tries, one terminal error, and nothing sent after an abort.
    {
        const g = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') }); await g.accounts.migrate();
        let attempts = 0;
        const exhausted = await collect(rotateStream(model, { messages: [] }, {}, g.accounts, () => { attempts++; return quota(); }, () => {}));
        assert.equal(attempts, 2); assert.equal(exhausted.filter(e => e.type === 'error').length, 1);
        const controller = new AbortController(); controller.abort();
        const aborted = await rotateStream(model, { messages: [] }, { signal: controller.signal }, g.accounts, () => { throw new Error('must not send'); }, () => {}).result();
        assert.equal(aborted.stopReason, 'aborted');
    }
});

test('partial content, authentication errors, generic 429 and abort are never replayed', async t => {
    for (const mode of ['partial', 'auth', '429', 'abort']) {
        const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') }); await f.accounts.migrate();
        let calls = 0;
        const result = await collect(rotateStream(model, { messages: [] }, {}, f.accounts, () => {
            calls++;
            const err = message(mode === 'partial' ? 'partial' : '', mode === 'abort' ? 'aborted' : 'error',
                mode === 'auth' ? '401 unauthorized' : mode === '429' ? 'HTTP 429 too many requests' : 'ChatGPT usage limit');
            const list = [{ type: 'start', partial: err }];
            if (mode === 'partial') list.push({ type: 'text_delta', contentIndex: 0, delta: 'partial', partial: err });
            list.push({ type: 'error', reason: mode === 'abort' ? 'aborted' : 'error', error: err });
            return events(list);
        }, () => {}));
        assert.equal(calls, 1, mode); assert.equal(result.filter(e => e.type === 'error').length, 1, mode);
    }
});

test('actual extension registration has one OAuth login, preserves settings, and legacy aliases resolve core auth', async t => {
    const root = mkdtempSync(join(tmpdir(), 'codex-extension-test-')); t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'auth.json'), JSON.stringify({ 'codex-a': token('a'), 'codex-b': token('b'), other: { type: 'api_key', key: 'keep' } }));
    const settings = '{"defaultProvider":"openai-codex","defaultModel":"gpt-5.5"}'; writeFileSync(join(root, 'settings.json'), settings);
    const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = root;
    const providers = [], virtuals = [], commands = new Map(), handlers = new Map();
    try {
        await extension({ registerProvider: p => providers.push(p), registerVirtualModel: v => virtuals.push(v), registerCommand: (name, options) => commands.set(name, options),
            on: (name, handler) => handlers.set(name, handler), getSettings: () => JSON.parse(settings) });
        assert.deepEqual(providers.filter(p => p.auth.oauth).map(p => p.id), [CORE]);
        assert.ok(commands.has('codex') && commands.has('codex-usage'));
        assert.ok(handlers.has('session_shutdown'));
        assert.equal(providers.filter(p => p.auth.apiKey).length, 0); // no competing API-key login entries, either
        const alias = virtuals.find(p => p.provider === 'codex-a');
        assert.ok(alias);
        const routed = alias.route({ thinkingLevel: 'medium' }, { modelRegistry: { find: (p, id) => ({ ...model, id, provider: p }) } });
        assert.equal(routed.model.provider, CORE);
        assert.equal(routed.thinkingLevel, 'medium');
        assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), settings);
        const withoutExtension = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, modelsStorePath: join(root, 'cache.json'), refreshOnCreate: false });
        assert.ok((await withoutExtension.getAuth(CORE)).auth.apiKey); // core works even when extension is disabled
    } finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; }
});

test('removing the core account promotes a remaining login; removing the last signs out', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b'), other: { type: 'api_key', key: 'keep' } });
    await f.accounts.migrate();
    f.accounts.active = 'codex-a'; f.accounts.next = 'codex-a';
    await f.accounts.remove(f.store.accounts().find(a => a.accountId === 'a'));
    assert.equal(f.store.credential(CORE).accountId, 'b');
    assert.equal(f.store.accounts().length, 1);
    assert.equal(f.store.credential('codex-account-b'), undefined);
    assert.equal(f.accounts.active, undefined); assert.equal(f.accounts.next, undefined);
    await f.accounts.remove(f.store.accounts()[0]);
    assert.equal(f.store.credential(CORE), undefined); assert.equal(f.store.accounts().length, 0);
    assert.equal(JSON.parse(readFileSync(f.store.authPath)).other.key, 'keep');
});

test('failed refresh is explicit and never replayed; a fresh sign-in can still replace a revoked core login', async t => {
    const f = await fixture(t, { [CORE]: token('a', 1), 'codex-b': token('b') }); await f.accounts.migrate();
    f.builtin.auth.oauth.refresh = async () => { throw new Error('invalid_grant'); };
    let calls = 0;
    const result = await rotateStream(model, { messages: [] }, {}, f.accounts, () => { calls++; return success(); }, () => {}).result();
    assert.equal(result.stopReason, 'error'); assert.equal(calls, 0);
    f.setLogin(token('c'));
    await f.accounts.add(interaction);
    assert.equal(f.store.credential(CORE).accountId, 'c');
    assert.deepEqual(f.store.accounts().map(a => a.accountId).sort(), ['a', 'b', 'c']);
});

test('archiving refreshes an expiring token first; overlapping credential saves remain ordered', async t => {
    const f = await fixture(t, { [CORE]: token('a', 1) }); await f.accounts.migrate();
    f.setLogin(token('b')); await f.accounts.add(interaction);
    assert.equal(f.store.credential('codex-account-a').refresh, 'fake-refresh-a-rotated');
    await Promise.all([f.accounts.save('codex-account-c', token('c')), f.accounts.save('codex-account-c', token('d'))]);
    assert.equal(f.store.credential('codex-account-c').accountId, 'd');
});

test('fresh quota restores a reset account without clearing unverified blocks or overwriting newer headers', () => {
    const now = Date.now();
    const fresh = { capturedAt: now, source: 'wham', primary: { usedPercent: 20, resetAt: now + 3600_000, windowMinutes: 300 },
        secondary: { usedPercent: 40, resetAt: now + 86400_000, windowMinutes: 10080 } };
    const exhausted = { ...fresh, capturedAt: now - 60_000, secondary: { ...fresh.secondary, usedPercent: 100 } };
    const recovered = usage.withUsage({ usage: exhausted, blockedUntil: now + 86400_000 }, fresh, now);
    assert.equal(recovered.blockedUntil, undefined); assert.equal(usage.availability(recovered, now), 'available');
    const unknownBlock = usage.withUsage({ usage: { ...fresh, capturedAt: now - 60_000 }, blockedUntil: now + 60_000 }, fresh, now);
    assert.equal(unknownBlock.blockedUntil, now + 60_000);
    const newerHeaders = { ...exhausted, capturedAt: now + 1, source: 'headers' };
    const stalePoll = usage.withUsage({ usage: newerHeaders, blockedUntil: now + 86400_000 }, fresh, now);
    assert.equal(stalePoll.usage, newerHeaders); assert.equal(stalePoll.blockedUntil, now + 86400_000);
});

test('removing an account from a stale picker never deletes a newer native login', async t => {
    const f = await fixture(t, { [CORE]: token('a') }); await f.accounts.migrate();
    const oldPickerChoice = f.store.accounts()[0];
    f.setLogin(token('b')); await f.accounts.add(interaction);
    await f.accounts.remove(oldPickerChoice);
    assert.equal(f.store.credential(CORE).accountId, 'b');
    assert.deepEqual(f.store.accounts().map(a => a.accountId), ['b']);
    await assert.rejects(f.accounts.remove(oldPickerChoice), /no longer saved/);
});

test('cancelling or aborting the archive retry dialog preserves the previous login', async t => {
    for (const mode of ['cancel', 'abort']) {
        const f = await fixture(t, { [CORE]: token('a') }); await f.accounts.migrate();
        let approvals = 0, writes = 0;
        f.builtin.auth.oauth.login = async () => { approvals++; return token('b'); };
        t.mock.method(f.runtime, 'login', async () => { writes++; throw new Error('Storage unavailable'); });
        const before = readFileSync(f.store.authPath, 'utf8');
        const controller = new AbortController();
        await assert.rejects(f.accounts.add({ ...interaction, signal: controller.signal, prompt: async () => {
            if (mode === 'abort') { controller.abort(); return 'retry'; }
            return 'cancel';
        } }), mode === 'abort' ? /abort/i : /previous login was not replaced/i);
        assert.equal(approvals, 1); assert.equal(writes, 1);
        assert.equal(readFileSync(f.store.authPath, 'utf8'), before);
        assert.equal(f.accounts.next, undefined);
        assert.deepEqual(f.store.accounts().map(a => a.accountId), ['a']);
    }
});

test('remove rolls back credential and metadata when the metadata write fails after logout', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') });
    await f.accounts.migrate();
    const target = f.store.accounts().find(a => a.accountId === 'a');
    // Inject a metadata write failure on the first update call (the removal), then call through.
    const originalUpdate = f.store.update.bind(f.store);
    let failNext = true;
    f.store.update = (mutate) => {
        if (failNext) { failNext = false; throw new Error('metadata disk full'); }
        return originalUpdate(mutate);
    };
    await assert.rejects(f.accounts.remove(target), /metadata disk full/);
    // Rollback restored the credential; metadata was never changed because the update threw.
    assert.equal(f.store.credential(CORE).accountId, 'a');
    assert.deepEqual(f.store.accounts().map(a => a.accountId).sort(), ['a', 'b']);
    assert.ok(f.store.accounts().find(a => a.accountId === 'a'));
});

test('remove rolls back when the core promotion credential write fails after logout', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') });
    await f.accounts.migrate();
    const target = f.store.accounts().find(a => a.accountId === 'a');
    // Inject a credential-write failure on the first login call (the promotion save), then call through.
    const originalLogin = f.runtime.login.bind(f.runtime);
    let failNext = true;
    f.runtime.login = async (...args) => {
        if (failNext) { failNext = false; throw new Error('credential storage unavailable'); }
        return originalLogin(...args);
    };
    await assert.rejects(f.accounts.remove(target), /credential storage unavailable/);
    // Rollback restored the removed account's credential and metadata.
    assert.equal(f.store.credential(CORE).accountId, 'a');
    assert.deepEqual(f.store.accounts().map(a => a.accountId).sort(), ['a', 'b']);
    assert.ok(f.store.accounts().find(a => a.accountId === 'a'));
});

test('remove rolls back everything when sync fails after a successful core promotion', async t => {
    const f = await fixture(t, { [CORE]: token('a'), 'codex-b': token('b') });
    await f.accounts.migrate();
    f.accounts.active = 'codex-a'; f.accounts.next = 'codex-a';
    const target = f.store.accounts().find(a => a.accountId === 'a');
    // Let the promotion save succeed, then fail on sync.
    const originalSync = f.accounts.sync.bind(f.accounts);
    let failNext = true;
    f.accounts.sync = async () => {
        if (failNext) { failNext = false; throw new Error('sync failed after promotion'); }
        return originalSync();
    };
    await assert.rejects(f.accounts.remove(target), /sync failed after promotion/);
    // Rollback restored the removed account's credential, the promoted credential, and all metadata.
    assert.equal(f.store.credential(CORE).accountId, 'a');
    assert.equal(f.store.credential('codex-account-b').accountId, 'b');
    assert.deepEqual(f.store.accounts().map(a => a.accountId).sort(), ['a', 'b']);
    assert.equal(f.accounts.active, 'codex-a');
    assert.equal(f.accounts.next, 'codex-a');
});
