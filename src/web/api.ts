import { $ } from "./dom.js";
import type { State } from "./types.js";

/** The latest state from the app. Null until the first message arrives. */
export const current: { state: State | null } = { state: null };

export async function request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const isFile = body instanceof Blob;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { "X-Audio-Suite": "1", ...(isFile ? {} : { "Content-Type": "application/json" }) },
      body: isFile ? body : body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Couldn't reach the app. Check that it is still running.");
  }
  const answer = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(answer?.error ?? `The app answered with error ${res.status}.`);
  return answer as T;
}

let problemTimer: ReturnType<typeof setTimeout> | undefined;
export function showProblem(message: string) {
  $("problem").textContent = message;
  $("problem").hidden = false;
  clearTimeout(problemTimer);
  problemTimer = setTimeout(() => ($("problem").hidden = true), 10_000);
}

export const command = (body: Record<string, unknown>) =>
  request("POST", "/api/command", body).then(
    () => {},
    (error: Error) => showProblem(error.message),
  );

/** While a slider moves, send at most one request at a time and always finish with the last value. */
export function sliderSender(build: (value: number) => Record<string, unknown>) {
  let next: number | null = null;
  let busy = false;
  return async (value: number) => {
    next = value;
    if (busy) return;
    busy = true;
    while (next !== null) {
      const body = build(next);
      next = null;
      await command(body);
    }
    busy = false;
  };
}
