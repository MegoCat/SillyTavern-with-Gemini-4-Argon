import { describe, expect, test } from '@jest/globals';
import { createGenerationResult, getGeminiResponseOutcome, isVisibleGeminiPart } from '../public/scripts/util/generation-result.js';

function outcome(options, ...packets) {
    const result = createGenerationResult(options);
    packets.forEach(result.add);
    return result.outcome();
}

describe('Gemini stream completion', () => {
    const gemini = { gemini: true };
    const parts = (...parts) => ({ candidates: [{ content: { parts } }] });
    const end = finishReason => ({ candidates: [{ finishReason }] });
    const text = parts({ text: 'reply' });
    const call = parts({ functionCall: { name: 'lookup' } });

    test('uses markers separately from visible text, inline images, thoughts and tools', () => {
        expect(outcome(gemini, text)).toBe('incomplete');
        expect(outcome(gemini, call)).toBe('incomplete');
        expect(outcome(gemini, text, end('STOP'))).toBe('completed');
        expect(outcome(gemini, text, end('MAX_TOKENS'))).toBe('completed');
        expect(outcome(gemini, parts({ thought: true, text: 'thinking' }, { text: ' ' }), end('STOP'))).toBe('failed');
        expect(outcome(gemini, parts({ inlineData: { data: 'YQ==' } }), '[DONE]')).toBe('completed');
        expect(outcome(gemini, text, call, end('STOP'))).toBe('tool');
        expect(outcome(gemini, end('STOP'))).toBe('failed');
    });

    test('an error overrides text and subsequent end markers', () => {
        for (const error of [
            null, { error: {} }, { promptFeedback: { blockReason: 'SAFETY' } }, end('SAFETY'), end('MALFORMED_FUNCTION_CALL'),
            { message: 'not allowed' }, { detail: { error: { message: 'invalid' } } }, { quota_error: true },
        ]) {
            expect(outcome(gemini, text, error, '[DONE]')).toBe('failed');
        }
    });

    test('a client without tools still receives accompanying text', () => {
        const result = createGenerationResult(gemini);
        result.add(call);
        result.add(text);
        result.add(end('STOP'));
        expect(result.outcome()).toBe('tool');
        expect(result.outcome({ allowTools: false })).toBe('completed');
        const toolOnly = createGenerationResult(gemini);
        toolOnly.add(call);
        toolOnly.add(end('STOP'));
        expect(toolOnly.outcome({ allowTools: false })).toBe('failed');
    });

    test('JSON response and first visible part use the same visibility rules', () => {
        expect(getGeminiResponseOutcome(text)).toBe('completed');
        expect(getGeminiResponseOutcome(call)).toBe('tool');
        expect(getGeminiResponseOutcome({ candidates: [{ output: 'reply' }] })).toBe('completed');
        expect(getGeminiResponseOutcome({ candidates: [{ content: [{ text: 'invalid' }] }] })).toBe('failed');
        expect(getGeminiResponseOutcome({ candidates: [{ ...text.candidates[0], finishReason: 'SAFETY' }] })).toBe('failed');
        expect(isVisibleGeminiPart({ text: 'answer' })).toBe(true);
        expect(isVisibleGeminiPart({ text: 'thought', thought: true })).toBe(false);
        expect(isVisibleGeminiPart({ functionCall: { name: 'tool' } })).toBe(false);
        expect(isVisibleGeminiPart({ inlineData: { data: 'YQ==' } })).toBe(true);
    });
});

test('strict OpenAI streams require a choice finish reason or [DONE]', () => {
    const openai = { openai: true };
    const text = { choices: [{ delta: { content: 'answer' } }] };
    const end = finish_reason => ({ choices: [{ finish_reason }] });
    expect(outcome(openai, text)).toBe('incomplete');
    expect(outcome(openai, text, end('stop'))).toBe('completed');
    expect(outcome(openai, text, '[DONE]')).toBe('completed');
    expect(outcome(openai, text, end('content_filter'), '[DONE]')).toBe('failed');
    expect(outcome(openai, { choices: [{ delta: { role: 'assistant' } }] }, '[DONE]')).toBe('failed');
    expect(outcome(openai, { choices: [{ delta: { reasoning_content: 'thinking' } }] }, '[DONE]')).toBe('failed');
    expect(outcome(openai, { choices: [{ delta: { tool_calls: [{ function: { name: 'look' } }] } }] }, end('tool_calls'))).toBe('tool');
});

for (const [data, status] of [
    [{ choices: [{ message: { content: 'reply' } }] }, 'completed'],
    [{ choices: [{ message: { tool_calls: [{ function: { name: 'look' } }] } }] }, 'tool'],
    [{ responseContent: { parts: [{ functionCall: { name: 'look' } }] } }, 'tool'],
    [{ content: [{ type: 'tool_use', name: 'look' }] }, 'tool'],
    [{ content_block: { type: 'tool_use', name: 'look' } }, 'tool'],
    [{ output: 'reply' }, 'completed'],
    [{ token: 'tok' }, 'completed'],
    [{ results: [{ text: 'reply' }] }, 'completed'],
    [{ delta: { message: { content: { text: 'reply' } } } }, 'completed'],
    [{ delta: { type: 'thinking_delta', thinking: 'thinking' } }, 'failed'],
    [{ choices: [], usage: {} }, 'failed'],
]) {
    test(`detects provider-specific results in ${JSON.stringify(data)}`, () => {
        expect(outcome({}, data)).toBe(status);
    });
}
