import type { SchedulableIterable } from "./types.ts";

export const schedulableImplementationSymbol = Symbol();

type AbortTarget = Pick<AbortController, "abort">;
const abortSubscriptions = new WeakMap<AbortTarget, Set<Disposable>>();

export function subscribeToAbort(signal: AbortSignal, controller: AbortTarget): Disposable {
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    abort();
    return { [Symbol.dispose]() {} };
  }
  let subscriptions = abortSubscriptions.get(controller);
  if (!subscriptions) {
    subscriptions = new Set();
    abortSubscriptions.set(controller, subscriptions);
  }
  const subscription = {
    [Symbol.dispose]() {
      if (subscriptions.delete(subscription)) signal.removeEventListener("abort", abort);
    },
  };
  signal.addEventListener("abort", abort, { once: true });
  subscriptions.add(subscription);
  return subscription;
}

export function disposeAbortSubscriptions(controller: AbortTarget): void {
  const subscriptions = abortSubscriptions.get(controller);
  if (!subscriptions) return;
  for (const subscription of subscriptions) subscription[Symbol.dispose]();
  abortSubscriptions.delete(controller);
}

// Only call after identifying a function created by makeSchedulable.
export function getSchedulableImplementation<EmittedValue = unknown>(fn: Function) {
  return (fn as unknown as {
    [schedulableImplementationSymbol]: (...args: any[]) => SchedulableIterable<unknown, EmittedValue>;
  })[schedulableImplementationSymbol];
}
