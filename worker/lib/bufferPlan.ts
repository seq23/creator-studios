// The studio's Buffer plan, from what the last Buffer check stored on the connection (shared/bufferPlan.ts).
// No extra Buffer request: the plan is read with the key check the studio already makes.
import type { Env } from "../env";
import { bufferPlan, type BufferPlan, type BufferPlanRead } from "@shared/bufferPlan";
import { parseJson } from "./db";
import { log } from "./log";

/** The plan from stored Buffer meta; the free-plan fallback is logged, never silent. */
export function bufferPlanFromMeta(meta: { plan?: BufferPlanRead | null }): BufferPlan {
  const plan = bufferPlan(meta.plan);
  if (!plan.fromBuffer) log.info("buffer_plan_fallback", { postsPerChannel: plan.postsPerChannel, why: meta.plan === undefined ? "not read yet" : "Buffer did not say" });
  return plan;
}

export async function readBufferPlan(env: Env): Promise<BufferPlan> {
  const row = await env.DB.prepare("SELECT meta FROM connections WHERE service = 'buffer'").first<{ meta: string | null }>().catch(() => null);
  return bufferPlanFromMeta(parseJson<{ plan?: BufferPlanRead | null }>(row?.meta, {}));
}
