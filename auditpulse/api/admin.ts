import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Pool } from 'pg';
import { error, json, requireMethod, isRead } from './_lib/http.js';
import { clean, clamp } from './_lib/validate.js';
import { requireAuth, type AuthedUser } from './_lib/auth.js';
import { getPool } from './_lib/db.js';
import { toCsv } from './_lib/csv.js';

/**
 * Operator console for the whole site.
 *
 *   GET  /api/admin?view=overview          -> headline numbers, signups/scans per day, recent activity
 *   GET  /api/admin?view=users&q=&page=    -> every account, searchable
 *   GET  /api/admin?view=sites&q=&page=    -> every website added, with its owner
 *   GET  /api/admin?view=scans&q=&page=    -> every audit run, newest first
 *   GET  /api/admin?view=leads&q=&page=    -> landing-page email captures (format=csv to download)
 *   POST /api/admin {action:'set-tier', userId, tier}
 *
 * One function rather than one per view, to keep the project's serverless
 * function count flat.
 *
 * Access is a signed-in Clerk session whose email is listed in ADMIN_EMAILS
 * (comma-separated). There is deliberately no shared admin password: the
 * owner signs in exactly like a customer, so there is no second credential
 * to leak, and removing someone's access is an env-var edit. API keys are
 * refused outright, because a Growth customer's key must never be able to
 * reach a page that lists every other customer.
 */

const TIERS = ['free', 'starter', 'plus', 'growth', 'team', 'studio', 'agency'] as const;
const PAGE_SIZE = 50;

function adminEmails(): string[] {
    const raw = [process.env.ADMIN_EMAILS ?? '', process.env.ADMIN_EMAIL ?? ''].join(',');
    return raw
        .split(',')
        .map(entry => entry.trim().toLowerCase())
        .filter(Boolean);
}

async function requireAdmin(req: VercelRequest, res: VercelResponse): Promise<AuthedUser | null> {
    const allowed = adminEmails();
    if (!allowed.length) {
        error(res, 501, 'Admin access is not configured. Set ADMIN_EMAILS in the Vercel project.');
        return null;
    }
    const user = await requireAuth(req, res);
    if (!user) return null;
    if (user.viaApiKey || !allowed.includes(user.email.toLowerCase())) {
        error(res, 403, `${user.email} is not an admin account.`);
        return null;
    }
    return user;
}

const queryString = (req: VercelRequest, key: string, max = 200): string =>
    clean(typeof req.query[key] === 'string' ? req.query[key] : '', max);

function paging(req: VercelRequest): { limit: number; offset: number; page: number } {
    const page = clamp(Math.floor(Number(req.query.page) || 1), 1, 10_000);
    return { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, page };
}

/** ILIKE pattern with the caller's own wildcards neutralised, so a search for "50%" means the text "50%". */
const likePattern = (q: string): string => `%${q.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    if (!requireMethod(req, res, ['GET', 'POST'])) return;

    const admin = await requireAdmin(req, res);
    if (!admin) return;

    if (!process.env.DATABASE_URL) {
        error(res, 501, 'DATABASE_URL is not configured on this deployment.');
        return;
    }
    const pool = getPool();

    try {
        if (!isRead(req)) {
            await handleAction(req, res, pool, admin);
            return;
        }

        const view = queryString(req, 'view', 20) || 'overview';
        switch (view) {
            case 'overview': await overview(res, pool, admin); return;
            case 'users': await users(req, res, pool); return;
            case 'sites': await sites(req, res, pool); return;
            case 'scans': await scans(req, res, pool); return;
            case 'leads': await leads(req, res, pool); return;
            default: error(res, 400, `Unknown view "${view}".`);
        }
    } catch (err) {
        console.error('admin endpoint failed:', err);
        error(res, 500, err instanceof Error ? err.message : 'Admin query failed.');
    }
}

async function overview(res: VercelResponse, pool: Pool, admin: AuthedUser): Promise<void> {
    const [totals, byTier, signups, scansDaily, severity, recentUsers, recentScans] = await Promise.all([
        pool.query(`SELECT
            (SELECT count(*)::int FROM users) AS users,
            (SELECT count(*)::int FROM users WHERE created_at > now() - interval '7 days') AS "users7d",
            (SELECT count(*)::int FROM users WHERE tier <> 'free') AS "paidUsers",
            (SELECT count(*)::int FROM targets) AS sites,
            (SELECT count(*)::int FROM targets WHERE verified) AS "verifiedSites",
            (SELECT count(*)::int FROM scans) AS scans,
            (SELECT count(*)::int FROM scans WHERE started_at > now() - interval '24 hours') AS "scans24h",
            (SELECT count(*)::int FROM scans WHERE status = 'failed' AND started_at > now() - interval '7 days') AS "failedScans7d",
            (SELECT count(*)::int FROM email_captures) AS leads,
            (SELECT count(*)::int FROM email_captures WHERE created_at > now() - interval '7 days') AS "leads7d"`),
        pool.query(`SELECT tier, count(*)::int AS count FROM users GROUP BY tier ORDER BY count DESC`),
        pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, count(u.id)::int AS count
                    FROM generate_series(current_date - 29, current_date, interval '1 day') d
                    LEFT JOIN users u ON u.created_at::date = d::date
                    GROUP BY d ORDER BY d`),
        pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, count(s.id)::int AS count
                    FROM generate_series(current_date - 29, current_date, interval '1 day') d
                    LEFT JOIN scans s ON s.started_at::date = d::date
                    GROUP BY d ORDER BY d`),
        pool.query(`SELECT f.severity, count(*)::int AS count
                    FROM findings f JOIN scans s ON s.id = f.scan_id
                    WHERE s.started_at > now() - interval '30 days'
                    GROUP BY f.severity`),
        pool.query(`SELECT id, email, name, tier, created_at AS "createdAt"
                    FROM users ORDER BY created_at DESC LIMIT 8`),
        pool.query(`SELECT s.id, t.hostname, u.email, s.status, s.grade, s.score,
                           s.started_at AS "startedAt", s.share_token AS "shareToken"
                    FROM scans s JOIN targets t ON t.id = s.target_id JOIN users u ON u.id = s.user_id
                    ORDER BY s.started_at DESC LIMIT 8`),
    ]);

    json(res, 200, {
        admin: { email: admin.email },
        totals: totals.rows[0],
        byTier: byTier.rows,
        signupsDaily: signups.rows,
        scansDaily: scansDaily.rows,
        severity30d: severity.rows,
        recentUsers: recentUsers.rows,
        recentScans: recentScans.rows,
    });
}

async function users(req: VercelRequest, res: VercelResponse, pool: Pool): Promise<void> {
    const q = queryString(req, 'q');
    const { limit, offset, page } = paging(req);
    const where = q ? `WHERE u.email ILIKE $3 OR u.name ILIKE $3 OR u.id = $4` : '';
    const params: unknown[] = [limit, offset];
    if (q) params.push(likePattern(q), q);

    const [rows, count] = await Promise.all([
        pool.query(
            `SELECT u.id, u.email, u.name, u.tier, u.subscription_status AS "subscriptionStatus",
                    u.stripe_customer_id AS "stripeCustomerId", u.created_at AS "createdAt",
                    (SELECT count(*)::int FROM targets t WHERE t.user_id = u.id) AS sites,
                    (SELECT count(*)::int FROM scans s WHERE s.user_id = u.id) AS scans,
                    (SELECT max(s.started_at) FROM scans s WHERE s.user_id = u.id) AS "lastScanAt"
             FROM users u ${where}
             ORDER BY u.created_at DESC LIMIT $1 OFFSET $2`,
            params,
        ),
        pool.query(`SELECT count(*)::int AS total FROM users u ${q ? 'WHERE u.email ILIKE $1 OR u.name ILIKE $1 OR u.id = $2' : ''}`,
            q ? [likePattern(q), q] : []),
    ]);
    json(res, 200, { rows: rows.rows, total: count.rows[0].total, page, pageSize: PAGE_SIZE, tiers: TIERS });
}

async function sites(req: VercelRequest, res: VercelResponse, pool: Pool): Promise<void> {
    const q = queryString(req, 'q');
    const { limit, offset, page } = paging(req);
    const filter = 't.hostname ILIKE $X OR t.url ILIKE $X OR u.email ILIKE $X';
    const params: unknown[] = [limit, offset];
    if (q) params.push(likePattern(q));

    const [rows, count] = await Promise.all([
        pool.query(
            `SELECT t.id, t.url, t.hostname, t.label, t.verified, t.auto_rescan AS "autoRescan",
                    t.last_scanned_at AS "lastScannedAt", t.created_at AS "createdAt",
                    u.email AS "ownerEmail",
                    (SELECT s.grade FROM scans s WHERE s.target_id = t.id AND s.status = 'completed'
                     ORDER BY s.started_at DESC LIMIT 1) AS "lastGrade"
             FROM targets t JOIN users u ON u.id = t.user_id
             ${q ? `WHERE ${filter.replace(/\$X/g, '$3')}` : ''}
             ORDER BY t.created_at DESC LIMIT $1 OFFSET $2`,
            params,
        ),
        pool.query(
            `SELECT count(*)::int AS total FROM targets t JOIN users u ON u.id = t.user_id
             ${q ? `WHERE ${filter.replace(/\$X/g, '$1')}` : ''}`,
            q ? [likePattern(q)] : [],
        ),
    ]);
    json(res, 200, { rows: rows.rows, total: count.rows[0].total, page, pageSize: PAGE_SIZE });
}

async function scans(req: VercelRequest, res: VercelResponse, pool: Pool): Promise<void> {
    const q = queryString(req, 'q');
    const status = queryString(req, 'status', 20);
    const { limit, offset, page } = paging(req);

    const conditions: string[] = [];
    const filterParams: unknown[] = [];
    if (q) {
        filterParams.push(likePattern(q));
        conditions.push(`(t.hostname ILIKE $P${filterParams.length} OR u.email ILIKE $P${filterParams.length})`);
    }
    if (['running', 'completed', 'failed'].includes(status)) {
        filterParams.push(status);
        conditions.push(`s.status = $P${filterParams.length}`);
    }
    const whereFor = (shift: number): string =>
        conditions.length ? `WHERE ${conditions.join(' AND ').replace(/\$P(\d+)/g, (_, n) => `$${Number(n) + shift}`)}` : '';

    const [rows, count] = await Promise.all([
        pool.query(
            `SELECT s.id, t.hostname, u.email, s.kind, s.status, s.score, s.grade, s.summary,
                    s.error, s.triggered_by AS "triggeredBy", s.share_token AS "shareToken",
                    s.started_at AS "startedAt", s.completed_at AS "completedAt"
             FROM scans s JOIN targets t ON t.id = s.target_id JOIN users u ON u.id = s.user_id
             ${whereFor(2)}
             ORDER BY s.started_at DESC LIMIT $1 OFFSET $2`,
            [limit, offset, ...filterParams],
        ),
        pool.query(
            `SELECT count(*)::int AS total
             FROM scans s JOIN targets t ON t.id = s.target_id JOIN users u ON u.id = s.user_id
             ${whereFor(0)}`,
            filterParams,
        ),
    ]);
    json(res, 200, { rows: rows.rows, total: count.rows[0].total, page, pageSize: PAGE_SIZE });
}

async function leads(req: VercelRequest, res: VercelResponse, pool: Pool): Promise<void> {
    const q = queryString(req, 'q');

    if (queryString(req, 'format', 10) === 'csv') {
        const { rows } = await pool.query(
            `SELECT email, source, created_at, last_seen_at FROM email_captures ORDER BY created_at DESC`,
        );
        const csv = toCsv(
            ['email', 'source', 'captured_at', 'last_seen_at'],
            rows.map(r => [r.email, r.source, new Date(r.created_at).toISOString(), new Date(r.last_seen_at).toISOString()]),
        );
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="brokehealth-leads-${new Date().toISOString().slice(0, 10)}.csv"`);
        res.status(200).send(csv);
        return;
    }

    const { limit, offset, page } = paging(req);
    const params: unknown[] = [limit, offset];
    if (q) params.push(likePattern(q));
    const [rows, count] = await Promise.all([
        pool.query(
            `SELECT c.id, c.email, c.source, c.created_at AS "createdAt", c.last_seen_at AS "lastSeenAt",
                    EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = lower(c.email)) AS "signedUp"
             FROM email_captures c ${q ? 'WHERE c.email ILIKE $3' : ''}
             ORDER BY c.created_at DESC LIMIT $1 OFFSET $2`,
            params,
        ),
        pool.query(`SELECT count(*)::int AS total FROM email_captures c ${q ? 'WHERE c.email ILIKE $1' : ''}`,
            q ? [likePattern(q)] : []),
    ]);
    json(res, 200, { rows: rows.rows, total: count.rows[0].total, page, pageSize: PAGE_SIZE });
}

async function handleAction(req: VercelRequest, res: VercelResponse, pool: Pool, admin: AuthedUser): Promise<void> {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const action = clean(body.action, 30);

    if (action === 'set-tier') {
        const userId = clean(body.userId, 100);
        const tier = clean(body.tier, 20) as (typeof TIERS)[number];
        if (!userId) {
            error(res, 400, 'Provide a valid userId.');
            return;
        }
        if (!TIERS.includes(tier)) {
            error(res, 400, `tier must be one of: ${TIERS.join(', ')}`);
            return;
        }
        const { rows } = await pool.query(
            `UPDATE users SET tier = $2 WHERE id = $1 RETURNING id, email, tier`,
            [userId, tier],
        );
        if (!rows[0]) {
            error(res, 404, 'User not found.');
            return;
        }
        console.log(`admin ${admin.email} set tier of ${rows[0].email} to ${tier}`);
        json(res, 200, { ok: true, user: rows[0] });
        return;
    }

    error(res, 400, `Unknown action "${action}".`);
}
