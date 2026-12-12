import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import express from 'express';
import { observeGenerationResponse, setupTermuxEndpoints } from '../src/termux-notifications.js';
import * as util from '../src/util.js';

const upstream = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: upstream }));
jest.unstable_mockModule('../src/util.js', () => ({ ...util, getVersion: async () => ({ agent: 'test' }) }));
jest.unstable_mockModule('../src/endpoints/secrets.js', () => ({ readSecret: () => '', SECRET_KEYS: {} }));
const { router: horde } = await import('../src/endpoints/horde.js');

const completed = 'AI 回复已就绪。';
const failed = 'AI 回复生成失败，请打开酒馆查看。';
const tools = [{ type: 'function', function: { name: 'lookup' } }];
const tool = { functionCall: { name: 'lookup', args: { private: 'do not forward' } } };
const answer = { text: 'private answer' };
let command, server, url, finish;

beforeAll(async () => {
    const app = express();
    app.use(express.json(), (req, _res, next) => {
        req.user = { profile: { handle: req.headers.user || 'test' }, directories: {} };
        next();
    });
    setupTermuxEndpoints(app);
    app.use('/api/horde', horde);
    app.post('/generate', observeGenerationResponse, (req, res) => {
        const { stream, packets, jsonLines, wait } = req.body;
        if (wait) return finish(res);
        if (!stream) return res.send(packets[0]);
        const body = Readable.from(packets.map(data => (jsonLines ? '' : 'data: ') + JSON.stringify(data) + '\n\n'));
        res.locals.observeGenerationStream?.({ ok: true, body }, jsonLines);
        body.pipe(res);
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
    upstream.mockReset();
    command = jest.spyOn(childProcess, 'execFile').mockImplementation((_cmd, _args, _opts, callback) => {
        callback(null);
        return {};
    });
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
}));

async function post(path, headers, body = {}) {
    const response = await fetch(url + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    await response.text();
    return response.status;
}

const optIn = id => ({ 'X-ST-Termux-Notify': '1', 'X-ST-Termux-Id': id });
const visibility = (tab, revision, hidden) => ({
    'X-ST-Termux-Tab': tab, 'X-ST-Termux-Revision': String(revision), 'X-ST-Termux-Hidden': hidden ? '1' : '0',
});
const messages = () => command.mock.calls.map(([, args]) => args.at(-1));

test.each([false, true])('notifies once after multiple recursive tool calls, stream=%s', async stream => {
    const headers = optIn('recursive-' + stream);
    const generate = part => post('/generate', headers, {
        chat_completion_source: 'vertexai', stream, tools,
        packets: [stream
            ? { candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }] }
            : { responseContent: { parts: [part] } }],
    });
    await generate(tool);
    await generate(tool);
    expect(messages()).toEqual([]);
    await generate(answer);
    await generate(answer);
    await post('/api/termux/tool-failed', headers);
    expect(messages()).toEqual([completed]);
    expect(command.mock.calls[0][1]).toEqual(['--title', 'SillyTavern', '--content', completed]);
});

test('reports a terminal tool failure only for its pending user and generation', async () => {
    const headers = optIn('pending');
    const packets = [{ responseContent: { parts: [tool] } }];
    await post('/api/termux/tool-failed', headers);
    await post('/generate', headers, { tools, packets });
    await post('/api/termux/tool-failed', { ...headers, user: 'another' });
    expect(messages()).toEqual([]);
    await post('/api/termux/tool-failed', headers);
    await post('/api/termux/tool-failed', headers);
    expect(messages()).toEqual([failed]);
    await post('/generate', optIn('disabled-tools'), { packets, tools, tool_choice: 'none' });
    await post('/generate', optIn('mixed'), { packets: [{ responseContent: { parts: [tool, answer] } }] });
    expect(messages()).toEqual([failed, failed, completed]);
});

test.each([
    ['vertexai', { candidates: [{ content: { parts: [{ thought: true, text: 'reasoning' }] }, finishReason: 'SAFETY' }] }],
    ['makersuite', { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] }],
    ['openai', { choices: [{ delta: { content: 'truncated' } }] }],
    ['ollama', { response: 'truncated', done: false }],
])('never treats an empty or incomplete %s stream as a ready reply', async (source, packet) => {
    await post('/generate', optIn(source), { stream: true, chat_completion_source: source, jsonLines: source === 'ollama', packets: [packet] });
    expect(messages()).toEqual([failed]);
});

test('uses the latest visibility at completion, isolated by tab and user', async () => {
    const pending = new Promise(resolve => { finish = resolve; });
    const response = post('/generate', { ...optIn('bg'), ...visibility('a', 1, false) }, { wait: true });
    const res = await pending;
    await post('/api/termux/visibility', visibility('a', 3, true));
    await post('/api/termux/visibility', visibility('a', 2, false));
    await post('/api/termux/visibility', { ...visibility('a', 4, false), user: 'another' });
    await post('/api/termux/visibility', visibility('b', 4, false));
    res.send(answer);
    await response;
    expect(messages()).toEqual([completed]);

    const returned = new Promise(resolve => { finish = resolve; });
    const foreground = post('/generate', { ...optIn('fg'), ...visibility('a', 4, true) }, { wait: true });
    const final = await returned;
    await post('/api/termux/visibility', visibility('a', 5, false));
    final.send({ error: 'failed' });
    await foreground;
    await post('/generate', {}, { packets: [answer] });
    expect(messages()).toEqual([completed]);
});

test('uses fixed content for a trial notification and surfaces a missing package', async () => {
    expect(await post('/api/termux/test', {}, { content: 'ignored' })).toBe(204);
    expect(messages()).toEqual(['Termux 测试通知。']);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    command.mockImplementationOnce((_cmd, _args, _opts, cb) => { cb({ code: 'ENOENT' }); return {}; });
    expect(await post('/api/termux/test')).toBe(503);
});

test('Horde waits for a final poll, times out once and propagates upstream failures', async () => {
    const poll = (id, data, lastPoll = false, status = 200) => {
        upstream.mockResolvedValueOnce({ ok: status === 200, status, json: async () => data });
        return post('/api/horde/task-status', optIn(id), { taskId: id, lastPoll });
    };
    await poll('timeout', { done: false });
    expect(messages()).toEqual([]);
    await poll('timeout', { done: false }, true);
    await poll('timeout', { done: true, generations: [{ text: 'late' }] });
    expect(messages()).toEqual([failed]);
    expect(await poll('http', {}, false, 404)).toBe(404);
    expect(await poll('invalid', { error: 'provider rejected request' })).toBe(502);
    expect(await poll('empty', { done: true, generations: [] })).toBe(502);
    await poll('success', { done: true, generations: [{ text: 'ready' }] }, true);
    expect(messages()).toEqual([failed, failed, failed, failed, completed]);
});

test('Horde only starts polling a valid task and keeps queued submissions silent', async () => {
    upstream.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'queued' }) });
    expect(await post('/api/horde/generate-text', optIn('queued'))).toBe(200);
    expect(messages()).toEqual([]);
    upstream.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    expect(await post('/api/horde/generate-text', optIn('missing-id'))).toBe(200);
    expect(messages()).toEqual([failed]);
});

test('cancels a Horde task accepted after the browser has stopped waiting for its ID', async () => {
    let submit;
    const accepted = new Promise(resolve => { submit = resolve; });
    const started = new Promise(resolve => {
        upstream.mockImplementationOnce(() => { resolve(); return accepted; });
    });
    const cancelled = new Promise(resolve => {
        upstream.mockImplementationOnce((url, options) => {
            resolve([url, options.method]);
            return { json: async () => ({}) };
        });
    });
    const closed = new Promise(resolve => server.once('request', (_req, res) => res.once('close', resolve)));
    const controller = new AbortController();
    const request = fetch(url + '/api/horde/generate-text', {
        method: 'POST', headers: optIn('cancel'), signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    submit({ ok: true, json: async () => ({ id: 'late-task' }) });
    await expect(cancelled).resolves.toEqual(['https://aihorde.net/api/v2/generate/text/status/late-task', 'DELETE']);
    expect(messages()).toEqual([]);
});
