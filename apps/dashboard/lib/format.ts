/** "45s", "3m 20s", "2h 5m": short enough for a table cell. */
export function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
    const hours = Math.floor(minutes / 60);
    return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

export function formatSeconds(seconds: number | null): string {
    return seconds === null ? '–' : formatDuration(seconds * 1000);
}

export function formatPercent(value: number | null): string {
    return value === null ? '–' : `${Math.round(value * 100)}%`;
}

export function formatClock(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDateTime(timestamp: number): string {
    return new Date(timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** A one-line rendering of a tool argument for tables. */
export function formatValue(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '–';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function summariseArgs(args: Record<string, unknown>, limit = 110): string {
    const text = Object.entries(args)
        .map(([key, value]) => `${key}: ${formatValue(value)}`)
        .join(' · ');
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
