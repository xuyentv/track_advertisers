// ==================== State ====================
// currentData: mảng phẳng tất cả ads đã tải, dùng để render/xuất CSV
let currentData = [];
let currentOnlyToday = true;
let evtSource = null;        // kết nối SSE hiện tại
let blockMetas = [];         // meta từng nhà quảng cáo trong lần stream hiện tại
let totalShownAds = 0;
let activeLoadBtn = 'btn-load';   // nút Load/Stop của tab đang chạy stream
let activeStopBtn = 'btn-stop';
let isDomainMode = false;         // stream hiện tại đang check theo domain?
let activeTab = 'advertiser';     // tab người dùng đang xem
let resultsOwnerTab = null;       // tab sở hữu response quảng cáo hiện tại
let progressVisible = false;
let domainAdvertisers = new Map(); // thống kê nhà quảng cáo khi check domain
let tableSorts = new Map();        // trạng thái sort của từng bảng kết quả
let minimumRunningDays = 0;        // mốc số ngày tối thiểu của bộ lọc nhanh

const $ = (id) => document.getElementById(id);

// ==================== Khởi tạo ====================
document.addEventListener('DOMContentLoaded', async () => {
  checkSystemState();
  await loadAdvertiserList();

  $('btn-load').addEventListener('click', loadAds);
  $('btn-stop').addEventListener('click', stopStream);
  $('btn-load-domain').addEventListener('click', loadAdsByDomain);
  $('btn-stop-domain').addEventListener('click', stopStream);
  $('domain-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadAdsByDomain();
  });

  // Chuyển tab
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  $('btn-search').addEventListener('click', searchAdvertisers);
  $('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchAdvertisers();
  });
  $('btn-find-websites').addEventListener('click', findWebsites);
  $('btn-request-traffic').addEventListener('click', requestAllTraffic);
  $('btn-export-csv').addEventListener('click', exportCSV);
  $('btn-copy').addEventListener('click', copyToClipboard);
  $('filter-input').addEventListener('input', applyQuickFilter);
  $('days-filter').addEventListener('click', (event) => {
    const button = event.target.closest('.days-filter-btn');
    if (!button) return;
    minimumRunningDays = Number(button.dataset.minDays) || 0;
    document.querySelectorAll('.days-filter-btn').forEach((item) => item.classList.toggle('active', item === button));
    applyQuickFilter();
  });
  $('modal-close').addEventListener('click', () => ($('modal').style.display = 'none'));
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal')) $('modal').style.display = 'none';
  });

  // Không tự động tải khi mở trang — chỉ tải khi người dùng bấm nút (tiết kiệm credit API)
});

// ==================== Trạng thái hệ thống ====================
async function checkSystemState() {
  const el = $('system-status');
  try {
    const res = await fetch('/api/system-state');
    const data = await res.json();
    if (data.status === 'ok') {
      el.textContent = `● API ONLINE · v${data.api_version} · uptime ${data.uptime}`;
      el.classList.add('ok');
    } else {
      el.textContent = '● API KHÔNG ỔN ĐỊNH';
      el.classList.add('error');
    }
  } catch {
    el.textContent = '● MẤT KẾT NỐI API';
    el.classList.add('error');
  }
}

// ==================== Load danh sách nhà quảng cáo ====================
async function loadAdvertiserList() {
  try {
    const res = await fetch('/api/advertisers');
    const advertisers = await res.json();
    const select = $('advertiser-select');
    advertisers.forEach((adv) => {
      const opt = document.createElement('option');
      opt.value = adv.advertiser_id;
      opt.textContent = `${adv.name} (${adv.advertiser_id})`;
      opt.dataset.name = adv.name;
      select.appendChild(opt);
    });
  } catch {
    showToast('Không lấy được danh sách nhà quảng cáo');
  }
}

// ==================== Tabs ====================
function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('controls-advertiser').style.display = tab === 'advertiser' ? 'block' : 'none';
  $('controls-domain').style.display = tab === 'domain' ? 'block' : 'none';
  $('controls-search').style.display = tab === 'search' ? 'block' : 'none';
  $('controls-partner-ai').style.display = tab === 'partner-ai' ? 'block' : 'none';
  updateOutputVisibility();
  if (tab === 'domain') $('domain-input').focus();
  if (tab === 'search') $('search-input').focus();
}

// Response quảng cáo chỉ được hiển thị trong đúng tab đã tạo ra nó.
function updateOutputVisibility() {
  const showAdsOutput = resultsOwnerTab !== null && activeTab === resultsOwnerTab;
  $('results').style.display = showAdsOutput ? '' : 'none';
  $('global-progress').style.display = showAdsOutput && progressVisible ? 'block' : 'none';
  $('toolbar').style.display = showAdsOutput && totalShownAds > 0 ? 'flex' : 'none';
}

// ==================== PHẦN 1: Tải quảng cáo qua SSE (hiển thị dần + tiến trình) ====================
function stopStream() {
  if (evtSource) {
    evtSource.close();
    evtSource = null;
  }
  finishStream('⏹ Đã dừng tải.');
}

function finishStream(message) {
  $(activeLoadBtn).disabled = false;
  $(activeStopBtn).style.display = 'none';
  const fill = $('gp-fill');
  if (message) {
    $('gp-text').textContent = `${message} Tổng cộng: ${totalShownAds} quảng cáo.`;
  }
  fill.classList.remove('animated');
  updateSummary();
  updateOutputVisibility();
}

function loadAds() {
  const advertiserId = $('advertiser-select').value;
  const onlyToday = $('only-today').checked;
  activeLoadBtn = 'btn-load';
  activeStopBtn = 'btn-stop';
  isDomainMode = false;
  startStream(`advertiser_id=${encodeURIComponent(advertiserId)}&only_today=${onlyToday}&max_pages=all`, onlyToday);
}

// Chuẩn hoá domain: bỏ protocol, www., path/query -> chỉ giữ hostname
function sanitizeDomain(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[\/?#].*$/, '')
    .toLowerCase();
}

function loadAdsByDomain() {
  const domain = sanitizeDomain($('domain-input').value);
  if (!domain) return showToast('Vui lòng nhập domain');
  $('domain-input').value = domain;
  const onlyToday = $('only-today-domain').checked;
  activeLoadBtn = 'btn-load-domain';
  activeStopBtn = 'btn-stop-domain';
  isDomainMode = true;
  startStream(`domain=${encodeURIComponent(domain)}&only_today=${onlyToday}&max_pages=all`, onlyToday);
}

function startStream(qs, onlyToday) {
  // Đóng stream cũ nếu đang chạy
  if (evtSource) {
    evtSource.close();
    evtSource = null;
  }
  // Reset trạng thái nút của cả 2 tab (đề phòng stream trước chạy ở tab khác)
  ['btn-load', 'btn-load-domain'].forEach((id) => ($(id).disabled = false));
  ['btn-stop', 'btn-stop-domain'].forEach((id) => ($(id).style.display = 'none'));

  currentOnlyToday = onlyToday;
  currentData = [];
  blockMetas = [];
  totalShownAds = 0;
  domainAdvertisers = new Map();
  tableSorts = new Map();
  resultsOwnerTab = isDomainMode ? 'domain' : 'advertiser';
  progressVisible = true;

  $('results').innerHTML = isDomainMode
    ? '<section id="domain-advertiser-summary" class="panel domain-advertiser-summary"></section>'
    : '';
  if (isDomainMode) renderDomainAdvertiserSummary();
  $('toolbar').style.display = 'none';
  $('filter-input').value = '';
  $(activeLoadBtn).disabled = true;
  $(activeStopBtn).style.display = 'inline-block';

  const gp = $('global-progress');
  updateOutputVisibility();
  $('gp-text').textContent = 'Đang kết nối...';
  $('gp-pct').textContent = '0%';
  $('gp-fill').style.width = '0%';
  $('gp-fill').classList.add('animated');

  evtSource = new EventSource(`/api/ads/stream?${qs}`);

  evtSource.addEventListener('start', (e) => {
    const data = JSON.parse(e.data);
    blockMetas = data.advertisers.map((adv) => ({
      advertiser: adv,
      fetched: 0,
      estimate: 0,
      shown: 0,
      done: false,
      error: null
    }));
    // Tạo sẵn khung block cho từng nhà quảng cáo
    data.advertisers.forEach((adv, i) => createBlock(i, adv));
    $('gp-text').textContent = `Bắt đầu tải ${data.advertisers.length} mục...`;
  });

  evtSource.addEventListener('advertiser_start', (e) => {
    const { index, advertiser } = JSON.parse(e.data);
    setGlobalProgress(index, 0, `⏳ (${index + 1}/${blockMetas.length}) Đang tải: ${advertiser.name}...`);
    const status = $(`block-status-${index}`);
    if (status) status.textContent = 'Đang tải trang 1...';
  });

  evtSource.addEventListener('progress', (e) => {
    const { index, page, fetched, estimate } = JSON.parse(e.data);
    const meta = blockMetas[index];
    if (meta) {
      meta.fetched = fetched;
      meta.estimate = estimate;
    }
    const status = $(`block-status-${index}`);
    if (status) status.textContent = `Trang ${page} — đã tải ${fetched}/${estimate || '?'} ads...`;

    const frac = estimate > 0 ? Math.min(fetched / estimate, 1) : 0;
    setGlobalProgress(index, frac,
      `⏳ (${index + 1}/${blockMetas.length}) ${meta?.advertiser.name || ''}: trang ${page} — ${fetched}/${estimate || '?'} ads`);
  });

  evtSource.addEventListener('ads', (e) => {
    const { index, ads } = JSON.parse(e.data);
    appendAdsToBlock(index, ads);
  });

  evtSource.addEventListener('advertiser_done', (e) => {
    const data = JSON.parse(e.data);
    const meta = blockMetas[data.index];
    if (meta) {
      meta.done = true;
      meta.error = data.error || null;
    }

    const status = $(`block-status-${data.index}`);
    if (data.error) {
      if (status) status.innerHTML = `<span class="err">❌ Lỗi: ${escapeHtml(String(data.error))}</span>`;
    } else if (status) {
      const cacheNote = data.from_cache ? ' (từ cache)' : '';
      status.textContent =
        `✅ Xong${cacheNote} — hiển thị ${meta?.shown ?? 0} ads` +
        `${currentOnlyToday ? ' (đang chạy hôm nay)' : ''}` +
        ` | Đã tải: ${data.total_fetched} | Ước tính tổng: ${data.number_of_ads_estimate ?? '?'}`;
    }

    // Nếu block không có ads nào -> hiện thông báo trống
    if (meta && meta.shown === 0 && !data.error) {
      const wrap = $(`block-tablewrap-${data.index}`);
      if (wrap) wrap.innerHTML = '<div class="empty-inline">Không có quảng cáo nào phù hợp.</div>';
    }

    setGlobalProgress(data.index, 1, null);
    updateSummary();
  });

  evtSource.addEventListener('done', () => {
    if (evtSource) { evtSource.close(); evtSource = null; }
    $('gp-fill').style.width = '100%';
    $('gp-pct').textContent = '100%';
    finishStream('✅ Đã tải xong tất cả.');
  });

  evtSource.addEventListener('stream_error', (e) => {
    const { message } = JSON.parse(e.data);
    if (evtSource) { evtSource.close(); evtSource = null; }
    finishStream(`❌ Lỗi: ${message}`);
  });

  evtSource.onerror = () => {
    // Kết nối bị ngắt bất thường (server tự đóng khi xong nên chỉ xử lý khi chưa done)
    if (evtSource) {
      evtSource.close();
      evtSource = null;
      finishStream('⚠️ Mất kết nối tới server.');
    }
  };
}

function setGlobalProgress(index, fracInBlock, text) {
  const n = blockMetas.length || 1;
  const pct = Math.min(((index + fracInBlock) / n) * 100, 100);
  $('gp-fill').style.width = `${pct.toFixed(1)}%`;
  $('gp-pct').textContent = `${Math.round(pct)}%`;
  if (text) $('gp-text').textContent = text;
}

function updateSummary() {
  $('result-summary').textContent = `${totalShownAds} quảng cáo`;
  updateOutputVisibility();
}

// ==================== Lọc nhanh (client-side) ====================
function applyQuickFilter() {
  const q = $('filter-input').value.trim().toLowerCase();
  let visible = 0;
  document.querySelectorAll('.advertiser-block tbody tr').forEach((tr) => {
    const ad = currentData.find((item) => item.creativeId === tr.dataset.creative);
    const matchesText = !q || tr.textContent.toLowerCase().includes(q);
    const matchesDays = !minimumRunningDays || Number(ad?.runningDays || 0) >= minimumRunningDays;
    const show = matchesText && matchesDays;
    tr.style.display = show ? '' : 'none';
    if (show) visible++;
  });

  // Ẩn block không còn quảng cáo phù hợp, không tác động bảng tổng hợp domain.
  document.querySelectorAll('.advertiser-block').forEach((block) => {
    const anyVisible = [...block.querySelectorAll('tbody tr')].some((tr) => tr.style.display !== 'none');
    block.style.display = anyVisible ? '' : 'none';
  });

  const isFiltering = Boolean(q || minimumRunningDays);
  const filterLabel = [q ? 'từ khóa' : '', minimumRunningDays ? `${minimumRunningDays}+ ngày` : ''].filter(Boolean).join(' · ');
  $('result-summary').textContent = isFiltering
    ? `${visible}/${totalShownAds} quảng cáo · ${filterLabel}`
    : `${totalShownAds} quảng cáo`;
}

// ==================== Render tăng dần ====================
function createBlock(index, advertiser) {
  const div = document.createElement('div');
  div.className = 'advertiser-block';
  div.id = `block-${index}`;
  const title = isDomainMode ? `🌐 ${advertiser.name}` : advertiser.name;
  div.innerHTML = `
    <h2>
      <span>${escapeHtml(title)}</span>
      <span class="meta" id="block-status-${index}">Đang chờ...</span>
    </h2>
    <div class="table-wrap" id="block-tablewrap-${index}">
      <table>
        <thead>
          <tr>
            <th style="text-align:center;">
              <input type="checkbox" class="check-all" onchange="onCheckAllChange(this)" title="Chọn tất cả" />
            </th>
            ${isDomainMode ? sortableHeader(index, 'advertiserName', 'Nhà quảng cáo') : ''}
            ${sortableHeader(index, 'imageUrl', 'Ảnh')}
            ${sortableHeader(index, 'format', 'Định dạng')}
            ${sortableHeader(index, 'domain', 'Domain')}
            ${sortableHeader(index, 'destination', 'Website đích')}
            <th>Visits</th><th>Global rank</th><th>Country rank</th><th>Category rank</th>
            <th>Bounce</th><th>Pages / visit</th><th>Time / visit</th><th>Tháng gần nhất</th>
            <th>Top quốc gia</th><th>Nguồn traffic</th><th>Keywords</th><th>AI visits</th>
            ${sortableHeader(index, 'firstShown', 'Chạy từ')}
            ${sortableHeader(index, 'lastShown', 'Chạy đến')}
            ${sortableHeader(index, 'runningDays', 'Số ngày', 'desc')}
            ${sortableHeader(index, 'isRunningToday', 'Trạng thái')}
            ${sortableHeader(index, 'adUrl', 'Liên kết')}
          </tr>
        </thead>
        <tbody id="block-tbody-${index}"></tbody>
      </table>
    </div>`;
  $('results').appendChild(div);
  tableSorts.set(index, { key: 'runningDays', direction: 'desc' });
}

function sortableHeader(index, key, label, initialDirection = '') {
  const marker = initialDirection === 'desc' ? ' ↓' : '';
  return `<th class="sortable-th" data-sort-key="${key}">
    <button type="button" class="sort-btn" onclick="sortAdTable(${index}, '${key}')">
      ${label}<span class="sort-marker">${marker}</span>
    </button>
  </th>`;
}

function renderAdRow(ad) {
  const advertiserCell = isDomainMode
    ? `<td class="advertiser-cell">
        <strong>${escapeHtml(ad.advertiserName || '—')}</strong>
        ${ad.advertiserId ? `<span class="adv-id">
          <code>${escapeHtml(ad.advertiserId)}</code>
          <button class="link-btn" onclick="copyText('${escapeHtml(ad.advertiserId)}')" title="Copy Advertiser ID">📋</button>
        </span>` : ''}
      </td>`
    : '';
  return `
    <tr data-creative="${escapeHtml(ad.creativeId)}">
      <td style="text-align:center;">
        <input type="checkbox" class="ad-check" data-creative="${escapeHtml(ad.creativeId)}"
          ${ad._selected ? 'checked' : ''} onchange="onAdCheckChange(this)" />
      </td>
      ${advertiserCell}
      <td>${
        ad.imageUrl
          ? `<img src="${escapeHtml(ad.imageUrl)}" class="ad-thumb" loading="lazy" alt="ad" />`
          : '—'
      }</td>
      <td><span class="badge ${escapeHtml(ad.format)}">${escapeHtml(ad.format)}</span></td>
      <td><strong>${escapeHtml(ad.domain || '—')}</strong></td>
      <td class="dest-cell" id="dest-${escapeHtml(ad.creativeId)}">${renderDestinations(ad)}</td>
      ${renderTrafficCells(ad)}
      <td>${formatDate(ad.firstShown)}</td>
      <td>${formatDate(ad.lastShown)}</td>
      <td style="text-align:center;">${ad.runningDays ?? '—'}</td>
      <td>
        <span class="badge ${ad.isRunningToday ? 'running' : 'stopped'}">
          ${ad.isRunningToday ? 'Đang chạy' : 'Đã dừng'}
        </span>
      </td>
      <td>
        <a href="${escapeHtml(ad.adUrl)}" target="_blank" rel="noopener">Xem ad ↗</a><br/>
        <button class="link-btn" onclick="viewAdDetail('${escapeHtml(ad.adUrl)}')">Chi tiết</button>
      </td>
    </tr>`;
}

function appendAdsToBlock(index, ads) {
  const meta = blockMetas[index];
  const tbody = $(`block-tbody-${index}`);
  if (!tbody || !meta) return;

  if (isDomainMode) updateDomainAdvertisers(ads);

  const html = ads
    .map((ad) => {
      currentData.push({
        ...ad,
        // Ưu tiên advertiserName từ API (chính xác khi check theo domain)
        _advertiserName: ad.advertiserName || meta.advertiser.name
      });
      return renderAdRow(ad);
    })
    .join('');

  tbody.insertAdjacentHTML('beforeend', html);
  meta.shown += ads.length;
  totalShownAds += ads.length;
  applyTableSort(index);
  updateSummary();
  updateTrafficButton();
  // Áp dụng bộ lọc hiện tại cho cả các dòng vừa stream về.
  if ($('filter-input').value.trim() || minimumRunningDays) applyQuickFilter();
}

function sortAdTable(index, key) {
  const current = tableSorts.get(index);
  const direction = current?.key === key && current.direction === 'desc' ? 'asc' : 'desc';
  tableSorts.set(index, { key, direction });
  applyTableSort(index);
}

function applyTableSort(index) {
  const tbody = $(`block-tbody-${index}`);
  const state = tableSorts.get(index);
  if (!tbody || !state) return;

  const valueFor = (ad) => {
    if (!ad) return '';
    if (state.key === 'destination') return (ad.destinationUrls || []).join(' ');
    if (state.key === 'firstShown' || state.key === 'lastShown') {
      return ad[state.key] ? new Date(ad[state.key]).getTime() : 0;
    }
    if (state.key === 'runningDays') return Number(ad.runningDays) || 0;
    if (state.key === 'isRunningToday') return ad.isRunningToday ? 1 : 0;
    if (state.key === 'imageUrl') return ad.imageUrl ? 1 : 0;
    return String(ad[state.key] ?? '').toLocaleLowerCase('vi');
  };

  const rows = [...tbody.querySelectorAll('tr')];
  rows.sort((a, b) => {
    const adA = currentData.find((ad) => ad.creativeId === a.dataset.creative);
    const adB = currentData.find((ad) => ad.creativeId === b.dataset.creative);
    const valueA = valueFor(adA);
    const valueB = valueFor(adB);
    const comparison = typeof valueA === 'number'
      ? valueA - valueB
      : valueA.localeCompare(valueB, 'vi', { numeric: true, sensitivity: 'base' });
    return state.direction === 'asc' ? comparison : -comparison;
  });
  rows.forEach((row) => tbody.appendChild(row));

  const block = $(`block-${index}`);
  block?.querySelectorAll('.sortable-th').forEach((th) => {
    const marker = th.querySelector('.sort-marker');
    const active = th.dataset.sortKey === state.key;
    th.classList.toggle('sort-active', active);
    if (marker) marker.textContent = active ? (state.direction === 'asc' ? ' ↑' : ' ↓') : '';
  });
}

function getAdLocations(ad) {
  const raw = ad.locations ?? ad.location ?? ad.regions ?? ad.region ?? ad.creativeRegions ?? [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .map((item) => typeof item === 'string'
      ? item
      : item?.regionName || item?.name || item?.locationName || item?.country || '')
    .filter(Boolean);
}

function updateDomainAdvertisers(ads) {
  ads.forEach((ad) => {
    const id = ad.advertiserId || ad.advertiser_id || '';
    const name = ad.advertiserName || ad.advertiser_name || id || 'Không xác định';
    const key = id || name;
    const item = domainAdvertisers.get(key) || {
      id,
      name,
      firstShown: null,
      lastShown: null,
      locations: new Set(),
      locationsLoading: false,
      locationsLoaded: false
    };

    if (ad.firstShown && (!item.firstShown || new Date(ad.firstShown) < new Date(item.firstShown))) {
      item.firstShown = ad.firstShown;
    }
    if (ad.lastShown && (!item.lastShown || new Date(ad.lastShown) > new Date(item.lastShown))) {
      item.lastShown = ad.lastShown;
    }
    getAdLocations(ad).forEach((location) => item.locations.add(location));
    domainAdvertisers.set(key, item);

    if (item.locations.size === 0 && !item.locationsLoading && !item.locationsLoaded && ad.adUrl) {
      loadAdvertiserLocations(key, ad.adUrl);
    }
  });
  renderDomainAdvertiserSummary();
}

async function loadAdvertiserLocations(key, adUrl) {
  const item = domainAdvertisers.get(key);
  if (!item) return;
  item.locationsLoading = true;
  renderDomainAdvertiserSummary();

  try {
    const res = await fetch('/api/ad-details', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: [adUrl] })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Không lấy được vị trí');
    const detail = data.results?.[0];
    getAdLocations(detail || {}).forEach((location) => item.locations.add(location));
  } catch (err) {
    console.warn(`Không lấy được vị trí của ${item.name}:`, err.message);
  } finally {
    item.locationsLoading = false;
    item.locationsLoaded = true;
    renderDomainAdvertiserSummary();
  }
}

function renderDomainAdvertiserSummary() {
  const container = $('domain-advertiser-summary');
  if (!container) return;

  const advertisers = [...domainAdvertisers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const rows = advertisers.map((advertiser, index) => `
    <tr>
      <td>${index + 1}</td>
      <td><strong>${escapeHtml(advertiser.name)}</strong></td>
      <td>${advertiser.id ? `<code>${escapeHtml(advertiser.id)}</code>` : '—'}</td>
      <td>${formatDate(advertiser.firstShown)}</td>
      <td>${formatDate(advertiser.lastShown)}</td>
      <td>${advertiser.locationsLoading
        ? '<span class="location-loading">Đang tải...</span>'
        : escapeHtml([...advertiser.locations].join(', ') || 'Không có dữ liệu')}</td>
    </tr>`).join('');

  container.innerHTML = `
    <div class="domain-summary-head">
      <h2>Nhà quảng cáo tìm thấy</h2>
      <span class="summary-chip">${advertisers.length} nhà quảng cáo</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>#</th><th>Nhà quảng cáo</th><th>Advertiser ID</th><th>Bắt đầu chạy</th><th>Kết thúc</th><th>Vị trí</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="empty-inline">Đang chờ dữ liệu nhà quảng cáo...</td></tr>'}</tbody>
      </table>
    </div>`;
}

function uniqueDestinationUrls(urls = []) {
  const unique = new Map();
  urls.forEach((rawUrl) => {
    const value = String(rawUrl || '').trim();
    if (!value) return;
    try {
      const parsed = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      const path = parsed.pathname.replace(/\/+$/, '') || '/';
      const key = `${host}${path}${parsed.search}`.toLowerCase();
      if (!unique.has(key)) unique.set(key, `${parsed.protocol}//${host}${path === '/' ? '' : path}${parsed.search}`);
    } catch {
      const key = value.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();
      if (key && !unique.has(key)) unique.set(key, value);
    }
  });
  return [...unique.values()];
}

function renderDestinations(ad) {
  const destinationUrls = uniqueDestinationUrls(ad.destinationUrls);
  if (destinationUrls.length > 0) {
    ad.destinationUrls = destinationUrls;
    return destinationUrls
      .map((url) => {
        const href = url.startsWith('http') ? url : `https://${url}`;
        return `<a class="destination-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(url)}</a>`;
      })
      .join('');
  }
  if (ad.detailError) return `<span class="err">lỗi: ${escapeHtml(ad.detailError)}</span>`;
  return '<span style="color:var(--text-faint);">chưa tìm</span>';
}

function renderTrafficCells(ad, status = '') {
  const data = ad.traffic;
  if (!data) {
    const message = status || (ad.trafficError ? `❌ ${ad.trafficError}` : '—');
    return Array.from({ length: 12 }, (_, index) =>
      `<td class="traffic-data-cell${index === 0 ? ' traffic-status' : ''}" data-traffic-creative="${escapeHtml(ad.creativeId)}">${index === 0 ? escapeHtml(message) : '—'}</td>`
    ).join('');
  }

  const engagement = data.Engagments || data.Engagements || {};
  const monthly = Object.entries(data.EstimatedMonthlyVisits || {}).sort(([a], [b]) => b.localeCompare(a))[0];
  const countries = (data.TopCountryShares || []).slice(0, 5)
    .map((item) => `${item.CountryCode} ${formatPercent(item.Value)}`).join(' · ') || '—';
  const sources = Object.entries(data.TrafficSources || {}).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 6)
    .map(([name, value]) => `${name} ${formatPercent(value)}`).join(' · ') || '—';
  const keywords = (data.TopKeywords || []).slice(0, 5).map((item) => item.Name).join(' · ') || '—';
  const values = [
    formatNumber(engagement.Visits), `#${formatNumber(data.GlobalRank?.Rank)}`,
    `${data.CountryRank?.CountryCode || '—'} #${formatNumber(data.CountryRank?.Rank)}`,
    `#${formatNumber(data.CategoryRank?.Rank)}`, formatPercent(engagement.BounceRate),
    formatNumber(engagement.PagePerVisit, 2), formatDuration(engagement.TimeOnSite),
    monthly ? `${monthly[0]}: ${formatNumber(monthly[1])}` : '—', countries, sources, keywords,
    formatNumber(data.AiTrafficDetails?.TotalVisits)
  ];
  return values.map((value, index) =>
    `<td class="traffic-data-cell${index >= 7 && index <= 10 ? ' traffic-text-cell' : ''}" data-traffic-creative="${escapeHtml(ad.creativeId)}">${escapeHtml(value)}</td>`
  ).join('');
}

function updateTrafficCells(ad, status = '') {
  document.querySelectorAll(`tr[data-creative="${CSS.escape(String(ad.creativeId))}"]`).forEach((row) => {
    const cells = [...row.querySelectorAll('.traffic-data-cell')];
    if (!cells.length) return;
    cells[0].insertAdjacentHTML('beforebegin', renderTrafficCells(ad, status));
    cells.forEach((cell) => cell.remove());
  });
}

function domainFromUrl(url) {
  try {
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(normalized).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

async function fetchTraffic(domain) {
  const res = await fetch(`/api/traffic?domain=${encodeURIComponent(domain)}`);
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error(res.status === 404
      ? 'Endpoint traffic chưa hoạt động. Hãy khởi động lại server.'
      : `Server trả dữ liệu không hợp lệ (HTTP ${res.status}).`);
  }
  const result = await res.json();
  if (!res.ok || !result.success) {
    throw new Error(result.detail || result.error || `Không lấy được traffic (HTTP ${res.status})`);
  }
  return result;
}


function trafficCandidates() {
  const selected = currentData.filter((ad) => ad._selected);
  const scope = selected.length > 0 ? selected : currentData;
  return scope.filter((ad) => domainFromUrl(ad.destinationUrls?.[0]));
}

function updateTrafficButton() {
  const candidates = trafficCandidates();
  const domains = new Set(candidates.map((ad) => domainFromUrl(ad.destinationUrls[0])).filter(Boolean));
  const pending = [...domains].filter((domain) => !candidates.some((ad) => ad.trafficDomain === domain && ad.traffic));
  $('traffic-domain-count').textContent = pending.length;
  $('btn-request-traffic').disabled = pending.length === 0;
  $('btn-request-traffic').title = candidates.length
    ? `${pending.length} domain chưa lấy traffic trong ${candidates.length} quảng cáo${currentData.some((ad) => ad._selected) ? ' đã chọn' : ''}`
    : 'Hãy chọn quảng cáo và tìm website trước';
}

async function requestAllTraffic() {
  const ads = trafficCandidates();
  if (ads.length === 0) return showToast('Các quảng cáo đã chọn chưa có website đích');

  const groups = new Map();
  ads.forEach((ad) => {
    const domain = domainFromUrl(ad.destinationUrls[0]);
    if (!groups.has(domain)) groups.set(domain, []);
    groups.get(domain).push(ad);
  });

  // Nếu một dòng cùng domain đã có dữ liệu, đồng bộ ngay cho tất cả dòng còn lại.
  const pending = [];
  groups.forEach((items, domain) => {
    const existing = items.find((ad) => ad.traffic)?.traffic
      || currentData.find((ad) => ad.trafficDomain === domain && ad.traffic)?.traffic;
    if (existing) {
      items.forEach((ad) => {
        ad.traffic = existing;
        ad.trafficDomain = domain;
        updateTrafficCells(ad);
      });
    } else {
      pending.push([domain, items]);
    }
  });

  if (pending.length === 0) {
    updateTrafficButton();
    return showToast('Traffic của tất cả domain đã chọn đã được tải');
  }

  const button = $('btn-request-traffic');
  button.disabled = true;
  let completed = 0;
  let success = 0;
  let failed = 0;

  const processDomain = async ([domain, items]) => {
    items.forEach((ad) => updateTrafficCells(ad, `Đang tải ${domain}...`));

    try {
      const result = await fetchTraffic(domain);
      items.forEach((ad) => {
        ad.traffic = result.data;
        ad.trafficDomain = result.domain;
        ad.trafficError = null;
        updateTrafficCells(ad);
      });
      success++;
    } catch (err) {
      failed++;
      items.forEach((ad) => {
        ad.trafficError = err.message;
        updateTrafficCells(ad);
      });
    } finally {
      completed++;
      button.textContent = `⏳ Traffic ${completed}/${pending.length}`;
    }
  };

  // Ba worker cân bằng tốc độ và giới hạn request đồng thời tới RapidAPI.
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < pending.length) {
      const index = nextIndex++;
      await processDomain(pending[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));

  button.innerHTML = '📊 Request traffic (<span id="traffic-domain-count">0</span>)';
  updateTrafficButton();
  showToast(`Traffic hoàn tất: ${success} thành công${failed ? ` · ${failed} lỗi` : ''}/${pending.length} domain`);
}

function formatNumber(value, digits = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return number.toLocaleString('vi-VN', { maximumFractionDigits: digits });
}

function formatPercent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${(number * 100).toFixed(2)}%` : '—';
}

function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value)) return '—';
  const minutes = Math.floor(value / 60);
  return `${minutes}m ${Math.round(value % 60)}s`;
}

function renderTrafficDetail(data) {
  const engagement = data.Engagments || data.Engagements || {};
  const monthly = Object.entries(data.EstimatedMonthlyVisits || {})
    .sort(([a], [b]) => b.localeCompare(a));
  const countries = (data.TopCountryShares || []).slice(0, 5);
  const sources = Object.entries(data.TrafficSources || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 6);
  const keywords = (data.TopKeywords || []).slice(0, 5);
  const ai = data.AiTrafficDetails || {};
  const compactList = (items) => items.filter(Boolean).join(' · ') || '—';

  return `<div class="traffic-row-wrap">
    <div class="traffic-row" role="table" aria-label="Similarweb traffic">
      <div class="traffic-row-cell traffic-site" role="cell">
        ${data.LargeScreenshot ? `<img class="traffic-screenshot" src="${escapeHtml(data.LargeScreenshot)}" alt="" loading="lazy">` : ''}
        <span><b>${escapeHtml(data.SiteName || data.Title || 'Website')}</b><small>${escapeHtml(data.SnapshotDate?.slice(0, 10) || `${engagement.Month || '?'}/${engagement.Year || '?'}`)}</small></span>
      </div>
      <div class="traffic-row-cell"><span>Visits</span><b>${formatNumber(engagement.Visits)}</b></div>
      <div class="traffic-row-cell"><span>Global rank</span><b>#${formatNumber(data.GlobalRank?.Rank)}</b></div>
      <div class="traffic-row-cell"><span>Country rank</span><b>${escapeHtml(data.CountryRank?.CountryCode || '—')} #${formatNumber(data.CountryRank?.Rank)}</b></div>
      <div class="traffic-row-cell"><span>Category rank</span><b>#${formatNumber(data.CategoryRank?.Rank)}</b></div>
      <div class="traffic-row-cell"><span>Bounce</span><b>${formatPercent(engagement.BounceRate)}</b></div>
      <div class="traffic-row-cell"><span>Pages / visit</span><b>${formatNumber(engagement.PagePerVisit, 2)}</b></div>
      <div class="traffic-row-cell"><span>Time / visit</span><b>${formatDuration(engagement.TimeOnSite)}</b></div>
      <div class="traffic-row-cell traffic-wide"><span>Tháng gần nhất</span><b>${monthly[0] ? `${escapeHtml(monthly[0][0])}: ${formatNumber(monthly[0][1])}` : '—'}</b></div>
      <div class="traffic-row-cell traffic-wide"><span>Top quốc gia</span><b>${compactList(countries.map((x) => `${escapeHtml(x.CountryCode)} ${formatPercent(x.Value)}`))}</b></div>
      <div class="traffic-row-cell traffic-wide"><span>Nguồn traffic</span><b>${compactList(sources.map(([name, value]) => `${escapeHtml(name)} ${formatPercent(value)}`))}</b></div>
      <div class="traffic-row-cell traffic-wide"><span>Keywords</span><b>${compactList(keywords.map((x) => escapeHtml(x.Name)))}</b></div>
      <div class="traffic-row-cell"><span>AI visits</span><b>${formatNumber(ai.TotalVisits)}</b></div>
    </div>
  </div>`;
}

// ==================== Checkbox chọn ads ====================
function onAdCheckChange(checkbox) {
  const creativeId = checkbox.dataset.creative;
  const ad = currentData.find((d) => d.creativeId === creativeId);
  if (ad) ad._selected = checkbox.checked;
  updateSelectedCount();
}

function onCheckAllChange(checkbox) {
  // Chọn/bỏ chọn tất cả ads đang hiển thị trong block chứa checkbox này
  const table = checkbox.closest('table');
  table.querySelectorAll('.ad-check').forEach((cb) => {
    if (cb.closest('tr').style.display === 'none') return; // bỏ qua dòng đang bị lọc ẩn
    cb.checked = checkbox.checked;
    const ad = currentData.find((d) => d.creativeId === cb.dataset.creative);
    if (ad) ad._selected = checkbox.checked;
  });
  updateSelectedCount();
}

function updateSelectedCount() {
  const count = currentData.filter((d) => d._selected).length;
  $('selected-count').textContent = count;
  $('btn-find-websites').disabled = count === 0;
  updateTrafficButton();
}

// ==================== PHẦN 2: Tìm website cho ads đã chọn ====================
async function findWebsites() {
  const selected = currentData.filter((d) => d._selected && d.adUrl);
  if (selected.length === 0) return showToast('Chưa chọn quảng cáo nào');

  const btn = $('btn-find-websites');
  btn.disabled = true;
  const originalText = btn.innerHTML;
  btn.innerHTML = `⏳ Đang tìm website cho ${selected.length} ads...`;

  // Hiển thị trạng thái "đang tìm..." trên từng dòng
  selected.forEach((ad) => {
    const cell = $(`dest-${ad.creativeId}`);
    if (cell) cell.innerHTML = '<span style="color:var(--accent);">đang tìm...</span>';
  });

  try {
    const res = await fetch('/api/ad-details', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: selected.map((d) => d.adUrl) })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Lỗi không xác định');

    // Ghép kết quả vào currentData theo adUrl
    const byUrl = new Map(data.results.map((r) => [r.url, r]));
    let okCount = 0;

    selected.forEach((ad) => {
      const r = byUrl.get(ad.adUrl);
      if (r) {
        ad.destinationUrls = uniqueDestinationUrls(r.destinationUrls || []);
        ad.headline = r.headline || ad.headline;
        ad.detailError = r.error || null;
        if (!r.error) okCount++;
      }
      const cell = $(`dest-${ad.creativeId}`);
      if (cell) cell.innerHTML = renderDestinations(ad);
    });
    updateTrafficButton();

    showToast(`✅ Đã tìm website: ${okCount}/${selected.length} ads thành công`);
  } catch (err) {
    selected.forEach((ad) => {
      const cell = $(`dest-${ad.creativeId}`);
      if (cell) cell.innerHTML = renderDestinations(ad);
    });
    showToast(`❌ Lỗi: ${err.message}`);
  } finally {
    btn.innerHTML = originalText;
    updateSelectedCount();
  }
}

// ==================== Chi tiết quảng cáo (modal) ====================
async function viewAdDetail(adUrl) {
  $('modal').style.display = 'flex';
  $('modal-body').innerHTML = '<div class="loading"><div class="spinner"></div><span>Đang tải chi tiết...</span></div>';

  try {
    const res = await fetch(`/api/ad-detail?url=${encodeURIComponent(adUrl)}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không lấy được chi tiết');

    const regions = (data.creativeRegions || [])
      .map((r) => r.regionName)
      .join(', ');

    const variations = (data.variations || [])
      .map(
        (v) => `
      <div class="variation">
        <div class="dest">🔗 ${escapeHtml(v.destinationUrl || '—')}</div>
        <div class="headline">${escapeHtml(v.headline || '')}</div>
        <div>${escapeHtml(v.description || '')}</div>
        ${v.imageUrl ? `<img src="${escapeHtml(v.imageUrl)}" alt="creative" loading="lazy"/>` : ''}
      </div>`
      )
      .join('');

    $('modal-body').innerHTML = `
      <h2>Chi tiết quảng cáo</h2>
      <p><strong>Creative ID:</strong> ${escapeHtml(data.creativeId || '')}</p>
      <p><strong>Định dạng:</strong> ${escapeHtml(data.format || '')}</p>
      <p><strong>Chạy từ:</strong> ${formatDate(data.firstShown)} — <strong>đến:</strong> ${formatDate(data.lastShown)}</p>
      <p><strong>Khu vực:</strong> ${escapeHtml(regions || '—')}</p>
      <h3 style="margin-top:14px;">Các biến thể / Trang web đích:</h3>
      ${variations || '<p>Không có dữ liệu biến thể.</p>'}
    `;
  } catch (err) {
    $('modal-body').innerHTML = `<div class="error-msg">❌ ${escapeHtml(err.message)}</div>`;
  }
}

// ==================== Tìm kiếm nhà quảng cáo ====================
async function searchAdvertisers() {
  const query = $('search-input').value.trim();
  if (!query) return;

  $('search-results').innerHTML = '<div class="loading"><div class="spinner"></div><span>Đang tìm...</span></div>';

  try {
    const res = await fetch(`/api/search?query=${encodeURIComponent(query)}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Lỗi tìm kiếm');

    const rows = (data.advertisers || [])
      .map(
        (a) => `
      <tr>
        <td>${escapeHtml(a.name)}</td>
        <td><code>${escapeHtml(a.advertiser_id)}</code></td>
        <td>${escapeHtml(a.region || '')}</td>
        <td>${a.number_of_ads_estimate ?? ''}</td>
        <td><button class="link-btn" onclick="copyText('${escapeHtml(a.advertiser_id)}')">Copy ID</button></td>
      </tr>`
      )
      .join('');

    $('search-results').innerHTML = `
      <div class="table-wrap">
        <table>
          <thead><tr><th>Tên</th><th>Advertiser ID</th><th>Khu vực</th><th>Ước tính ads</th><th></th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5">Không tìm thấy.</td></tr>'}</tbody>
        </table>
      </div>
      <p class="hint">💡 Copy ID và thêm vào Google Sheet để theo dõi.</p>`;
  } catch (err) {
    $('search-results').innerHTML = `<div class="error-msg">❌ ${escapeHtml(err.message)}</div>`;
  }
}

// ==================== Xuất CSV / Copy ====================
const CSV_HEADERS = [
  'Nhà quảng cáo',
  'Advertiser ID',
  'Domain',
  'Website đích',
  'Tiêu đề',
  'Định dạng',
  'Chạy từ',
  'Chạy đến',
  'Số ngày chạy',
  'Đang chạy hôm nay',
  'Creative ID',
  'Link quảng cáo',
  'Traffic domain',
  'Similarweb site',
  'Traffic snapshot',
  'Visits',
  'Bounce rate',
  'Pages / visit',
  'Time on site (giây)',
  'Global rank',
  'Country rank',
  'Category rank',
  'Category',
  'Traffic theo tháng',
  'Top quốc gia',
  'Nguồn traffic',
  'Top keywords',
  'AI total visits',
  'AI referral share',
  'AI sources'
];

function exportDecimal(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return number.toFixed(digits).replace('.', ',');
}

function exportPercent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${exportDecimal(number * 100, 2)}%` : '';
}

function exportTrafficFields(ad) {
  const traffic = ad.traffic || {};
  const engagement = traffic.Engagments || traffic.Engagements || {};
  const monthly = Object.entries(traffic.EstimatedMonthlyVisits || {})
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([month, visits]) => `${month}: ${visits}`)
    .join(' | ');
  const countries = (traffic.TopCountryShares || [])
    .map((item) => `${item.CountryCode}: ${formatPercent(item.Value)}`)
    .join(' | ');
  const sources = Object.entries(traffic.TrafficSources || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([name, share]) => `${name}: ${formatPercent(share)}`)
    .join(' | ');
  const keywords = (traffic.TopKeywords || [])
    .map((item) => `${item.Name} (traffic ${item.EstimatedValue ?? ''}, volume ${item.Volume ?? ''}, CPC ${item.Cpc ?? ''})`)
    .join(' | ');
  const ai = traffic.AiTrafficDetails || {};
  const aiSources = (ai.Traffic?.Split || [])
    .map((item) => `${item.Name}: rank ${item.Rank ?? ''}`)
    .join(' | ');

  const snapshot = traffic.SnapshotDate
    ? String(traffic.SnapshotDate).slice(0, 10)
    : engagement.Year && engagement.Month
      ? `${engagement.Year}-${String(engagement.Month).padStart(2, '0')}`
      : '';

  return [
    ad.trafficDomain || domainFromUrl(ad.destinationUrls?.[0]) || '',
    traffic.SiteName || traffic.Title || '',
    snapshot,
    Number.isFinite(Number(engagement.Visits)) ? Math.round(Number(engagement.Visits)) : '',
    exportPercent(engagement.BounceRate),
    exportDecimal(engagement.PagePerVisit, 2),
    Number.isFinite(Number(engagement.TimeOnSite)) ? Math.round(Number(engagement.TimeOnSite)) : '',
    traffic.GlobalRank?.Rank ?? '',
    traffic.CountryRank ? `${traffic.CountryRank.CountryCode || ''} #${traffic.CountryRank.Rank ?? ''}` : '',
    traffic.CategoryRank?.Rank ?? '',
    traffic.CategoryRank?.Category || traffic.Category || '',
    monthly,
    countries,
    sources,
    keywords,
    Number.isFinite(Number(ai.TotalVisits)) ? Math.round(Number(ai.TotalVisits)) : '',
    exportPercent(ai.ReferralTraffic),
    aiSources
  ];
}

function rowsForExport() {
  return currentData
    .filter((d) => d.creativeId)
    .map((d) => [
      d._advertiserName || d.advertiserName || '',
      d.advertiserId || '',
      d.domain || '',
      uniqueDestinationUrls(d.destinationUrls).join(' | '),
      d.headline || '',
      d.format || '',
      formatDate(d.firstShown),
      formatDate(d.lastShown),
      d.runningDays ?? '',
      d.isRunningToday ? 'Yes' : 'No',
      d.creativeId,
      d.adUrl || '',
      ...exportTrafficFields(d)
    ]);
}

function exportCSV() {
  const rows = rowsForExport();
  if (rows.length === 0) return showToast('Không có dữ liệu để xuất');

  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    CSV_HEADERS.map(csvEscape).join(','),
    ...rows.map((row) => row.map(csvEscape).join(','))
  ];
  // BOM để Excel đọc đúng UTF-8 tiếng Việt
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const today = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `competitor_ads_${today}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('✅ Đã xuất file CSV');
}

async function copyToClipboard() {
  const rows = rowsForExport();
  if (rows.length === 0) return showToast('Không có dữ liệu để copy');

  // Định dạng TSV (tab-separated) để dán trực tiếp vào Excel
  const lines = [
    CSV_HEADERS.join('\t'),
    ...rows.map((row) => row.map((v) => String(v ?? '').replace(/\t|\n/g, ' ')).join('\t'))
  ];

  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast('✅ Đã copy — dán trực tiếp vào Excel (Ctrl+V)');
  } catch {
    showToast('❌ Không copy được (trình duyệt chặn clipboard)');
  }
}

// ==================== Helpers ====================
function copyText(text) {
  navigator.clipboard.writeText(text).then(() => showToast(`✅ Đã copy: ${text}`));
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer;
function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.display = 'none'), 3000);
}
