import { and, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { discordAccounts, users } from "./schema.js";

export const syncAccount = async (
  db: DrizzleD1Database,
  input: { oidcSub: string; discordIds: string[] }
): Promise<string> => {
  // D1 はパラメータが 100 個までなので、一覧は JSON 1 つで渡す
  const discordIds = sql`(SELECT value FROM json_each(${JSON.stringify(input.discordIds)}))`;
  const userIds = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.oidcSub, input.oidcSub));
  const [, , , user] = await db.batch([
    db
      .insert(users)
      .values({ id: crypto.randomUUID(), oidcSub: input.oidcSub })
      .onConflictDoNothing({ target: users.oidcSub }),
    db
      .delete(discordAccounts)
      .where(
        and(
          inArray(discordAccounts.userId, userIds),
          sql`${discordAccounts.discordId} NOT IN ${discordIds}`
        )
      ),
    db
      .insert(discordAccounts)
      .select(
        db
          .select({
            discordId: sql<string>`d.value`.as("discord_id"),
            userId: users.id,
          })
          .from(users)
          .innerJoin(
            sql`json_each(${JSON.stringify(input.discordIds)}) AS d`,
            sql`true`
          )
          .where(eq(users.oidcSub, input.oidcSub))
      )
      .onConflictDoUpdate({
        target: discordAccounts.discordId,
        set: { userId: sql`excluded.user_id` },
      }),
    userIds,
  ]);
  const id = user[0]?.id;
  if (id === undefined) {
    throw new Error("account was not created");
  }
  return id;
};
