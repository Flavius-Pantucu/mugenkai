import { ProfileSettingsSchema } from "@/data/schema";
import { createSession, requireUser, toProfile, verifyPassword } from "@/server/auth";
import { db } from "@/server/db";
import { HttpError, json, rateLimit, readJson, route } from "@/server/http";
import { hasPrismaCode } from "@/server/prisma-errors";

/** Update profile settings (Profile → Settings). */
export const PATCH = route(async (req: Request) => {
  const user = await requireUser();
  const { currentPassword, ...input } = await readJson(req, ProfileSettingsSchema);
  const email = input.email.toLowerCase();
  const emailChanged = email !== user.email;

  // The email is the account's recovery channel: a stolen session alone must not be able to move it.
  if (emailChanged) {
    await rateLimit(`reauth:${user.id}`, 5, 15 * 60_000);
    if (!currentPassword || !(await verifyPassword(currentPassword, user.passwordHash))) {
      throw new HttpError(403, "wrong_password", "Enter your current password to change your email");
    }
  }

  try {
    const updated = await db().user.update({ where: { id: user.id }, data: { ...input, email } });
    if (emailChanged) {
      // Reset links were sent to the old address and other devices were signed in under it.
      await db().$transaction([
        db().passwordReset.deleteMany({ where: { userId: user.id } }),
        db().session.deleteMany({ where: { userId: user.id } }),
      ]);
      await createSession(user.id);
    }
    return json({ user: toProfile(updated) });
  } catch (err) {
    if (hasPrismaCode(err, "P2002")) throw new HttpError(409, "taken", "That username or email is already registered");
    throw err;
  }
});
