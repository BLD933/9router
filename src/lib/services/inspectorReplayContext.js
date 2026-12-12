import { AsyncLocalStorage } from "node:async_hooks";

const replayScope = new AsyncLocalStorage();

/** True only while an authenticated inspector replay is executing. */
export function isInspectorReplay() {
  return replayScope.getStore() === true;
}

/** Run a replay in an isolated server-side privacy scope. */
export function withInspectorReplay(fn) {
  return replayScope.run(true, fn);
}
