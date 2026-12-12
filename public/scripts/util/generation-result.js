function hasText(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/** True for visible assistant output, including inline media. */
export function isVisibleGeminiPart(part) {
    return !part?.thought && !part?.functionCall && part?.type !== 'tool_use'
        && part?.type !== 'thinking' && part?.type !== 'reasoning'
        && (hasText(part?.text) || hasText(part?.inlineData?.data));
}

/** A call can be an intermediate success only if the request enabled functions. */
export function allowsToolCalls(body) {
    return body?.tool_choice !== 'none' && Array.isArray(body?.tools)
        && body.tools.some(tool => tool?.type === 'function' && tool.function?.name);
}

/** A complete JSON response does not require a separate stream end marker. */
export function getGeminiResponseOutcome(packet, options = {}) {
    const result = createGenerationResult({ gemini: true });
    result.add(packet);
    result.add('[DONE]');
    return result.outcome(options);
}

/**
 * Track a single reply without retaining text, tool arguments or media.
 * Enable a protocol flag only for a stream that requires its own end marker.
 * @param {{gemini?: boolean, ollama?: boolean, openai?: boolean}} [options] Streaming protocol.
 */
export function createGenerationResult({ gemini = false, ollama = false, openai = false } = {}) {
    let visible = false;
    let tool = false;
    let failed = false;
    let ended = !gemini && !ollama && !openai;

    function addContent(content) {
        if (!Array.isArray(content)) {
            visible ||= hasText(content);
            return;
        }
        for (const part of content) {
            if (!part || part.thought) continue;
            tool ||= Boolean(part.functionCall || part.type === 'tool_use');
            visible ||= isVisibleGeminiPart(part);
        }
    }

    function addMessage(message) {
        if (!message) return;
        addContent(message.content);
        visible ||= hasText(message.content?.text) || hasText(message.text)
            || (Array.isArray(message.images) && message.images.some(image => hasText(image?.image_url?.url)));
        const calls = message.tool_calls;
        tool ||= Boolean(message.function_call || (Array.isArray(calls) ? calls.length : calls));
    }

    function add(data) {
        if (data === '[DONE]' && !ollama) {
            ended = true;
            return;
        }
        if (!data || typeof data !== 'object' || data.error || data.type === 'error' || data.promptFeedback?.blockReason
            || data.quota_error || data.detail || hasText(data.message)) {
            failed = true;
            return;
        }

        if (gemini) {
            const candidate = data.candidates?.[0];
            const reason = candidate?.finishReason;
            if (reason) {
                ended = true;
                failed ||= reason !== 'STOP' && reason !== 'MAX_TOKENS';
            }
            const content = candidate?.content ?? candidate?.output;
            if (typeof content === 'string') addContent(content);
            else if (Array.isArray(content?.parts)) addContent(content.parts);
            return;
        }
        if (ollama) {
            ended ||= data.done === true;
            visible ||= hasText(data.response);
            return;
        }

        const choice = data.choices?.[0];
        const reason = choice?.finish_reason;
        if (reason) {
            ended = true;
            failed ||= reason === 'error' || reason === 'content_filter';
        }
        addMessage(choice?.message ?? choice?.delta);
        addMessage(data.message ?? data.delta?.message);
        addContent(data.responseContent?.parts);
        addContent(data.content);
        tool ||= data.content_block?.type === 'tool_use';
        visible ||= hasText(choice?.text) || hasText(data.delta?.text) || hasText(data.text)
            || hasText(data.results?.[0]?.text) || hasText(data.token) || hasText(data.output)
            || hasText(data.response) || hasText(data[0]?.content);
    }

    /**
     * @param {{allowTools?: boolean}} [options] Whether the caller can perform a tool round.
     * @returns {'completed'|'failed'|'tool'|'incomplete'}
     */
    function outcome({ allowTools = true } = {}) {
        if (failed) return 'failed';
        if (!ended) return 'incomplete';
        if (tool && allowTools) return 'tool';
        return visible ? 'completed' : 'failed';
    }

    return { add, outcome };
}
