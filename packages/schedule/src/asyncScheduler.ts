import {
  getSchedulableImplementation,
  observeRejection,
  TaskSubscriptions,
} from "./internal.ts";
import { isSchedulableFunction } from "./isSchedulableFunction.ts";
import type { Command } from "./commands.ts";
import { ScheduleController } from "./scheduleController.ts";
import { SingleCommand } from "./singleCommand.ts";
import type { SchedulableIterable, ScheduleSignal } from "./types.ts";

interface AsyncOptions<EmittedValue> {
  signal?: AbortSignal | ScheduleSignal;
  startImmediately?: boolean;
  onValue?: (value: EmittedValue) => void;
}

class RunController extends ScheduleController {
  private taskSubscriptions?: Map<number, TaskSubscriptions>;

  subscribe(signal: AbortSignal, depth: number): Disposable {
    const tasks = this.taskSubscriptions ??= new Map<number, TaskSubscriptions>();
    let subscriptions = tasks.get(depth);
    if (!subscriptions) {
      subscriptions = new TaskSubscriptions();
      tasks.set(depth, subscriptions);
    }
    return subscriptions.subscribe(signal, this);
  }

  endTask(depth: number) {
    this.taskSubscriptions?.get(depth)?.dispose();
    this.taskSubscriptions?.delete(depth);
  }

  private rejectWait: ((reason: unknown) => void) | undefined;
  private onAbort: (() => void) | undefined;

  private beginWait(reject: (reason: unknown) => void) {
    this.signal.throwIfAborted();
    this.rejectWait = reject;
    this.listenForAbort();
  }

  protected listenForAbort() {
    if (!this.onAbort) {
      this.onAbort = () => this.handleAbort();
      this.signal.addEventListener("abort", this.onAbort);
    }
  }

  protected handleAbort() {
    this.rejectWait?.(this.signal.reason);
  }

  waitForSchedule(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.beginWait(reject);
      this.schedule(resolve);
    });
  }

  waitForOperation(value: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // Observe late failures even if the callback already cancelled the run.
      Promise.resolve(value).then(resolve, reject);
      this.beginWait(reject);
    });
  }

  [Symbol.dispose]() {
    this.rejectWait = undefined;
    if (this.onAbort) this.signal.removeEventListener("abort", this.onAbort);
    if (this.taskSubscriptions) {
      for (const subscriptions of this.taskSubscriptions.values()) subscriptions.dispose();
    }
    this.dispose();
  }
}

class DelegatingController extends RunController {
  private readonly parentSignal: ScheduleSignal;

  constructor(parentSignal: ScheduleSignal) {
    super({ signal: parentSignal });
    this.parentSignal = parentSignal;
    Object.defineProperties(this, {
      bump: { value: parentSignal.bump.bind(parentSignal) },
      schedule: { value: parentSignal.schedule.bind(parentSignal) },
    });
    if (this.signal.aborted) this.handleAbort();
    else this.listenForAbort();
  }

  protected override get shouldYield(): boolean {
    return this.parentSignal.shouldYield;
  }

  protected override handleAbort() {
    Object.defineProperty(this.signal, "shouldYield", {
      configurable: true,
      get: this.signal.throwIfAborted,
    });
    super.handleAbort();
  }
}

export async function async<T, EmittedValue = never>(
  iterable: SchedulableIterable<T, EmittedValue>,
  { signal, startImmediately, onValue }: AsyncOptions<EmittedValue> = {},
): Promise<Awaited<T>> {
  const controller = signal && "shouldYield" in signal
    ? new DelegatingController(signal as ScheduleSignal)
    : new RunController(signal ? { signal } : {});
  try {
    const scheduleSignal = controller.signal;
    if (!startImmediately) {
      await controller.waitForSchedule();
      scheduleSignal.throwIfAborted();
      scheduleSignal.bump();
    } else {
      scheduleSignal.throwIfAborted();
    }
    return (await executeIterableAsync(iterable, controller, onValue))
      .value as Awaited<T>;
  } finally {
    controller[Symbol.dispose]();
  }
}

async function executeIterableAsync<T, EmittedValue>(
  iterable: SchedulableIterable<T, EmittedValue>,
  controller: RunController,
  onValue?: (value: EmittedValue) => void,
): Promise<{ value: T }> {
  const scheduleSignal = controller.signal;
  const parents: SchedulableIterable<unknown, EmittedValue>[] = [];
  let iterator: SchedulableIterable<unknown, EmittedValue> =
    iterable[Symbol.iterator]();
  const rootCommand = iterator instanceof SingleCommand ? iterator : undefined;
  let nextArg: unknown;
  let throwing = false;
  let checkDeadlineBeforeResume = false;
  do {
    let unobservedResult = throwing ? undefined : nextArg;
    try {
      if (checkDeadlineBeforeResume && !scheduleSignal.aborted && scheduleSignal.shouldYield) {
        if (unobservedResult !== undefined) {
          unobservedResult = undefined;
          observeRejection(nextArg);
        }
        await controller.waitForSchedule();
        if (!scheduleSignal.aborted) scheduleSignal.bump();
      }
    } catch (error) {
      nextArg = error;
      throwing = true;
    }
    checkDeadlineBeforeResume = false;
    if (scheduleSignal.aborted) {
      if (unobservedResult !== undefined) observeRejection(unobservedResult);
      closeAbortedFrames();
    }
    let result: IteratorResult<Command<EmittedValue>, unknown>;
    try {
      result = throwing ? iterator.throw(nextArg) : iterator.next(nextArg);
    } catch (error) {
      controller.endTask(parents.length);
      const parent = parents.pop();
      if (!parent) throw error;
      iterator = parent;
      nextArg = error;
      throwing = true;
      checkDeadlineBeforeResume = true;
      continue;
    }
    throwing = false;
    nextArg = undefined;
    if (result.done) {
      controller.endTask(parents.length);
      const parent = parents.pop();
      if (!parent) return result as { value: T };
      iterator = parent;
      // Returning a promise is distinct from explicitly awaiting a syncAware command.
      nextArg = result.value;
      checkDeadlineBeforeResume = true;
      continue;
    }
    if (scheduleSignal.aborted) closeAbortedFrames();
    try {
      checkDeadlineBeforeResume =
        result.value.kind === "execute" || result.value.kind === "syncAware";
      if (
        result.value.kind === "yield" ||
        (checkDeadlineBeforeResume && scheduleSignal.shouldYield)
      ) {
        await controller.waitForSchedule();
        if (scheduleSignal.aborted) closeAbortedFrames();
        scheduleSignal.bump();
      }
      switch (result.value.kind) {
        case "emit": {
          onValue?.(result.value.value);
          continue;
        }
        case "getSignal": {
          nextArg = scheduleSignal;
          continue;
        }
        case "abortOn": {
          nextArg = controller.subscribe(result.value.signal, parents.length);
          continue;
        }
        case "yield": {
          // A defined resumption value completes the reusable yield command.
          nextArg = null;
          continue;
        }
        case "execute": {
          const { fn, args, this: thisArg } = result.value;
          if (isSchedulableFunction(fn)) {
            const child = getSchedulableImplementation<EmittedValue>(fn)
              .apply(thisArg, args)
              [Symbol.iterator]();
            // A standalone execute command has no user code to resume.
            if (iterator === rootCommand) rootCommand.next();
            else parents.push(iterator);
            iterator = child;
          } else {
            nextArg = fn.apply(thisArg, args);
            if (iterator === rootCommand) return rootCommand.next(nextArg) as { value: T };
          }
          continue;
        }
        case "syncAware": {
          const { async, args, this: thisArg } = result.value;

          const value = async.apply(thisArg, args);
          nextArg = await controller.waitForOperation(value);

          continue;
        }
      }
    } catch (error) {
      nextArg = error;
      throwing = true;
    }
  } while (true);

  function closeAbortedFrames() {
    for (let depth = parents.length; depth >= 0; depth--) {
      const frame = depth === parents.length ? iterator : parents[depth]!;
      try {
        while (!frame.return(undefined).done) {}
      } catch {
        // Finish closing the other frames even if cleanup throws.
      } finally {
        controller.endTask(depth);
      }
    }
    return scheduleSignal.throwIfAborted();
  }
}
