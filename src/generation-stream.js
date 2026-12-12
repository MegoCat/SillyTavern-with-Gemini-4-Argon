import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { createGenerationResult } from '../public/scripts/util/generation-result.js';

// Progress, notifications and Ollama forwarding can all observe the same body.
const readers = new WeakMap();

/**
 * Subscribe before piping a response. All subscribers see the same parsed event.
 * @param {import('node:stream').Readable} source Upstream response body.
 * @param {{ollama?: boolean, onPayload: (packet: any) => void, onEnd?: () => void, onError?: (error: Error) => void}} observer Event handlers.
 */
export function observeGenerationStream(source, observer) {
    const existing = readers.get(source);
    if (existing) {
        existing.push(observer);
        return;
    }

    const subscribers = [observer];
    readers.set(source, subscribers);
    const lines = createInterface({ input: source, terminal: false, crlfDelay: Infinity });
    let firstLine = true;
    let data = [];
    let errorEvent = false;

    function consume(value) {
        let packet = null;
        if (!errorEvent) {
            if (!value.trim()) return;
            if (!observer.ollama && value.trim() === '[DONE]') {
                packet = '[DONE]';
            } else {
                try {
                    packet = JSON.parse(value);
                } catch {
                    // A damaged event must not turn an incomplete reply into a success.
                    packet = null;
                }
            }
        }
        for (const subscriber of subscribers) subscriber.onPayload(packet);
    }

    function dispatch() {
        if (errorEvent || data.length) consume(data.join('\n'));
        data = [];
        errorEvent = false;
    }

    lines.on('line', line => {
        if (!subscribers.length) return;
        if (firstLine) {
            line = line.replace(/^\uFEFF/, '');
            firstLine = false;
        }
        if (observer.ollama) consume(line);
        else if (!line) dispatch();
        else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
        else if (line === 'data') data.push('');
        else if (line.startsWith('event:')) errorEvent = line.slice(6).trim() === 'error';
    });

    function finish(error) {
        if (!readers.delete(source)) return;
        if (!error) dispatch();
        else data = [];
        for (const subscriber of subscribers) {
            if (error) subscriber.onError?.(error);
            else subscriber.onEnd?.();
        }
        subscribers.length = 0;
    }

    // readline flushes the final UTF-8 line synchronously, before pipe() ends the response.
    lines.once('close', () => {
        if (source.readableEnded) finish();
    });
    // node-fetch can emit an abort and a second error while destroying its body.
    // Keep readline's error handler attached until the source actually closes.
    lines.on('error', finish);
    const onClose = () => {
        if (!source.readableEnded) finish(source.errored || new Error('Generation stream interrupted'));
        lines.close();
    };
    source.once('close', onClose);
    if (source.destroyed) queueMicrotask(onClose);
}

/** Convert Ollama's newline-delimited JSON to the SSE consumed by the text completion client. */
export async function forwardOllamaStream(source, response) {
    const result = createGenerationResult({ ollama: true });
    const resume = () => source.resume();
    let protocolError;
    const completion = finished(source, { readable: true, writable: false, cleanup: true });
    observeGenerationStream(source, {
        ollama: true,
        onPayload(data) {
            if (source.destroyed || response.destroyed) return;
            result.add(data);
            if (!data || data.error) {
                const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
                protocolError = new Error(typeof message === 'string' ? message : 'Invalid Ollama response');
                source.destroy(protocolError);
                return;
            }
            const { response: text = '', thinking = '' } = data;
            if (!text && !thinking) return;
            const packet = JSON.stringify({ choices: [{ text, thinking }] });
            if (!response.write('data: ' + packet + '\n\n') && !source.isPaused()) {
                source.pause();
                response.once('drain', resume);
            }
        },
    });
    try {
        await completion;
    } catch (error) {
        // A reported provider error can still be sent as SSE after the first token.
        if (error !== protocolError) throw error;
    } finally {
        response.off('drain', resume);
    }
    if (response.destroyed) return;
    if (result.outcome() !== 'completed') {
        const message = protocolError?.message || 'Ollama stream ended without a completed reply';
        if (!response.headersSent) throw new Error(message);
        response.end('data: ' + JSON.stringify({ error: { message } }) + '\n\n');
        return;
    }
    response.end('data: [DONE]\n\n');
}
