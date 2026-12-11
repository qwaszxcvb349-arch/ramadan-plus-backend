import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * Self-heal: the app's own crash reports, and the loop that closes them.
 *
 * Two audiences, two authentication paths, and they must not be confused:
 *
 * - the app reports, with the session it already has. A report is a fingerprint, the exception's
 *   own words with the varying parts stripped, the frame it came from, the app version and the
 *   device model. Nothing a person typed, no token, no message body.
 * - the developer agent reads and updates, with a service token that no app holds. It may move an
 *   incident to `fixing` and attach a pull request; it may mark it `fixed` or `wontfix`. It cannot
 *   merge anything through this API, and nothing here deploys: the end of the loop is a pull
 *   request a person or the build agent reviews.
 *
 * The write path is deliberately one row per report: an upsert keyed on the fingerprint. A crash
 * loop on one phone costs one row write per report, and the app reports an incident once per start.
 */

const selfHeal = new Hono<App>();

const FINGERPRINT = /^[0-9a-f]{16}$/;
/** Stored, not rejected: an app must never lose a report because its message was long. */
const MESSAGE_LIMIT = 300;
const FRAME_LIMIT = 300;

const INCIDENT_STATUSES = ["open", "escalated", "fixing", "fixed", "wontfix"] as const;
type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

interface IncidentRow {
  fingerprint: string;
  exception_type: string;
  message: string;
  top_frame: string;
  app_version: string;
  device: string;
  status: IncidentStatus;
  playbook_id: string | null;
  note: string;
  report_count: number;
  first_seen: string;
  last_seen: string;
  triage_run_at: string | null;
  pull_request_url: string | null;
}

const reportSchema = z.object({
  fingerprint: z.string().regex(FINGERPRINT, "fingerprint must be 16 lowercase hex characters"),
  exception_type: z.string().min(1).max(200),
  message: z.string().max(2000).optional(),
  top_frame: z.string().max(2000).optional(),
  app_version: z.string().max(40).optional(),
  device: z.string().max(80).optional(),
  occurred_at: z.string().max(40).optional(),
  count: z.number().int().min(1).max(10000).optional(),
  status: z.enum(["open", "escalated"]).optional(),
  playbook_id: z.string().max(80).nullable().optional(),
  note: z.string().max(500).optional(),
});

const resultSchema = z.object({
  status: z.enum(["fixing", "fixed", "wontfix"]),
  pull_request_url: z
    .string()
    .url()
    .max(300)
    .regex(/^https:\/\/github\.com\//, "pull_request_url must be a github.com pull request")
    .nullable()
    .optional(),
  note: z.string().max(500).optional(),
});

/** Every field the app or the developer agent needs, and not the reporter's identity. */
function publicIncident(row: IncidentRow) {
  return {
    fingerprint: row.fingerprint,
    status: row.status,
    exception_type: row.exception_type,
    message: row.message,
    top_frame: row.top_frame,
    app_version: row.app_version,
    device: row.device,
    playbook_id: row.playbook_id,
    note: row.note,
    report_count: row.report_count,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    triage_run_at: row.triage_run_at,
    pull_request_url: row.pull_request_url,
  };
}

function clamp(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit);
}

/** Constant-time compare, so the service token cannot be guessed a character at a time. */
function sameSecret(provided: string, expected: string): boolean {
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function requireServiceToken(c: Context<App>): void {
  const expected = c.env.SELF_HEAL_TOKEN;
  if (!expected) {
    // Honest rather than open: an unset token disables the endpoints instead of allowing everyone.
    throw errors.unavailable("self_heal_disabled", "Self-heal intake is not configured on this deployment.");
  }
  const header = c.req.header("authorization") ?? "";
  const provided = header.toLowerCase().startsWith("bearer ") ? header.slice(7) : "";
  if (!provided || !sameSecret(provided, expected)) throw errors.unauthorized("Invalid service token.");
}

async function loadIncident(c: Context<App>, fingerprint: string): Promise<IncidentRow> {
  const row = await c.env.DB.prepare(`SELECT * FROM self_heal_incidents WHERE fingerprint = ?`)
    .bind(fingerprint)
    .first<IncidentRow>();
  if (!row) throw errors.notFound("Unknown incident.");
  return row;
}

selfHeal.post("/self-heal/incidents", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "selfheal", user.id, 10, 60);
  const body = await parseJson(c, reportSchema);

  const now = nowIso();
  const seenAt = body.occurred_at && !Number.isNaN(Date.parse(body.occurred_at)) ? body.occurred_at : now;
  // Normalised once, here: every field the statement binds is a string, so nothing downstream has
  // to reason about which of them the app left out.
  const message = clamp(body.message ?? "", MESSAGE_LIMIT);
  const topFrame = clamp(body.top_frame ?? "", FRAME_LIMIT);
  const appVersion = clamp(body.app_version ?? "", 40);
  const device = clamp(body.device ?? "", 80);
  const note = clamp(body.note ?? "", 500);
  const status = body.status ?? "open";

  await c.env.DB.prepare(
    `INSERT INTO self_heal_incidents
       (fingerprint, exception_type, message, top_frame, app_version, device, status, playbook_id,
        note, report_count, first_seen, last_seen, first_reported_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(fingerprint) DO UPDATE SET
       report_count = self_heal_incidents.report_count + excluded.report_count,
       last_seen = MAX(self_heal_incidents.last_seen, excluded.last_seen),
       exception_type = excluded.exception_type,
       message = excluded.message,
       top_frame = excluded.top_frame,
       app_version = excluded.app_version,
       device = excluded.device,
       playbook_id = COALESCE(excluded.playbook_id, self_heal_incidents.playbook_id),
       note = CASE WHEN excluded.note <> '' THEN excluded.note ELSE self_heal_incidents.note END,
       -- A report that arrives after a fix reopens the incident: a crash that comes back is not
       -- fixed. 'fixing' and 'wontfix' are left alone, because a second phone hitting the same bug
       -- must not undo the decision someone made about it.
       status = CASE
         WHEN self_heal_incidents.status = 'fixed' THEN 'open'
         WHEN excluded.status = 'escalated' AND self_heal_incidents.status IN ('open','escalated') THEN 'escalated'
         ELSE self_heal_incidents.status
       END,
       updated_at = excluded.updated_at`,
  )
    .bind(
      body.fingerprint,
      clamp(body.exception_type, 200),
      message,
      topFrame,
      appVersion,
      device,
      status,
      body.playbook_id ?? null,
      note,
      body.count ?? 1,
      seenAt,
      seenAt,
      user.id,
      now,
    )
    .run();

  const row = await loadIncident(c, body.fingerprint);
  return c.json(publicIncident(row));
});

selfHeal.get("/self-heal/incidents", async (c) => {
  requireServiceToken(c);
  const requested = c.req.query("status") ?? "escalated";
  if (requested !== "all" && !INCIDENT_STATUSES.includes(requested as IncidentStatus)) {
    throw errors.validation({ status: `status must be one of ${INCIDENT_STATUSES.join(", ")}, or all` });
  }
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 20) || 20, 1), 50);

  const rows =
    requested === "all"
      ? await c.env.DB.prepare(`SELECT * FROM self_heal_incidents ORDER BY last_seen DESC LIMIT ?`)
          .bind(limit)
          .all<IncidentRow>()
      : await c.env.DB.prepare(
          `SELECT * FROM self_heal_incidents WHERE status = ? ORDER BY last_seen DESC LIMIT ?`,
        )
          .bind(requested, limit)
          .all<IncidentRow>();

  return c.json({ items: (rows.results ?? []).map(publicIncident) });
});

selfHeal.post("/self-heal/incidents/:fingerprint/result", async (c) => {
  requireServiceToken(c);
  const fingerprint = c.req.param("fingerprint");
  if (!FINGERPRINT.test(fingerprint)) {
    throw errors.validation({ fingerprint: "fingerprint must be 16 lowercase hex characters" });
  }
  const body = await parseJson(c, resultSchema);
  await loadIncident(c, fingerprint);

  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE self_heal_incidents
          SET status = ?,
              pull_request_url = COALESCE(?, pull_request_url),
              note = CASE WHEN ? <> '' THEN ? ELSE note END,
              triage_run_at = COALESCE(triage_run_at, ?),
              updated_at = ?
        WHERE fingerprint = ?`,
    ).bind(body.status, body.pull_request_url ?? null, body.note ?? "", body.note ?? "", now, now, fingerprint),
    c.env.DB.prepare(
      `INSERT INTO self_heal_events (id, fingerprint, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(newId(), fingerprint, now, "developer-agent", body.status, body.pull_request_url ?? body.note ?? ""),
  ]);

  const row = await loadIncident(c, fingerprint);
  return c.json(publicIncident(row));
});

export default selfHeal;
