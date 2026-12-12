import { expect, jest, test } from '@jest/globals';
import { beginGenerationStatus, stopActiveGeneration, subscribeGenerationStatus, updateGenerationRetry } from '../public/scripts/generation-status.js';

test('tool rounds retain the chat timer and ignore a late completion or retry update', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const states = [];
    const off = subscribeGenerationStatus(state => states.push(state));
    try {
        const originalStop = jest.fn();
        const finish = beginGenerationStatus('argon', originalStop);
        updateGenerationRetry({ count: 2, startedAt: 2000, retryAt: 8000 });
        expect(states.at(-1).retry.count).toBe(2);
        clock.mockReturnValue(9000);
        const stop = jest.fn();
        const finishRound = beginGenerationStatus('argon', stop, true);
        finish('completed');
        expect(states.at(-1)).toMatchObject({ active: true, startedAt: 1000, retry: null });
        stopActiveGeneration();
        expect(stop).toHaveBeenCalledTimes(1);
        expect(originalStop).not.toHaveBeenCalled();
        finishRound('cancelled');
        finishRound('completed');
        stopActiveGeneration();
        updateGenerationRetry({ count: 3 });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(states.at(-1)).toMatchObject({ active: false, outcome: 'cancelled', retry: null });
        const next = beginGenerationStatus('neon', stop);
        expect(states.at(-1)).toMatchObject({ startedAt: 9000, model: 'neon' });
        off();
        next('failed');
        expect(states.at(-1).active).toBe(true);
    } finally {
        off();
        clock.mockRestore();
    }
});
