import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import {
  makeSchedulable,
  commands,
  sync,
  async,
  getSignal,
  yieldNow,
  execute,
  syncAware,
  ScheduleController,
} from "../src/index.ts";
import type { SchedulableIterable } from "../src/index.ts";
import type { ScheduleSignal } from "../src/types.ts";

test("repeated yields and async operations share one listener until run exit", async (t) => {
  function* work() {
    const signal = yield* getSignal;
    const add = t.mock.method(signal, "addEventListener");
    const remove = t.mock.method(signal, "removeEventListener");
    const operation = syncAware({ async: async () => 1 });
    for (let i = 0; i < 8; i++) {
      yield* yieldNow;
      yield* operation();
    }
    assert.equal(add.mock.callCount(), 1);
    assert.equal(remove.mock.callCount(), 0);
    return remove;
  }
  const remove = await async(work(), { startImmediately: true });
  assert.equal(remove.mock.callCount(), 1);
});

test("delegated shouldYield throws the local reason during abort dispatch before the first wait", async () => {
  const parent = new ScheduleController();
  const source = new AbortController();
  const reason = new Error("cancel run");
  let observed: unknown;
  function* work() {
    const signal = yield* getSignal;
    yield* commands.abortOn(source.signal);
    signal.addEventListener("abort", () => {
      try { observed = signal.shouldYield; }
      catch (error) { observed = error; }
    }, { once: true });
    source.abort(reason);
    yield* yieldNow;
  }
  await assert.rejects(async(work(), { signal: parent.signal, startImmediately: true }), error => error === reason);
  assert.equal(observed, reason);
  assert.equal(parent.signal.aborted, false);
});

for (const run of [sync, async]) {
  for (const outcome of ["return", "throw", "cancel"]) {
    test(`${run.name}: releases undisposed subscriptions on ${outcome}`, async () => {
      const source = new AbortController();
      const reason = new Error(outcome);
      const child = makeSchedulable(function* () {
        yield* commands.abortOn(source.signal);
        assert.equal(getEventListeners(source.signal, "abort").length, 2);
      });
      let runSignal!: ScheduleSignal;
      function* work() {
        runSignal = yield* getSignal;
        yield* commands.abortOn(source.signal);
        yield* child.schedulable();
        assert.equal(getEventListeners(source.signal, "abort").length, 1);
        if (outcome === "throw") throw reason;
        if (outcome === "cancel") yield* commands.abortOn(AbortSignal.abort(reason));
      }
      if (outcome === "return") await run(work());
      else await assert.rejects(async () => run(work()), error => error === reason);
      assert.equal(getEventListeners(source.signal, "abort").length, 0);
      source.abort();
      assert.equal(runSignal.aborted, outcome === "cancel");
    });
  }

  for (const outcome of ["return", "throw", "cancel"]) {
    test(`${run.name}: cleans up child task subscriptions before parent cleanup on ${outcome}`, async () => {
      const childSource = new AbortController();
      const parentSource = new AbortController();
      const reason = new Error(outcome);
      function* helper() {
        yield* commands.abortOn(parentSource.signal);
      }
      const child = makeSchedulable(function* () {
        yield* commands.abortOn(childSource.signal);
        if (outcome === "throw") throw reason;
        if (outcome === "cancel") {
          childSource.abort(reason);
          yield* yieldNow;
        }
      });
      let counts: number[] = [];
      function* parent() {
        yield* helper();
        try {
          yield* execute(child)();
        } finally {
          counts = [childSource, parentSource].map(c => getEventListeners(c.signal, "abort").length);
        }
        childSource.abort();
        return (yield* getSignal).aborted;
      }
      if (outcome === "return") assert.equal(await run(parent()), false);
      else await assert.rejects(async () => run(parent()), error => error === reason);
      assert.deepEqual(counts, [0, 1]);
      assert.equal(getEventListeners(parentSource.signal, "abort").length, 0);
    });
  }

  test(`${run.name}: watch disposal cannot cancel a completed scope`, async () => {
    const source = new AbortController();
    function* work() {
      const signal = yield* getSignal;
      {
        using watch = { signal: source.signal, [Symbol.dispose]() { source.abort(); } };
        using cancellation = yield* commands.abortOn(watch.signal);
        assert.equal(getEventListeners(source.signal, "abort").length, 1);
      }
      assert.equal(source.signal.aborted, true);
      assert.equal(signal.aborted, false);
    }
    await run(work());
  });

  test(`${run.name}: already-aborted watch closes the generator`, async () => {
    const reason = new Error("model changed");
    let closed = false;
    function* work() {
      try {
        using cancellation = yield* commands.abortOn(AbortSignal.abort(reason));
        assert.fail("resumed after cancellation");
      } finally {
        closed = true;
      }
    }
    await assert.rejects(async () => run(work()), error => error === reason);
    assert.ok(closed);
  });
}

test("a nested watch cancels only its own async run", async () => {
  const parent = new ScheduleController();
  const watch = new AbortController();
  const reason = new Error("model changed");
  const gate = Promise.withResolvers<void>();
  const wait = syncAware({ async: () => gate.promise });
  const child = makeSchedulable(function* () {
    using cancellation = yield* commands.abortOn(watch.signal);
    yield* wait();
  });
  function* work(watched: boolean) {
    const captured = yield* getSignal;
    try {
      if (watched) yield* child.schedulable();
      else yield* wait();
    } finally {
      assert.equal(captured.reason, watched ? reason : undefined);
    }
    return captured;
  }
  const options = { signal: parent.signal, startImmediately: true };
  const sibling = async(work(false), options);
  const pending = async(work(true), options);
  watch.abort(reason);
  await assert.rejects(pending, error => error === reason);
  gate.resolve();
  assert.equal((await sibling).aborted, false);
  assert.equal(parent.signal.aborted, false);
});

for (const signalKind of ["AbortSignal", "ScheduleSignal"] as const) {
  function wrapSignal(signal: AbortSignal): AbortSignal | ScheduleSignal {
    if (signalKind === "AbortSignal") return signal;
    return new ScheduleController({ signal }).signal;
  }

  test(`${signalKind}: syncAware removes abort listeners on settlement and observes late rejections`, async () => {
    for (const outcome of [
      "resolve",
      "reject",
      "abort",
      "abort in callback",
    ] as const) {
      const controller = new AbortController();
      const reason = new Error(outcome);
      const operation = Promise.withResolvers<number>();
      let activeSignal: ScheduleSignal;
      const work = makeSchedulable(function* () {
        activeSignal = yield* getSignal;
        return yield* syncAware({
          sync: () => 42,
          async: () => {
            if (outcome === "abort in callback") controller.abort(reason);
            return operation.promise;
          },
        })();
      });
      const pending = async(work.schedulable(), {
        signal: wrapSignal(controller.signal),
        startImmediately: true,
      });
      if (outcome !== "abort in callback") {
        assert.equal(getEventListeners(activeSignal!, "abort").length, 1);
      }
      if (outcome === "resolve") {
        operation.resolve(42);
        assert.equal(await pending, 42);
      } else {
        const rejected = assert.rejects(pending, (error) => error === reason);
        if (outcome === "reject") operation.reject(reason);
        else controller.abort(reason);
        await rejected;
        // The external operation can still fail after the scheduler has cancelled.
        operation.reject(new Error("late external failure"));
      }
      assert.equal(getEventListeners(activeSignal!, "abort").length, 0);
    }
  });

  test(
    `${signalKind}: cancellation interrupts a pending syncAware operation and closes all frames`,
    { timeout: 1000 },
    async () => {
      const controller = new AbortController();
      const reason = new Error("cancelled while awaiting");
      const events: string[] = [];
      const child = makeSchedulable(function* () {
        try {
          yield* syncAware({
            sync() {},
            async: () => new Promise<void>(() => {}),
          })();
          events.push("resumed");
        } catch {
          events.push("caught");
        } finally {
          events.push("child closed");
        }
      });
      const parent = makeSchedulable(function* () {
        try {
          yield* execute(child)();
        } finally {
          events.push("parent closed");
        }
      });

      const pending = async(parent.schedulable(), {
        signal: wrapSignal(controller.signal),
        startImmediately: true,
      });
      controller.abort(reason);

      await assert.rejects(pending, (error) => error === reason);
      assert.deepEqual(events, ["child closed", "parent closed"]);
    },
  );
}

test("cancellation while advancing an iterator preserves completion and prevents further work", async () => {
  for (const resumeWithError of [false, true]) {
    for (const returnImmediately of [false, true]) {
      const controller = new AbortController();
      const reason = new Error("cancelled during advancement");
      const events: string[] = [];
      const work = makeSchedulable(function* () {
        yield* getSignal;
        try {
          if (resumeWithError) {
            try {
              yield* execute(() => {
                throw new Error("callback failed");
              })();
            } catch {
              controller.abort(reason);
            }
          } else {
            controller.abort(reason);
          }
          if (!returnImmediately) {
            yield* execute(() => events.push("callback after cancellation"))();
          }
          return 42;
        } finally {
          events.push("closed");
        }
      });

      const result = async(work.schedulable(), { signal: controller.signal, startImmediately: true });
      if (returnImmediately) assert.equal(await result, 42);
      else await assert.rejects(result, error => error === reason);
      assert.deepEqual(events, ["closed"]);
    }
  }
});

test("AbortController cancels scheduled work", async () => {
  const work = makeSchedulable(function* (): SchedulableIterable<number> {
    const signal = yield* getSignal;
    yield* yieldNow;
    signal.throwIfAborted();
    return 42;
  });
  const controller = new AbortController();
  const pending = async(work.schedulable(), {
    signal: controller.signal,
    startImmediately: true,
  });
  controller.abort();

  await assert.rejects(pending, { name: "AbortError" });
});

test("execute propagates cancellation without affecting concurrent runs", async () => {
  const work = makeSchedulable(function* (): SchedulableIterable<number> {
    const signal = yield* getSignal;
    yield* yieldNow;
    signal.throwIfAborted();
    return 42;
  });
  const parent = makeSchedulable(function* (): SchedulableIterable<number> {
    return yield* execute(work)();
  });
  const controller = new AbortController();
  const pending = async(parent.schedulable(), {
    signal: controller.signal,
    startImmediately: true,
  });
  const independent = async(parent.schedulable());
  controller.abort();

  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(await independent, 42);
});

test("ordinary execute callback errors reject the scheduled run", async () => {
  const reason = new Error("callback failed");
  const parent = makeSchedulable(function* (): SchedulableIterable<void> {
    yield* execute(() => {
      throw reason;
    })();
  });

  await assert.rejects(async(parent.schedulable()), (error) => error === reason);
});

test("cancellation during a scheduling wait closes active frames with a custom signal", async () => {
  for (const command of ["yield", "execute", "syncAware"] as const) {
    const controller = new AbortController();
    const reason = new Error(`cancelled during ${command}`);
    const events: string[] = [];
    let expired = false;
    const signal = new (class extends ScheduleController {
      protected override get shouldYield() { return expired; }
      protected override bump() {
        events.push("bump");
      }
    })({ signal: controller.signal }).signal;
    const child = makeSchedulable(function* () {
      try {
        events.push("entered");
        expired = true;
        if (command === "yield") {
          yield* yieldNow;
        } else if (command === "execute") {
          yield* execute(() => events.push("callback"))();
        } else {
          yield* syncAware({
            sync() {
              events.push("sync callback");
            },
            async: async () => {
              events.push("async callback");
            },
          })();
        }
        events.push("resumed");
      } catch {
        events.push("caught");
      } finally {
        events.push("child closed");
      }
    });
    const parent = makeSchedulable(function* () {
      try {
        yield* execute(child)();
        events.push("parent resumed");
      } finally {
        events.push("parent closed");
      }
    });

    const pending = async(parent.schedulable(), { signal, startImmediately: true });
    assert.deepEqual(events, ["entered"]);
    controller.abort(reason);

    await assert.rejects(pending, (error) => error === reason);
    assert.deepEqual(
      events,
      ["entered", "child closed", "parent closed"],
      command,
    );
  }
});
