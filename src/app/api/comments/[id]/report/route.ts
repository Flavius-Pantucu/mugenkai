import { z } from "zod";
import { requireUser } from "@/server/auth";
import { db } from "@/server/db";
import { HttpError, json, rateLimit, readJson, route } from "@/server/http";

const ReportSchema = z.object({
  reason: z.string().trim().min(3, "Please provide a reason").max(300),
});

// Signed-in only and one open report per user per comment, so the moderation queue can't be flooded.
export const POST = route(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const input = await readJson(req, ReportSchema);
  const viewer = await requireUser();
  await rateLimit(`report:${viewer.id}`, 10, 60 * 60_000);

  const comment = await db().comment.findUnique({ where: { id }, select: { id: true, deletedAt: true } });
  if (!comment || comment.deletedAt) throw new HttpError(404, "not_found");

  const existing = await db().commentReport.findFirst({
    where: { commentId: id, reporterId: viewer.id, status: "OPEN" },
    select: { id: true },
  });
  if (!existing) {
    await db().commentReport.create({ data: { commentId: id, reporterId: viewer.id, reason: input.reason } });
  }

  return json({ ok: true }, { status: 201 });
});
