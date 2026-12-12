import childProcess from 'node:child_process';
import { allowsToolCalls, createGenerationResult } from '../public/scripts/util/generation-result.js';
import { observeGenerationStream } from './generation-stream.js';
import { CHAT_COMPLETION_SOURCES } from './constants.js';

const messages = {
    completed: 'AI 回复已就绪。',
    failed: 'AI 回复生成失败，请打开酒馆查看。',
    test: 'Termux 测试通知。',
};

function sendTermuxNotification(status, callback = undefined) {
    if (!Object.hasOwn(messages, status)) return;
    childProcess.execFile('termux-notification', ['--title', 'SillyTavern', '--content', messages[status]], { timeout: 5000 }, (error) => {
        if (error) {
            console.warn('Termux notification failed:', error.code === 'ENOENT'
                ? 'Install the Termux:API app and the termux-api package.'
                : error.message);
        }
        callback?.(error);
    }).stdin?.end();
}

// Keep only opaque identifiers and status, never prompts, results or tool arguments.
const generations = new Map();
const tabs = new Map();

function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > 1024) map.delete(map.keys().next().value);
}

function userKey(request, header) {
    const id = request.headers[header];
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) return;
    return `${request.user?.profile?.handle ?? ''}:${id}`;
}

// An earlier keepalive POST may arrive after the user has already returned.
function updateVisibility(request) {
    const key = userKey(request, 'x-st-termux-tab');
    if (!key) return;
    const revision = Number(request.headers['x-st-termux-revision']);
    const tab = tabs.get(key) ?? { revision: -1, hidden: false };
    if (Number.isSafeInteger(revision) && revision > tab.revision) {
        tab.revision = revision;
        tab.hidden = request.headers['x-st-termux-hidden'] === '1';
        remember(tabs, key, tab);
    }
    return tab;
}

/** Only interactive generation requests from a user who enabled the setting opt in. */
export function getTermuxNotifier(request) {
    if (request.headers['x-st-termux-notify'] !== '1') return;
    const id = userKey(request, 'x-st-termux-id');
    const tab = updateVisibility(request);
    let reported = false;
    return status => {
        if (reported || request.socket.destroyed || generations.get(id) === 'done') return;
        reported = true;
        if (id) remember(generations, id, status === 'tool' ? 'tool' : 'done');
        if (status === 'tool' || (tab && !tab.hidden)) return;
        sendTermuxNotification(status);
    };
}

/** Register after authentication. Clients cannot supply the notification text. */
export function setupTermuxEndpoints(app) {
    app.post('/api/termux/visibility', (request, response) => {
        updateVisibility(request);
        response.sendStatus(204);
    });
    app.post('/api/termux/tool-failed', (request, response) => {
        const id = userKey(request, 'x-st-termux-id');
        if (id && generations.get(id) === 'tool') getTermuxNotifier(request)?.('failed');
        response.sendStatus(204);
    });
    app.post('/api/termux/test', (_request, response) => {
        sendTermuxNotification('test', error => {
            if (error) return response.status(503).json({ error: error.code === 'ENOENT' ? 'missing' : 'failed' });
            response.sendStatus(204);
        });
    });
}

/** Watch the final response, after any upstream retries. A disconnected client may have cancelled it. */
export function observeGenerationResponse(request, response, next) {
    const notify = getTermuxNotifier(request);
    if (!notify) return next();

    const source = request.body?.chat_completion_source;
    const canCallTools = allowsToolCalls(request.body);
    let result = createGenerationResult();
    const json = response.json;
    response.json = function (body) {
        result.add(body);
        return json.call(this, body);
    };
    response.locals.observeGenerationStream = (upstream, jsonLines = false) => {
        if (!upstream.ok) return;
        result = createGenerationResult({
            gemini: [CHAT_COMPLETION_SOURCES.VERTEXAI, CHAT_COMPLETION_SOURCES.MAKERSUITE].includes(source),
            openai: [CHAT_COMPLETION_SOURCES.OPENAI, CHAT_COMPLETION_SOURCES.AZURE_OPENAI].includes(source),
            ollama: jsonLines,
        });
        observeGenerationStream(upstream.body, { onPayload: result.add, onError: () => notify('failed'), ollama: jsonLines });
    };
    response.once('finish', () => {
        const outcome = response.statusCode >= 400 ? 'failed' : result.outcome({ allowTools: canCallTools });
        notify(outcome === 'incomplete' ? 'failed' : outcome);
    });
    next();
}
