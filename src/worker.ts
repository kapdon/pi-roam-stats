import { BACKGROUND_CONTEXT, contribute, defineFacet, type Context } from "@earendil-works/pi-roam/v1";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { StatsSink } from "./contract.ts";
import { statsPlugin } from "./plugin.ts";

const PAGE = 512;
const BATCH = 256;
const RETRY_MS = 1000;
type AnyRecord = Record<string, unknown>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default defineFacet((host) => {
  contribute(host, statsPlugin.id("collector"), (self) => {
    const runtime = self.registry(WorkerRuntime);
    const harnesses = self.registry(SessionHarness);
    const sink = self.get(StatsSink, { session: runtime.value.session });
    self.onLive(async (ctx: Context) => {
      const opened = await harnesses.watch(ctx);
      let detach: (() => void) | undefined;
      let cursor = 0;
      const queue: AnyRecord[] = [];
      const taskQueue: AnyRecord[] = [];
      let sending = false;
      const flush = async () => {
        if (sending) return;
        sending = true;
        try {
          while ((queue.length > 0 || taskQueue.length > 0) && !ctx.abortSignal?.aborted) {
            const batch = queue.splice(0, BATCH);
            const tasks = taskQueue.splice(0, BATCH);
            cursor = Math.max(cursor, ...batch.map((entry) => numberOf(entry.id)), ...tasks.map((task) => numberOf(task.id)));
            for (;;) {
              if (ctx.abortSignal?.aborted) { queue.unshift(...batch); taskQueue.unshift(...tasks); return; }
              try {
                await sink.ingest({ cursor, entries: batch, tasks }, BACKGROUND_CONTEXT);
                break;
              } catch {
                await sleep(RETRY_MS);
              }
            }
          }
        } finally {
          sending = false;
        }
        if ((queue.length > 0 || taskQueue.length > 0) && !ctx.abortSignal?.aborted) void flush();
      };
      const enqueue = (entries: AnyRecord[]) => {
        if (entries.length === 0) return;
        queue.push(...entries);
        void flush();
      };
      const enqueueTasks = (tasks: AnyRecord[]) => {
        if (tasks.length === 0) return;
        taskQueue.push(...tasks);
        void flush();
      };
      const attach = async () => {
        detach?.();
        detach = undefined;
        const harness = opened.value;
        if (harness === undefined) return;
        const initial: AnyRecord[] = [];
        const initialTasks: AnyRecord[] = [];
        await harness.durable.commit(async (tx) => {
          const rawTx = tx as unknown as AnyRecord;
          const conversations: AnyRecord[] = [];
          let conversationCursor: unknown;
          do {
            const page = await (rawTx.scanConversations as (query: unknown, limit: number, cursor: unknown) => Promise<AnyRecord>)({}, PAGE, conversationCursor);
            conversations.push(...(page.items as AnyRecord[]));
            conversationCursor = page.next;
          } while (conversationCursor !== undefined);
          for (const conversation of conversations) {
            let entryCursor: unknown;
            do {
              const page = await (rawTx.scanEntries as (query: unknown, limit: number, cursor: unknown) => Promise<AnyRecord>)({ conversationId: conversation.id, order: "ascending" }, PAGE, entryCursor);
              initial.push(...(page.items as AnyRecord[]));
              entryCursor = page.next;
            } while (entryCursor !== undefined);
          }
          for (const kind of ["pi.generation", "pi.tool"]) {
            let taskCursor: unknown;
            do {
              const page = await (rawTx.scanTasks as (query: unknown, limit: number, cursor: unknown) => Promise<AnyRecord>)({ kind }, PAGE, taskCursor);
              initialTasks.push(...(page.items as AnyRecord[]));
              taskCursor = page.next;
            } while (taskCursor !== undefined);
          }
        }, ctx);
        enqueue(initial);
        enqueueTasks(initialTasks);
        const observation = harness.durable.observeCommits({
          advance(publication: AnyRecord) {
            const changes = publication.changes as AnyRecord[];
            const entries = changes.filter((change) => change.type === "entry").map((change) => change.value as AnyRecord);
            const tasks = changes.filter((change) => change.type === "task").map((change) => change.value as AnyRecord);
            enqueue(entries);
            enqueueTasks(tasks);
          },
          end() {},
        });
        detach = () => observation.detach();
      };
      opened.start(async () => { await attach().catch(() => {}); });
      await attach().catch(() => {});
      try {
        await new Promise<void>((resolve) => {
          if (ctx.abortSignal?.aborted) resolve();
          else ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        detach?.();
        await opened.stop();
      }
    });
  });
});

function numberOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
