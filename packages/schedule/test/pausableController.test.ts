import assert from "node:assert/strict";
import test from "node:test";
import { abortOn, async, execute, getSignal, ScheduleController } from "../src/index.ts";

class PausableScheduleController extends ScheduleController {
  private gate: PromiseWithResolvers<void> | undefined;

  protected override get shouldYield() {
    return super.shouldYield || !!this.gate;
  }

  pause() { this.gate ??= Promise.withResolvers<void>(); }

  resume() {
    this.gate?.resolve();
    this.gate = undefined;
  }

  override abort(reason?: unknown) {
    super.abort(reason);
    this.resume();
  }

  protected override schedule(callback: () => void) {
    super.schedule(async () => {
      while (this.gate) await this.gate.promise;
      callback();
    });
  }
}

test("cancelling paused work leaves its sibling and consumer callbacks scheduled", { timeout: 2000 }, async () => {
  const controller = new PausableScheduleController();
  const source = new AbortController();
  const callback = Promise.withResolvers<void>();
  const events: string[] = [];
  function* work(name: string, signal?: AbortSignal) {
    try {
      if (signal) {
        yield* abortOn(signal);
        (yield* getSignal).schedule(callback.resolve);
      }
      yield* execute(() => events.push(name))();
    } finally {
      events.push(`closed ${name}`);
    }
  }
  controller.pause();
  const options = { signal: controller.signal, startImmediately: true };
  const first = async(work("first", source.signal), options);
  const sibling = async(work("sibling"), options);
  source.abort(new Error("cancel first"));
  try {
    await assert.rejects(first, error => error === source.signal.reason);
    assert.deepEqual(events, ["closed first"]);
    assert.equal(controller.signal.aborted, false);
  } finally {
    controller.resume();
  }
  await Promise.all([sibling, callback.promise]);
  assert.deepEqual(events, ["closed first", "sibling", "closed sibling"]);
});

for (const origin of ["controller", "parent"]) {
  test(`${origin} cancellation rejects paused work before entry`, { timeout: 2000 }, async () => {
    const parent = new AbortController();
    const controller = new PausableScheduleController({ signal: parent.signal });
    controller.pause();
    const pending = async(execute(() => assert.fail("entered cancelled run"))(), { signal: controller.signal });
    const reason = new Error(origin);
    (origin === "parent" ? parent : controller).abort(reason);
    try {
      await assert.rejects(pending, error => error === reason);
    } finally {
      controller.resume();
    }
  });
}
