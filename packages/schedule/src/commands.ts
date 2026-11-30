import type {
  SchedulableIterable,
  SchedulableMarker,
  ScheduleSignal,
} from "./types.ts";
import { SingleCommand } from "./singleCommand.ts";
import { ReusableCommand } from "./reusableCommand.ts";
import type {
  HasMultipleSignatures,
  MapResults,
  TypeFunction,
} from "./mapResults.ts";

interface ToSchedulable extends TypeFunction {
  readonly output: SchedulableIterable<this["input"]>;
}

export type Command<EmittedValue = never> =
  | { kind: "getSignal" }
  | { kind: "abortOn"; signal: AbortSignal }
  | { kind: "yield" }
  | { kind: "emit"; value: EmittedValue }
  | {
      kind: "execute";
      fn: (...args: Array<unknown>) => unknown;
      args: Array<unknown>;
      this?: unknown;
    }
  | {
      kind: "syncAware";
      sync: (...args: Array<unknown>) => unknown;
      async: (...args: Array<unknown>) => unknown;
      args: Array<unknown>;
      this?: unknown;
    };

export const yieldNow: SchedulableIterable<void> = new ReusableCommand<void>(
  { kind: "yield" },
  { done: true, value: undefined },
);
export const getSignal: SchedulableIterable<ScheduleSignal> =
  new ReusableCommand<ScheduleSignal>({ kind: "getSignal" });

export function abortOn(signal: AbortSignal): SchedulableIterable<Disposable> {
  return new SingleCommand({ kind: "abortOn", signal });
}

export function emit<EmittedValue>(value: EmittedValue): SchedulableIterable<void, EmittedValue> {
  return new SingleCommand<void, EmittedValue>({ kind: "emit", value });
}

export function execute<Fn extends (...args: any[]) => unknown>(
  fn: HasMultipleSignatures<Fn> extends true
    ? Fn
    : Fn extends SchedulableMarker<
          (...args: any[]) => SchedulableIterable<unknown, unknown>
        >
      ? Fn
      : never,
): Fn extends SchedulableMarker<
  (...args: any[]) => SchedulableIterable<unknown, unknown>
>
  ? Fn["schedulable"]
  : MapResults<Fn, ToSchedulable>;
export function execute<Ret, Args extends Array<unknown>, ThisArg>(
  fn: (this: ThisArg, ...args: Args) => Ret,
): (this: ThisArg, ...args: Args) => SchedulableIterable<Ret>;
export function execute(
  fn: Function,
): (this: unknown, ...args: any[]) => SchedulableIterable<any>;
export function execute(fn: Function) {
  return function executeCommand(
    this: unknown,
    ...args: unknown[]
  ): SchedulableIterable<unknown> {
    return new SingleCommand({
      kind: "execute",
      fn: fn as any,
      args,
      this: this,
    });
  };
}

export const syncAware = <Ret, Args extends Array<unknown>, ThisArg>(options: {
  sync?: (this: ThisArg, ...args: Args) => Ret;
  async: (this: ThisArg, ...args: Args) => Promise<Ret>;
}): ((this: ThisArg, ...args: Args) => SchedulableIterable<Ret>) => {
  return function executeCommand(
    this: ThisArg,
    ...args: Args
  ): SchedulableIterable<Ret> {
    return new SingleCommand<Ret>({
      kind: "syncAware" as const,
      ...(options as any),
      sync: options.sync ?? unsupportedSync,
      args,
      this: this,
    });
  };
};

function unsupportedSync(): never {
  throw new Error("Synchronous execution is not supported for this syncAware command.");
}
