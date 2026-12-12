import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import childProcess from 'node:child_process';
import { getEventListeners, once } from 'node:events';
import http from 'node:http';
import process from 'node:process';
import { PassThrough, Readable } from 'node:stream';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import nodeFetch from 'node-fetch';
import { setConfigFilePath } from '../src/util.js';
import { observeGenerationResponse } from '../src/termux-notifications.js';

setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));

const secrets = await import('../src/endpoints/secrets.js');
const fetchMock = jest.fn();
const retryDelayMock = jest.fn();
const readSecretMock = jest.fn(() => 'vertex-test-key');
jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }));
jest.unstable_mockModule('node:timers/promises', () => ({ setTimeout: retryDelayMock }));
jest.unstable_mockModule('../src/endpoints/secrets.js', () => ({
    ...secrets,
    readSecret: readSecretMock,
}));

describe.each([
    ['gemini-4-argon', 'HIGH', 32768],
    ['gemini-4-carbon', 'HIGH', 32768],
    ['gemini-4-neon', 'XHIGH', 65536],
])('Vertex AI Express %s', (model, maxThinkingLevel, nonStreamingLimit) => {
    let server;
    let baseUrl;
    let notification;

    beforeAll(async () => {
        const { default: express } = await import('express');
        const { router } = await import('../src/endpoints/backends/chat-completions.js');
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { directories: {}, profile: { handle: req.get('X-Test-Account') || 'alice' } };
            next();
        });
        app.post('/generate', observeGenerationResponse);
        app.use(router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        if (server) {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    });

    beforeEach(() => {
        notification = jest.spyOn(childProcess, 'execFile').mockReturnValue({});
        retryDelayMock.mockReset().mockImplementation((_ms, value, options) => delay(1, value, options));
        readSecretMock.mockReset().mockReturnValue('vertex-test-key');
        fetchMock.mockReset().mockImplementation(async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            body: Readable.from(['\uFEFFdata: {"candidates":[{"content":{"parts":[{"text":"Hello"}]},"finishReason":"STOP"}]}\n\n']),
            json: async () => ({ candidates: [{ content: { parts: [{ text: 'Hello' }] } }] }),
        }));
    });

    afterEach(() => jest.restoreAllMocks());

    async function generate(overrides = {}, { signal, notify = false, notificationId } = {}) {
        return fetch(`${baseUrl}/generate`, {
            method: 'POST',
            signal,
            headers: {
                'Content-Type': 'application/json',
                ...(notify && { 'X-ST-Termux-Notify': '1' }),
                ...(notificationId && { 'X-ST-Termux-Id': notificationId }),
            },
            body: JSON.stringify({
                chat_completion_source: 'vertexai', vertexai_auth_mode: 'express',
                vertexai_express_project_id: 'test-project',
                model, messages: [{ role: 'user', content: 'Hi' }],
                max_tokens: 8192, temperature: 0.7, top_p: 0.9, top_k: 40,
                include_reasoning: true, ...overrides,
            }),
        });
    }

    function errorResponse(status = 429) {
        const text = JSON.stringify({ error: { code: status, message: 'Upstream error' } });
        return {
            ok: false, status, statusText: 'Upstream error',
            body: Readable.from([text]),
            text: async () => text,
        };
    }

    function expectOneNotification(content) {
        expect(notification.mock.calls.map(([command, args]) => [command, ...args])).toEqual([
            ['termux-notification', '--title', 'SillyTavern', '--content', content],
        ]);
    }

    test.each([false, true])('omits thought signatures from terminal metadata and preserves the web response, stream=%s', async (stream) => {
        jest.replaceProperty(process, 'env', { ...process.env, TERM: 'dumb' });
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const signature = 'Ag+/long-signature=='.repeat(620);
        const content = { role: 'model', parts: [
            { text: 'Example reply', thoughtSignature: signature, futurePartField: false },
            { inlineData: { mimeType: 'image/png', data: 'inline-image-bytes', extra: 0 } },
        ] };
        const first = {
            modelVersion: model, createTime: '2026-11-19T10:01:02Z', responseId: 'id-测试',
            usageMetadata: { promptTokenCount: 22405, totalTokenCount: 22405, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 22405 }] },
            futureField: { first: null, sample: [0, false] },
            candidates: [{ index: 0, content }],
        };
        const last = {
            usageMetadata: { candidatesTokenCount: 12030, totalTokenCount: 34435, trafficType: 'ON_DEMAND' },
            futureField: { last: true },
            candidates: [{ index: 0, finishReason: 'STOP', futureCandidateField: { text: 'metadata text' } }],
        };
        const full = {
            ...first, usageMetadata: { ...first.usageMetadata, ...last.usageMetadata },
            futureField: { ...first.futureField, ...last.futureField }, candidates: [{ ...last.candidates[0], content }],
        };
        const sse = '\uFEFF' + JSON.stringify(first, null, 2).split('\n').map(line => 'data: ' + line).join('\r\n')
            + '\r\n\r\n: ping\r\n\r\ndata: ' + JSON.stringify(last) + '\r\n\r\ndata: [DONE]\r\n\r\n';
        const bytes = Buffer.from(sse);
        const split = bytes.indexOf('测') + 1;
        fetchMock.mockResolvedValueOnce({
            ok: true, status: 200, statusText: 'OK', json: async () => full,
            body: Readable.from([bytes.subarray(0, split), bytes.subarray(split, -1), bytes.subarray(-1)]),
        });

        const response = await generate({ stream });
        const body = stream ? Buffer.from(await response.arrayBuffer()) : await response.json();
        const expected = stream ? bytes : { choices: [{ message: { content: 'Example reply' } }], responseContent: content };
        expect(body).toEqual(expected);
        const reports = logs.mock.calls.map(([line]) => line).filter(line => line.includes('API metadata '));
        expect(reports).toHaveLength(1);
        expect(reports[0]).toContain('done | total');
        const metadata = JSON.parse(reports[0].split('API metadata ')[1]);
        expect(metadata).toEqual({
            modelVersion: model, createTime: first.createTime, responseId: first.responseId,
            usageMetadata: { promptTokenCount: 22405, candidatesTokenCount: 12030, totalTokenCount: 34435 },
            candidates: [{ index: 0, finishReason: 'STOP' }],
        });
    });

    test.each([false, true])('keeps signed turns intact and reports only the final reply across tool rounds, stream=%s', async stream => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
        const messages = [
            { role: 'user', content: 'Question' },
            { role: 'assistant', content: 'First', signature: 'original-first' },
            { role: 'assistant', content: 'Second', signature: 'original-second' },
            { role: 'user', content: 'Look up' },
        ];
        const options = { notify: true, notificationId: `${model}-${stream}` };
        const mockPacket = parts => {
            const packet = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] };
            fetchMock.mockResolvedValueOnce({
                ok: true, status: 200, statusText: 'OK',
                body: Readable.from([`data: ${JSON.stringify(packet)}\n\n`]), json: async () => packet,
            });
        };
        mockPacket([{ functionCall: { name: 'lookup' }, thoughtSignature: 'tool-signature' }]);
        expect(await (await generate({ messages, tools, stream }, options)).text()).toContain('tool-signature');
        const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(sent.contents[1].parts).toEqual([
            { text: 'First', thoughtSignature: 'original-first' },
            { text: 'Second', thoughtSignature: 'original-second' },
        ]);
        expect(logs.mock.calls.at(-1)[0]).toContain('tool | total');
        expect(notification).not.toHaveBeenCalled();
        messages.push(
            { role: 'assistant', tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'lookup', arguments: '{}' }, signature: 'tool-signature' }] },
            { role: 'tool', tool_call_id: 'lookup', content: 'Result' },
        );
        mockPacket([{ text: 'Answer' }, { text: 'Complete', thoughtSignature: 'reply-signature' }]);
        const final = await generate({ messages, tools, stream }, options);
        const text = stream
            ? JSON.parse((await final.text()).slice('data: '.length)).candidates[0].content.parts.map(part => part.text).join('\n\n')
            : (await final.json()).choices[0].message.content;
        expect(text).toBe('Answer\n\nComplete');
        expect(JSON.parse(fetchMock.mock.calls[1][1].body).contents.at(-2).parts[0]).toMatchObject({
            functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'tool-signature',
        });
        expect(logs.mock.calls.at(-1)[0]).toContain('done | total');
        expect(logs.mock.calls.flat().join(' ')).not.toMatch(/original-first|tool-signature|reply-signature|Answer/);
        expectOneNotification('AI 回复已就绪。');
    });

    test('omits part signatures from full Google response logs and warnings', async () => {
        const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const part = { thought: true, text: 'Thinking', thoughtSignature: 'opaque-signature' };
        const packet = { candidates: [{ content: { parts: [part] } }] };
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => packet });
        await (await generate({ chat_completion_source: 'makersuite' })).json();

        const responseLog = debug.mock.calls.find(([label]) => label === 'Google AI Studio response:')[1];
        expect(responseLog).toContain('Thinking');
        expect(responseLog).not.toContain('thoughtSignature');
        expect(responseLog).not.toContain('opaque-signature');
        expect(warnings).toHaveBeenCalledWith('Google AI Studio Candidate text empty', {
            candidates: [{ content: { parts: [{ thought: true, text: 'Thinking' }] } }],
        });
        expect(part.thoughtSignature).toBe('opaque-signature');
    });

    test('reports a blocked reply with only the metadata supplied by the model', async () => {
        jest.replaceProperty(process, 'env', { ...process.env, TERM: 'dumb' });
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const packet = { candidates: [], promptFeedback: { blockReason: 'SAFETY', customDetail: { value: 0 } } };
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => packet });
        expect((await (await generate()).json()).error.message).toContain('SAFETY');
        const summary = logs.mock.calls.at(-1)[0];
        expect(summary).toContain('failed | total');
        expect(JSON.parse(summary.split('API metadata ')[1])).toEqual({ promptFeedback: { blockReason: 'SAFETY' } });
        expect(warnings).toHaveBeenCalledWith('Google Vertex AI API returned no candidate');
    });

    test.each([false, true])('retries repeated 429s with fresh 5-10 second delays and stream=%s', async (stream) => {
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        jest.spyOn(Math, 'random')
            .mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValueOnce(0.999999)
            .mockReturnValue(0.25);
        const errors = Array.from({ length: 12 }, () => errorResponse());
        errors.forEach(error => fetchMock.mockResolvedValueOnce(error));

        const response = await generate({ stream, vertexai_express_retry_429: true }, { notify: true });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        expectOneNotification('AI 回复已就绪。');
        expect(fetchMock).toHaveBeenCalledTimes(13);
        expect(warnings.mock.calls.filter(([line]) => String(line).includes('429')).length).toBeLessThanOrEqual(1);
        const summaries = logs.mock.calls.filter(([line]) => String(line).includes('done | total'));
        expect(summaries).toHaveLength(1);
        expect(summaries[0][0]).toContain('429 x12');
        expect(retryDelayMock.mock.calls.map(([ms]) => ms)).toEqual([5000, 7500, 10000, ...Array(9).fill(6250)]);
        for (const error of errors) expect(error.body.destroyed).toBe(true);
        for (const call of fetchMock.mock.calls) {
            expect(call).toEqual([fetchMock.mock.calls[0][0], {
                ...fetchMock.mock.calls[0][1], signal: expect.any(AbortSignal),
            }]);
        }
    });

    test('closes unfinished 429 responses before retrying through a proxy', async () => {
        let attempts = 0;
        const upstream = http.createServer((req, res) => {
            req.resume();
            if (++attempts <= 12) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.write('{"error":'); // Deliberately never finish the rate-limit body.
            } else {
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Recovered' }] } }] }));
            }
        });
        upstream.listen(0, '127.0.0.1');
        await once(upstream, 'listening');
        fetchMock.mockImplementation(nodeFetch);
        try {
            const response = await generate({ reverse_proxy: `http://127.0.0.1:${upstream.address().port}` });
            expect(await response.text()).toContain('Recovered');
            expect(attempts).toBe(13);
            for (const [, { signal }] of fetchMock.mock.calls.slice(0, 12)) {
                expect(signal.aborted).toBe(true);
                expect(getEventListeners(signal, 'abort')).toHaveLength(0);
            }
        } finally {
            upstream.closeAllConnections();
            await new Promise(resolve => upstream.close(resolve));
        }
    });

    test.each([
        [1, 0, 2],
        [0, 12, 3],
        [4, 5, 1],
    ])('honors Retry-After within the retry count (%i) and total wait (%is)', async (maxRetries, maxWait, attempts) => {
        const errors = Array.from({ length: 3 }, () => ({
            ...errorResponse(), headers: new Headers({ 'Retry-After': '6' }),
        }));
        errors.forEach(error => fetchMock.mockResolvedValueOnce(error));
        const response = await generate({
            vertexai_express_max_retries: maxRetries,
            vertexai_express_max_wait_seconds: maxWait,
        });
        expect((await response.json()).error.code).toBe(429);
        expect(fetchMock).toHaveBeenCalledTimes(attempts);
        expect(retryDelayMock.mock.calls.map(([ms]) => ms)).toEqual(Array(attempts - 1).fill(6000));
    });

    test('accepts an HTTP-date Retry-After and falls back to jitter for invalid hints', async () => {
        const date = new Date(Date.now() + 30000).toUTCString();
        for (const header of [date, 'invalid']) {
            fetchMock.mockResolvedValueOnce({ ...errorResponse(), headers: new Headers({ 'Retry-After': header }) });
        }
        const response = await generate();
        expect(await response.text()).toContain('Hello');
        const [first, second] = retryDelayMock.mock.calls.map(([ms]) => ms);
        expect(first).toBeGreaterThan(25000);
        expect(first).toBeLessThanOrEqual(30000);
        expect(second).toBeGreaterThanOrEqual(5000);
        expect(second).toBeLessThanOrEqual(10000);
    });

    const retryId = 'df03fc9a-6c77-4684-b983-559af1f10af4';

    async function retryStatus(retry, account = 'alice') {
        const result = await fetch(`${baseUrl}/vertex-retry`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test-Account': account },
            body: JSON.stringify({ id: retryId, retry }),
        });
        return result.json();
    }

    test('the current user can skip only their own active wait, without sending another generation', async () => {
        let ready;
        const waiting = new Promise(resolve => { ready = resolve; });
        retryDelayMock.mockImplementationOnce((ms, value, options) => {
            ready();
            return delay(ms, value, options);
        });
        fetchMock.mockResolvedValueOnce(errorResponse());
        const pending = generate({ stream: true, vertexai_retry_id: retryId });
        await waiting;
        expect(await retryStatus(1, 'bob')).toBeNull();
        const current = await retryStatus(2);
        expect(current).toEqual({ count: 1, startedAt: expect.any(Number), retryAt: expect.any(Number), now: expect.any(Number) });
        expect(current.retryAt).toBeGreaterThan(current.now);
        expect(await retryStatus(1)).toBeNull();
        expect(await (await pending).text()).toContain('Hello');
        expect(await retryStatus()).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][1].body).not.toContain(retryId);
    });

    test('retries when the auth mode defaults to Express', async () => {
        fetchMock.mockResolvedValueOnce(errorResponse());
        const response = await generate({ vertexai_auth_mode: undefined });
        expect(await response.text()).toContain('Hello');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(retryDelayMock).toHaveBeenCalledTimes(1);
        expect(notification).not.toHaveBeenCalled();
    });

    test.each([false, true])('stops retrying when a different error follows a 429 with stream=%s', async (stream) => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        fetchMock.mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(errorResponse(503));
        const response = await generate({ stream }, { notify: true });
        expect(response.ok).toBe(false);
        expect((await response.json()).error.code).toBe(503);
        expect(logs.mock.calls.filter(([line]) => String(line).includes('failed | total'))).toHaveLength(1);
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(retryDelayMock).toHaveBeenCalledTimes(1);
    });

    test('waits for the stream and reports an error inside a successful HTTP response', async () => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const body = new PassThrough();
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', body });
        body.write('data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}\r\n\r\n');
        const response = await generate({ stream: true }, { notify: true });
        expect(notification).not.toHaveBeenCalled();
        body.write('data: {"er');
        body.end('ror":{"message":"Private upstream detail"}}\r\n\r\n');
        expect(await response.text()).toContain('Private upstream detail');
        expect(logs.mock.calls.at(-1)[0]).toContain('failed | total');
        expect(logs.mock.calls.flat().join(' ')).not.toContain('Private upstream detail');
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
    });

    test('reports a partial Gemini stream that ends before its finish reason', async () => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const body = Readable.from(['data: {"candidates":[{"content":{"parts":[{"text":"Partial"}]}}]}\n\n']);
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', body });
        const response = await generate({ stream: true }, { notify: true });
        expect(await response.text()).toContain('Partial');
        expect(logs.mock.calls.at(-1)[0]).toContain('incomplete | total');
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
    });

    test('returns a structured 502 for an upstream failure before the first byte', async () => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        fetchMock.mockImplementationOnce(async () => {
            const body = new PassThrough();
            setImmediate(() => body.destroy(new Error('Private upstream URL')));
            return { ok: true, status: 200, statusText: 'OK', body };
        });
        const response = await generate({ stream: true }, { notify: true });
        expect(response.status).toBe(502);
        expect(response.statusText).toBe('Bad Gateway');
        expect((await response.json()).error.message).toContain('Google Vertex AI');
        expect(errors.mock.calls.flat().join(' ')).not.toContain('Private upstream URL');
        expect(logs.mock.calls.filter(([line]) => line.includes('failed | total'))).toHaveLength(1);
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
        expect((await generate()).ok).toBe(true);
    });

    test('rejects a blocked candidate that also contains partial text', async () => {
        const packet = { candidates: [{ content: { parts: [{ text: 'Partial' }] }, finishReason: 'SAFETY' }] };
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => packet });
        const response = await generate({}, { notify: true });
        expect((await response.json()).error.message).toContain('SAFETY');
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
    });

    test.each([
        ['vertexai', 'express', false, false], ['vertexai', 'express', true, false],
        ['makersuite', 'express', false, true], ['makersuite', 'express', true, true],
        ['vertexai', 'full', false, true], ['vertexai', 'full', true, true],
    ])('returns the original 429 error in %s/%s with stream=%s and retry=%s', async (source, mode, stream, retry) => {
        let authRequests = 0;
        if (mode === 'full') {
            const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            readSecretMock.mockReturnValue(JSON.stringify({
                project_id: 'service-project', client_email: 'test@example.com',
                private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
            }));
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'service-token' }) });
            authRequests = 1;
        }
        fetchMock.mockResolvedValueOnce(errorResponse());
        const response = await generate({ chat_completion_source: source, vertexai_auth_mode: mode, stream, vertexai_express_retry_429: retry }, { notify: true });
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: { code: 429, message: 'Upstream error' } });
        expectOneNotification('AI 回复生成失败，请打开酒馆查看。');
        expect(fetchMock).toHaveBeenCalledTimes(authRequests + 1);
        expect(retryDelayMock).not.toHaveBeenCalled();
    });

    test.each([false, true])('cancels the retry wait immediately with stream=%s', async (stream) => {
        const logs = jest.spyOn(console, 'info').mockImplementation(() => {});
        let notifyWaiting;
        const waiting = new Promise(resolve => { notifyWaiting = resolve; });
        retryDelayMock.mockImplementationOnce((ms, value, options) => {
            notifyWaiting(options.signal);
            return delay(ms, value, options);
        });
        fetchMock.mockResolvedValue(errorResponse());
        const controller = new AbortController();
        const pending = generate({ stream, vertexai_retry_id: retryId }, { signal: controller.signal, notify: true }).catch(error => error);
        const upstreamSignal = await waiting;
        expect((await retryStatus()).count).toBe(1);
        const aborted = once(upstreamSignal, 'abort');
        controller.abort();

        const [error] = await Promise.all([pending, aborted]);
        expect(error).toMatchObject({ name: 'AbortError' });
        await expect(retryDelayMock.mock.results[0].value).rejects.toMatchObject({ name: 'AbortError' });
        expect(upstreamSignal.aborted).toBe(true);
        expect(logs.mock.calls.filter(([line]) => String(line).includes('cancelled | total'))).toHaveLength(1);
        expect(await retryStatus()).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(retryDelayMock).toHaveBeenCalledTimes(1);
        expect(notification).not.toHaveBeenCalled();
    });

    test.each([false, true])('cancels an in-flight retry with stream=%s', async (stream) => {
        let notifyStarted;
        const started = new Promise(resolve => { notifyStarted = resolve; });
        fetchMock.mockResolvedValueOnce(errorResponse()).mockImplementationOnce((_url, { signal }) => {
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                notifyStarted(signal);
            });
        });
        const controller = new AbortController();
        const pending = generate({ stream }, { signal: controller.signal, notify: true }).catch(error => error);
        const upstreamSignal = await started;
        const aborted = once(upstreamSignal, 'abort');
        controller.abort();

        const [error] = await Promise.all([pending, aborted]);
        expect(error).toMatchObject({ name: 'AbortError' });
        await expect(fetchMock.mock.results[1].value).rejects.toMatchObject({ name: 'AbortError' });
        expect(upstreamSignal.aborted).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(retryDelayMock).toHaveBeenCalledTimes(1);
        expect(notification).not.toHaveBeenCalled();
    });

    test.each([
        [false, 'auto', null], [false, 'min', 'LOW'], [false, 'low', 'LOW'],
        [true, 'medium', 'MEDIUM'], [true, 'high', 'HIGH'], [true, 'max', maxThinkingLevel],
    ])('sends thinking levels with stream=%s and effort=%s', async (stream, effort, level) => {
        const response = await generate({ stream, reasoning_effort: effort });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, options] = fetchMock.mock.calls[0];
        const requestUrl = new URL(url);
        expect(requestUrl.origin).toBe('https://aiplatform.googleapis.com');
        expect(requestUrl.pathname).toBe(`/v1/projects/test-project/locations/global/publishers/google/models/${model}:${stream ? 'streamGenerateContent' : 'generateContent'}`);
        expect(options.headers['x-goog-api-key']).toBe('vertex-test-key');
        expect(requestUrl.searchParams.has('key')).toBe(false);
        expect(requestUrl.searchParams.get('alt')).toBe(stream ? 'sse' : null);
        const { generationConfig } = JSON.parse(options.body);
        expect(generationConfig.maxOutputTokens).toBe(8192);
        expect(generationConfig.thinkingConfig).toEqual({ includeThoughts: true, ...(level ? { thinkingLevel: level } : {}) });
        for (const field of ['temperature', 'topP', 'topK', 'candidateCount']) {
            expect(generationConfig).not.toHaveProperty(field);
        }
    });

    test('sends maximum effort independently of thought summaries', async () => {
        const response = await generate({ reasoning_effort: 'max', include_reasoning: false });
        expect(response.status).toBe(200);
        await response.text();
        const { generationConfig } = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(generationConfig.thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: maxThinkingLevel });
    });

    test.each([
        [false, 'global'], [true, 'global'],
        [false, ' GLOBAL '], [true, ' GLOBAL '],
        [false, 'us-central1'], [true, 'us-central1'],
        [false, ''], [true, ''],
    ])('encodes the global resource location with stream=%s and region=%s', async (stream, region) => {
        const response = await generate({ stream, vertexai_region: region, vertexai_express_project_id: ' test-project ' });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        const requestUrl = new URL(fetchMock.mock.calls[0][0]);
        expect(requestUrl.origin).toBe('https://aiplatform.googleapis.com');
        expect(requestUrl.pathname).toBe(`/v1/projects/test-project/locations/global/publishers/google/models/${model}:${stream ? 'streamGenerateContent' : 'generateContent'}`);
        expect(requestUrl.searchParams.get('alt')).toBe(stream ? 'sse' : null);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test.each([undefined, '', '   '])('rejects missing project %s before an implicit-location request', async (projectId) => {
        const response = await generate({ vertexai_region: 'global', vertexai_express_project_id: projectId });
        expect(response.status).toBe(400);
        expect((await response.json()).error.message).toContain('Project ID is required');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test.each(['us', 'eu'])('preserves the explicit %s location', async (region) => {
        const response = await generate({ vertexai_region: region, vertexai_express_project_id: 'test-project' });
        expect(response.status).toBe(200);
        await response.text();
        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(url.origin).toBe(`https://${region}-aiplatform.googleapis.com`);
        expect(url.pathname).toBe(`/v1/projects/test-project/locations/${region}/publishers/google/models/${model}:generateContent`);
    });

    test.each([
        [false, 100000, nonStreamingLimit], [true, 100000, 65536],
        [false, undefined, undefined], [true, undefined, undefined],
    ])('respects single-request output limits with stream=%s and max_tokens=%s', async (stream, maxTokens, expected) => {
        const response = await generate({ stream, max_tokens: maxTokens });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).generationConfig.maxOutputTokens).toBe(expected);
    });

    test('preserves upstream model-access error details', async () => {
        const error = { code: 404, status: 'NOT_FOUND', message: `Publisher model ${model} is not available for this project.` };
        fetchMock.mockResolvedValueOnce({
            ok: false, status: 404, statusText: 'Not Found',
            text: async () => JSON.stringify({ error }),
        });
        const response = await generate();
        expect(response.ok).toBe(false);
        expect(await response.json()).toEqual({ error });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('keeps legacy model sampling and default region', async () => {
        const response = await generate({ model: 'gemini-2.5-pro', reasoning_effort: 'medium' });
        expect(response.status).toBe(200);
        await response.text();
        const [url, options] = fetchMock.mock.calls[0];
        expect(new URL(url).hostname).toBe('us-central1-aiplatform.googleapis.com');
        expect(JSON.parse(options.body).generationConfig).toEqual(expect.objectContaining({
            temperature: 0.7, topP: 0.9, topK: 40, candidateCount: 1,
            thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
        }));
    });

    test('keeps publisher-only Express requests for legacy models', async () => {
        const response = await generate({ model: 'gemini-2.5-pro', vertexai_express_project_id: '' });
        expect(response.status).toBe(200);
        await response.text();
        expect(fetchMock.mock.calls[0][0]).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent');
    });

    test.each([false, true])('preserves an explicit reverse proxy with stream=%s', async (stream) => {
        const response = await generate({ stream, reverse_proxy: 'https://vertex-proxy.example/', proxy_password: 'proxy-key', vertexai_express_project_id: '' });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        const [url, options] = fetchMock.mock.calls[0];
        expect(new URL(url).origin).toBe('https://vertex-proxy.example');
        expect(options.headers.Authorization).toBe('Bearer proxy-key');
        expect(new URL(url).searchParams.get('alt')).toBe(stream ? 'sse' : null);
    });

    test.each([false, true])('uses the global project location in service-account mode with stream=%s', async (stream) => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        readSecretMock.mockReturnValue(JSON.stringify({
            project_id: 'service-project', client_email: 'test@example.com',
            private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        }));
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'service-token' }) });
        const response = await generate({ stream, vertexai_auth_mode: 'full', vertexai_region: ' GLOBAL ' });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Hello');
        const [url, options] = fetchMock.mock.calls[1];
        expect(new URL(url).origin).toBe('https://aiplatform.googleapis.com');
        expect(new URL(url).pathname).toBe(`/v1/projects/service-project/locations/global/publishers/google/models/${model}:${stream ? 'streamGenerateContent' : 'generateContent'}`);
        expect(options.headers.Authorization).toBe('Bearer service-token');
    });
});
