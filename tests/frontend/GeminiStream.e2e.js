import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const withParts = (...parts) => ({ candidates: [{ content: { parts } }] });
const stop = { candidates: [{ finishReason: 'STOP' }] };

test.beforeEach(async ({ page }) => {
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/horde/**', route => route.fulfill({ json: [] }));
    await testSetup.awaitST({ page });
});

test('streams all Gemini parts and distinguishes business errors from missing end markers', async ({ page }) => {
    const partial = withParts({ text: 'partial' });
    const events = {
        complete: [
            withParts({ text: 'A' }, { text: 'B', thoughtSignature: 'first' }, { thought: true, text: 'one' }, { thought: true, text: 'two' }),
            withParts({ inlineData: { mimeType: 'image/png', data: 'YQ==' } }, { text: 'C' }, { text: 'D' }),
            withParts({ text: '', thoughtSignature: 'last' }, { thought: true, text: 'three', thoughtSignature: 'ignore' }),
            stop,
        ],
        incomplete: [partial],
        error: [partial, { error: { message: 'Provider failure' } }, '[DONE]'],
        blocked: [{ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }],
        done: [partial, '[DONE]'],
        output: [{ candidates: [{ output: 'Legacy' }] }, { candidates: [{ output: { parts: [{ text: ' response', thoughtSignature: 'legacy' }] }, finishReason: 'STOP' }] }],
    };
    await page.route('**/api/backends/chat-completions/generate', route => {
        const name = route.request().postDataJSON().messages[0].content;
        const body = events[name].map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\r\n\r\n').join('');
        return route.fulfill({ contentType: 'text/event-stream', body });
    });

    const results = await page.evaluate(async () => {
        const { sendOpenAIRequest, oai_settings } = await import('/scripts/openai.js');
        const { power_user } = await import('/scripts/power-user.js');
        const { ChatCompletionService } = await import('/scripts/custom-request.js');
        Object.assign(oai_settings, {
            chat_completion_source: 'vertexai', vertexai_model: 'gemini-4-neon', vertexai_auth_mode: 'express',
            vertexai_express_project_id: 'test-project', vertexai_express_retry_429: false,
            stream_openai: true, show_thoughts: true,
        });
        const results = [];
        for (const client of ['smooth', 'normal', 'custom']) {
            power_user.smooth_streaming = client === 'smooth';
            power_user.smooth_streaming_speed = 100;
            const outcomes = {};
            for (const scenario of ['complete', 'incomplete', 'error', 'blocked', 'done', 'output']) {
                const messages = [{ role: 'user', content: scenario }];
                const stream = client === 'custom'
                    ? await ChatCompletionService.sendRequest({ chat_completion_source: 'makersuite', stream: true, messages })
                    : await sendOpenAIRequest('normal', messages, new AbortController().signal);
                try {
                    for await (const { text, state } of stream()) {
                        outcomes[scenario] = { text, ...state };
                    }
                } catch (error) {
                    outcomes[scenario] = { ...outcomes[scenario], message: error.message, interrupted: Boolean(error.isGenerationInterrupted) };
                }
            }
            results.push(outcomes);
        }
        return results;
    });
    for (const result of results) {
        expect(result.complete).toEqual({
            text: 'A\n\nBC\n\nD', reasoning: 'one\n\ntwothree', signature: 'last',
            images: ['data:image/png;base64,YQ=='], toolSignatures: {},
        });
        expect(result.incomplete).toMatchObject({ text: 'partial', interrupted: true });
        expect(result.error).toMatchObject({ text: 'partial', message: 'Provider failure', interrupted: false });
        expect(result.blocked.message).toContain('SAFETY');
        expect(result.done.text).toBe('partial');
        expect(result.done.message).toBeUndefined();
        expect(result.output).toMatchObject({ text: 'Legacy response', signature: 'legacy' });
    }
});

test('preserves parallel Gemini tool calls when args are omitted', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { ToolManager } = await import('/scripts/tool-calling.js');
        ToolManager.isToolCallingSupported = () => true;
        ToolManager.registerFunctionTool({ name: 'testLookup', action: args => args });
        const parts = [
            { functionCall: { name: 'testLookup' }, thoughtSignature: 'signed' },
            { functionCall: { name: 'testLookup', args: { q: 'example' } } },
        ];
        const calls = [];
        ToolManager.parseToolCalls(calls, { candidates: [{ content: { parts } }] });
        const outputs = [];
        for (const data of [calls, { responseContent: { parts } }]) {
            const { invocations } = await ToolManager.invokeFunctionTools(data);
            outputs.push(invocations.map(({ result, signature }) => [result, signature]));
        }
        return outputs;
    });
    const expected = [['{}', 'signed'], ['{"q":"example"}', null]];
    expect(result).toEqual([expected, expected]);
});

test('keeps Claude message_start and EOF compatibility while surfacing provider errors', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { readGenerationStream } = await import('/scripts/openai.js');
        const { default: EventSourceStream } = await import('/scripts/sse-stream.js');
        const output = [];
        for (const event of [
            { type: 'message_start', message: { content: [] } },
            { detail: { error: { message: 'Invalid configuration' } } },
            { message: 'Not allowed' },
            { quota_error: true, error: 'Out of credits' },
        ]) {
            const response = new Response('data: ' + JSON.stringify(event) + '\n\n');
            try {
                for await (const packet of readGenerationStream(response, new EventSourceStream(), { chatCompletionSource: 'claude', quiet: true })) {
                    output.push(packet.type);
                }
            } catch (error) {
                output.push(error.message);
            }
        }
        return output;
    });
    expect(result).toEqual(['message_start', 'Invalid configuration', 'Not allowed', 'Out of credits']);
});

test('requires end markers for native OpenAI and Gemini and honors SSE errors and clean final lines', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { readGenerationStream } = await import('/scripts/openai.js');
        const { SmoothEventSourceStream } = await import('/scripts/sse-stream.js');
        const openai = 'data: {"choices":[{"delta":{"content":"A"}}]}\n\n';
        const gemini = 'data: {"candidates":[{"content":{"parts":[{"text":"B"}]}}]}\n\n';
        const stop = 'data: {"candidates":[{"finishReason":"STOP"}]}';
        const output = [];
        for (const [chatCompletionSource, body] of [
            ['openai', openai],
            ['azure_openai', openai],
            ['openrouter', openai],
            ['openai', openai + 'data: [DONE]'],
            ['azure_openai', openai + 'data: {"choices":[{"finish_reason":"stop"}]}'],
            ['openai', openai + 'data: {"choices":[{"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n'],
            ['vertexai', gemini + stop],
            ['vertexai', gemini + 'event: error\ndata: {"code":503}\n\n' + stop],
            ['makersuite', gemini + 'event: error\n\n' + stop],
        ]) {
            const stream = readGenerationStream(new Response(body), new SmoothEventSourceStream(), { chatCompletionSource, quiet: true });
            try {
                for await (const packet of stream) {
                    if (!packet) throw new Error('Unexpected empty packet');
                }
                output.push('ok');
            } catch (error) {
                output.push(error.isGenerationInterrupted ? 'interrupted' : 'failed');
            }
        }
        return output;
    });
    expect(result).toEqual(['interrupted', 'interrupted', 'ok', 'ok', 'ok', 'failed', 'ok', 'failed', 'failed']);
});
