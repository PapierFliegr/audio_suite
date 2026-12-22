import { $ } from "./dom.js";
/** The latest state from the app. Null until the first message arrives. */
export const current = { state: null };
export async function request(method, path, body) {
    const isFile = body instanceof Blob;
    let res;
    try {
        res = await fetch(path, {
            method,
            headers: { "X-Audio-Suite": "1", ...(isFile ? {} : { "Content-Type": "application/json" }) },
            body: isFile ? body : body === undefined ? undefined : JSON.stringify(body),
        });
    }
    catch {
        throw new Error("Couldn't reach the app. Check that it is still running.");
    }
    const answer = (await res.json().catch(() => null));
    if (!res.ok)
        throw new Error(answer?.error ?? `The app answered with error ${res.status}.`);
    return answer;
}
let problemTimer;
export function showProblem(message) {
    $("problem").textContent = message;
    $("problem").hidden = false;
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => ($("problem").hidden = true), 10_000);
}
export const command = (body) => request("POST", "/api/command", body).then(() => { }, (error) => showProblem(error.message));
/** While a slider moves, send at most one request at a time and always finish with the last value. */
export function sliderSender(build) {
    let next = null;
    let busy = false;
    return async (value) => {
        next = value;
        if (busy)
            return;
        busy = true;
        while (next !== null) {
            const body = build(next);
            next = null;
            await command(body);
        }
        busy = false;
    };
}
