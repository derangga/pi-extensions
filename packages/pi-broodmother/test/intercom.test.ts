import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Clock, Context, Effect, Exit, Fiber, Layer, Logger, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";

import {
  createIntercomTools,
  DUPLICATE_ASK_REPLY,
  Intercom,
  PARKED_MESSAGE_CAP,
  PARENT_REPLY_TIMEOUT,
  ParentDelivery,
  TASK_ENDED_REPLY,
  type AskWaiting,
  type ParentDeliveryMode,
  type ParentTraffic,
  type TaskAddress,
  type TaskChannel,
} from "../src/intercom.js";
import type { ChildRunResult } from "../src/lifecycle.js";

interface Delivery {
  readonly message: string;
  readonly mode: ParentDeliveryMode;
}

const address: TaskAddress = { runId: "run-1", taskId: "research", task: "Research" };

function runIntercom<A>(
  body: Effect.Effect<A, never, Intercom | Scope.Scope>,
  deliveries: Delivery[] = [],
  replyTimeoutMs = 100,
): Promise<A> {
  return Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(
        Intercom.layer.pipe(
          Layer.provide(
            Layer.succeed(
              ParentDelivery,
              ParentDelivery.of({
                send: (message, mode) => deliveries.push({ message, mode }),
                replyTimeoutMs,
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

function result(overrides: Partial<ChildRunResult> = {}): ChildRunResult {
  return {
    outcome: "completed",
    output: "answer",
    producedOutput: true,
    partial: false,
    turns: 1,
    sessionFile: "/tmp/child.jsonl",
    notes: [],
    ...overrides,
  };
}

describe("Intercom", () => {
  it("logs a warning and carries on when parent delivery throws", async () => {
    const warnings: unknown[] = [];
    const logger = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") {
          warnings.push(message);
        }
      }),
    ]);
    const layer = Intercom.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ParentDelivery,
          ParentDelivery.of({
            send: () => {
              throw new Error("parent is gone");
            },
            replyTimeoutMs: 5,
          }),
        ),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const channel = yield* (yield* Intercom).openTask(address);
          yield* channel.notify("a finding", "info");
        }),
      ).pipe(Effect.provide(layer), Effect.provide(logger)),
    );

    expect(warnings).toHaveLength(1);
  });

  it("makes an ask replyable before invoking parent delivery", async () => {
    let service: Intercom["Service"] | undefined;
    let reply: Promise<"delivered" | "not_waiting"> | undefined;
    const layer = Intercom.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ParentDelivery,
          ParentDelivery.of({
            send: () => {
              if (service) {
                reply = Effect.runPromise(
                  service.reply(address.runId, address.taskId, "immediate"),
                );
              }
            },
            replyTimeoutMs: 5,
          }),
        ),
      ),
    );

    const answer = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          service = yield* Intercom;
          const channel = yield* service.openTask(address);
          return yield* channel.ask("Can you answer now?");
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(answer).toBe("immediate");
    await expect(reply).resolves.toBe("delivered");
  });

  it("registers an ask before delivery and consumes one parent reply", async () => {
    const deliveries: Delivery[] = [];
    const observed = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const channel = yield* intercom.openTask(address);
        const answer = yield* channel.ask("Which branch?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const first = yield* intercom.reply(address.runId, address.taskId, "main");
        const second = yield* intercom.reply(address.runId, address.taskId, "other");
        return { answer: yield* Fiber.join(answer), first, second };
      }),
      deliveries,
    );

    expect(observed).toEqual({ answer: "main", first: "delivered", second: "not_waiting" });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ mode: "followUp" });
    expect(deliveries[0]!.message).toContain('task "research"');
  });

  it("permits only one outstanding ask per task", async () => {
    const observed = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const channel = yield* intercom.openTask(address);
        const first = yield* channel.ask("First?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const duplicate = yield* channel.ask("Second?");
        yield* intercom.reply(address.runId, address.taskId, "answer");
        return { duplicate, first: yield* Fiber.join(first) };
      }),
    );

    expect(observed).toEqual({ duplicate: DUPLICATE_ASK_REPLY, first: "answer" });
  });

  it("times out with best-judgment guidance and rejects a late reply", async () => {
    const observed = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const channel = yield* intercom.openTask(address);
        const answer = yield* channel.ask("Anyone there?");
        const late = yield* intercom.reply(address.runId, address.taskId, "too late");
        return { answer, late };
      }),
      [],
      1,
    );

    expect(observed).toEqual({ answer: PARENT_REPLY_TIMEOUT, late: "not_waiting" });
  });

  it("resolves an outstanding ask when the task scope closes", async () => {
    const answer = await runIntercom(
      Effect.gen(function* () {
        const fiber = yield* Effect.scoped(
          Effect.gen(function* () {
            const intercom = yield* Intercom;
            const channel = yield* intercom.openTask(address);
            const pending = yield* channel.ask("Still running?").pipe(Effect.forkDetach);
            yield* Effect.yieldNow;
            return pending;
          }),
        );
        return yield* Fiber.join(fiber);
      }),
    );

    expect(answer).toBe(TASK_ENDED_REPLY);
  });

  it("parks traffic instead of delivering directly", async () => {
    const deliveries: Delivery[] = [];
    const traffic = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const waiter = yield* intercom.park(address.runId);
        const channel = yield* intercom.openTask(address);
        yield* channel.notify("found it", "info");
        return yield* waiter.wait;
      }),
      deliveries,
    );

    expect(traffic).toEqual([
      { kind: "notify", address, text: "found it", level: "info" } satisfies ParentTraffic,
    ]);
    expect(deliveries).toEqual([]);
  });

  it("gives simultaneous parked waiters independent traffic copies", async () => {
    const observed = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const first = yield* intercom.park(address.runId);
        const second = yield* intercom.park(address.runId);
        const channel = yield* intercom.openTask(address);
        yield* channel.notify("shared", "warning");
        return yield* Effect.all([first.wait, second.wait]);
      }),
    );

    expect(observed[0]).toEqual(observed[1]);
    expect(observed[0]).toHaveLength(1);
  });

  it("keeps the newest traffic when a parked waiter overflows", async () => {
    const traffic = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const waiter = yield* intercom.park(address.runId);
        const channel = yield* intercom.openTask(address);
        for (let index = 0; index <= PARKED_MESSAGE_CAP; index++) {
          yield* channel.notify(`note-${index}`, "info");
        }
        const pending = yield* channel.ask("Important?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* intercom.reply(address.runId, address.taskId, "yes");
        yield* Fiber.join(pending);
        return yield* waiter.wait;
      }),
    );

    // The two oldest notices lose their seats to the newest one and to the ask,
    // which is the point: a blocked child's question is never refused, and what
    // the parent reads is the freshest state of the run.
    expect(traffic).toHaveLength(PARKED_MESSAGE_CAP);
    expect(traffic.some((message) => message.kind === "ask")).toBe(true);
    expect(traffic.some((message) => message.text === `note-${PARKED_MESSAGE_CAP}`)).toBe(true);
    expect(traffic.some((message) => message.text === "note-0")).toBe(false);
    expect(traffic.some((message) => message.text === "note-1")).toBe(false);
  });

  it("wakes a parked waiter when its run finishes without traffic", async () => {
    const traffic = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const waiter = yield* intercom.park(address.runId);
        yield* intercom.finishRun(address.runId);
        return yield* waiter.wait;
      }),
    );

    expect(traffic).toEqual([]);
  });

  it("steers startup failures and follows up for ordinary settlements", async () => {
    const deliveries: Delivery[] = [];
    await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        yield* intercom.settle(
          address,
          result({
            outcome: "failed",
            output: "[Status: Failed: missing key; output is partial.]",
            producedOutput: false,
            error: "missing key",
            partial: true,
            turns: 0,
            sessionFile: undefined,
          }),
        );
        yield* intercom.settle(address, result());
        yield* intercom.settle(
          address,
          result({
            outcome: "failed",
            output: "Partial output before termination:\nuseful work",
            producedOutput: true,
            error: "request failed",
            partial: true,
          }),
        );
      }),
      deliveries,
    );

    expect(deliveries.map(({ mode }) => mode)).toEqual(["steer", "followUp", "followUp"]);
    expect(deliveries[0]!.message).toContain("Stop and diagnose");
  });

  it("reports the question it is waiting on, and clears it on reply", async () => {
    const transitions: (AskWaiting | undefined)[] = [];
    const before = Date.now();
    const answer = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const channel = yield* intercom.openTask(address, {
          onWaitingChange: (ask) => {
            transitions.push(ask);
            if (ask) {
              throw new Error("broken observer");
            }
          },
        });
        const pending = yield* channel.ask("Continue?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* intercom.reply(address.runId, address.taskId, "yes");
        return yield* Fiber.join(pending);
      }),
    );

    // A throwing observer must not strand the child on its latch.
    expect(answer).toBe("yes");
    expect(transitions).toHaveLength(2);
    expect(transitions[0]?.question).toBe("Continue?");
    expect(transitions[0]?.since).toBeGreaterThanOrEqual(before);
    expect(transitions[1]).toBeUndefined();
  });

  it("clears the question when the task ends without an answer", async () => {
    const transitions: (AskWaiting | undefined)[] = [];
    await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const channel = yield* intercom.openTask(address, {
              onWaitingChange: (ask) => transitions.push(ask),
            });
            yield* channel.ask("Continue?").pipe(Effect.forkChild);
            yield* Effect.yieldNow;
          }),
        );
      }),
    );

    expect(transitions[0]?.question).toBe("Continue?");
    expect(transitions.at(-1)).toBeUndefined();
  });

  it("answers a waiting child and frees a parked reader when the intercom shuts down", async () => {
    const deliveries: Delivery[] = [];
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const layerScope = yield* Scope.make();
          const context = yield* Layer.buildWithScope(
            Intercom.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  ParentDelivery,
                  ParentDelivery.of({
                    send: (message, mode) => deliveries.push({ message, mode }),
                    // Long enough that only the shutdown can end the wait.
                    replyTimeoutMs: 60_000,
                  }),
                ),
              ),
            ),
            layerScope,
          );
          const intercom = Context.get(context, Intercom);
          // Parked on another run, so the ask below takes the direct path and
          // this reader has nothing buffered to return.
          const waiter = yield* intercom.park("run-2");
          const channel = yield* intercom.openTask(address);
          const pending = yield* channel.ask("Anyone there?").pipe(Effect.forkChild);
          yield* Effect.yieldNow;

          // Only the layer's scope closes here. The channel and the parked
          // reader still hold theirs, which is the case ManagedRuntime hits at
          // extension teardown and nothing else exercises.
          yield* Scope.close(layerScope, Exit.succeed(undefined));
          return { answer: yield* Fiber.join(pending), traffic: yield* waiter.wait };
        }),
      ),
    );

    expect(observed).toEqual({ answer: TASK_ENDED_REPLY, traffic: [] });
    expect(deliveries).toHaveLength(1);
  });

  it("stamps an ask with the Clock's current time", async () => {
    const transitions: (AskWaiting | undefined)[] = [];
    const deliveries: Delivery[] = [];
    const stamped = await Effect.runPromise(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        yield* TestClock.adjust("10 minutes");
        const expected = yield* Clock.currentTimeMillis;
        const channel = yield* intercom.openTask(address, {
          onWaitingChange: (ask) => transitions.push(ask),
        });
        const pending = yield* channel.ask("Continue?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* intercom.reply(address.runId, address.taskId, "yes");
        return yield* Fiber.join(pending).pipe(Effect.as(expected));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Intercom.layer.pipe(
            Layer.provide(
              Layer.succeed(
                ParentDelivery,
                ParentDelivery.of({
                  send: (message, mode) => deliveries.push({ message, mode }),
                  replyTimeoutMs: 100,
                }),
              ),
            ),
          ),
        ),
        Effect.provide(TestClock.layer()),
      ),
    );

    // Virtual time, not the wall clock: on a direct Date.now this would be
    // a real epoch and could never equal the test clock's reading.
    expect(transitions[0]?.since).toBe(stamped);
  });
});

describe("intercom child tools", () => {
  type ExecuteParams = Record<string, unknown>;
  type Execute = (
    id: string,
    params: ExecuteParams,
    signal?: AbortSignal,
  ) => Promise<{
    readonly content: readonly { readonly type: string; readonly text?: string }[];
  }>;

  function execute(tool: ToolDefinition): Execute {
    // SAFETY: safe cast — value is validated at boundary or test fixture with known shape.
    const rawTool: unknown = tool;
    const executable = rawTool as { execute: Execute };
    return (id, params, signal) => executable.execute(id, params, signal);
  }

  it("waits for asks and returns immediately from notifications", async () => {
    const ask = vi.fn<(question: string) => Effect.Effect<string>>(() => Effect.succeed("reply"));
    const notify = vi.fn<
      (message: string, level: "info" | "warning" | "error") => Effect.Effect<void>
    >(() => Effect.void);
    const tools = createIntercomTools({ ask, notify } satisfies TaskChannel);

    const askResult = await execute(tools.find((tool) => tool.name === "ask_parent")!)("ask", {
      question: "Question?",
    });
    const notifyResult = await execute(tools.find((tool) => tool.name === "notify_parent")!)(
      "notify",
      { message: "Update" },
    );

    expect(ask).toHaveBeenCalledWith("Question?");
    expect(askResult.content[0]?.text).toBe("reply");
    expect(notify).toHaveBeenCalledWith("Update", "info");
    expect(notifyResult.content[0]?.text).toBe("Sent.");
  });

  it("interrupts a waiting ask when Pi aborts the call, freeing the seat", async () => {
    const transitions: (AskWaiting | undefined)[] = [];
    const controller = new AbortController();

    const outcome = await runIntercom(
      Effect.gen(function* () {
        const intercom = yield* Intercom;
        const channel = yield* intercom.openTask(address, {
          onWaitingChange: (ask) => transitions.push(ask),
        });
        const askTool = createIntercomTools(channel).find((tool) => tool.name === "ask_parent")!;

        const call = execute(askTool)("ask", { question: "First?" }, controller.signal);
        const settled = call.then(
          () => "resolved",
          () => "rejected",
        );
        yield* Effect.yieldNow;
        expect(transitions.map((ask) => ask?.question)).toEqual(["First?"]);

        controller.abort();
        const settlement = yield* Effect.promise(() => settled);

        // A stale seat would answer the next question with the duplicate notice.
        const next = yield* channel.ask("Second?").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* intercom.reply(address.runId, address.taskId, "go");
        return { settlement, next: yield* Fiber.join(next) };
      }),
    );

    expect(outcome).toEqual({ settlement: "rejected", next: "go" });
    expect(transitions.map((ask) => ask?.question)).toEqual([
      "First?",
      undefined,
      "Second?",
      undefined,
    ]);
  });
});
