import { ChangePasswordSchema } from "@/data/schema";
import { createSession, hashPassword, requireUser, verifyPassword } from "@/server/auth";
import { db } from "@/server/db";
import { HttpError, json, rateLimit, readJson, route } from "@/server/http";

/** Body: { currentPassword, password, confirmPassword }. Signs out every other device. */
export const POST = route(async (req: Request) => {
  const input = await readJson(req, ChangePasswordSchema);
  const user = await requireUser();
  await rateLimit(`reauth:${user.id}`, 5, 15 * 60_000);
  if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
    throw new HttpError(403, "wrong_password", "Current password is wrong");
  }

  await db().$transaction([
    db().user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(input.password) } }),
    db().passwordReset.deleteMany({ where: { userId: user.id } }),
    db().session.deleteMany({ where: { userId: user.id } }),
  ]);
  await createSession(user.id); // keep this device signed in
  return json({ ok: true });
});
