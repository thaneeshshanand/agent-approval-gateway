'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Fetch JSON now and then every `intervalMs`. The previous data stays on
 * screen while a refresh is in flight, so nothing flashes or jumps.
 */
export function usePolling<T>(url: string, intervalMs = 3000, initial?: T) {
    const [data, setData] = useState<T | undefined>(initial);
    const [error, setError] = useState<string | null>(null);
    const latestUrl = useRef(url);
    latestUrl.current = url;

    const refresh = useCallback(async () => {
        const requested = latestUrl.current;
        try {
            const response = await fetch(requested, { cache: 'no-store' });
            if (!response.ok) throw new Error(`The gateway answered ${response.status}`);
            const body = (await response.json()) as T;
            // Ignore a response for a URL the caller has since moved away from.
            if (requested === latestUrl.current) {
                setData(body);
                setError(null);
            }
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not reach the gateway');
        }
    }, []);

    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), intervalMs);
        return () => clearInterval(timer);
    }, [url, intervalMs, refresh]);

    return { data, error, refresh };
}
