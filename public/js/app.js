'use strict';

(function () {
  const COIN_SCALE = 10000;
  let csrfToken = '';
  let mustChangePassword = false;
  let hasUnsavedChanges = false;
  let statusPollTimer = null;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCoins(units) {
    const coins = Number(units || 0) / COIN_SCALE;
    return Number(coins.toFixed(4)).toLocaleString('en-IN', { maximumFractionDigits: 4 });
  }

  function formatInr(paise) {
    const r = Number(paise || 0) / 100;
    const isWhole = Math.abs(r - Math.round(r)) < 1e-9;
    return '₹' + r.toLocaleString('en-IN', {
      minimumFractionDigits: isWhole ? 0 : 2,
      maximumFractionDigits: 2,
    });
  }

  function unitsToInr(units, coinsPerRupee) {
    const coins = Number(units || 0) / COIN_SCALE;
    const paise = Math.floor((coins / Number(coinsPerRupee || 100)) * 100 + 1e-9);
    return formatInr(paise);
  }

  function formatDate(ms) {
    if (!ms) return '—';
    return new Date(Number(ms)).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function toast(message, type = 'success') {
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3500);
  }

  async function api(url, options = {}) {
    const opts = {
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
    };
    if (options.body !== undefined) {
      if (options.raw) {
        opts.body = options.body;
      } else {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(options.body);
      }
    }
    if (opts.method !== 'GET' && csrfToken) {
      opts.headers['X-CSRF-Token'] = csrfToken;
    }

    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') {
      showLogin();
      throw new Error('Session expired.');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function openModal(title, htmlContent, onMount) {
    $('#modal-title').textContent = title;
    const body = $('#modal-body');
    body.innerHTML = htmlContent;
    $('#modal-overlay').classList.remove('hidden');
    if (onMount) onMount(body);
  }

  function closeModal() {
    $('#modal-overlay').classList.add('hidden');
    $('#modal-body').innerHTML = '';
  }

  function updateSidebarStatus(botStatus, openPaymentsCount) {
    const pill = $('#sidebar-bot-status');
    const dot = $('#mobile-bot-dot');
    const badge = $('#nav-payments-badge');

    pill.classList.remove('connected', 'error');
    dot.classList.remove('connected', 'error');

    if (botStatus?.status === 'connected') {
      pill.textContent = botStatus.bot_username
        ? `Connected · @${botStatus.bot_username}`
        : 'Connected';
      pill.classList.add('connected');
      dot.classList.add('connected');
    } else if (botStatus?.status === 'error') {
      pill.textContent = 'Not working';
      pill.classList.add('error');
      dot.classList.add('error');
    } else {
      pill.textContent = 'Not connected';
    }

    if (typeof openPaymentsCount === 'number') {
      if (openPaymentsCount > 0) {
        badge.textContent = String(openPaymentsCount);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
  }

  function showLogin() {
    if (statusPollTimer) clearInterval(statusPollTimer);
    $('#app-shell').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    $('#login-password').value = '';
    $('#login-error').classList.add('hidden');
    $('#login-password').focus();
  }

  function showApp() {
    $('#login-view').classList.add('hidden');
    $('#app-shell').classList.remove('hidden');
    if (mustChangePassword) {
      $('#password-banner').classList.remove('hidden');
    } else {
      $('#password-banner').classList.add('hidden');
    }
    if (statusPollTimer) clearInterval(statusPollTimer);
    statusPollTimer = setInterval(async () => {
      try {
        const s = await api('/api/auth/status');
        if (s.authenticated) {
          mustChangePassword = s.mustChangePassword;
          updateSidebarStatus(s.botStatus, s.openPaymentsCount);
        }
      } catch (_) {
        // ignore
      }
    }, 30000);
    renderRoute();
  }

  function statusBadge(status) {
    if (status === 'paid' || status === 'completed' || status === 'active') {
      return `<span class="badge badge-green">${esc(status)}</span>`;
    }
    if (status === 'rejected' || status === 'blocked') {
      return `<span class="badge badge-red">${esc(status)}</span>`;
    }
    if (status === 'pending' || status === 'approved') {
      return `<span class="badge badge-yellow">${esc(status)}</span>`;
    }
    return `<span class="badge badge-muted">${esc(status)}</span>`;
  }

  function userLabel(u) {
    const name = u.first_name || u.user_first_name || 'User';
    const uname = u.username || u.user_username;
    return uname ? `${esc(name)} <span class="text-muted">@${esc(uname)}</span>` : esc(name);
  }

  // ── Route: Dashboard ───────────────────────────────────────────────────────
  async function renderDashboard(root) {
    root.innerHTML = `<div class="page-header"><h1 class="page-title">Dashboard</h1></div><div class="text-muted">Loading...</div>`;
    const data = await api('/api/dashboard');
    const s = data.stats;
    updateSidebarStatus(data.botStatus, s.pendingWithdrawals + s.approvedWithdrawals);

    let botAlert = '';
    if (data.botStatus.status !== 'connected') {
      botAlert = `
        <div class="alert-banner alert-danger">
          <span>Bot is ${data.botStatus.status === 'error' ? 'not working: ' + esc(data.botStatus.last_error || '') : 'not connected'}.</span>
          <a href="#/settings" class="btn btn-sm btn-secondary">Bot Settings</a>
        </div>`;
    }

    const maxVal = Math.max(
      1,
      ...data.chart.map((d) => Math.max(d.new_users, d.referrals))
    );

    const chartCols = data.chart
      .map((d) => {
        const uPct = Math.round((d.new_users / maxVal) * 100);
        const rPct = Math.round((d.referrals / maxVal) * 100);
        return `
          <div class="chart-col" title="${esc(d.label)}: ${d.new_users} users, ${d.referrals} referrals">
            <div class="chart-pair">
              <div class="bar-users" data-pct="${uPct}"></div>
              <div class="bar-refs" data-pct="${rPct}"></div>
            </div>
            <div class="chart-label">${esc(d.label.split(' ')[0])}</div>
          </div>`;
      })
      .join('');

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Dashboard</h1>
      </div>
      ${botAlert}
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">Total Registered Users</div>
          <div class="stat-value">${s.totalUsers.toLocaleString('en-IN')}</div>
          <div class="stat-sub">${s.verifiedUsers} verified · ${s.newToday} new today</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Active Users (7 days)</div>
          <div class="stat-value">${s.active7d.toLocaleString('en-IN')}</div>
          <div class="stat-sub">${s.blockedUsers} blocked</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Referrals</div>
          <div class="stat-value">${s.successfulReferrals.toLocaleString('en-IN')}</div>
          <div class="stat-sub">${s.pendingReferrals} pending verification</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Coins Distributed 🪙</div>
          <div class="stat-value text-yellow">${formatCoins(s.totalDistributedUnits)}</div>
          <div class="stat-sub">${formatCoins(s.rewardDistributedUnits)} rewards · ${formatCoins(s.commissionDistributedUnits)} commission</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Withdrawal Requests</div>
          <div class="stat-value">${s.totalWithdrawals.toLocaleString('en-IN')}</div>
          <div class="stat-sub">${s.approvedWithdrawals} approved, awaiting payment</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Pending Payment Requests</div>
          <div class="stat-value text-yellow">${s.pendingWithdrawals.toLocaleString('en-IN')}</div>
          <div class="stat-sub">${formatInr(s.openWithdrawalsPaise)} open in total</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Paid Withdrawals</div>
          <div class="stat-value text-green">${formatInr(s.paidWithdrawalsPaise)}</div>
          <div class="stat-sub">${s.paidWithdrawalsCount} payments</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Outstanding Liability</div>
          <div class="stat-value">${formatInr(s.liabilityPaise)}</div>
          <div class="stat-sub">open requests + wallet balances</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Last 14 days</div>
        <div class="chart-legend">
          <span><span class="legend-dot legend-users"></span>New users</span>
          <span><span class="legend-dot legend-refs"></span>Successful referrals</span>
        </div>
        <div class="chart-bars">${chartCols}</div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-title">Awaiting action</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>#</th><th>User</th><th>Amount</th><th>Status</th></tr></thead>
              <tbody>
                ${data.awaitingPayments.length === 0 ? `<tr><td colspan="4" class="text-muted">None</td></tr>` : data.awaitingPayments.map((w) => `
                  <tr class="clickable" data-goto="#/payments">
                    <td>#${w.id}</td>
                    <td>${userLabel(w)}</td>
                    <td>${formatInr(w.amount_paise)}</td>
                    <td>${statusBadge(w.status)}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <div class="card-title">Newest users</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>User</th><th>Balance</th><th>Status</th></tr></thead>
              <tbody>
                ${data.newestUsers.length === 0 ? `<tr><td colspan="3" class="text-muted">None</td></tr>` : data.newestUsers.map((u) => `
                  <tr class="clickable" data-goto="#/users/${u.id}">
                    <td>${userLabel(u)}</td>
                    <td class="text-yellow">${formatCoins(u.balance_units)} 🪙</td>
                    <td>${u.is_blocked ? statusBadge('blocked') : (u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">unverified</span>')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    $$('.bar-users, .bar-refs', root).forEach((el) => {
      el.style.height = `${el.dataset.pct}%`;
    });
    $$('tr[data-goto]', root).forEach((tr) => {
      tr.addEventListener('click', () => {
        location.hash = tr.dataset.goto;
      });
    });
  }

  // ── Modal: Edit Coins ──────────────────────────────────────────────────────
  function openEditCoinsModal(userId, currentBalanceUnits, onDone) {
    openModal(
      `Edit coins · User ${userId}`,
      `
      <div class="form-group">
        <label>Current balance</label>
        <div class="text-yellow mono">${formatCoins(currentBalanceUnits)} 🪙</div>
      </div>
      <div class="form-group">
        <label for="ec-action">Action</label>
        <select id="ec-action">
          <option value="add">Add coins</option>
          <option value="deduct">Deduct coins</option>
          <option value="set">Set balance to</option>
        </select>
      </div>
      <div class="form-group">
        <label for="ec-coins">Coins</label>
        <input id="ec-coins" type="number" step="0.0001" min="0" required>
      </div>
      <div class="form-group">
        <label for="ec-reason">Reason</label>
        <input id="ec-reason" type="text" required>
      </div>
      <div id="ec-err" class="form-error hidden"></div>
      <div class="btn-row">
        <button id="ec-submit" type="button" class="btn btn-primary">Save</button>
        <button id="ec-cancel" type="button" class="btn btn-secondary">Cancel</button>
      </div>
      `,
      (box) => {
        $('#ec-cancel', box).addEventListener('click', closeModal);
        $('#ec-submit', box).addEventListener('click', async () => {
          const errEl = $('#ec-err', box);
          errEl.classList.add('hidden');
          try {
            await api(`/api/users/${userId}/coins`, {
              method: 'POST',
              body: {
                action: $('#ec-action', box).value,
                coins: $('#ec-coins', box).value,
                reason: $('#ec-reason', box).value,
              },
            });
            closeModal();
            toast('Balance updated');
            onDone();
          } catch (err) {
            errEl.textContent = err.message;
            errEl.classList.remove('hidden');
          }
        });
      }
    );
  }

  // ── Route: Users List ──────────────────────────────────────────────────────
  async function renderUsers(root) {
    let search = '';
    let filter = 'all';
    let page = 1;

    root.innerHTML = `
      <div class="page-header"><h1 class="page-title">Users</h1></div>
      <div class="toolbar">
        <input id="u-search" type="text" placeholder="Search ID, username, name, code">
        <select id="u-filter">
          <option value="all">All</option>
          <option value="active7d">Active (7 days)</option>
          <option value="verified">Channel joined</option>
          <option value="unverified">Not verified</option>
          <option value="blocked">Blocked</option>
        </select>
        <button id="u-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>User</th><th>Telegram ID</th><th>Balance</th><th>Referrals</th>
                <th>Referred by</th><th>Status</th><th>Registered</th><th></th>
              </tr>
            </thead>
            <tbody id="u-tbody"></tbody>
          </table>
        </div>
        <div id="u-pager" class="pagination"></div>
      </div>
    `;

    async function load() {
      const data = await api(
        `/api/users?search=${encodeURIComponent(search)}&filter=${encodeURIComponent(filter)}&page=${page}`
      );
      const tbody = $('#u-tbody', root);
      tbody.innerHTML =
        data.rows.length === 0
          ? `<tr><td colspan="8" class="text-muted">No users found</td></tr>`
          : data.rows
              .map(
                (u) => `
          <tr class="clickable" data-uid="${u.id}">
            <td>${userLabel(u)}</td>
            <td class="mono">${u.id}</td>
            <td class="text-yellow">${formatCoins(u.balance_units)} 🪙</td>
            <td>${u.referral_count}</td>
            <td>${u.referred_by ? (u.referrer_username ? '@' + esc(u.referrer_username) : u.referred_by) : '—'}</td>
            <td>${u.is_blocked ? statusBadge('blocked') : (u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">not verified</span>')}</td>
            <td>${formatDate(u.created_at)}</td>
            <td><button class="btn btn-sm btn-secondary edit-coins-btn" data-uid="${u.id}" data-bal="${u.balance_units}" type="button">Edit coins</button></td>
          </tr>`
              )
              .join('');

      $$('tr[data-uid]', tbody).forEach((tr) => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('.edit-coins-btn')) return;
          location.hash = `#/users/${tr.dataset.uid}`;
        });
      });

      $$('.edit-coins-btn', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openEditCoinsModal(Number(btn.dataset.uid), Number(btn.dataset.bal), load);
        });
      });

      $('#u-pager', root).innerHTML = `
        <span>Page ${data.page} of ${data.totalPages} (${data.total} total)</span>
        <div class="btn-row">
          <button id="u-prev" class="btn btn-sm btn-secondary" ${data.page <= 1 ? 'disabled' : ''}>Prev</button>
          <button id="u-next" class="btn btn-sm btn-secondary" ${data.page >= data.totalPages ? 'disabled' : ''}>Next</button>
        </div>`;
      $('#u-prev', root).addEventListener('click', () => { page--; load(); });
      $('#u-next', root).addEventListener('click', () => { page++; load(); });
    }

    $('#u-go', root).addEventListener('click', () => {
      search = $('#u-search', root).value.trim();
      filter = $('#u-filter', root).value;
      page = 1;
      load();
    });
    $('#u-search', root).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        search = $('#u-search', root).value.trim();
        page = 1;
        load();
      }
    });
    $('#u-filter', root).addEventListener('change', () => {
      filter = $('#u-filter', root).value;
      page = 1;
      load();
    });

    await load();
  }

  // ── Route: User Profile ────────────────────────────────────────────────────
  async function renderUserProfile(root, userId) {
    let txPage = 1;
    async function load() {
      const data = await api(`/api/users/${userId}?txPage=${txPage}`);
      const u = data.user;
      const w = data.wallet;
      const lc = data.ledgerCheck;
      const rs = data.refStats;

      root.innerHTML = `
        <div class="page-header">
          <h1 class="page-title">${esc(u.first_name || 'User')} ${u.username ? '(@' + esc(u.username) + ')' : ''}</h1>
          <div class="btn-row">
            <a href="#/referrals?tree=${u.id}" class="btn btn-secondary">Referral tree</a>
            <button id="up-edit-coins" class="btn btn-secondary" type="button">Edit coins</button>
            <button id="up-block" class="btn ${u.is_blocked ? 'btn-success' : 'btn-danger'}" type="button">${u.is_blocked ? 'Unblock' : 'Block user'}</button>
          </div>
        </div>

        <div class="grid-3">
          <div class="card">
            <div class="card-title">Profile</div>
            <div class="kv-list">
              <div class="kv-label">Telegram ID</div><div class="mono">${u.id}</div>
              <div class="kv-label">Username</div><div>${u.username ? '@' + esc(u.username) : '—'}</div>
              <div class="kv-label">Registered</div><div>${formatDate(u.created_at)}</div>
              <div class="kv-label">Last active</div><div>${formatDate(u.last_active_at)}</div>
              <div class="kv-label">Channel</div><div>${u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">not joined</span>'}</div>
              <div class="kv-label">Status</div><div>${u.is_blocked ? statusBadge('blocked') : statusBadge('active')}</div>
              <div class="kv-label">Referral source</div><div>${u.referred_by ? `<a href="#/users/${u.referred_by}">${u.referrer_username ? '@' + esc(u.referrer_username) : u.referred_by}</a>` : 'Organic'}</div>
              <div class="kv-label">Referral code</div><div class="mono">${esc(u.ref_code)}</div>
              <div class="kv-label">UPI ID</div><div class="mono">${u.upi_id ? esc(u.upi_id) : '—'}</div>
            </div>
          </div>

          <div class="card">
            <div class="card-title">Wallet</div>
            <div class="kv-list">
              <div class="kv-label">Available</div><div class="text-yellow">${formatCoins(w.balance_units)} 🪙 (${unitsToInr(w.balance_units, data.coinsPerRupee)})</div>
              <div class="kv-label">Pending</div><div>${formatCoins(w.reserved_units)} 🪙</div>
              <div class="kv-label">Total earned</div><div>${formatCoins(w.total_earned_units)} 🪙</div>
              <div class="kv-label">Commission</div><div>${formatCoins(w.total_commission_units)} 🪙</div>
              <div class="kv-label">Withdrawn</div><div>${formatCoins(w.total_withdrawn_units)} 🪙</div>
              <div class="kv-label">Ledger check</div><div>${lc.consistent ? '<span class="badge badge-green">OK</span>' : '<span class="badge badge-red">Mismatch</span>'}</div>
            </div>
          </div>

          <div class="card">
            <div class="card-title">Referrals</div>
            <div class="kv-list">
              <div class="kv-label">Direct</div><div>${rs.direct}</div>
              <div class="kv-label">Successful</div><div class="text-green">${rs.successful}</div>
              <div class="kv-label">Pending</div><div class="text-yellow">${rs.pending}</div>
              <div class="kv-label">Rejected</div><div class="text-red">${rs.rejected}</div>
              <div class="kv-label">Reward coins</div><div>${formatCoins(rs.reward_units)} 🪙</div>
              <div class="kv-label">Commission</div><div>${formatCoins(w.total_commission_units)} 🪙</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">Transaction history</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Balance after</th><th>Note</th></tr></thead>
              <tbody>
                ${data.transactions.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No transactions</td></tr>` : data.transactions.rows.map((t) => `
                  <tr>
                    <td>${formatDate(t.created_at)}</td>
                    <td class="mono">${esc(t.type)}</td>
                    <td class="${t.amount_units >= 0 ? 'text-green' : 'text-red'}">${t.amount_units >= 0 ? '+' : ''}${formatCoins(t.amount_units)} 🪙</td>
                    <td>${formatCoins(t.balance_after_units)} 🪙</td>
                    <td>${esc(t.note || '—')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          <div class="pagination">
            <span>${data.transactions.total} transactions</span>
            <div class="btn-row">
              <button id="tx-prev" class="btn btn-sm btn-secondary" ${txPage <= 1 ? 'disabled' : ''}>Prev</button>
              <button id="tx-next" class="btn btn-sm btn-secondary" ${txPage * 20 >= data.transactions.total ? 'disabled' : ''}>Next</button>
            </div>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title">Referral history</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Referred user</th><th>Status</th><th>Reward</th><th>Date</th></tr></thead>
                <tbody>
                  ${data.referrals.length === 0 ? `<tr><td colspan="4" class="text-muted">None</td></tr>` : data.referrals.map((r) => `
                    <tr class="clickable" data-goto="#/users/${r.referred_id}">
                      <td>${esc(r.referred_first_name || '')} ${r.referred_username ? '@' + esc(r.referred_username) : r.referred_id}</td>
                      <td>${statusBadge(r.status)}</td>
                      <td>${formatCoins(r.reward_units)} 🪙</td>
                      <td>${formatDate(r.created_at)}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
          <div class="card">
            <div class="card-title">Withdrawals</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>#</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
                <tbody>
                  ${data.withdrawals.length === 0 ? `<tr><td colspan="4" class="text-muted">None</td></tr>` : data.withdrawals.map((wd) => `
                    <tr>
                      <td>#${wd.id}</td>
                      <td>${formatInr(wd.amount_paise)}</td>
                      <td>${statusBadge(wd.status)}</td>
                      <td>${formatDate(wd.created_at)}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;

      $('#up-edit-coins', root).addEventListener('click', () => {
        openEditCoinsModal(u.id, w.balance_units, load);
      });

      $('#up-block', root).addEventListener('click', () => {
        if (u.is_blocked) {
          api(`/api/users/${u.id}/block`, { method: 'POST', body: { blocked: false } })
            .then(() => { toast('User unblocked'); load(); })
            .catch((e) => toast(e.message, 'error'));
        } else {
          openModal(
            `Block user ${u.id}`,
            `
            <div class="form-group">
              <label for="blk-reason">Reason (optional)</label>
              <input id="blk-reason" type="text">
            </div>
            <div class="btn-row">
              <button id="blk-ok" class="btn btn-danger" type="button">Block user</button>
              <button id="blk-cancel" class="btn btn-secondary" type="button">Cancel</button>
            </div>
            `,
            (box) => {
              $('#blk-cancel', box).addEventListener('click', closeModal);
              $('#blk-ok', box).addEventListener('click', async () => {
                await api(`/api/users/${u.id}/block`, {
                  method: 'POST',
                  body: { blocked: true, reason: $('#blk-reason', box).value },
                });
                closeModal();
                toast('User blocked');
                load();
              });
            }
          );
        }
      });

      $('#tx-prev', root).addEventListener('click', () => { txPage--; load(); });
      $('#tx-next', root).addEventListener('click', () => { txPage++; load(); });
      $$('tr[data-goto]', root).forEach((tr) => {
        tr.addEventListener('click', () => { location.hash = tr.dataset.goto; });
      });
    }
    await load();
  }

  // ── Route: Referrals ───────────────────────────────────────────────────────
  async function renderReferrals(root) {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    let activeTab = params.get('tree') ? 'tree' : 'overview';
    let treeUserId = params.get('tree') || '';

    root.innerHTML = `
      <div class="page-header"><h1 class="page-title">Referrals</h1></div>
      <div class="tabs" id="ref-tabs">
        <button class="tab-btn" data-tab="overview">Overview</button>
        <button class="tab-btn" data-tab="relationships">Relationships</button>
        <button class="tab-btn" data-tab="tree">Referral Tree</button>
        <button class="tab-btn" data-tab="rewards">Direct Rewards</button>
        <button class="tab-btn" data-tab="commission">Commission History</button>
        <button class="tab-btn" data-tab="suspicious">Suspicious Activity</button>
      </div>
      <div id="ref-body"></div>
    `;

    function setTab(tab) {
      activeTab = tab;
      $$('.tab-btn', root).forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
      loadTab();
    }

    async function loadTab() {
      const body = $('#ref-body', root);
      if (activeTab === 'overview') {
        const d = await api('/api/referrals/overview');
        const t = d.totals;
        body.innerHTML = `
          <div class="stats-grid">
            <div class="stat-card"><div class="stat-label">Total Referrals</div><div class="stat-value">${t.total}</div><div class="stat-sub">${t.completed} successful · ${t.pending} pending · ${t.rejected} rejected</div></div>
            <div class="stat-card"><div class="stat-label">Direct Rewards Paid</div><div class="stat-value text-yellow">${formatCoins(t.reward_units)} 🪙</div><div class="stat-sub">${d.rates.referral_reward} 🪙 per referral</div></div>
            <div class="stat-card"><div class="stat-label">Commission Paid</div><div class="stat-value text-yellow">${formatCoins(t.commission_units)} 🪙</div><div class="stat-sub">${d.rates.commission_percent}% lifetime</div></div>
          </div>
          <div class="card">
            <div class="card-title">Top 10 Referrers</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>User</th><th>Successful</th><th>Total</th><th>Rewards</th><th>Commission</th></tr></thead>
                <tbody>
                  ${d.topReferrers.length === 0 ? `<tr><td colspan="5" class="text-muted">None</td></tr>` : d.topReferrers.map((u) => `
                    <tr class="clickable" data-goto="#/users/${u.id}">
                      <td>${userLabel(u)}</td>
                      <td class="text-green">${u.successful_refs}</td>
                      <td>${u.total_refs}</td>
                      <td class="text-yellow">${formatCoins(u.reward_units)} 🪙</td>
                      <td class="text-yellow">${formatCoins(u.commission_units)} 🪙</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>`;
        $$('tr[data-goto]', body).forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.goto; }));
      } else if (activeTab === 'relationships') {
        let status = 'all', search = '', page = 1;
        body.innerHTML = `
          <div class="toolbar">
            <input id="rr-search" type="text" placeholder="Search ID or username">
            <select id="rr-status"><option value="all">All</option><option value="completed">Completed</option><option value="pending">Pending</option><option value="rejected">Rejected</option></select>
            <button id="rr-go" class="btn btn-secondary" type="button">Filter</button>
          </div>
          <div class="card"><div class="table-wrap"><table>
            <thead><tr><th>Referrer</th><th>Referred User</th><th>Status</th><th>Reward</th><th>Commission</th><th>Upline</th><th>Date</th></tr></thead>
            <tbody id="rr-tbody"></tbody>
          </table></div><div id="rr-pager" class="pagination"></div></div>`;
        const loadRel = async () => {
          const d = await api(`/api/referrals/relationships?status=${status}&search=${encodeURIComponent(search)}&page=${page}`);
          $('#rr-tbody', body).innerHTML = d.rows.length === 0 ? `<tr><td colspan="7" class="text-muted">None</td></tr>` : d.rows.map((r) => `
            <tr>
              <td><a href="#/users/${r.referrer_id}">${esc(r.referrer_first_name || '')} ${r.referrer_username ? '@' + esc(r.referrer_username) : r.referrer_id}</a></td>
              <td><a href="#/users/${r.referred_id}">${esc(r.referred_first_name || '')} ${r.referred_username ? '@' + esc(r.referred_username) : r.referred_id}</a></td>
              <td>${statusBadge(r.status)}</td>
              <td class="text-yellow">${formatCoins(r.reward_units)} 🪙</td>
              <td class="text-yellow">${formatCoins(r.commission_units)} 🪙</td>
              <td>${r.upline_id ? `<a href="#/users/${r.upline_id}">${r.upline_username ? '@' + esc(r.upline_username) : r.upline_id}</a>` : '—'}</td>
              <td>${formatDate(r.created_at)}</td>
            </tr>`).join('');
          $('#rr-pager', body).innerHTML = `<span>Page ${d.page} of ${d.totalPages}</span><div class="btn-row"><button id="rr-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="rr-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
          $('#rr-p', body).addEventListener('click', () => { page--; loadRel(); });
          $('#rr-n', body).addEventListener('click', () => { page++; loadRel(); });
        };
        $('#rr-go', body).addEventListener('click', () => { status = $('#rr-status', body).value; search = $('#rr-search', body).value.trim(); page = 1; loadRel(); });
        await loadRel();
      } else if (activeTab === 'tree') {
        body.innerHTML = `
          <div class="toolbar">
            <input id="rt-id" type="text" placeholder="Telegram ID" value="${esc(treeUserId)}">
            <button id="rt-go" class="btn btn-primary" type="button">Load tree</button>
          </div>
          <div id="rt-out"></div>`;
        const renderNodes = (nodes) => {
          if (!nodes || nodes.length === 0) return '';
          return `<ul class="tree-list">${nodes.map((n) => `
            <li class="tree-node">
              <a href="#/users/${n.id}">${esc(n.first_name || '')} ${n.username ? '@' + esc(n.username) : n.id}</a>
              ${statusBadge(n.status)}
              ${renderNodes(n.children)}
            </li>`).join('')}</ul>`;
        };
        const loadTree = async (uid) => {
          if (!uid) return;
          try {
            const d = await api(`/api/referrals/tree/${uid}`);
            $('#rt-out', body).innerHTML = `
              <div class="grid-2">
                <div class="card">
                  <div class="card-title">Upline chain</div>
                  ${d.upline.length === 0 ? '<div class="text-muted">None (organic)</div>' : d.upline.map((u) => `<div>→ <a href="#/users/${u.id}">${esc(u.first_name || '')} ${u.username ? '@' + esc(u.username) : u.id}</a></div>`).join('')}
                </div>
                <div class="card">
                  <div class="card-title">Downline (up to 3 levels)</div>
                  ${d.downline.length === 0 ? '<div class="text-muted">No referrals</div>' : renderNodes(d.downline)}
                </div>
              </div>`;
          } catch (err) {
            $('#rt-out', body).innerHTML = `<div class="alert-banner alert-danger">${esc(err.message)}</div>`;
          }
        };
        $('#rt-go', body).addEventListener('click', () => loadTree($('#rt-id', body).value.trim()));
        if (treeUserId) await loadTree(treeUserId);
      } else if (activeTab === 'rewards' || activeTab === 'commission') {
        const type = activeTab === 'commission' ? 'commission' : 'referral_reward';
        let page = 1;
        body.innerHTML = `<div class="card"><div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Recipient</th><th>Amount</th><th>Source user</th><th>Note</th></tr></thead>
          <tbody id="rl-tbody"></tbody></table></div><div id="rl-pager" class="pagination"></div></div>`;
        const loadLed = async () => {
          const d = await api(`/api/referrals/ledger?type=${type}&page=${page}`);
          $('#rl-tbody', body).innerHTML = d.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">None</td></tr>` : d.rows.map((t) => `
            <tr>
              <td>${formatDate(t.created_at)}</td>
              <td><a href="#/users/${t.user_id}">${userLabel(t)}</a></td>
              <td class="text-green">+${formatCoins(t.amount_units)} 🪙</td>
              <td>${t.source_user_id ? `<a href="#/users/${t.source_user_id}">${t.source_username ? '@' + esc(t.source_username) : t.source_user_id}</a>` : '—'}</td>
              <td>${esc(t.note || '—')}</td>
            </tr>`).join('');
          $('#rl-pager', body).innerHTML = `<span>Page ${d.page} of ${d.totalPages}</span><div class="btn-row"><button id="rl-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="rl-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
          $('#rl-p', body).addEventListener('click', () => { page--; loadLed(); });
          $('#rl-n', body).addEventListener('click', () => { page++; loadLed(); });
        };
        await loadLed();
      } else if (activeTab === 'suspicious') {
        const d = await api('/api/referrals/suspicious');
        body.innerHTML = `<div class="card"><div class="table-wrap"><table>
          <thead><tr><th>User</th><th>Telegram ID</th><th>Flags</th><th>Status</th></tr></thead>
          <tbody>
            ${d.rows.length === 0 ? `<tr><td colspan="4" class="text-muted">No suspicious activity detected</td></tr>` : d.rows.map((r) => `
              <tr class="clickable" data-goto="#/users/${r.user_id}">
                <td>${userLabel(r)}</td>
                <td class="mono">${r.user_id}</td>
                <td class="text-red">${r.reasons.map((x) => esc(x)).join('<br>')}</td>
                <td>${r.is_blocked ? statusBadge('blocked') : statusBadge('active')}</td>
              </tr>`).join('')}
          </tbody></table></div></div>`;
        $$('tr[data-goto]', body).forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.goto; }));
      }
    }

    $$('.tab-btn', root).forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    setTab(activeTab);
  }

  // ── Route: Payments ────────────────────────────────────────────────────────
  async function renderPayments(root) {
    let tab = 'open';
    let search = '';
    let page = 1;

    root.innerHTML = `
      <div class="page-header"><h1 class="page-title">Payments</h1></div>
      <div class="tabs" id="pay-tabs"></div>
      <div class="toolbar">
        <input id="pay-search" type="text" placeholder="Search #, Telegram ID, username, UPI, ref">
        <button id="pay-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>#</th><th>User</th><th>UPI ID</th><th>Amount</th><th>Coins</th><th>Requested</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="pay-tbody"></tbody>
          </table>
        </div>
        <div id="pay-pager" class="pagination"></div>
      </div>
    `;

    const tabNames = [
      ['open', 'Open'],
      ['pending', 'Pending'],
      ['approved', 'Approved'],
      ['paid', 'Paid'],
      ['rejected', 'Rejected'],
      ['cancelled', 'Cancelled'],
      ['all', 'All'],
    ];

    async function load() {
      const d = await api(`/api/payments?tab=${tab}&search=${encodeURIComponent(search)}&page=${page}`);
      updateSidebarStatus(undefined, d.counts.open);

      $('#pay-tabs', root).innerHTML = tabNames
        .map(([k, label]) => `<button class="tab-btn ${tab === k ? 'active' : ''}" data-tab="${k}">${label} (${d.counts[k] || 0})</button>`)
        .join('');
      $$('#pay-tabs .tab-btn', root).forEach((b) => {
        b.addEventListener('click', () => { tab = b.dataset.tab; page = 1; load(); });
      });

      const tbody = $('#pay-tbody', root);
      tbody.innerHTML = d.rows.length === 0 ? `<tr><td colspan="8" class="text-muted">No requests</td></tr>` : d.rows.map((w) => {
        let actions = '';
        if (w.status === 'pending') {
          actions = `
            <button class="btn btn-sm btn-secondary act-approve" data-id="${w.id}">Approve</button>
            <button class="btn btn-sm btn-success act-paid" data-id="${w.id}">Mark paid</button>
            <button class="btn btn-sm btn-danger act-reject" data-id="${w.id}">Reject</button>`;
        } else if (w.status === 'approved') {
          actions = `
            <button class="btn btn-sm btn-success act-paid" data-id="${w.id}">Mark paid</button>
            <button class="btn btn-sm btn-danger act-reject" data-id="${w.id}">Reject</button>`;
        } else if (w.status === 'paid') {
          actions = `<button class="btn btn-sm btn-secondary act-ref" data-id="${w.id}" data-ref="${esc(w.payment_ref || '')}">Edit ref</button>`;
        }
        const meta = [
          w.payment_ref ? `<div class="mono text-muted">Ref: ${esc(w.payment_ref)}</div>` : '',
          w.admin_note ? `<div class="text-muted">${esc(w.admin_note)}</div>` : '',
        ].join('');

        return `
          <tr>
            <td>#${w.id}</td>
            <td><a href="#/users/${w.user_id}">${userLabel(w)}</a><div class="mono text-muted">${w.user_id}</div></td>
            <td><span class="mono">${esc(w.upi_id)}</span> <button class="btn btn-sm btn-secondary copy-upi" data-upi="${esc(w.upi_id)}" type="button">Copy</button></td>
            <td><strong>${formatInr(w.amount_paise)}</strong></td>
            <td class="text-yellow">${formatCoins(w.coins_units)} 🪙</td>
            <td>${formatDate(w.created_at)}</td>
            <td>${statusBadge(w.status)}${meta}</td>
            <td><div class="btn-row">${actions}</div></td>
          </tr>`;
      }).join('');

      $$('.copy-upi', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          navigator.clipboard?.writeText(btn.dataset.upi);
          toast('UPI ID copied');
        });
      });

      $$('.act-approve', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Approve #${btn.dataset.id}`, `
            <div class="form-group"><label for="ap-note">Note (optional)</label><input id="ap-note" type="text"></div>
            <div class="btn-row"><button id="ap-ok" class="btn btn-primary" type="button">Approve</button><button id="ap-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#ap-no', box).addEventListener('click', closeModal);
              $('#ap-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/approve`, { method: 'POST', body: { note: $('#ap-note', box).value } });
                  closeModal(); toast('Approved'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $$('.act-paid', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Mark paid #${btn.dataset.id}`, `
            <div class="form-group"><label for="pd-ref">Transaction reference / UTR</label><input id="pd-ref" type="text"></div>
            <div class="form-group"><label for="pd-note">Note (optional)</label><input id="pd-note" type="text"></div>
            <div class="btn-row"><button id="pd-ok" class="btn btn-success" type="button">Mark paid</button><button id="pd-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#pd-no', box).addEventListener('click', closeModal);
              $('#pd-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/paid`, { method: 'POST', body: { payment_ref: $('#pd-ref', box).value, note: $('#pd-note', box).value } });
                  closeModal(); toast('Marked paid'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $$('.act-reject', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Reject #${btn.dataset.id}`, `
            <div class="form-group"><label for="rj-reason">Reason</label><input id="rj-reason" type="text" required></div>
            <div id="rj-err" class="form-error hidden"></div>
            <div class="btn-row"><button id="rj-ok" class="btn btn-danger" type="button">Reject &amp; refund</button><button id="rj-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#rj-no', box).addEventListener('click', closeModal);
              $('#rj-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/reject`, { method: 'POST', body: { reason: $('#rj-reason', box).value } });
                  closeModal(); toast('Rejected & refunded'); load();
                } catch (e) {
                  $('#rj-err', box).textContent = e.message;
                  $('#rj-err', box).classList.remove('hidden');
                }
              });
            });
        });
      });

      $$('.act-ref', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Edit reference #${btn.dataset.id}`, `
            <div class="form-group"><label for="rf-val">Transaction reference / UTR</label><input id="rf-val" type="text" value="${esc(btn.dataset.ref)}"></div>
            <div class="btn-row"><button id="rf-ok" class="btn btn-primary" type="button">Save</button><button id="rf-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#rf-no', box).addEventListener('click', closeModal);
              $('#rf-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/reference`, { method: 'POST', body: { payment_ref: $('#rf-val', box).value } });
                  closeModal(); toast('Reference updated'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $('#pay-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="pay-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="pay-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#pay-p', root).addEventListener('click', () => { page--; load(); });
      $('#pay-n', root).addEventListener('click', () => { page++; load(); });
    }

    $('#pay-go', root).addEventListener('click', () => { search = $('#pay-search', root).value.trim(); page = 1; load(); });
    $('#pay-search', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { search = $('#pay-search', root).value.trim(); page = 1; load(); } });
    await load();
  }

  // ── Route: Bot Settings ────────────────────────────────────────────────────
  async function renderSettings(root) {
    const data = await api('/api/settings');
    const s = data.settings;
    const bs = data.botStatus;
    updateSidebarStatus(bs);
    hasUnsavedChanges = false;

    const statusBadgeHtml =
      bs.status === 'connected'
        ? `<span class="badge badge-green">Connected · @${esc(bs.bot_username || s.bot_username)}</span>`
        : bs.status === 'error'
          ? `<span class="badge badge-red">Not working</span>`
          : `<span class="badge badge-muted">Not connected</span>`;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Bot Settings</h1>
        ${statusBadgeHtml}
      </div>

      <form id="settings-form">
        <div class="card">
          <div class="card-title">1. Connect your bot</div>
          <div class="form-grid-2">
            <div class="form-group">
              <label for="s-token">Bot token ${s.has_bot_token ? '(' + esc(s.bot_token_hint) + ')' : ''}</label>
              <input id="s-token" type="password" placeholder="${s.has_bot_token ? 'Leave blank to keep current token' : '123456789:ABC...'}">
            </div>
            <div class="form-group">
              <label for="s-channel">Channel link users must join</label>
              <input id="s-channel" type="text" value="${esc(s.channel_link)}">
            </div>
            <div class="form-group">
              <label for="s-support">Support contact</label>
              <input id="s-support" type="text" value="${esc(s.support_username)}">
            </div>
            <div class="form-group">
              <label>&nbsp;</label>
              <div class="switch-row">
                <input id="s-enabled" type="checkbox" ${s.bot_enabled ? 'checked' : ''}>
                <label for="s-enabled">Bot is on</label>
              </div>
            </div>
          </div>
          <div class="btn-row">
            <button id="s-start-btn" type="button" class="btn btn-primary">${bs.status === 'connected' ? 'Save & Restart bot' : 'Save & Start bot'}</button>
            <button id="s-test-btn" type="button" class="btn btn-secondary">Test connection</button>
          </div>
          <div id="s-test-out" class="hidden"></div>
        </div>

        <div class="card">
          <div class="card-title">2. Rewards &amp; withdrawals</div>
          <div class="form-grid-2">
            <div class="form-group"><label for="s-reward">Coins per referral</label><input id="s-reward" type="number" step="0.0001" min="0" value="${s.referral_reward}"></div>
            <div class="form-group"><label for="s-comm">Lifetime commission %</label><input id="s-comm" type="number" step="0.01" min="0" max="100" value="${s.commission_percent}"></div>
            <div class="form-group"><label for="s-rate">Coins = ₹1</label><input id="s-rate" type="number" step="0.0001" min="0.0001" value="${s.coins_per_rupee}"></div>
            <div class="form-group"><label for="s-minw">Minimum withdrawal (₹)</label><input id="s-minw" type="number" step="1" min="1" value="${s.min_withdrawal}"></div>
            <div class="form-group"><label for="s-maxw">Maximum withdrawal (₹)</label><input id="s-maxw" type="number" step="1" min="1" value="${s.max_withdrawal}"></div>
          </div>
        </div>

        <details class="card">
          <summary>Advanced settings</summary>
          <div class="form-grid-2">
            <div class="form-group"><label for="s-cid">Channel ID (private channel only)</label><input id="s-cid" type="text" value="${esc(s.channel_id)}"></div>
            <div class="form-group"><label for="s-uname">Bot username</label><input id="s-uname" type="text" value="${esc(s.bot_username)}"></div>
            <div class="form-group">
              <label for="s-mode">Connection mode</label>
              <select id="s-mode">
                <option value="polling" ${s.bot_mode === 'polling' ? 'selected' : ''}>Polling</option>
                <option value="webhook" ${s.bot_mode === 'webhook' ? 'selected' : ''}>Webhook</option>
              </select>
            </div>
            <div class="form-group"><label for="s-webhook">Public URL (webhook only)</label><input id="s-webhook" type="url" value="${esc(s.webhook_url)}"></div>
            <div class="form-group"><label for="s-recheck">Recheck channel every N minutes</label><input id="s-recheck" type="number" step="1" min="0" max="1440" value="${s.membership_recheck_minutes}"></div>
            <div class="form-group"><label for="s-burst">Flag referrals per hour above N</label><input id="s-burst" type="number" step="1" min="1" value="${s.suspicious_burst_per_hour}"></div>
          </div>
          <button id="s-reconnect" type="button" class="btn btn-secondary">Reconnect bot</button>
        </details>

        <div class="btn-row">
          <button type="submit" class="btn btn-primary">Save settings</button>
        </div>
      </form>

      <details class="card" ${mustChangePassword ? 'open' : ''}>
        <summary>Change admin password</summary>
        <form id="pw-form">
          <div class="form-grid-2">
            <div class="form-group"><label for="pw-curr">Current password</label><input id="pw-curr" type="password" required></div>
            <div class="form-group"><label for="pw-new">New password</label><input id="pw-new" type="password" required></div>
          </div>
          <button type="submit" class="btn btn-primary">Update password</button>
        </form>
      </details>
    `;

    const form = $('#settings-form', root);
    form.addEventListener('input', () => { hasUnsavedChanges = true; });
    form.addEventListener('change', () => { hasUnsavedChanges = true; });

    function collectPayload(restart = false) {
      const payload = {
        channel_link: $('#s-channel', root).value.trim(),
        channel_id: $('#s-cid', root).value.trim(),
        support_username: $('#s-support', root).value.trim(),
        bot_enabled: $('#s-enabled', root).checked,
        referral_reward: $('#s-reward', root).value,
        commission_percent: $('#s-comm', root).value,
        coins_per_rupee: $('#s-rate', root).value,
        min_withdrawal: $('#s-minw', root).value,
        max_withdrawal: $('#s-maxw', root).value,
        bot_username: $('#s-uname', root).value.trim(),
        bot_mode: $('#s-mode', root).value,
        webhook_url: $('#s-webhook', root).value.trim(),
        membership_recheck_minutes: $('#s-recheck', root).value,
        suspicious_burst_per_hour: $('#s-burst', root).value,
        restart,
      };
      const tok = $('#s-token', root).value.trim();
      if (tok) payload.bot_token = tok;
      return payload;
    }

    function showTestOutput(res) {
      const box = $('#s-test-out', root);
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="${res.tokenOk ? 'text-green' : 'text-red'}">${esc(res.tokenMessage)}</div>
        <div class="${res.channelOk ? 'text-green' : 'text-red'}">${esc(res.channelMessage)}</div>
      `;
    }

    async function saveAll(restart) {
      try {
        const res = await api('/api/settings', { method: 'POST', body: collectPayload(restart) });
        hasUnsavedChanges = false;
        toast(restart ? 'Settings saved & bot restarted' : 'Settings saved');
        if (res.testResult) showTestOutput(res.testResult);
        updateSidebarStatus(res.botStatus);
        if (restart) renderSettings(root);
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    form.addEventListener('submit', (e) => { e.preventDefault(); saveAll(false); });
    $('#s-start-btn', root).addEventListener('click', () => saveAll(true));

    $('#s-test-btn', root).addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/test', {
          method: 'POST',
          body: {
            bot_token: $('#s-token', root).value.trim(),
            channel_link: $('#s-channel', root).value.trim(),
            channel_id: $('#s-cid', root).value.trim(),
          },
        });
        showTestOutput(res);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#s-reconnect', root).addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/reconnect', { method: 'POST', body: {} });
        updateSidebarStatus(res.botStatus);
        toast('Bot reconnected');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#pw-form', root).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/auth/change-password', {
          method: 'POST',
          body: {
            current_password: $('#pw-curr', root).value,
            new_password: $('#pw-new', root).value,
          },
        });
        mustChangePassword = false;
        $('#password-banner').classList.add('hidden');
        toast('Password updated');
        $('#pw-curr', root).value = '';
        $('#pw-new', root).value = '';
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // ── Route: Help Content ────────────────────────────────────────────────────
  async function renderContent(root) {
    const data = await api('/api/content');
    const texts = data.texts;

    const groups = [
      ['Onboarding', [
        ['text_welcome', 'Welcome message'],
        ['text_subscription_instructions', 'Subscription instructions'],
        ['text_not_joined', 'Not-joined message'],
      ]],
      ['Menus', [
        ['text_main_menu', 'Main menu text'],
        ['text_referral_instructions', 'Referral instructions'],
        ['text_wallet_info', 'Wallet information'],
        ['text_withdrawal_instructions', 'Withdrawal instructions'],
      ]],
      ['Help & Support', [
        ['text_help_intro', 'Help menu intro'],
        ['text_help_how_it_works', 'How it works'],
        ['text_help_how_to_earn', 'How to earn'],
        ['text_help_how_to_refer', 'How to refer'],
        ['text_help_commission', 'Commission explanation'],
        ['text_help_how_to_withdraw', 'How to withdraw'],
        ['text_help_min_withdrawal', 'Minimum withdrawal requirements'],
        ['text_help_contact_support', 'Contact support'],
      ]],
      ['System', [
        ['text_maintenance', 'Maintenance message'],
        ['text_blocked', 'Blocked user message'],
      ]],
    ];

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Help Content</h1>
        <button id="cnt-save-top" class="btn btn-primary" type="button">Save all changes</button>
      </div>
      <div class="card">
        <div class="mono text-muted">{first_name} {reward} {reward_inr} {commission} {example_commission} {min_withdrawal} {min_withdrawal_coins} {max_withdrawal} {coins_per_rupee} {support} {bot_username} {channel}</div>
      </div>
      <form id="cnt-form">
        ${groups.map(([title, fields]) => `
          <div class="card">
            <div class="card-title">${title}</div>
            ${fields.map(([key, label]) => `
              <div class="form-group">
                <div class="btn-row">
                  <label for="txt-${key}">${label}</label>
                  <button class="btn btn-sm btn-secondary reset-txt" data-key="${key}" type="button">Reset to default</button>
                </div>
                <textarea id="txt-${key}" data-key="${key}" maxlength="3500">${esc(texts[key] || '')}</textarea>
              </div>`).join('')}
          </div>`).join('')}
        <button type="submit" class="btn btn-primary">Save all changes</button>
      </form>
    `;

    async function saveAll() {
      const payload = {};
      $$('textarea[data-key]', root).forEach((ta) => {
        payload[ta.dataset.key] = ta.value;
      });
      try {
        await api('/api/content', { method: 'POST', body: payload });
        toast('Content saved');
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    $('#cnt-form', root).addEventListener('submit', (e) => { e.preventDefault(); saveAll(); });
    $('#cnt-save-top', root).addEventListener('click', saveAll);

    $$('.reset-txt', root).forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/content/reset', { method: 'POST', body: { key: btn.dataset.key } });
          $(`#txt-${btn.dataset.key}`, root).value = res.value;
          toast('Reset to default');
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  // ── Route: Backup & Restore ────────────────────────────────────────────────
  async function renderBackups(root) {
    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Backup &amp; Restore</h1>
        <button id="bk-create" class="btn btn-primary" type="button">Create backup now</button>
      </div>
      <div class="card">
        <div class="card-title">Restore from .sqlite file</div>
        <div class="toolbar">
          <input id="bk-file" type="file" accept=".sqlite">
          <button id="bk-restore" class="btn btn-danger" type="button">Restore</button>
        </div>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Filename</th><th>Type</th><th>Size</th><th>Created</th><th></th></tr></thead>
            <tbody id="bk-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    async function load() {
      const d = await api('/api/backups');
      $('#bk-tbody', root).innerHTML = d.backups.length === 0 ? `<tr><td colspan="5" class="text-muted">No backups</td></tr>` : d.backups.map((b) => `
        <tr>
          <td class="mono">${esc(b.filename)}</td>
          <td>${esc(b.type)}</td>
          <td>${formatBytes(b.size)}</td>
          <td>${formatDate(b.created_at)}</td>
          <td><a class="btn btn-sm btn-secondary" href="/api/backups/${encodeURIComponent(b.filename)}">Download</a></td>
        </tr>`).join('');
    }

    $('#bk-create', root).addEventListener('click', async () => {
      try {
        await api('/api/backups', { method: 'POST', body: {} });
        toast('Backup created');
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#bk-restore', root).addEventListener('click', async () => {
      const file = $('#bk-file', root).files[0];
      if (!file) { toast('Select a .sqlite file first', 'error'); return; }
      try {
        const buf = await file.arrayBuffer();
        const res = await api('/api/backups/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
          raw: true,
        });
        updateSidebarStatus(res.botStatus);
        toast('Database restored');
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    await load();
  }

  // ── Route: Activity Logs ───────────────────────────────────────────────────
  async function renderLogs(root) {
    let category = 'all';
    let page = 1;
    const cats = [
      ['all', 'All'],
      ['payments', 'Payments'],
      ['wallet', 'Wallet adjustments'],
      ['users', 'Users'],
      ['settings', 'Settings'],
      ['content', 'Content'],
      ['logins', 'Logins'],
      ['backups', 'Backups'],
    ];

    root.innerHTML = `
      <div class="page-header"><h1 class="page-title">Activity Logs</h1></div>
      <div class="tabs" id="log-tabs"></div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Details</th><th>IP</th></tr></thead>
            <tbody id="log-tbody"></tbody>
          </table>
        </div>
        <div id="log-pager" class="pagination"></div>
      </div>
    `;

    async function load() {
      $('#log-tabs', root).innerHTML = cats
        .map(([k, label]) => `<button class="tab-btn ${category === k ? 'active' : ''}" data-cat="${k}">${label}</button>`)
        .join('');
      $$('#log-tabs .tab-btn', root).forEach((b) => {
        b.addEventListener('click', () => { category = b.dataset.cat; page = 1; load(); });
      });

      const d = await api(`/api/logs?category=${category}&page=${page}`);
      $('#log-tbody', root).innerHTML = d.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No logs</td></tr>` : d.rows.map((l) => `
        <tr>
          <td>${formatDate(l.created_at)}</td>
          <td class="mono">${esc(l.action)}</td>
          <td class="mono">${esc(l.target || '—')}</td>
          <td class="mono">${esc(l.details || '—')}</td>
          <td class="mono">${esc(l.ip || '—')}</td>
        </tr>`).join('');

      $('#log-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="log-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="log-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#log-p', root).addEventListener('click', () => { page--; load(); });
      $('#log-n', root).addEventListener('click', () => { page++; load(); });
    }

    await load();
  }

  // ── Router ─────────────────────────────────────────────────────────────────
  async function renderRoute() {
    const hash = location.hash || '#/dashboard';
    const path = hash.replace(/^#\/?/, '').split('?')[0];
    const parts = path.split('/').filter(Boolean);
    const route = parts[0] || 'dashboard';

    $$('.nav-item').forEach((a) => {
      a.classList.toggle('active', a.dataset.route === route);
    });

    // Close mobile sidebar
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.add('hidden');

    const root = $('#page-root');
    try {
      if (route === 'dashboard') await renderDashboard(root);
      else if (route === 'users' && parts[1]) await renderUserProfile(root, parts[1]);
      else if (route === 'users') await renderUsers(root);
      else if (route === 'referrals') await renderReferrals(root);
      else if (route === 'payments') await renderPayments(root);
      else if (route === 'settings') await renderSettings(root);
      else if (route === 'content') await renderContent(root);
      else if (route === 'backups') await renderBackups(root);
      else if (route === 'logs') await renderLogs(root);
      else await renderDashboard(root);
    } catch (err) {
      root.innerHTML = `<div class="alert-banner alert-danger">${esc(err.message)}</div>`;
    }
  }

  // ── Init & Global Events ───────────────────────────────────────────────────
  window.addEventListener('beforeunload', (e) => {
    if (hasUnsavedChanges) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  window.addEventListener('hashchange', () => {
    if (hasUnsavedChanges) {
      hasUnsavedChanges = false;
    }
    renderRoute();
  });

  $('#menu-toggle').addEventListener('click', () => {
    $('#sidebar').classList.toggle('open');
    $('#sidebar-backdrop').classList.toggle('hidden');
  });
  $('#sidebar-backdrop').addEventListener('click', () => {
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.add('hidden');
  });

  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('#modal-overlay')) closeModal();
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#login-error');
    errEl.classList.add('hidden');
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: { password: $('#login-password').value },
      });
      csrfToken = res.csrfToken;
      mustChangePassword = res.mustChangePassword;
      const status = await api('/api/auth/status');
      updateSidebarStatus(status.botStatus, status.openPaymentsCount);
      showApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#logout-btn').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } catch (_) {
      // ignore
    }
    csrfToken = '';
    showLogin();
  });

  (async function boot() {
    try {
      const status = await api('/api/auth/status');
      if (status.authenticated) {
        csrfToken = status.csrfToken;
        mustChangePassword = status.mustChangePassword;
        updateSidebarStatus(status.botStatus, status.openPaymentsCount);
        showApp();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
  })();
})();
