import './styles.css';
import './admin.css';
import { initAuth, resolveSession, requireSignIn, getAuthToken } from './auth.js';
import { escapeHtml } from './escape-html.js';
import { apiFetch, ApiError } from './api-client.js';

initAuth();

type Tab = 'overview' | 'users' | 'sites' | 'scans' | 'leads';

interface OverviewData {
    admin: { email: string };
    totals: {
        users: number;
        users7d: number;
        paidUsers: number;
        sites: number;
        verifiedSites: number;
        scans: number;
        scans24h: number;
        failedScans7d: number;
        leads: number;
        leads7d: number;
    };
    byTier: Array<{ tier: string; count: number }>;
    signupsDaily: Array<{ day: string; count: number }>;
    scansDaily: Array<{ day: string; count: number }>;
    severity30d: Array<{ severity: string; count: number }>;
    recentUsers: Array<{ id: string; email: string; name: string | null; tier: string; createdAt: string }>;
    recentScans: Array<{
        id: string;
        hostname: string;
        email: string;
        status: string;
        grade: string | null;
        score: number | null;
        startedAt: string;
        shareToken: string;
    }>;
}

interface UserRow {
    id: string;
    email: string;
    name: string | null;
    tier: string;
    subscriptionStatus: string | null;
    stripeCustomerId: string | null;
    createdAt: string;
    sites: number;
    scans: number;
    lastScanAt: string | null;
}

interface SiteRow {
    id: string;
    url: string;
    hostname: string;
    label: string | null;
    verified: boolean;
    autoRescan: boolean;
    lastScannedAt: string | null;
    createdAt: string;
    ownerEmail: string;
    lastGrade: string | null;
}

interface ScanRow {
    id: string;
    hostname: string;
    email: string;
    kind: string;
    status: string;
    score: number | null;
    grade: string | null;
    error: string | null;
    triggeredBy: string;
    shareToken: string;
    startedAt: string;
    completedAt: string | null;
}

interface LeadRow {
    id: string;
    email: string;
    source: string;
    createdAt: string;
    lastSeenAt: string;
    signedUp: boolean;
}

interface PagedResponse<T> {
    rows: T[];
    total: number;
    page: number;
    pageSize: number;
    tiers?: string[];
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const signedOutEl = el<HTMLElement>('signed-out');
const loadingEl = el<HTMLElement>('loading');
const forbiddenEl = el<HTMLElement>('forbidden');
const forbiddenMsgEl = el<HTMLElement>('forbidden-msg');
const appEl = el<HTMLElement>('admin-app');
const metaEl = el<HTMLElement>('admin-meta');
const statusEl = el<HTMLElement>('status');

let activeTab: Tab = 'overview';
const pageState: Record<Exclude<Tab, 'overview'>, number> = { users: 1, sites: 1, scans: 1, leads: 1 };

function note(message: string, isError = false): void {
    statusEl.textContent = message;
    statusEl.className = `status ${isError ? 'error' : 'ok'}`;
}

function fmtDate(value: string | null): string {
    if (!value) return '—';
    return new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtDateTime(value: string | null): string {
    if (!value) return '—';
    return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function renderBars(points: Array<{ day: string; count: number }>, alt = false): string {
    const max = Math.max(1, ...points.map(p => p.count));
    return `<div class="admin-bars">${points.map(p => {
        const pct = p.count === 0 ? 4 : Math.max(10, Math.round((p.count / max) * 100));
        const cls = p.count === 0 ? 'admin-bar admin-bar-empty' : `admin-bar${alt ? ' admin-bar-alt' : ''}`;
        return `<div class="${cls}" style="height:${pct}%" title="${escapeHtml(`${p.day}: ${p.count}`)}"></div>`;
    }).join('')}</div>`;
}

function statusBadge(status: string): string {
    if (status === 'completed') return '<span class="badge-pill badge-verified">Completed</span>';
    if (status === 'failed') return '<span class="badge-pill badge-danger">Failed</span>';
    return `<span class="badge-pill badge-pending">${escapeHtml(status)}</span>`;
}

function renderPager(containerId: string, total: number, page: number, pageSize: number, onPage: (next: number) => void): void {
    const container = el<HTMLElement>(containerId);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (totalPages <= 1) {
        container.innerHTML = '';
        return;
    }
    container.innerHTML = `
        <span>Page ${page} of ${totalPages} (${total.toLocaleString()} total)</span>
        <div class="admin-pager-btns">
            <button type="button" class="text-button" data-dir="prev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
            <button type="button" class="text-button" data-dir="next" ${page >= totalPages ? 'disabled' : ''}>Next →</button>
        </div>`;
    container.querySelector<HTMLButtonElement>('[data-dir="prev"]')?.addEventListener('click', () => onPage(page - 1));
    container.querySelector<HTMLButtonElement>('[data-dir="next"]')?.addEventListener('click', () => onPage(page + 1));
}

async function loadOverview(): Promise<void> {
    const data = await apiFetch<OverviewData>('/admin?view=overview');
    metaEl.textContent = `Signed in as ${data.admin.email}`;
    const t = data.totals;
    const totalSignups30d = data.signupsDaily.reduce((s, d) => s + d.count, 0);
    const totalScans30d = data.scansDaily.reduce((s, d) => s + d.count, 0);

    el<HTMLElement>('tab-overview').innerHTML = `
        <div class="stat-tiles">
            <div class="stat-tile">
                <div class="stat-tile-head">Users</div>
                <div class="stat-value">${t.users.toLocaleString()}</div>
                <div class="stat-label">+${t.users7d} last 7d · ${t.paidUsers} paid</div>
            </div>
            <div class="stat-tile">
                <div class="stat-tile-head">Sites</div>
                <div class="stat-value">${t.sites.toLocaleString()}</div>
                <div class="stat-label">${t.verifiedSites} verified</div>
            </div>
            <div class="stat-tile${t.failedScans7d > 0 ? ' stat-tile-warn' : ''}">
                <div class="stat-tile-head">Scans</div>
                <div class="stat-value">${t.scans.toLocaleString()}</div>
                <div class="stat-label">${t.scans24h} last 24h · ${t.failedScans7d} failed (7d)</div>
            </div>
            <div class="stat-tile">
                <div class="stat-tile-head">Email leads</div>
                <div class="stat-value">${t.leads.toLocaleString()}</div>
                <div class="stat-label">+${t.leads7d} last 7d</div>
            </div>
        </div>

        <div class="card" style="margin-top:var(--s-4)">
            <div class="card-title">
                <h2 style="font-size:var(--t-md)">Accounts by tier</h2>
            </div>
            <div class="admin-tier-list">
                ${data.byTier.length
                    ? data.byTier.map(row => `<span class="badge-pill ${row.tier === 'free' ? 'badge-neutral' : 'badge-verified'}">${escapeHtml(row.tier)}: ${row.count}</span>`).join('')
                    : '<span class="muted">No users yet.</span>'}
            </div>
        </div>

        <div class="admin-grid-2">
            <div class="card">
                <div class="card-title">
                    <h2 style="font-size:var(--t-md)">Signups (30d)</h2>
                    <span class="muted" style="font-size:var(--t-sm)">${totalSignups30d} total</span>
                </div>
                ${renderBars(data.signupsDaily)}
            </div>
            <div class="card">
                <div class="card-title">
                    <h2 style="font-size:var(--t-md)">Scans (30d)</h2>
                    <span class="muted" style="font-size:var(--t-sm)">${totalScans30d} total</span>
                </div>
                ${renderBars(data.scansDaily, true)}
            </div>
        </div>

        <div class="admin-grid-2">
            <div class="card admin-table-card">
                <div style="padding:16px 16px 10px">
                    <h2 style="font-size:var(--t-md)">Newest users</h2>
                </div>
                <div class="admin-table-wrap">
                    <table class="admin-table">
                        <thead><tr><th>Email</th><th>Tier</th><th>Joined</th></tr></thead>
                        <tbody>
                            ${data.recentUsers.length ? data.recentUsers.map(u => `
                                <tr>
                                    <td><span class="admin-primary">${escapeHtml(u.email)}</span>${u.name ? `<span class="admin-sub">${escapeHtml(u.name)}</span>` : ''}</td>
                                    <td><span class="badge-pill ${u.tier === 'free' ? 'badge-neutral' : 'badge-verified'}">${escapeHtml(u.tier)}</span></td>
                                    <td>${escapeHtml(fmtDate(u.createdAt))}</td>
                                </tr>
                            `).join('') : '<tr><td colspan="3" class="admin-empty">No users yet.</td></tr>'}
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card admin-table-card">
                <div style="padding:16px 16px 10px">
                    <h2 style="font-size:var(--t-md)">Latest scans</h2>
                </div>
                <div class="admin-table-wrap">
                    <table class="admin-table">
                        <thead><tr><th>Site</th><th>Status</th><th>Grade</th><th>Started</th></tr></thead>
                        <tbody>
                            ${data.recentScans.length ? data.recentScans.map(s => `
                                <tr>
                                    <td><a class="admin-primary" href="/report.html?token=${encodeURIComponent(s.shareToken)}" target="_blank" rel="noopener">${escapeHtml(s.hostname)}</a><span class="admin-sub">${escapeHtml(s.email)}</span></td>
                                    <td>${statusBadge(s.status)}</td>
                                    <td>${s.grade ? `${escapeHtml(s.grade)} (${s.score ?? '—'})` : '—'}</td>
                                    <td>${escapeHtml(fmtDateTime(s.startedAt))}</td>
                                </tr>
                            `).join('') : '<tr><td colspan="4" class="admin-empty">No scans yet.</td></tr>'}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    `;
}

async function loadUsers(): Promise<void> {
    const q = el<HTMLInputElement>('users-search').value.trim();
    const params = new URLSearchParams({ view: 'users', page: String(pageState.users) });
    if (q) params.set('q', q);

    const data = await apiFetch<PagedResponse<UserRow>>(`/admin?${params}`);
    el<HTMLElement>('users-count').textContent = `${data.total.toLocaleString()} users`;
    const tiers = data.tiers ?? ['free', 'starter', 'plus', 'growth', 'team', 'studio', 'agency'];

    const wrap = el<HTMLElement>('users-table');
    if (!data.rows.length) {
        wrap.innerHTML = '<div class="admin-empty">No matching users.</div>';
    } else {
        wrap.innerHTML = `
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>User</th>
                        <th>Tier</th>
                        <th>Billing</th>
                        <th>Sites</th>
                        <th>Scans</th>
                        <th>Last scan</th>
                        <th>Joined</th>
                    </tr>
                </thead>
                <tbody>
                    ${data.rows.map(u => `
                        <tr>
                            <td>
                                <span class="admin-primary">${escapeHtml(u.email)}</span>
                                <span class="admin-sub">${escapeHtml(u.name || u.id)}</span>
                            </td>
                            <td>
                                <select class="tier-select" data-user-id="${escapeHtml(u.id)}" data-prev-tier="${escapeHtml(u.tier)}" aria-label="Tier for ${escapeHtml(u.email)}">
                                    ${tiers.map(t => `<option value="${escapeHtml(t)}" ${t === u.tier ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
                                </select>
                            </td>
                            <td>${u.subscriptionStatus ? `<span class="badge-pill badge-verified">${escapeHtml(u.subscriptionStatus)}</span>` : '<span class="muted">—</span>'}</td>
                            <td>${u.sites}</td>
                            <td>${u.scans}</td>
                            <td>${escapeHtml(fmtDate(u.lastScanAt))}</td>
                            <td>${escapeHtml(fmtDate(u.createdAt))}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>`;

        wrap.querySelectorAll<HTMLSelectElement>('.tier-select').forEach(select => {
            select.addEventListener('change', async () => {
                const userId = select.dataset.userId || '';
                const prev = select.dataset.prevTier || 'free';
                const nextTier = select.value;
                select.disabled = true;
                try {
                    const res = await apiFetch<{ ok: boolean; user: { email: string; tier: string } }>('/admin', {
                        method: 'POST',
                        body: { action: 'set-tier', userId, tier: nextTier },
                    });
                    select.dataset.prevTier = res.user.tier;
                    note(`Updated ${res.user.email} to ${res.user.tier}.`);
                } catch (err) {
                    select.value = prev;
                    note(err instanceof Error ? err.message : 'Could not update tier.', true);
                } finally {
                    select.disabled = false;
                }
            });
        });
    }

    renderPager('users-pager', data.total, data.page, data.pageSize, p => {
        pageState.users = p;
        void loadTab('users');
    });
}

async function loadSites(): Promise<void> {
    const q = el<HTMLInputElement>('sites-search').value.trim();
    const params = new URLSearchParams({ view: 'sites', page: String(pageState.sites) });
    if (q) params.set('q', q);

    const data = await apiFetch<PagedResponse<SiteRow>>(`/admin?${params}`);
    el<HTMLElement>('sites-count').textContent = `${data.total.toLocaleString()} sites`;

    const wrap = el<HTMLElement>('sites-table');
    if (!data.rows.length) {
        wrap.innerHTML = '<div class="admin-empty">No matching sites.</div>';
    } else {
        wrap.innerHTML = `
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Site</th>
                        <th>Owner</th>
                        <th>Verified</th>
                        <th>Auto-rescan</th>
                        <th>Grade</th>
                        <th>Last scanned</th>
                        <th>Added</th>
                    </tr>
                </thead>
                <tbody>
                    ${data.rows.map(s => `
                        <tr>
                            <td>
                                <span class="admin-primary">${escapeHtml(s.hostname)}</span>
                                <span class="admin-sub">${escapeHtml(s.url)}</span>
                            </td>
                            <td>${escapeHtml(s.ownerEmail)}</td>
                            <td>${s.verified ? '<span class="badge-pill badge-verified">Verified</span>' : '<span class="badge-pill badge-pending">Pending</span>'}</td>
                            <td>${s.autoRescan ? 'On' : 'Off'}</td>
                            <td>${s.lastGrade ? escapeHtml(s.lastGrade) : '—'}</td>
                            <td>${escapeHtml(fmtDateTime(s.lastScannedAt))}</td>
                            <td>${escapeHtml(fmtDate(s.createdAt))}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>`;
    }

    renderPager('sites-pager', data.total, data.page, data.pageSize, p => {
        pageState.sites = p;
        void loadTab('sites');
    });
}

async function loadScans(): Promise<void> {
    const q = el<HTMLInputElement>('scans-search').value.trim();
    const status = el<HTMLSelectElement>('scans-status').value;
    const params = new URLSearchParams({ view: 'scans', page: String(pageState.scans) });
    if (q) params.set('q', q);
    if (status) params.set('status', status);

    const data = await apiFetch<PagedResponse<ScanRow>>(`/admin?${params}`);
    el<HTMLElement>('scans-count').textContent = `${data.total.toLocaleString()} scans`;

    const wrap = el<HTMLElement>('scans-table');
    if (!data.rows.length) {
        wrap.innerHTML = '<div class="admin-empty">No matching scans.</div>';
    } else {
        wrap.innerHTML = `
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Site</th>
                        <th>Owner</th>
                        <th>Status</th>
                        <th>Score</th>
                        <th>Trigger</th>
                        <th>Started</th>
                        <th>Report</th>
                    </tr>
                </thead>
                <tbody>
                    ${data.rows.map(s => `
                        <tr>
                            <td><span class="admin-primary">${escapeHtml(s.hostname)}</span>${s.error ? `<span class="admin-sub" style="color:var(--critical)">${escapeHtml(s.error)}</span>` : ''}</td>
                            <td>${escapeHtml(s.email)}</td>
                            <td>${statusBadge(s.status)}</td>
                            <td>${s.grade ? `${escapeHtml(s.grade)} (${s.score ?? '—'})` : '—'}</td>
                            <td>${escapeHtml(s.triggeredBy)}</td>
                            <td>${escapeHtml(fmtDateTime(s.startedAt))}</td>
                            <td><a href="/report.html?token=${encodeURIComponent(s.shareToken)}" target="_blank" rel="noopener">View →</a></td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>`;
    }

    renderPager('scans-pager', data.total, data.page, data.pageSize, p => {
        pageState.scans = p;
        void loadTab('scans');
    });
}

async function loadLeads(): Promise<void> {
    const q = el<HTMLInputElement>('leads-search').value.trim();
    const params = new URLSearchParams({ view: 'leads', page: String(pageState.leads) });
    if (q) params.set('q', q);

    const data = await apiFetch<PagedResponse<LeadRow>>(`/admin?${params}`);
    el<HTMLElement>('leads-count').textContent = `${data.total.toLocaleString()} leads`;

    const wrap = el<HTMLElement>('leads-table');
    if (!data.rows.length) {
        wrap.innerHTML = '<div class="admin-empty">No captured emails yet.</div>';
    } else {
        wrap.innerHTML = `
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Email</th>
                        <th>Source</th>
                        <th>Account</th>
                        <th>First seen</th>
                        <th>Last seen</th>
                    </tr>
                </thead>
                <tbody>
                    ${data.rows.map(l => `
                        <tr>
                            <td><span class="admin-primary">${escapeHtml(l.email)}</span></td>
                            <td>${escapeHtml(l.source)}</td>
                            <td>${l.signedUp ? '<span class="badge-pill badge-verified">Signed up</span>' : '<span class="badge-pill badge-neutral">Lead only</span>'}</td>
                            <td>${escapeHtml(fmtDateTime(l.createdAt))}</td>
                            <td>${escapeHtml(fmtDateTime(l.lastSeenAt))}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>`;
    }

    renderPager('leads-pager', data.total, data.page, data.pageSize, p => {
        pageState.leads = p;
        void loadTab('leads');
    });
}

async function exportLeadsCsv(): Promise<void> {
    const btn = el<HTMLButtonElement>('leads-export');
    btn.disabled = true;
    try {
        const token = await getAuthToken();
        const res = await fetch('/api/admin?view=leads&format=csv', {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || `Export failed (${res.status})`);
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `brokehealth-leads-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        note('Exported leads CSV.');
    } catch (err) {
        note(err instanceof Error ? err.message : 'Could not export CSV.', true);
    } finally {
        btn.disabled = false;
    }
}

async function loadTab(tab: Tab): Promise<void> {
    activeTab = tab;
    document.querySelectorAll<HTMLButtonElement>('.admin-tab').forEach(btn => {
        btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
    });
    document.querySelectorAll<HTMLElement>('.admin-panel').forEach(panel => {
        panel.hidden = panel.id !== `tab-${tab}`;
    });
    note('');
    try {
        if (tab === 'overview') await loadOverview();
        else if (tab === 'users') await loadUsers();
        else if (tab === 'sites') await loadSites();
        else if (tab === 'scans') await loadScans();
        else if (tab === 'leads') await loadLeads();
    } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 501)) {
            appEl.hidden = true;
            forbiddenEl.hidden = false;
            forbiddenMsgEl.textContent = err.message;
            return;
        }
        note(err instanceof Error ? err.message : 'Failed to load data.', true);
    }
}

function debounce(fn: () => void, ms = 250): () => void {
    let timer: number | undefined;
    return () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(fn, ms);
    };
}

function wireControls(): void {
    document.querySelectorAll<HTMLButtonElement>('.admin-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab as Tab;
            if (tab) void loadTab(tab);
        });
    });

    el<HTMLInputElement>('users-search').addEventListener('input', debounce(() => {
        pageState.users = 1;
        void loadTab('users');
    }));
    el<HTMLInputElement>('sites-search').addEventListener('input', debounce(() => {
        pageState.sites = 1;
        void loadTab('sites');
    }));
    el<HTMLInputElement>('scans-search').addEventListener('input', debounce(() => {
        pageState.scans = 1;
        void loadTab('scans');
    }));
    el<HTMLSelectElement>('scans-status').addEventListener('change', () => {
        pageState.scans = 1;
        void loadTab('scans');
    });
    el<HTMLInputElement>('leads-search').addEventListener('input', debounce(() => {
        pageState.leads = 1;
        void loadTab('leads');
    }));
    el<HTMLButtonElement>('leads-export').addEventListener('click', () => void exportLeadsCsv());
}

el<HTMLButtonElement>('signin').addEventListener('click', async () => {
    const ok = await requireSignIn();
    if (ok) window.location.reload();
});

(async () => {
    const signedIn = await resolveSession();
    loadingEl.hidden = true;
    if (!signedIn) {
        signedOutEl.hidden = false;
        return;
    }

    wireControls();
    appEl.hidden = false;
    await loadTab(activeTab);
})();
