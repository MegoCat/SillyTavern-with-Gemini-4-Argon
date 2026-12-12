export const GEMINI_4_MODELS = ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon'];
export const GEMINI_4_REGIONS = ['global', 'us', 'eu'];

/**
 * Resolve a supported Gemini 4 model ID, including versioned model names.
 * @param {string} model Google model name
 * @returns {string|undefined} Base model ID
 */
export function getGemini4Model(model) {
    const modelId = String(model ?? '').split('/').pop() ?? '';
    return GEMINI_4_MODELS.find(id => modelId === id || modelId.startsWith(`${id}-`));
}

/**
 * @param {string} model Google model name
 * @param {boolean} stream Whether the request streams its response
 * @returns {number|undefined} Maximum tokens in one response, if known
 */
export function getGemini4OutputLimit(model, stream) {
    const id = getGemini4Model(model);
    if (!id) return undefined;
    return stream || id === 'gemini-4-neon' ? 65536 : 32768;
}

/**
 * @param {string} model Google model name
 * @param {boolean} stream Whether the request streams its response
 * @param {number} tokens Requested output budget
 * @returns {number} Effective output budget
 */
export function getGeminiOutputTokens(model, stream, tokens) {
    const limit = getGemini4OutputLimit(model, stream);
    return limit && tokens != null && Number.isFinite(Number(tokens)) ? Math.min(Number(tokens), limit) : tokens;
}

/**
 * @param {string} model Google model name
 * @param {string} effort Reasoning effort
 * @returns {string|null} A null value lets the model choose its default.
 */
export function getGemini4ThinkingLevel(model, effort) {
    const id = getGemini4Model(model);
    if (!id) return null;
    if (id === 'gemini-4-neon' && ['max', 'xhigh'].includes(effort)) return 'xhigh';
    if (['min', 'low'].includes(effort)) return 'low';
    if (effort === 'medium') return 'medium';
    if (['high', 'max'].includes(effort)) return 'high';
    return null;
}

/**
 * Older clients and presets use us-central1 as the default for all Vertex models.
 * @param {string} model Google model name
 * @param {string} region Requested location
 * @returns {string} Effective Vertex location
 */
export function normalizeVertexRegion(model, region) {
    const location = String(region ?? '').trim().toLowerCase() || 'us-central1';
    return location === 'us-central1' && getGemini4Model(model) ? 'global' : location;
}

/**
 * Keep the location used by other Google features independent of Gemini 4 chat.
 * @param {object} settings Chat completion settings
 * @param {string} [model] Requested Vertex model
 * @returns {string} Saved location for this model
 */
export function getVertexRegion(settings, model = settings.vertexai_model) {
    const id = getGemini4Model(model);
    if (id && settings.vertexai_gemini4_regions?.[id] !== undefined) {
        return normalizeVertexRegion(model, settings.vertexai_gemini4_regions[id]);
    }
    const inherited = normalizeVertexRegion(model, settings.vertexai_region);
    return id && !GEMINI_4_REGIONS.includes(inherited) ? 'global' : inherited;
}
