import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { observeGenerationResponse } from '../src/termux-notifications.js';
import { setConfigFilePath } from '../src/util.js';

const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
const reply = { choices: [{ message: { content: 'next reply' } }] };
let upstream, server, notification;

beforeAll(async () => {
    setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
    const { router } = await import('../src/endpoints/backends/chat-completions.js');
    upstream = http.createServer(req => req.resume()).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const app = express();
    app.use(express.json(), observeGenerationResponse, router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
});

beforeEach(() => {
    notification = jest.spyOn(childProcess, 'execFile').mockReturnValue({});
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
    for (const listener of [server, upstream]) {
        if (!listener) continue;
        listener.closeAllConnections();
        await new Promise(resolve => listener.close(resolve));
    }
});

function generate({ signal, stream = true, notify = true } = {}) {
    return fetch(`http://127.0.0.1:${server.address().port}/generate`, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', ...(notify && { 'X-ST-Termux-Notify': '1' }) },
        body: JSON.stringify({
            chat_completion_source: 'openai', model: 'test', messages: [{ role: 'user', content: 'Hi' }], stream,
            reverse_proxy: `http://127.0.0.1:${upstream.address().port}`, proxy_password: 'test',
        }),
    });
}

async function expectNextReply() {
    upstream.once('request', (_req, res) => res.end(JSON.stringify(reply)));
    const response = await generate({ stream: false, notify: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(reply);
}

test.each([false, true])('cancels before upstream headers without reporting a generation failure, stream=%s', async (stream) => {
    const errors = jest.spyOn(console, 'error');
    const controller = new AbortController();
    const incoming = once(upstream, 'request');
    const pending = generate({ signal: controller.signal, stream });
    const [, res] = await incoming;
    const closed = once(res, 'close');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    await expectNextReply();
    expect(errors).not.toHaveBeenCalled();
    expect(notification).not.toHaveBeenCalled();
});

test('disconnecting during a notification-enabled stream closes the upstream request', async () => {
    const controller = new AbortController();
    const incoming = once(upstream, 'request');
    const pending = generate({ signal: controller.signal });
    const [, res] = await incoming;
    const closed = once(res, 'close');
    res.write(partial);
    const response = await pending;
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(partial);
    controller.abort();
    await closed;
    await expectNextReply();
    expect(notification).not.toHaveBeenCalled();
});

test.each([false, true])('an upstream disconnect interrupts the partial reply, notify=%s', async (notify) => {
    const incoming = once(upstream, 'request');
    const pending = generate({ notify });
    const [, res] = await incoming;
    res.write(partial);
    const response = await pending;
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(partial);
    res.destroy();
    await expect(reader.read()).rejects.toThrow();
    await expectNextReply();
    expect(notification.mock.calls.map(([, args]) => args.at(-1))).toEqual(notify ? ['AI 回复生成失败，请打开酒馆查看。'] : []);
});

test('returns a gateway error when the upstream body fails before the first chunk', async () => {
    upstream.once('request', (_req, res) => {
        res.writeHead(200, { 'Content-Encoding': 'gzip' });
        res.end('invalid gzip data');
    });
    const response = await generate({ notify: false });
    expect(response.status).toBe(502);
    expect(response.statusText).toBe('Bad Gateway');
    expect(await response.json()).toMatchObject({ error: { message: expect.any(String) } });
    await expectNextReply();
});
