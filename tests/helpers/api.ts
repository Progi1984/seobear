export interface ApiCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Fake `fetch` that records calls and answers with the value returned by the handler. */
export function fakeApi(handler: (call: ApiCall) => unknown) {
  const calls: ApiCall[] = [];
  const fetchImpl = (async (input: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const isJson = init.headers['content-type'] === 'application/json';
    const call = { url: new URL(input), method: init.method, headers: init.headers, body: isJson ? JSON.parse(init.body!) : init.body };
    calls.push(call);
    const answer = handler(call);
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

/** Sets environment variables for the duration of a task. */
export async function withEnv<T>(values: Record<string, string | undefined>, task: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (env: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return await task();
  } finally {
    apply(previous);
  }
}
