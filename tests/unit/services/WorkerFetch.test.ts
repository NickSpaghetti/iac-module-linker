import { expect } from "@jest/globals";
import { createWorkerFetcher, FETCH_REFUSALS } from "../../../src/services/WorkerFetch";
import { FetchRequest, WORKER_QUERIES } from "../../../src/types/WorkerRequest";
import { TERRAFORM_REGISTRY_HOST } from "../../../src/util/Constants";
import { REGISTRY_CACHE_MODE } from "../../../src/data-access/RegistryApi";
import { FETCH_OUTCOMES, RunTimeFetchResponse } from "../../../src/types/RunTimeFetchResponse";

const request: FetchRequest = {
    contentScriptQuery: WORKER_QUERIES.FETCH,
    url: `https://${TERRAFORM_REGISTRY_HOST}/v1/providers/hashicorp/aws`,
    cache: REGISTRY_CACHE_MODE,
};

const requestFor = (suffix: string): FetchRequest => ({
    ...request,
    url: `https://${TERRAFORM_REGISTRY_HOST}/v1/modules/terraform-aws-modules/${suffix}/aws`,
});

const NOT_ALLOWED_URL = "https://example.com/v1/providers/hashicorp/aws";

const noSleep = (): Promise<void> => Promise.resolve();

// A fetch that gives every url the same answer.
const answering =
    (body: string, status: number): typeof fetch =>
    () =>
        Promise.resolve(new Response(body, { status: status }));

describe("Given a registry that answers with JSON", () => {
    describe("When the fetch is made", () => {
        test("Then I expect the body answered", async () => {
            // Arrange
            const fetcher = createWorkerFetcher({
                fetchAsync: answering('{"versions":["1.0.0"]}', 200),
                sleepAsync: noSleep,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["1.0.0"] },
            });
        });
    });

    describe("When the url and cache mode are passed on", () => {
        test("Then I expect the fetch made with both", async () => {
            // Arrange
            const made: [unknown, unknown][] = [];
            const fetchAsync: typeof fetch = (url, init) => {
                made.push([url, init?.cache]);
                return Promise.resolve(new Response("{}", { status: 200 }));
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            await fetcher(request);

            // Assert
            expect<[unknown, unknown][]>(made).toEqual([[request.url, request.cache]]);
        });
    });
});

describe("Given a registry that answers an error status", () => {
    describe("When the status is not a rate limit", () => {
        test("Then I expect it rejected immediately without retrying", async () => {
            // Arrange
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                calls++;
                return Promise.resolve(new Response("<html>not found</html>", { status: 404 }));
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.REJECTED,
                status: 404,
            });
            expect<number>(calls).toBe(1);
        });
    });

    describe("When every retry is rate limited", () => {
        test("Then I expect it rejected with 429 after exhausting retries", async () => {
            // Arrange
            let calls = 0;
            const delays: number[] = [];
            const fetchAsync: typeof fetch = () => {
                calls++;
                return Promise.resolve(new Response("<html>rate limited</html>", { status: 429 }));
            };
            const fetcher = createWorkerFetcher({
                fetchAsync: fetchAsync,
                sleepAsync: (ms) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                maxRetries: 2,
                baseDelayMs: 500,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.REJECTED,
                status: 429,
            });
            expect<number>(calls).toBe(3);
            expect<number[]>(delays).toEqual([500, 1000]);
        });
    });

    describe("When a rate limit clears on a retry", () => {
        test("Then I expect the body answered", async () => {
            // Arrange
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                calls++;
                if (calls < 3) {
                    return Promise.resolve(new Response("slow down", { status: 429 }));
                }
                return Promise.resolve(new Response('{"versions":["2.0.0"]}', { status: 200 }));
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["2.0.0"] },
            });
            expect<number>(calls).toBe(3);
        });
    });

    describe("When a 429 carries a Retry-After header", () => {
        test("Then I expect the wait to honor it up to the cap", async () => {
            // Arrange
            const delays: number[] = [];
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                calls++;
                if (calls === 1) {
                    return Promise.resolve(
                        new Response("slow down", {
                            status: 429,
                            headers: { "Retry-After": "2" },
                        }),
                    );
                }
                if (calls === 2) {
                    return Promise.resolve(
                        new Response("slow down", {
                            status: 429,
                            headers: { "Retry-After": "120" },
                        }),
                    );
                }
                return Promise.resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            };
            const fetcher = createWorkerFetcher({
                fetchAsync: fetchAsync,
                sleepAsync: (ms) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                maxRetryAfterMs: 5_000,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["1.0.0"] },
            });
            expect<number[]>(delays).toEqual([2_000, 5_000]);
        });
    });

    describe("When a 429 carries a negative or unparseable Retry-After header", () => {
        test("Then I expect it to fall back to exponential backoff", async () => {
            // Arrange
            const delays: number[] = [];
            const headers = ["-5", "not-a-date"];
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                const header = headers[calls++];
                if (header !== undefined) {
                    return Promise.resolve(
                        new Response("slow down", {
                            status: 429,
                            headers: { "Retry-After": header },
                        }),
                    );
                }
                return Promise.resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            };
            const fetcher = createWorkerFetcher({
                fetchAsync: fetchAsync,
                sleepAsync: (ms) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                baseDelayMs: 500,
                maxRetryAfterMs: 5_000,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["1.0.0"] },
            });
            expect<number[]>(delays).toEqual([500, 1_000]);
        });
    });

    describe("When a 429 carries an HTTP-date Retry-After header", () => {
        test("Then I expect a future date capped and a past date clamped to zero", async () => {
            // Arrange
            const delays: number[] = [];
            const futureDate = new Date(Date.now() + 60_000).toUTCString();
            const pastDate = new Date(Date.now() - 60_000).toUTCString();
            const headers = [futureDate, pastDate];
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                const header = headers[calls++];
                if (header !== undefined) {
                    return Promise.resolve(
                        new Response("slow down", {
                            status: 429,
                            headers: { "Retry-After": header },
                        }),
                    );
                }
                return Promise.resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            };
            const fetcher = createWorkerFetcher({
                fetchAsync: fetchAsync,
                sleepAsync: (ms) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                maxRetryAfterMs: 5_000,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["1.0.0"] },
            });
            expect<number[]>(delays).toEqual([5_000, 0]);
        });
    });
});

describe("Given concurrent requests for the same url", () => {
    describe("When two arrive while the first is still in flight", () => {
        test("Then I expect one fetch made and both callers answered", async () => {
            // Arrange
            let calls = 0;
            let releaseFetch!: (response: Response) => void;
            const fetchAsync: typeof fetch = () => {
                calls++;
                return new Promise<Response>((resolve) => {
                    releaseFetch = resolve;
                });
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const first = fetcher(request);
            const second = fetcher(request);
            await Promise.resolve();
            releaseFetch(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            const [firstResponse, secondResponse] = await Promise.all([first, second]);

            // Assert
            expect<number>(calls).toBe(1);
            expect<RunTimeFetchResponse>(firstResponse).toEqual({
                outcome: FETCH_OUTCOMES.OK,
                data: { versions: ["1.0.0"] },
            });
            expect<RunTimeFetchResponse>(secondResponse).toEqual(firstResponse);
        });
    });

    describe("When another arrives after the first has finished", () => {
        test("Then I expect a fresh fetch made", async () => {
            // Arrange
            let calls = 0;
            const fetchAsync: typeof fetch = () => {
                calls++;
                return Promise.resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            await fetcher(request);
            await fetcher(request);

            // Assert
            expect<number>(calls).toBe(2);
        });
    });

    describe("When two concurrent requests use different cache modes", () => {
        test("Then I expect each to make its own fetch", async () => {
            // Arrange
            let calls = 0;
            const resolvers: ((response: Response) => void)[] = [];
            const fetchAsync: typeof fetch = () => {
                calls++;
                return new Promise<Response>((resolve) => {
                    resolvers.push(resolve);
                });
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const first = fetcher({ ...request, cache: "force-cache" });
            const second = fetcher({ ...request, cache: "no-store" });
            await Promise.resolve();
            for (const resolve of resolvers) {
                resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
            }
            await Promise.all([first, second]);

            // Assert
            expect<number>(calls).toBe(2);
        });
    });
});

describe("Given more distinct requests than the concurrency cap", () => {
    describe("When they are all sent at once", () => {
        test("Then I expect no more than the cap in flight at one time", async () => {
            // Arrange
            let active = 0;
            let peak = 0;
            const pending: (() => void)[] = [];
            const fetchAsync: typeof fetch = () => {
                active++;
                peak = Math.max(peak, active);
                return new Promise<Response>((resolve) => {
                    pending.push(() => {
                        active--;
                        resolve(new Response('{"versions":["1.0.0"]}', { status: 200 }));
                    });
                });
            };
            const fetcher = createWorkerFetcher({
                fetchAsync: fetchAsync,
                sleepAsync: noSleep,
                maxConcurrent: 2,
            });

            // Act
            const all = Promise.all([
                fetcher(requestFor("vpc")),
                fetcher(requestFor("eks")),
                fetcher(requestFor("rds")),
                fetcher(requestFor("s3")),
            ]);
            for (let completed = 0; completed < 4; completed++) {
                while (pending.length === 0) {
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                }
                const finish = pending.shift();
                finish?.();
            }
            const responses = await all;

            // Assert
            expect<number>(peak).toBe(2);
            expect<number>(responses.length).toBe(4);
            expect(responses.every((r) => r.outcome === FETCH_OUTCOMES.OK)).toBe(true);
        });
    });
});

describe("Given a registry that answers an ok status with a body that is not JSON", () => {
    describe("When the fetch is made", () => {
        test("Then I expect a failure naming the body, not an empty answer", async () => {
            // Arrange
            const fetcher = createWorkerFetcher({
                fetchAsync: answering("<html>sign in to this network</html>", 200),
                sleepAsync: noSleep,
            });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.FAILED,
                error: expect.stringContaining("SyntaxError"),
            });
        });
    });
});

describe("Given a fetch that throws", () => {
    describe("When the fetch is made", () => {
        test("Then I expect a failure carrying the reason", async () => {
            // Arrange
            const fetchAsync: typeof fetch = () => Promise.reject(new TypeError("Failed to fetch"));
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const response = await fetcher(request);

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.FAILED,
                error: "TypeError: Failed to fetch",
            });
        });
    });
});

describe("Given a url on a host the extension may not reach", () => {
    describe("When the fetch is asked for", () => {
        test("Then I expect a failure and no fetch made", async () => {
            // Arrange
            let fetched = false;
            const fetchAsync: typeof fetch = () => {
                fetched = true;
                return Promise.resolve(new Response("{}"));
            };
            const fetcher = createWorkerFetcher({ fetchAsync: fetchAsync, sleepAsync: noSleep });

            // Act
            const response = await fetcher({ ...request, url: NOT_ALLOWED_URL });

            // Assert
            expect<RunTimeFetchResponse>(response).toEqual({
                outcome: FETCH_OUTCOMES.FAILED,
                error: FETCH_REFUSALS.HOST_NOT_ALLOWED,
            });
            expect<boolean>(fetched).toBe(false);
        });
    });
});
