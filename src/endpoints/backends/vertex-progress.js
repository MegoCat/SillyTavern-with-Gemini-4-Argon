import process from 'node:process';
import { inspect } from 'node:util';
import { createGenerationResult, isVisibleGeminiPart } from '../../../public/scripts/util/generation-result.js';
import { LOG_LEVELS } from '../../constants.js';
import { observeGenerationStream } from '../../generation-stream.js';
import { color, getConfigValue } from '../../util.js';
import { MAX_METADATA_CHARS, VertexResponseMetadata } from './vertex-response-metadata.js';

const live = new Set();
let nextId = 0;
let timer;
let lastRow;

function clock(ms) {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const prefix = minutes < 60 ? String(minutes) : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
    return `${prefix}:${String(seconds % 60).padStart(2, '0')}`;
}

function duration(ms) {
    return ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : clock(ms);
}

// Only reclaim our row if no other server output or terminal resize intervened.
function reclaimRow() {
    const row = lastRow;
    lastRow = undefined;
    return row && row.out === process.stdout.bytesWritten && row.err === process.stderr.bytesWritten
        && row.columns === process.stdout.columns ? '\x1b[1A\r\x1b[2K' : '';
}

function draw() {
    if (!live.size) return;
    const now = performance.now();
    const tasks = [...live];
    const index = Math.floor(now / 3000) % tasks.length;
    const task = tasks[index];
    const position = tasks.length > 1 ? `[${index + 1}/${tasks.length}] ` : '';
    // All live fields are ASCII, so one character occupies one terminal column.
    const line = (position + task.line(now)).slice(0, Math.max(1, (process.stdout.columns || 80) - 1));
    const paint = task.backoffAt === undefined ? color.cyan : color.yellow;
    process.stdout.write(reclaimRow() + paint(line) + '\n');
    lastRow = { out: process.stdout.bytesWritten, err: process.stderr.bytesWritten, columns: process.stdout.columns };
}

function print(message) {
    const erase = reclaimRow();
    if (erase) process.stdout.write(erase);
    console.info(message);
}

/** Server-observed timings for one Vertex Express request. */
export class VertexProgress {
    constructor(response, model, stream, mode = getConfigValue('gemini.vertexExpressLogMode', 'standard')) {
        this.id = ++nextId;
        this.started = performance.now();
        this.stream = stream;
        this.limits = 0;
        const showInfo = getConfigValue('logging.minLogLevel', LOG_LEVELS.DEBUG, 'number') <= LOG_LEVELS.INFO;
        this.compact = mode === 'compact';
        this.interactive = showInfo && !this.compact && process.stdout.isTTY && process.env.TERM !== 'dumb';
        this.metadata = showInfo ? new VertexResponseMetadata(mode === 'detailed') : undefined;
        this.tag = `[Vertex #${this.id}]`;
        this.model = String(model).replace(/[^a-zA-Z0-9._/-]/g, '').slice(0, 80);
        if (!this.compact) print(`${this.tag} ${this.model} | ${stream ? 'stream' : 'JSON'}`);
        if (this.interactive) {
            live.add(this);
            timer ??= setInterval(draw, 1000).unref();
            draw();
        }

        const onFinish = () => {
            const outcome = this.result?.outcome({ allowTools: this.allowTools }) ?? this.jsonOutcome;
            this.finish(response.statusCode >= 400 || !outcome ? 'failed' : outcome === 'completed' ? 'done' : outcome);
        };
        const onClose = () => this.finish('cancelled');
        const onError = () => this.finish('failed');
        response.once('finish', onFinish);
        response.once('close', onClose);
        response.once('error', onError);
        this.cleanup = () => {
            response.off('finish', onFinish);
            response.off('close', onClose);
            response.off('error', onError);
        };
        if (response.destroyed) onClose();
    }

    attempt() {
        this.attemptAt = performance.now();
        this.firstAttempt ??= this.attemptAt;
        this.backoffAt = undefined;
        if (this.interactive) draw();
    }

    rateLimited(delay) {
        this.limits++;
        this.backoffAt = performance.now();
        this.retryAt = this.backoffAt + delay;
        if (this.interactive) draw();
        else if (this.limits === 1) console.warn(`${this.tag} HTTP 429 | retrying automatically`);
    }

    headers(upstream) {
        this.headersAt = performance.now();
        this.waitForBody = this.stream && upstream.ok && Boolean(upstream.body);
        if (!this.waitForBody) this.bodyAt = this.headersAt;
        if (upstream.ok && !this.compact) {
            const limited = this.limits ? ` | 429 x${this.limits} ${duration(this.attemptAt - this.firstAttempt)}` : '';
            print(`${this.tag} HTTP ${upstream.status}${limited} | wait ${duration(this.headersAt - this.attemptAt)}`);
        }
        if (this.interactive) draw();
    }

    recordResponse(packet, outcome) {
        this.jsonOutcome = outcome;
        this.metadata?.add(packet);
    }

    observeStream(source, signal, allowTools = true) {
        this.allowTools = allowTools;
        this.result = createGenerationResult({ gemini: true });
        source.once('data', () => {
            this.bodyAt = performance.now();
            if (this.interactive) draw();
        });
        observeGenerationStream(source, {
            onPayload: packet => {
                this.result.add(packet);
                this.metadata?.add(packet);
                const candidate = packet?.candidates?.[0];
                const content = candidate?.content ?? candidate?.output;
                if (typeof content === 'string' ? content.trim() : Array.isArray(content?.parts) && content.parts.some(isVisibleGeminiPart)) {
                    this.lastOutput = performance.now();
                    this.firstOutput ??= this.lastOutput;
                }
            },
            // Only the forwarding layer knows whether it can still send a 502.
            onError: () => {
                if (!signal.aborted) this.finish('failed');
            },
        });
    }

    line(now) {
        const prefix = `#${this.id} ${clock(now - this.started)} | `;
        if (this.backoffAt !== undefined) {
            const remaining = Math.max(0, Math.ceil((this.retryAt - now) / 1000));
            return `${prefix}429 x${this.limits} | retry in ${remaining}s | ${clock(now - this.backoffAt)}`;
        }
        let stage = 'prepare';
        if (this.bodyAt !== undefined) stage = 'receive';
        else if (this.headersAt !== undefined) stage = 'first byte';
        else if (this.attemptAt !== undefined) stage = 'wait';
        const since = this.bodyAt ?? this.headersAt ?? this.attemptAt ?? this.started;
        const limits = this.limits ? ` | 429 x${this.limits} ${clock(this.attemptAt - this.firstAttempt)}` : '';
        return `${prefix}${stage} ${clock(now - since)}${limits}`;
    }

    finish(outcome) {
        if (!this.cleanup) return;
        this.cleanup();
        this.cleanup = undefined;
        const end = performance.now();
        const first = this.firstAttempt ?? end;
        // Rejected attempts and their sleeps belong to rate limiting, even if stopped mid-sleep.
        const attempt = this.backoffAt === undefined ? (this.attemptAt ?? end) : end;
        const headers = this.headersAt ?? end;
        const body = this.bodyAt ?? end;
        const parts = this.compact ? [this.model] : [`prep ${duration(first - this.started)}`];
        if (this.limits) parts.push(`429 x${this.limits} ${duration(attempt - first)}`);
        const metadata = this.metadata?.snapshot();
        this.metadata = undefined;
        if (!this.compact) {
            if (this.attemptAt !== undefined && this.backoffAt === undefined) parts.push(`wait ${duration(headers - attempt)}`);
            if (this.waitForBody) parts.push(`first byte ${duration(body - headers)}`);
            if (this.bodyAt !== undefined) parts.push(`receive ${duration(end - body)}`);
            if (this.firstOutput !== undefined) parts.push(`first output at ${duration(this.firstOutput - this.started)}`);
            const tokens = metadata?.usageMetadata?.candidatesTokenCount;
            const seconds = (this.lastOutput - this.firstOutput) / 1000;
            if (outcome === 'done' && seconds >= 0.1 && Number.isSafeInteger(tokens) && tokens > 0) {
                parts.push(`~${(tokens / seconds).toFixed(1)} tokens/s`);
            }
        }
        live.delete(this);
        if (!live.size) {
            clearInterval(timer);
            timer = undefined;
        }
        const title = `${this.tag} ${outcome} | total ${duration(end - this.started)}`;
        const paint = { done: color.green, failed: color.red, cancelled: color.yellow }[outcome] ?? color.yellow;
        let summary;
        if (this.interactive) {
            const lines = [''];
            for (const part of parts) {
                const last = lines.length - 1;
                const joined = lines[last] ? lines[last] + ' | ' + part : part;
                if (lines[last] && joined.length + 2 >= (process.stdout.columns || 80)) lines.push(part);
                else lines[last] = joined;
            }
            summary = paint(title) + '\n  ' + lines.join('\n  ');
        } else {
            summary = [title, ...parts].join(' | ');
        }
        if (metadata && Object.keys(metadata).length) {
            const detail = this.interactive ? inspect(metadata, {
                colors: false, depth: 8, maxArrayLength: 12, maxStringLength: 256,
                breakLength: process.stdout.columns || 80, compact: 3,
            }) : JSON.stringify(metadata);
            summary += (this.compact ? ' | ' : '\n  ') + 'API metadata ' + detail.slice(0, MAX_METADATA_CHARS);
        }
        print(summary);
        draw();
    }
}
