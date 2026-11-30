# @phryneas/schedule

Write a computation once and run it synchronously or cooperatively, giving the
event loop time to handle input and rendering between chunks of work.

Install with `npm install @phryneas/schedule`.

## Getting started

Use a regular generator with `makeSchedulable`. Check the scheduling signal
inside expensive loops and yield when its time budget is used up.

```ts
import { makeSchedulable, commands, sync, async } from "@phryneas/schedule";
import type { SchedulableIterable } from "@phryneas/schedule";

const sum = makeSchedulable(function* sum(
  values: number[],
): SchedulableIterable<number> {
  const signal = yield* commands.getSignal;
  let total = 0;
  for (const value of values) {
    if (signal.shouldYield) {
      yield* commands.yieldNow;
    }
    total += value;
  }
  return total;
});

sum([1, 2, 3]);              // 6, synchronously
sync(sum.schedulable([1, 2, 3]));        // 6, synchronously
await async(sum.schedulable([1, 2, 3])); // 6, cooperatively
```

Call the function directly or use `sync(fn.schedulable(...args))` for a synchronous result.
Use `await async(fn.schedulable(...args), { signal, startImmediately })` to let other work
run between chunks. By default, execution yields to the event loop before
running the iterable. Set `startImmediately: true` to start work
immediately and yield cooperatively afterward. Pass an `AbortSignal` or
`ScheduleSignal` as `signal` to control cancellation or scheduling.

Both schedulers accept scheduling iterables, including plain generator instances.
`sync(iterable)` returns the result directly; `async(iterable, options)` returns
a promise of the awaited result. Create a fresh iterable for each execution.
The `.schedulable(...args)` shortcut creates a command that defers the underlying
function's execution until the scheduler runs it.

Use `commands.abortOn` to cancel the current run and its nested work if an
external signal aborts while the subscription is active. Each run has its own signal, including when
multiple async runs use the same parent scheduling signal.

```ts
using resource = acquireResource();
using cancellation = yield* commands.abortOn(resource.signal);
yield* processResource.schedulable(resource);
```

An already-aborted signal cancels the run immediately. On scope exit,
`cancellation` unsubscribes before `resource` disposes and aborts its signal.
If you omit `using`, the subscription lasts until the task that registered it
returns, throws, or is cancelled. Both `yield* commands.execute(child)(...args)`
and `yield* child.schedulable(...args)` run a schedulable child as its own task.
Its subscriptions end before the parent resumes. A plain `yield* helper()`
shares the calling task and its subscription lifetime.

## Custom scheduling

Subclass `ScheduleController` to customize when work yields and how it resumes.
Override `shouldYield` to request a pause, `bump()` to reset your time budget after
a pause, and `schedule(callback)` to arrange for work to resume:

```ts
import { ScheduleController } from "@phryneas/schedule";

class CustomController extends ScheduleController {
  private deadline = performance.now() + 8;

  protected override get shouldYield(): boolean {
    this.signal.throwIfAborted();
    return performance.now() >= this.deadline;
  }

  protected override bump(): void {
    this.deadline = performance.now() + 8;
  }

  protected override schedule(callback: () => void): void {
    setTimeout(callback, 0);
  }
}

const parent = new AbortController();
const controller = new CustomController({ signal: parent.signal });
try {
  await async(sum.schedulable([1, 2, 3]), { signal: controller.signal });
} finally {
  controller.dispose();
}
```

`ScheduleController` extends `AbortController`, so you can cancel work with
`controller.abort(reason)` and pass its signal to other APIs that accept an
`AbortSignal`. The optional parent signal cancels the controller with the same
reason; cancelling the controller does not cancel its parent.

Call `dispose()` when you no longer need the controller to follow its parent.
It disconnects parent cancellation without cancelling work itself.

## Commands

Import `commands` and use `yield*` with each command inside your generator.

### `commands.getSignal`

Get the current run's signal. Capture it once to check when to yield or whether
the run has been cancelled.

```ts
const signal = yield* commands.getSignal;
```

Read `signal.shouldYield` to decide when to pause. It also checks for
cancellation. Use `signal.throwIfAborted()` when you only need a cancellation
check.

### `commands.yieldNow`

Pause to let other work run, then continue where you left off. In synchronous
execution, this command continues immediately.

```ts
if (signal.shouldYield) {
  yield* commands.yieldNow;
}
```

Put this check inside long loops, as in `sum` above, to keep the UI responsive.

### `commands.emit(value)`

Emit a partial result to the scheduler's optional `onValue` callback:

```ts
const runningTotals = makeSchedulable(function* (
  values: number[],
): SchedulableIterable<number, number> {
  let total = 0;
  for (const value of values) {
    total += value;
    yield* commands.emit(total);
    yield* commands.yieldNow;
  }
  return total;
});

const result = await async(runningTotals.schedulable([1, 2, 3]), {
  onValue(total) { console.log(total); }, // 1, 3, 6
});
// result is 6. sync(iterable, { onValue }) accepts the same callback.
```

`SchedulableIterable<ReturnValue, EmittedValue = never>` tracks the final result
and emitted values separately. `onValue` receives the inferred emission type,
including emissions from scheduled child calls. Without a callback, emitted
values are dropped. Calling a schedulable function directly also drops them.

The callback runs synchronously in both modes; its return value is ignored.
A thrown error is delivered to the generator at `emit`, where it can be caught.
`emit` returns `undefined` and does not itself yield to the event loop.

### `commands.execute(fn)(...args)`

Call another function and get its result, using the current execution mode.
Schedulable functions inherit the current scheduler they are running in.
Promise-valued results are passed back unchanged, so callers can start other
operations before waiting for them. This also applies to the `.schedulable` shortcut.

```ts
const sumBatches = makeSchedulable(function* sumBatches(
  batches: number[][],
): SchedulableIterable<number> {
  let total = 0;
  for (const batch of batches) {
    total += yield* commands.execute(sum)(batch);
  }
  return total;
});
```

Ordinary functions and callbacks also work, but run uninterrupted once called.
For methods, bind the receiver: `yield* commands.execute(object.method).bind(object)(arg)`.

Functions created with `makeSchedulable` also have a reusable `.schedulable` shortcut instead of calling `commands.execute`:

```ts
const total = yield* sum.schedulable(values);
const result = yield* object.method.schedulable.bind(object)(arg);
```

Use `commands.execute` for callbacks that may be ordinary functions. When
supplying a full generic or overloaded signature to `makeSchedulable`, include
the generator call signatures in its `schedulable` property too.
Keep `T` unchanged in the synchronous signature and use `SchedulableIterable<T>`
in the generator signatures. The schedulers infer their result from the iterable;
no separate asynchronous signature is needed.

Use `isSchedulableFunction(fn)` to detect functions created by `makeSchedulable`.

### `commands.syncAware({ sync, async })(...args)`

Call an external dependency's synchronous or promise-returning implementation,
depending on how your function is run, and get its result.
In async mode, the scheduler awaits the async implementation before resuming
the caller.

The `sync` implementation is optional. If omitted, synchronous execution throws
an error stating that synchronous execution is not supported for this command.

The returned wrapper can be reused across calls and schedulers. Use `.call` or
`.bind` when the implementations need a receiver.

```ts
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const sumFile = makeSchedulable(function* sumFile(
  directory: string,
  filename: string,
): SchedulableIterable<number> {
  const signal = yield* commands.getSignal;

  const filePath = join(directory, filename);

  const contents = yield* commands.syncAware({
    sync: (file: string) => readFileSync(file, "utf8"),
    async: (file: string) => readFile(file, "utf8"),
  })(filePath);

  let total = 0;
  for (const line of contents.split(/\r?\n/)) {
    if (signal.shouldYield) {
      yield* commands.yieldNow;
    }
    total += Number(line);
  }
  return total;
});
```

A direct call to `sumFile` reads the file synchronously. Running it with
`async(sumFile.schedulable(directory, filename))` uses the non-blocking `readFile` and lets
the summing loop yield as needed.

## Cancel stale work

Pass an `AbortSignal` to the outer call and abort when the result is no longer
needed, for example when editor input changes or a component unmounts.

```ts
const controller = new AbortController();
const pending = async(sum.schedulable([1, 2, 3]), { signal: controller.signal });

// From an input-change handler or cleanup:
controller.abort();

try {
  const result = await pending;
  if (!controller.signal.aborted) {
    console.log(result); // publish only if this run is still current
  }
} catch (error) {
  if (!controller.signal.aborted) throw error;
}
```

Work stops at its next cancellation check. To cancel an external operation too,
pass it an abort signal if its API supports one.

## Codemod

To transform existing TypeScript code, see
[`@phryneas/schedule-codemod`](https://www.npmjs.com/package/@phryneas/schedule-codemod).
