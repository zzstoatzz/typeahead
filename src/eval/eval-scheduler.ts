import { DurableObject } from "cloudflare:workers";
import { EvalRunner } from "./runner";

interface EvalEnv {
  EVAL_RUNNER: DurableObjectNamespace<EvaluationSchedule>;
  KV: KVNamespace;
  EVAL_MANUAL_RUN?: string;
  /** A secret. Without it a run collects answers but no speed. */
  GLOBALPING_TOKEN?: string;
}

export class EvaluationSchedule extends DurableObject<EvalEnv> {
  private readonly runner = new EvalRunner(this.ctx.storage, this.env.KV, (url, init) => fetch(url, init), Date.now, this.env.EVAL_MANUAL_RUN, this.env.GLOBALPING_TOKEN);

  wake() {
    return this.runner.wake();
  }

  alarm() {
    return this.runner.tick();
  }
}

export default {
  async scheduled(_controller, env) {
    await env.EVAL_RUNNER.getByName("production", { locationHint: "enam" }).wake();
  },
} satisfies ExportedHandler<EvalEnv>;
