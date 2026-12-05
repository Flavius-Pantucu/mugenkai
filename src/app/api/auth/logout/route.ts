import { destroySession, getCurrentUser } from "@/server/auth";
import { db } from "@/server/db";
import { assertSameOrigin, json, route } from "@/server/http";

/** Body: {} signs out this device; { all: true } signs out every device on the account. */
export const POST = route(async (req: Request) => {
  assertSameOrigin(req);
  const body = (await req.json().catch(() => ({}))) as { all?: unknown };
  if (body.all === true) {
    const user = await getCurrentUser();
    if (user) await db().session.deleteMany({ where: { userId: user.id } });
  }
  await destroySession();
  return json({ ok: true });
});
