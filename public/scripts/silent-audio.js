import { t } from './i18n.js';
import { eventSource, event_types } from './events.js';
import { subscribeGenerationStatus } from './generation-status.js';
import { accountStorage } from './util/AccountStorage.js';

const RECOVERY_DELAY_MS = 500;
const MIN_RECOVERY_INTERVAL_MS = 5000;

export function initSilentAudioButton() {
    const button = document.getElementById('wand_silent_audio');
    const audio = /** @type {HTMLAudioElement} */ (document.getElementById('silent_audio_player'));
    if (!button || !(audio instanceof HTMLAudioElement)) return;
    const label = button.querySelector('span');
    const indicator = button.querySelector('small');
    const generationOnly = /** @type {HTMLInputElement} */ (document.getElementById('silent_audio_generation_only'));

    // The user's choice belongs to this document. A native pause can interrupt an enabled loop.
    let state = 'stopped';
    let generating = false;
    let pageActive = true;
    let attempt = null;
    let retryTimer;
    let lastRecovery = -Infinity;
    let handlesSystemPause = false;

    const enabled = () => ['enabled', 'awaitingReturn', 'waiting'].includes(state);
    const interrupted = () => audio.paused || audio.ended || Boolean(audio.error);

    function updatePauseHandler() {
        // Media Session actions are page-wide. Leave other media (e.g. music) in control.
        const claim = state === 'enabled' && pageActive && !interrupted() &&
            ![...document.querySelectorAll('audio, video')].some(player => player instanceof HTMLMediaElement && player !== audio && !player.muted && !player.paused);
        if (claim === handlesSystemPause) return;
        try {
            navigator.mediaSession?.setActionHandler('pause', claim ? () => stop('paused') : null);
            handlesSystemPause = claim;
        } catch {
            // Without Media Session, the wand still provides an explicit stop action.
        }
    }

    function setState(next) {
        state = next;
        button.setAttribute('aria-pressed', String(enabled()));
        if (state === 'stopped') {
            label.textContent = generationOnly.checked ? t`Enable silent audio` : t`Start silent audio`;
            indicator.textContent = t`Off`;
        } else if (state === 'waiting') {
            label.textContent = t`Disable silent audio`;
            indicator.textContent = t`Waiting for generation`;
        } else if (state === 'needsTap' || state === 'paused') {
            label.textContent = t`Resume silent audio`;
            indicator.textContent = state === 'paused' ? t`Paused` : t`Interrupted`;
        } else {
            label.textContent = t`Stop silent audio`;
            indicator.textContent = state === 'awaitingReturn' ? t`Interrupted` : interrupted() ? t`Starting…` : t`Playing`;
        }
        updatePauseHandler();
    }

    const canRecover = () => pageActive && (state === 'enabled' || (state === 'awaitingReturn' && !document.hidden)) && interrupted();

    function clearRetry() {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
    }

    function stop(next) {
        attempt = null;
        clearRetry();
        setState(next);
        audio.pause();
    }

    function deferRecovery(wasHidden = false) {
        if (wasHidden || document.hidden) {
            setState('awaitingReturn');
        } else {
            setState('needsTap');
            toastr.warning(t`Silent audio was interrupted. Resume it from the wand menu.`);
        }
    }

    async function play(manual) {
        clearRetry();
        if (generationOnly.checked && !generating) {
            stop('waiting');
            if (manual) toastr.info(t`Silent audio will play during generation.`);
            return;
        }
        const current = { wasHidden: document.hidden };
        attempt = current;
        setState('enabled');
        try {
            if (audio.error) audio.load();
            await audio.play();
            if (attempt === current && manual && !interrupted()) toastr.info(t`Silent audio is playing on a loop.`);
        } catch (error) {
            if (attempt !== current) return;
            console.debug('Silent audio play() rejected', error, audio.error);
            // A pause can also interrupt the initial play() before it resolves.
            if (!manual || error.name !== 'AbortError') deferRecovery(current.wasHidden);
        } finally {
            if (attempt === current) {
                attempt = null;
                queueRecovery();
            }
        }
    }

    function queueRecovery() {
        if (!canRecover() || attempt || retryTimer !== undefined) return;
        // If Android immediately pauses the player again, yield audio focus until a return or tap.
        if (state === 'enabled' && performance.now() - lastRecovery < MIN_RECOVERY_INTERVAL_MS) {
            deferRecovery();
            return;
        }
        retryTimer = window.setTimeout(() => {
            retryTimer = undefined;
            if (!canRecover() || attempt) return;
            lastRecovery = performance.now();
            void play(false);
        }, RECOVERY_DELAY_MS);
    }

    function onInterruption(event) {
        if (state !== 'enabled' || !pageActive || !interrupted()) return;
        indicator.textContent = t`Interrupted`;
        console.debug('Silent audio interrupted', {
            event: event.type,
            visibility: document.visibilityState,
            currentTime: audio.currentTime,
            mediaErrorCode: audio.error?.code,
        });
        queueRecovery();
    }
    for (const event of ['pause', 'ended', 'error']) audio.addEventListener(event, onInterruption);
    for (const event of ['playing', 'pause', 'ended', 'error']) document.addEventListener(event, updatePauseHandler, true);
    audio.addEventListener('playing', () => {
        if (state === 'stopped' || state === 'waiting') {
            audio.pause();
        } else if (!interrupted()) {
            clearRetry();
            setState('enabled');
        }
    });

    function onReturn() {
        if (!pageActive || document.hidden) return;
        updatePauseHandler();
        // Chrome can deliver the media pause just after it reports the page as visible.
        lastRecovery = -Infinity;
        if (attempt?.wasHidden && interrupted()) attempt = null;
        clearRetry();
        queueRecovery();
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && attempt) attempt.wasHidden = true;
        else onReturn();
    });
    document.addEventListener('resume', onReturn);
    window.addEventListener('focus', onReturn);
    window.addEventListener('pagehide', () => {
        pageActive = false;
        attempt = null;
        clearRetry();
        updatePauseHandler();
    });
    window.addEventListener('pageshow', () => {
        pageActive = true;
        onReturn();
    });

    // The wand menu is created before account storage has been initialized.
    eventSource.once(event_types.SETTINGS_LOADED, () => {
        generationOnly.checked = accountStorage.getItem('silentAudioGenerationOnly') === 'true';
        setState(state);
    });
    generationOnly.addEventListener('change', () => {
        accountStorage.setItem('silentAudioGenerationOnly', String(generationOnly.checked));
        if (!enabled()) setState(state);
        else if (generationOnly.checked && !generating) stop('waiting');
        else if (state === 'waiting') void play(true);
    });
    subscribeGenerationStatus(status => {
        generating = status.active;
        if (!generationOnly.checked || !enabled()) return;
        if (!generating) stop('waiting');
        else if (state === 'waiting' && pageActive) {
            lastRecovery = -Infinity;
            void play(false);
        }
    });
    setState(state);
    button.addEventListener('click', () => {
        if (enabled()) {
            stop('stopped');
        } else {
            lastRecovery = -Infinity;
            void play(true);
        }
    });
}
