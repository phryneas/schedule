import type { SchedulableIterable, ScheduleSignal } from "./types.ts";
import {
  getSchedulableImplementation,
  observeRejection,
  TaskSubscriptions,
} from "./internal.ts";
import { isSchedulableFunction } from "./isSchedulableFunction.ts";
import { SingleCommand } from "./singleCommand.ts";

class SyncRun {
  private readonly controller = new AbortController();
  readonly signal: ScheduleSignal = Object.assign(this.controller.signal, {
    shouldYield: false,
    bump() {},
    schedule() {},
  });
  aborted = false;

  abort(reason?: unknown) {
    if (this.aborted) return;
    const signal = this.signal;
    this.aborted = true;
    Object.defineProperty(signal, "shouldYield", {
      get: () => signal.throwIfAborted(),
    });
    this.controller.abort(reason);
  }
}

let activeRun: SyncRun | undefined;

export function sync<T, EmittedValue = never>(
  iterable: SchedulableIterable<T, EmittedValue>,
  { onValue }: { onValue?: (value: EmittedValue) => void } = {},
): T {
  return executeIterableSync(iterable, onValue);
}

export function executeIterableSync<T, EmittedValue = never>(
  iterable: SchedulableIterable<T, EmittedValue>,
  onValue?: (value: EmittedValue) => void,
): T {
  if (activeRun) return drive(iterable, activeRun, onValue);
  const run = new SyncRun();
  activeRun = run;
  try {
    return drive(iterable, run, onValue);
  } finally {
    activeRun = undefined;
  }
}

function drive<T, EmittedValue>(
  iterable: SchedulableIterable<T, EmittedValue>,
  run: SyncRun,
  onValue?: (value: EmittedValue) => void,
): T {
  const iterator = iterable[Symbol.iterator]();
  const rootCommand = iterator instanceof SingleCommand ? iterator : undefined;
  let nextArg: unknown;
  let throwing = false;
  let subscriptions: TaskSubscriptions | undefined;
  try {
    do {
      if (run.aborted) {
        if (!throwing) observeRejection(nextArg);
        try {
          while (!iterator.return(undefined as T).done) {}
        } finally {
          run.signal.throwIfAborted();
        }
      }
      const result = throwing ? iterator.throw(nextArg) : iterator.next(nextArg);
      throwing = false;
      nextArg = undefined;
      if (result.done) {
        return result.value;
      }
      try {
        if (run.aborted) continue;
        switch (result.value.kind) {
          case "emit": {
            onValue?.(result.value.value);
            break;
          }
          case "getSignal": {
            nextArg = run.signal;
            break;
          }
          case "abortOn": {
            subscriptions ??= new TaskSubscriptions();
            nextArg = subscriptions.subscribe(result.value.signal, run);
            break;
          }
          case "yield": {
            // A defined resumption value completes the reusable yield command.
            nextArg = null;
            break;
          }
          case "execute": {
            const { fn, args, this: thisArg } = result.value;
            nextArg = isSchedulableFunction(fn)
              ? drive(
                  getSchedulableImplementation<EmittedValue>(fn).apply(
                    thisArg,
                    args,
                  ),
                  run,
                  onValue,
                )
              : fn.apply(thisArg, args);
            if (rootCommand) return rootCommand.next(nextArg as T).value as T;
            break;
          }
          case "syncAware": {
            const { sync, args, this: thisArg } = result.value;
            nextArg = sync.apply(thisArg, args);
            break;
          }
        }
      } catch (error) {
        nextArg = error;
        throwing = true;
      }
      // eslint-disable-next-line no-constant-condition
    } while (true);
  } finally {
    subscriptions?.dispose();
  }
}
