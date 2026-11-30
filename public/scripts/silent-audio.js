import { t } from './i18n.js';

const RECOVERY_DELAY_MS = 500;
const MIN_RECOVERY_INTERVAL_MS = 5000;

export function initSilentAudioButton() {
    const button = document.getElementById('wand_silent_audio');
    const audio = /** @type {HTMLAudioElement} */ (document.getElementById('silent_audio_player'));
    if (!button || !(audio instanceof HTMLAudioElement)) return;
    const label = button.querySelector('span');

    // The user's choice belongs to this document. A native pause can interrupt an enabled loop.
    let state;
    let pageActive = true;
    let attempt = null;
    let retryTimer;
    let lastRecovery = -Infinity;

    function setState(next) {
        if (state === next) return;
        state = next;
        if (state === 'stopped') label.textContent = t`Start silent audio`;
        else if (state === 'needsTap') label.textContent = t`Resume silent audio`;
        else label.textContent = t`Stop silent audio`;
    }

    const interrupted = () => audio.paused || audio.ended || Boolean(audio.error);
    const canRecover = () => pageActive && (state === 'enabled' || (state === 'awaitingReturn' && !document.hidden)) && interrupted();

    function clearRetry() {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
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
        console.debug('Silent audio interrupted', {
            event: event.type,
            visibility: document.visibilityState,
            currentTime: audio.currentTime,
            mediaErrorCode: audio.error?.code,
        });
        queueRecovery();
    }
    for (const event of ['pause', 'ended', 'error']) audio.addEventListener(event, onInterruption);
    audio.addEventListener('playing', () => {
        if (state !== 'stopped' && !interrupted()) {
            clearRetry();
            setState('enabled');
        }
    });

    function onReturn() {
        if (!pageActive || document.hidden) return;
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
    });
    window.addEventListener('pageshow', () => {
        pageActive = true;
        onReturn();
    });

    setState('stopped');
    button.addEventListener('click', () => {
        if (state === 'enabled' || state === 'awaitingReturn') {
            setState('stopped');
            attempt = null;
            clearRetry();
            audio.pause();
        } else {
            lastRecovery = -Infinity;
            void play(true);
        }
    });
}
