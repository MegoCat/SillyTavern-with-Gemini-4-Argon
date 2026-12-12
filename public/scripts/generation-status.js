/** State shared by the controls for the current interactive generation. */
const subscribers = new Set();
let status = { active: false, model: '', startedAt: 0, outcome: 'idle', retry: null };
let current;

function publish(change) {
    status = { ...status, ...change };
    for (const callback of subscribers) {
        try {
            callback(status);
        } catch (error) {
            // A closed media window must not interrupt the chat.
            console.debug('Generation status display unavailable', error);
        }
    }
}

export function subscribeGenerationStatus(callback) {
    subscribers.add(callback);
    callback(status);
    return () => subscribers.delete(callback);
}

/** A replacement tool round can reuse both the model and the start time. */
export function onGenerationReplaced(callback) {
    const owner = current;
    return subscribeGenerationStatus(() => {
        if (current !== owner) callback();
    });
}

/** Each tool round takes over the same timer. A late result cannot finish a newer generation. */
export function beginGenerationStatus(model, stop, continuation = false) {
    const handle = { stop };
    current = handle;
    const startedAt = continuation && status.active ? status.startedAt : Date.now();
    publish({ active: true, model, startedAt, outcome: 'generating', retry: null });
    return (outcome) => {
        if (current !== handle) return;
        current = undefined;
        publish({ active: false, outcome, retry: null });
    };
}

export function updateGenerationRetry(retry) {
    if (current) publish({ retry });
}

export function stopActiveGeneration() {
    current?.stop();
}
