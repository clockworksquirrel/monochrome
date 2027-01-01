export const SPECTRIMA_ROOT = 'https://api.spectrima.org/api';

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const invokeFn = (): TauriInvoke | null => {
    if (typeof window === 'undefined') return null;
    const internals = (window as { __TAURI_INTERNALS__?: { invoke?: TauriInvoke } }).__TAURI_INTERNALS__;
    return typeof internals?.invoke === 'function' ? internals.invoke : null;
};

export const canUseSpectrima = (): boolean => invokeFn() !== null;

export interface SpectrimaPlayReply {
    status: number;
    body: string;
    retryAfter: string | null;
}

export const spectrimaPlay = async (
    id: string,
    q: 'low' | 'high' | 'lossless',
    failed: string | null,
    only: string | null
): Promise<SpectrimaPlayReply | null> => {
    const invoke = invokeFn();
    if (!invoke) return null;
    const params = new URLSearchParams({ q });
    if (failed) params.set('failed', failed);
    if (only) params.set('only', only);
    const path = `/api/v2/play/${encodeURIComponent(id)}?${params}`;
    try {
        const reply = (await invoke('spectrima_request', { method: 'GET', path, body: null })) as {
            status?: number;
            body?: string;
            retry_after?: string | null;
        } | null;
        if (!reply || typeof reply.status !== 'number') return null;
        return {
            status: reply.status,
            body: typeof reply.body === 'string' ? reply.body : '',
            retryAfter: typeof reply.retry_after === 'string' ? reply.retry_after : null,
        };
    } catch {
        return null;
    }
};

const MEDIA_URL = /^https:\/\/api\.spectrima\.org\/api\/media\/audio\/([A-Za-z0-9_-]+)$/;
const TOKEN = /^[A-Za-z0-9_-]+$/;

let streamBase: string | null = null;

export const spectrimaStreamUrl = async (url: string): Promise<string | null> => {
    const match = MEDIA_URL.exec(url);
    const tok = match?.[1];
    if (!tok || !TOKEN.test(tok)) return null;
    const invoke = invokeFn();
    if (!invoke) return null;
    let base = streamBase;
    if (base === null) {
        try {
            const answer = await invoke('spectrima_stream_base');
            if (typeof answer !== 'string' || !answer.endsWith('/')) return null;
            base = answer;
            streamBase = base;
        } catch {
            return null;
        }
    }
    return `${base}spectrima/${tok}`;
};

const MAX_RIDS = 200;
const spectrimaRids = new Set<string>();

export const rememberSpectrimaRid = (rid: string): void => {
    if (!rid) return;
    spectrimaRids.delete(rid);
    spectrimaRids.add(rid);
    while (spectrimaRids.size > MAX_RIDS) {
        const oldest = spectrimaRids.values().next().value;
        if (oldest === undefined) break;
        spectrimaRids.delete(oldest);
    }
};

export const isSpectrimaRid = (rid: string | null | undefined): boolean =>
    typeof rid === 'string' && spectrimaRids.has(rid);

export const reportSpectrima = (rid: string, json: string): void => {
    const invoke = invokeFn();
    if (!invoke || !rid) return;
    const path = `/api/v2/report/${encodeURIComponent(rid)}`;
    void invoke('spectrima_request', { method: 'POST', path, body: json }).catch(() => undefined);
};

export const resetSpectrimaForTests = (): void => {
    streamBase = null;
    spectrimaRids.clear();
};
