import pg from "pg";

export const unblocked = `NOT EXISTS (SELECT 1 FROM tg_connect.blocks
  WHERE (uid=$1 AND peer=p.uid) OR (uid=p.uid AND peer=$1))`;

export function database(env) {
  const client = new pg.Client({ connectionString: env.DATABASE.connectionString,
    connectionTimeoutMillis: 8000, statement_timeout: 8000 });
  return {
    connect: () => client.connect(),
    close: () => client.end(),
    async rows(sql, ...args) {
      return (await client.query(sql, args)).rows;
    },
    async value(sql, ...args) {
      const [row] = await this.rows(sql, ...args);
      return row ? Object.values(row)[0] : null;
    },
    async write(action) {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock(60120837)");
        const result = await action();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  };
}

export async function leave(db, uid) {
  await db.rows("DELETE FROM tg_connect.queue WHERE uid=$1", uid);
  const peer = await db.value("DELETE FROM tg_connect.sessions WHERE uid=$1 RETURNING peer", uid);
  if (peer !== null) {
    await db.rows("DELETE FROM tg_connect.sessions WHERE uid=$1 AND peer=$2", peer, uid);
  }
  return peer;
}

export async function pair(db, uid, peer, mode) {
  await db.rows("DELETE FROM tg_connect.queue WHERE uid IN ($1,$2)", uid, peer);
  await db.rows("INSERT INTO tg_connect.sessions(uid,peer,mode) VALUES ($1,$2,$3),($2,$1,$3)", uid, peer, mode);
  await db.rows("UPDATE tg_connect.people SET last_peer=CASE WHEN uid=$1 THEN $2 ELSE $1 END WHERE uid IN ($1,$2)", uid, peer);
}

export async function find(db, uid, next) {
  return db.write(async () => {
    const ended = next ? await leave(db, uid) : null;
    if (await db.value("SELECT EXISTS(SELECT 1 FROM tg_connect.sessions WHERE uid=$1)", uid)) {
      return { ended, busy: true };
    }
    const peer = await db.value(
      `SELECT p.uid FROM tg_connect.queue q JOIN tg_connect.people p USING(uid)
       WHERE p.uid<>$1 AND NOT p.suspended AND ${unblocked} AND p.uid IS DISTINCT FROM $2
       AND NOT EXISTS (SELECT 1 FROM tg_connect.sessions s WHERE s.uid=p.uid)
       AND q.joined>now()-interval '30 minutes' ORDER BY q.joined LIMIT 1`, uid, ended);
    if (peer === null) {
      await db.rows(`INSERT INTO tg_connect.queue(uid,joined) VALUES ($1,now()) ON CONFLICT(uid) DO UPDATE
        SET joined=now(),ai_enabled=FALSE,ai_turns=0,ai_last_turn=NULL,
            ai_context_allowed=FALSE,ai_context=NULL,ai_context_expires=NULL,ai_started_at=NULL
        WHERE queue.joined<=now()-interval '30 minutes'`, uid);
    } else {
      await pair(db, uid, peer, "anonymous");
    }
    return { ended, peer };
  });
}
