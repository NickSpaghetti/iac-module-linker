import { FetchRequest } from "../types/WorkerRequest";
import { FETCH_OUTCOMES, RunTimeFetchResponse } from "../types/RunTimeFetchResponse";
import { isAllowedFetchHost } from "../WorkerRequestGuards";

/** Why the worker refused a fetch before making it. */
export const FETCH_REFUSALS = {
    HOST_NOT_ALLOWED: "Host not allowed",
} as const;

const TOO_MANY_REQUESTS = 429;
const RETRY_AFTER_HEADER = "retry-after";

const DEFAULT_MAX_CONCURRENT = 6;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_AFTER_MS = 5_000;

export type WorkerFetchOptions = {
    readonly fetchAsync?: typeof fetch;
    readonly sleepAsync?: (ms: number) => Promise<void>;
    readonly maxConcurrent?: number;
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly maxRetryAfterMs?: number;
};

const defaultSleepAsync = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

const fetchFailed = (error: unknown): RunTimeFetchResponse => ({
    outcome: FETCH_OUTCOMES.FAILED,
    error: String(error),
});

const parseRetryAfterMs = (header: string | null, fallbackMs: number, maxMs: number): number => {
    if (header === null || header.trim() === "") {
        return Math.min(fallbackMs, maxMs);
    }
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
        return seconds >= 0
            ? Math.min(Math.round(seconds * 1_000), maxMs)
            : Math.min(fallbackMs, maxMs);
    }
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) {
        return Math.min(Math.max(0, dateMs - Date.now()), maxMs);
    }
    return Math.min(fallbackMs, maxMs);
};

/**
 * Builds a worker fetch handler that deduplicates concurrent requests for the
 * same url, caps outbound concurrency, and retries 429 rate-limit responses.
 */
export const createWorkerFetcher = (options: WorkerFetchOptions = {}) => {
    const fetchAsync = options.fetchAsync ?? fetch;
    const sleepAsync = options.sleepAsync ?? defaultSleepAsync;
    const maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    const maxRetryAfterMs = Math.max(0, options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS);

    const inFlight = new Map<string, Promise<RunTimeFetchResponse>>();
    const waiters: (() => void)[] = [];
    let active = 0;

    const acquireSlotAsync = async (): Promise<void> => {
        if (active < maxConcurrent) {
            active++;
            return;
        }
        await new Promise<void>((resolve) => {
            waiters.push(resolve);
        });
    };

    const releaseSlot = (): void => {
        const next = waiters.shift();
        if (next !== undefined) {
            next();
        } else {
            active--;
        }
    };

    const fetchWithRetryAsync = async (request: FetchRequest): Promise<RunTimeFetchResponse> => {
        await acquireSlotAsync();
        try {
            for (let attempt = 0; ; attempt++) {
                let response: Response;
                try {
                    response = await fetchAsync(request.url, { cache: request.cache });
                } catch (error) {
                    return fetchFailed(error);
                }
                if (response.status === TOO_MANY_REQUESTS && attempt < maxRetries) {
                    const fallbackMs = baseDelayMs * 2 ** attempt;
                    const delayMs = parseRetryAfterMs(
                        response.headers.get(RETRY_AFTER_HEADER),
                        fallbackMs,
                        maxRetryAfterMs,
                    );
                    await sleepAsync(delayMs);
                    continue;
                }
                if (!response.ok) {
                    return { outcome: FETCH_OUTCOMES.REJECTED, status: response.status };
                }
                try {
                    const data: unknown = await response.json();
                    return { outcome: FETCH_OUTCOMES.OK, data: data };
                } catch (error) {
                    return fetchFailed(error);
                }
            }
        } finally {
            releaseSlot();
        }
    };

    return (request: FetchRequest): Promise<RunTimeFetchResponse> => {
        if (!isAllowedFetchHost(request.url)) {
            return Promise.resolve(fetchFailed(FETCH_REFUSALS.HOST_NOT_ALLOWED));
        }
        const key = `${request.cache}\0${request.url}`;
        const existing = inFlight.get(key);
        if (existing !== undefined) {
            return existing;
        }
        const pending = fetchWithRetryAsync(request).finally(() => {
            inFlight.delete(key);
        });
        inFlight.set(key, pending);
        return pending;
    };
};

const defaultFetcher = createWorkerFetcher();

/**
 * Makes a fetch a content script asked the service worker for.
 * @param request The url and cache mode to fetch with.
 * @returns The JSON body of an ok response, the status of any other, or a
 * failure when the url is not allowed, the fetch throws, or the body is not JSON.
 */
export const fetchForContentScriptAsync = (request: FetchRequest): Promise<RunTimeFetchResponse> =>
    defaultFetcher(request);
