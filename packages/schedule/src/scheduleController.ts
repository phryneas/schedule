import type { ScheduleSignal } from "./types.ts";

function defaultGetNextTime(): number {
  return performance.now();
}

// Store the owning controller on the signal so every signal can use the same shouldYield getter.
const signalController = Symbol("scheduleController");

export class ScheduleController extends AbortController {
  private static readShouldYield(this: { [signalController]: ScheduleController }): boolean {
    return this[signalController].shouldYield;
  }

  private readonly scheduleSignal: ScheduleSignal;
  private nextYield: number;
  private detachParent: (() => void) | undefined;
  private getNextTime: () => number;

  constructor({
    signal,
    getNextTime = defaultGetNextTime,
  }: { signal?: AbortSignal; getNextTime?: () => number } = {}) {
    super();
    const controller = this;
    const nativeSignal = super.signal;
    this.getNextTime = getNextTime;
    this.nextYield = this.getNextTime() + 16;
    this.scheduleSignal = Object.defineProperties(nativeSignal, {
      [signalController]: { value: controller },
      shouldYield: { configurable: true, get: ScheduleController.readShouldYield },
      bump: { configurable: true, value: () => controller.bump() },
      schedule: {
        configurable: true,
        value: (callback: () => void) => controller.schedule(callback),
      },
    }) as ScheduleSignal;
    if (signal?.aborted) {
      super.abort(signal.reason);
    } else if (signal) {
      const abort = () => {
        this.dispose();
        super.abort(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.detachParent = () => signal.removeEventListener("abort", abort);
    }
  }

  override abort(reason?: unknown): void {
    this.dispose();
    super.abort(reason);
  }

  /** Stop forwarding parent cancellation without aborting this controller. */
  dispose(): void {
    this.detachParent?.();
    this.detachParent = undefined;
  }

  override get signal(): ScheduleSignal {
    return this.scheduleSignal;
  }

  protected get shouldYield(): boolean {
    this.signal.throwIfAborted();
    return this.getNextTime() >= this.nextYield;
  }

  protected bump(): void {
    this.nextYield = this.getNextTime() + 16;
  }

  protected schedule(callback: () => void): void {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      callback();
    };
    port2.postMessage(null);
  }
}
