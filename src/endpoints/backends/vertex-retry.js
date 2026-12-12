import { setTimeout as delay } from 'node:timers/promises';

// Entries exist only during backoff. Never retain a request, response, or provider credentials.
const pending = new Map();

function statusKey(request, id) {
    const handle = request.user?.profile?.handle;
    if (!handle || typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return;
    return `${handle}:${id}`;
}

/** An old button press must not skip a later wait on the same request. */
export function vertexRetryStatus(request, response) {
    const key = statusKey(request, request.body?.id);
    const wait = key && pending.get(key);
    response.set('Cache-Control', 'no-store');
    if (!wait) return response.json(null);
    if (request.body.retry === wait.count) {
        wait.wake.abort();
        return response.json(null);
    }
    const { count, startedAt, retryAt } = wait;
    return response.json({ count, startedAt, retryAt, now: Date.now() });
}

function retryDelay(upstream) {
    const header = upstream.headers?.get('retry-after')?.trim();
    if (header) {
        const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
        if (ms > 0) return ms;
    }
    // A missing, malformed or expired hint should never create a tight retry loop.
    return 5000 + Math.floor(Math.random() * 5001);
}

function limit(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : Infinity;
}

/** One generation may retry rejected HTTP requests only, before any body is forwarded. */
export class VertexRetry {
    count = 0;
    waited = 0;

    constructor(request) {
        this.key = statusKey(request, request.body.vertexai_retry_id);
        this.maxRetries = limit(request.body.vertexai_express_max_retries);
        this.maxWait = limit(request.body.vertexai_express_max_wait_seconds) * 1000;
    }

    nextDelay(upstream) {
        if (this.count >= this.maxRetries) return;
        const ms = retryDelay(upstream);
        // Node converts overflowing timers to 1 ms. Return the original error instead.
        if (ms > 0x7fffffff || this.waited + ms > this.maxWait) return;
        return ms;
    }

    async wait(ms, signal) {
        const now = Date.now();
        this.startedAt ??= now;
        const wake = new AbortController();
        const wait = { count: ++this.count, startedAt: this.startedAt, retryAt: now + ms, wake };
        if (this.key) pending.set(this.key, wait);
        try {
            await delay(ms, undefined, { signal: this.key ? AbortSignal.any([signal, wake.signal]) : signal });
            this.waited += ms;
        } catch (error) {
            if (signal.aborted || !wake.signal.aborted || error.name !== 'AbortError') throw error;
            this.waited += Math.max(0, Date.now() - now);
        } finally {
            if (pending.get(this.key) === wait) pending.delete(this.key);
        }
    }
}
