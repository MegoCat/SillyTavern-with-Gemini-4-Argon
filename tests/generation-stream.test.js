import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Response } from 'node-fetch';
import { observeGenerationStream } from '../src/generation-stream.js';
import { observeGenerationResponse } from '../src/termux-notifications.js';
import { forwardFetchResponse, setConfigFilePath } from '../src/util.js';

afterEach(() => jest.restoreAllMocks());

test('two SSE observers see the same parsed events, including the last event before response finish', async () => {
    const bytes = Buffer.from('\uFEFF: ping\r\n\r\ndata: {"text":\r\ndata: "你好"}\r\n\r\ndata: broken\n\nevent: error\n\ndata: [DONE]');
    const split = bytes.indexOf('好') + 1;
    const source = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
    const first = [], second = [], events = [];
    observeGenerationStream(source, { onPayload: value => first.push(value), onEnd: () => events.push('end') });
    observeGenerationStream(source, { onPayload: value => second.push(value) });
    const destination = new PassThrough();
    destination.on('finish', () => events.push('finish'));
    const received = [];
    destination.on('data', chunk => received.push(chunk));
    source.pipe(destination);
    await once(destination, 'finish');
    expect(events).toEqual(['end', 'finish']);
    expect(first).toEqual([{ text: '你好' }, null, null, '[DONE]']);
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
    expect(Buffer.concat(received)).toEqual(bytes);
});

test('a premature close drops unfinished SSE data and reports an error once', async () => {
    const source = new PassThrough();
    const onPayload = jest.fn(), onError = jest.fn(), onEnd = jest.fn();
    observeGenerationStream(source, { onPayload, onError, onEnd });
    const closed = once(source, 'close');
    source.write('data: {"text":"partial"}\n');
    source.destroy();
    await closed;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onPayload).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
});

test('an abort followed by a second body error is handled and reported once', async () => {
    const source = new PassThrough();
    const onError = jest.fn();
    observeGenerationStream(source, { onPayload: jest.fn(), onError });
    const closed = new Promise(resolve => source.once('close', resolve));
    source.emit('error', new Error('aborted'));
    source.destroy(new Error('socket closed'));
    await closed;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(source.listenerCount('error')).toBe(0);
});

test('redacted error logs expose only HTTP status and preserve the client response', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const response = new PassThrough();
    const received = [];
    response.on('data', chunk => received.push(chunk));
    const upstream = new Response('private body', { status: 503, statusText: 'private status' });
    await forwardFetchResponse(upstream, response, undefined, { redactErrors: true });
    expect(Buffer.concat(received).toString()).toBe('private body');
    expect(warn.mock.calls).toEqual([['Streaming request failed with status 503']]);
});

test('redacted interrupted streams do not log the transport error message', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const response = new PassThrough();
    response.socket = new EventEmitter();
    response.on('data', () => { response.headersSent = true; });
    const source = new PassThrough();
    const pending = forwardFetchResponse(new Response(source), response, undefined, { redactErrors: true });
    source.write('partial');
    source.destroy(new Error('private transport error'));
    await pending;
    expect(response.destroyed).toBe(true);
    expect(warn.mock.calls).toEqual([['Streaming request interrupted with status 200']]);
});

describe('Ollama forwarding and Termux observe the same records', () => {
    const upstream = jest.fn();
    let server, notification;

    beforeAll(async () => {
        setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
        jest.unstable_mockModule('node-fetch', () => ({ default: upstream }));
        const { router } = await import('../src/endpoints/backends/text-completions.js');
        const app = express();
        app.use(express.json(), (req, _res, next) => {
            req.user = { directories: {} };
            next();
        }, observeGenerationResponse, router);
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
    });

    beforeEach(() => {
        notification = jest.spyOn(childProcess, 'execFile').mockReturnValue({});
    });
    afterAll(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    function generate(body, { signal, notify = true } = {}) {
        upstream.mockResolvedValueOnce(new Response(body, { statusText: 'OK' }));
        return fetch('http://127.0.0.1:' + server.address().port + '/generate', {
            method: 'POST', signal,
            headers: { 'Content-Type': 'application/json', ...(notify && { 'X-ST-Termux-Notify': '1' }) },
            body: JSON.stringify({ api_type: 'ollama', api_server: 'http://ollama.test', stream: true }),
        });
    }

    function notices() {
        return notification.mock.calls.map(([, args]) => args.at(-1));
    }

    test.each([true, false])('converts split UTF-8, multiple records in a chunk and a final line without newline, notify=%s', async notify => {
        const bytes = Buffer.from('{"thinking":"想"}\r\n{"response":"你"}\n{"response":"好","done":true}');
        const split = bytes.indexOf('想') + 1;
        const response = await generate(Readable.from([bytes.subarray(0, split), bytes.subarray(split)]), { notify });
        const lines = (await response.text()).trim().split('\n\n');
        expect(lines.pop()).toBe('data: [DONE]');
        expect(lines.map(line => JSON.parse(line.slice(6)).choices[0])).toEqual([
            { text: '', thinking: '想' }, { text: '你', thinking: '' }, { text: '好', thinking: '' },
        ]);
        expect(notices()).toEqual(notify ? ['AI 回复已就绪。'] : []);
    });

    test('a clean EOF without done:true sends an error, not [DONE]', async () => {
        const response = await generate('{"response":"partial"}\n');
        const text = await response.text();
        expect(text).toContain('partial');
        expect(text).toContain('"error"');
        expect(text).not.toContain('[DONE]');
        expect(notices()).toEqual(['AI 回复生成失败，请打开酒馆查看。']);
    });

    test('invalid JSON before any token returns a gateway error', async () => {
        const response = await generate('broken\n');
        expect(response.status).toBe(502);
        expect(response.statusText).toBe('Bad Gateway');
        expect(await response.json()).toMatchObject({ error: { message: expect.any(String) } });
        expect(notices()).toEqual(['AI 回复生成失败，请打开酒馆查看。']);
    });

    test('a provider error after a token remains visible to the streaming client', async () => {
        const response = await generate('{"response":"partial"}\n{"error":"Model unavailable"}\n');
        const text = await response.text();
        expect(text).toContain('partial');
        expect(text).toContain('"error":{"message":"Model unavailable"}');
        expect(text).not.toContain('[DONE]');
        expect(notices()).toEqual(['AI 回复生成失败，请打开酒馆查看。']);
    });

    test('an upstream disconnect interrupts the partial response and reports one failure', async () => {
        const source = new PassThrough();
        source.write('{"response":"partial"}\n');
        const response = await generate(source);
        const reader = response.body.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('partial');
        source.destroy(new Error('upstream closed'));
        await expect(reader.read()).rejects.toThrow();
        expect(notices()).toEqual(['AI 回复生成失败，请打开酒馆查看。']);
    });

    test('cancelling the client closes the upstream without notifying', async () => {
        const source = new PassThrough();
        source.write('{"response":"partial"}\n');
        const controller = new AbortController();
        const response = await generate(source, { signal: controller.signal });
        await response.body.getReader().read();
        const closed = once(source, 'close');
        controller.abort();
        await closed;
        expect(notification).not.toHaveBeenCalled();
    });
});
