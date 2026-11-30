import type { SchedulableIterable } from "./types.ts";
import { noop } from "./noop.ts";

export const schedulableImplementationSymbol = Symbol();

export function observeRejection(value: unknown): void {
  if (
    (typeof value !== "object" || value === null) &&
    typeof value !== "function"
  )
    return;
  if (!("then" in value)) return;
  const then = value.then;
  if (typeof then === "function") {
    then.call(value, noop, noop);
  }
}

type AbortTarget = Pick<AbortController, "abort">;
export class TaskSubscriptions extends Set<Disposable> {
  subscribe(signal: AbortSignal, controller: AbortTarget): Disposable {
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) {
      abort();
      return { [Symbol.dispose]: noop };
    }
    const subscription = {
      [Symbol.dispose]: () => {
        if (this.delete(subscription)) signal.removeEventListener("abort", abort);
      },
    };
    signal.addEventListener("abort", abort, { once: true });
    this.add(subscription);
    return subscription;
  }

  dispose(): void {
    for (const subscription of this) subscription[Symbol.dispose]();
  }
}

// Only call after identifying a function created by makeSchedulable.
export function getSchedulableImplementation<EmittedValue = unknown>(fn: Function) {
  return (fn as unknown as {
    [schedulableImplementationSymbol]: (...args: any[]) => SchedulableIterable<unknown, EmittedValue>;
  })[schedulableImplementationSymbol];
}
