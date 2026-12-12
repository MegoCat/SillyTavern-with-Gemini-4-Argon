function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// SSE events can repeat the same metadata with a different order of object keys.
function metadataKey(metadata) {
    return JSON.stringify(metadata, (_, value) => {
        if (!isObject(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
}

// An event can update just one nested field. Arrays and scalar values are snapshots.
function mergeFields(previous, next) {
    if (!isObject(previous) || !isObject(next)) return next;
    const entries = Object.entries(next).map(([key, value]) => [
        key, Object.hasOwn(previous, key) ? mergeFields(previous[key], value) : value,
    ]);
    return { ...previous, ...Object.fromEntries(entries) };
}

function partForLog(part) {
    const fields = {};
    if (typeof part?.text === 'string') fields.text = part.text;
    if (typeof part?.thought === 'boolean') fields.thought = part.thought;
    if (typeof part?.functionCall?.name === 'string') fields.functionCall = { name: part.functionCall.name };
    if (typeof part?.inlineData?.mimeType === 'string') fields.inlineData = { mimeType: part.inlineData.mimeType };
    return fields;
}

/** Retain response text in Google debug logs without signatures, tool inputs or media bytes. */
export function googleResponseForLog(packet) {
    if (!isObject(packet)) return {};
    const result = summaryFields(packet);
    if (!Array.isArray(packet.candidates)) return result;
    const candidates = packet.candidates.map(candidate => {
        const fields = {};
        if (typeof candidate?.finishReason === 'string') fields.finishReason = candidate.finishReason;
        for (const key of ['content', 'output']) {
            const content = candidate?.[key];
            if (typeof content === 'string') fields[key] = content;
            if (Array.isArray(content?.parts)) fields[key] = { parts: content.parts.map(partForLog) };
        }
        return fields;
    });
    return { ...result, candidates };
}

// Keep the default format predictable even when a provider adds new fields.
const tokenFields = [
    'promptTokenCount', 'cachedContentTokenCount', 'candidatesTokenCount',
    'toolUsePromptTokenCount', 'thoughtsTokenCount', 'totalTokenCount',
];

function summaryFields(packet) {
    const fields = {};
    for (const key of ['responseId', 'modelVersion', 'createTime']) {
        if (typeof packet[key] === 'string') fields[key] = packet[key].slice(0, 256);
    }
    const usage = packet.usageMetadata;
    if (isObject(usage)) {
        const counts = tokenFields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0);
        if (counts.length) fields.usageMetadata = Object.fromEntries(counts.map(key => [key, usage[key]]));
    }
    if (typeof packet.promptFeedback?.blockReason === 'string') {
        fields.promptFeedback = { blockReason: packet.promptFeedback.blockReason.slice(0, 64) };
    }
    return fields;
}

// Filter fields before merging streamed updates. Never accumulate reply text or
// large provider payloads simply to truncate them when a request finishes.
const privateFields = /signature|secret|password|api_?key|authorization|args|arguments|parameters|search|quer(y|ies)|grounding|citation|logprobs|url|uri$|inline_?data|file_?data|response$|^(?:text|prompt|data|content|output|parts|error|message|finishMessage|token|code|executableCode|codeExecutionResult)$/i;
export const MAX_METADATA_CHARS = 8192;

function details(value, budget, depth = 0) {
    if (++budget.items > 128 || depth > 5) return;
    if (typeof value === 'string') return value.slice(0, 256);
    if (Array.isArray(value)) return value.slice(0, 12).map(item => details(item, budget, depth + 1));
    if (!isObject(value)) return value;
    const entries = [];
    for (const key of Object.keys(value)) {
        if (budget.items >= 128 || entries.length >= 32) break;
        if (key.length > 64 || privateFields.test(key)) continue;
        const field = details(value[key], budget, depth + 1);
        if (field !== undefined) entries.push([key, field]);
    }
    return Object.fromEntries(entries);
}

/** Sparse updates from one Vertex request. Keep a bounded copy for logging only. */
export class VertexResponseMetadata {
    fields = {};
    candidates = new Map();

    constructor(detailed = false) {
        this.detailed = detailed;
    }

    add(packet) {
        if (!isObject(packet)) return;
        const { candidates, ...rest } = packet;
        const budget = { items: 0 };
        const fields = this.detailed ? details(rest, budget) : summaryFields(packet);
        this.fields = mergeFields(this.fields, fields);
        const items = Array.isArray(candidates) ? candidates.slice(0, 8) : [];
        for (const [position, candidate] of items.entries()) {
            if (!isObject(candidate)) continue;
            const index = Number.isSafeInteger(candidate.index) ? candidate.index : position;
            if (this.candidates.size >= 8 && !this.candidates.has(index)) continue;
            const entry = this.candidates.get(index) ?? { fields: {}, parts: new Map() };
            this.candidates.set(index, entry);
            if (this.detailed) {
                entry.fields = mergeFields(entry.fields, details(candidate, budget) ?? {});
                for (const key of ['content', 'output']) {
                    if (!Array.isArray(candidate[key]?.parts)) continue;
                    // Part positions restart in each event. Keep distinct metadata once.
                    const parts = entry.parts.get(key) ?? new Map();
                    for (const part of candidate[key].parts) {
                        if (parts.size >= 12 || budget.items >= 128) break;
                        const meta = details(part, budget);
                        if (isObject(meta) && Object.keys(meta).length) parts.set(metadataKey(meta), meta);
                    }
                    if (parts.size) entry.parts.set(key, parts);
                }
            }
            if (Number.isSafeInteger(candidate.index)) entry.fields.index = index;
            if (typeof candidate.finishReason === 'string') entry.fields.finishReason = candidate.finishReason.slice(0, 64);
        }
        // An unbounded sequence of distinct SSE keys can exceed per-event limits.
        if (this.detailed && JSON.stringify(this.snapshot()).length > MAX_METADATA_CHARS) {
            this.fields = { ...summaryFields(this.fields), truncated: true };
            for (const entry of this.candidates.values()) {
                entry.fields = { index: entry.fields.index, finishReason: entry.fields.finishReason };
                entry.parts.clear();
            }
            this.detailed = false;
        }
    }

    snapshot() {
        const result = { ...this.fields };
        const candidates = [];
        for (const entry of this.candidates.values()) {
            const candidate = { ...entry.fields };
            for (const [key, parts] of entry.parts) candidate[key] = { parts: [...parts.values()] };
            if (Object.keys(candidate).length) candidates.push(candidate);
        }
        if (candidates.length) result.candidates = candidates;
        return result;
    }
}
