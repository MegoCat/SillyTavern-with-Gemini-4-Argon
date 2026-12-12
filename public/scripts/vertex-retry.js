import { getRequestHeaders } from '../script.js';
import { onGenerationReplaced, stopActiveGeneration, updateGenerationRetry } from './generation-status.js';
import { t } from './i18n.js';

const POLL_INTERVAL = 2500;
let stopWatching;

export function retryLimit(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Unattended extension requests need a finite budget even when chat retries are unlimited. */
export function vertexRetrySettings(data, settings, cancellable) {
    const count = retryLimit(data.vertexai_express_max_retries ?? settings.vertexai_express_max_retries);
    const seconds = retryLimit(data.vertexai_express_max_wait_seconds ?? settings.vertexai_express_max_wait_seconds);
    return {
        vertexai_express_retry_429: data.vertexai_express_retry_429 ?? settings.vertexai_express_retry_429,
        vertexai_express_max_retries: cancellable ? count : Math.min(count || 3, 3),
        vertexai_express_max_wait_seconds: cancellable ? seconds : Math.min(seconds || 60, 60),
    };
}

/**
 * While the initial fetch is pending, query only the current user's backoff timer.
 * Neither a status failure nor a manual retry can replay the generation payload.
 * @param {string} id Client-generated request UUID
 * @returns {() => void} Stop polling and clear this request's controls
 */
export function watchVertexRetry(id) {
    stopWatching?.();
    stopWatching = dispose;
    const unsubscribe = onGenerationReplaced(() => dispose(false));
    let pending;
    let timer = setTimeout(poll, 1000);
    let ticker;
    let panel;

    function clear(resetStatus = true) {
        clearInterval(ticker);
        if (panel) {
            panel.remove();
            panel = null;
            if (resetStatus) updateGenerationRetry(null);
        }
    }

    function render({ count, startedAt, retryAt }) {
        const message = document.createElement('small');
        message.setAttribute('role', 'timer');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'menu_button';
        retry.textContent = t`Retry now`;
        retry.onclick = () => {
            retry.disabled = true;
            poll(count);
        };
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'menu_button';
        stop.textContent = t`Stop generation`;
        stop.onclick = () => {
            if (stopWatching === dispose) stopActiveGeneration();
        };
        panel = document.createElement('div');
        panel.className = 'vertex_retry_status';
        panel.append(message, retry, stop);
        document.getElementById('send_form')?.prepend(panel);
        updateGenerationRetry({ count, startedAt, retryAt });

        function tick() {
            const now = Date.now();
            const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
            const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
            message.textContent = t`HTTP 429 · Retry ${count} in ${remaining}s · ${elapsed}s elapsed`;
            if (!remaining) retry.disabled = true;
        }
        tick();
        ticker = setInterval(tick, 1000);
    }

    async function poll(retry) {
        if (stopWatching !== dispose) return;
        clearTimeout(timer);
        pending?.abort();
        const controller = new AbortController();
        pending = controller;
        const sentAt = Date.now();
        let next = POLL_INTERVAL;
        try {
            const response = await fetch('/api/backends/chat-completions/vertex-retry', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ id, retry }),
                signal: controller.signal,
            });
            if (!response.ok) return;
            const state = await response.json();
            if (controller.signal.aborted) return;
            clear();
            // A response queued while Android slept must not restart an expired wait.
            if (Date.now() - sentAt > POLL_INTERVAL) {
                next = 250;
                return;
            }
            if (state) {
                const { count, retryAt, startedAt, now } = state;
                const offset = Date.now() - now;
                render({ count, retryAt: retryAt + offset, startedAt: startedAt + offset });
                next = Math.max(250, retryAt - now + 100);
            } else if (retry) {
                next = 500;
            }
        } catch {
            // A temporary network outage must leave the original generation alone.
        } finally {
            if (!controller.signal.aborted) timer = setTimeout(poll, next);
        }
    }

    function refresh() {
        if (document.hidden) return;
        clear();
        poll();
    }
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', refresh);

    function dispose(resetStatus = true) {
        if (stopWatching !== dispose) return;
        stopWatching = undefined;
        unsubscribe();
        document.removeEventListener('visibilitychange', refresh);
        window.removeEventListener('pageshow', refresh);
        pending?.abort();
        clearTimeout(timer);
        clear(resetStatus);
    }
    return dispose;
}
