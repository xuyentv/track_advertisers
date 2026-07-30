// ==================== State ====================
// currentData: mảng phẳng tất cả ads đã tải (key = creativeId), dùng để render/xuất CSV
let currentData = [];
let currentOnlyToday = true;

const $ = (id) => document.getElementById(id);

// ==================== Khởi tạo ====================
document.addEventListener('DOMContentLoaded', () => {
  checkSystemState();
  loadAdvertiserList();

  $('btn-load').addEventListener('click', loadAds);
  $('btn-search').addEventListener('click', searchAdvertisers);
  $('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchAdvertisers();
  });
  $('btn-find-websites').addEventListener('click', findWebsites);
  $('btn-export-csv').addEventListener('click', exportCSV);
  $('btn-copy').addEventListener('click', copyToClipboard);
  $('modal-close').addEventListener('click', () => ($('modal').style.display = 'none'));
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal')) $('modal').style.display = 'none';
  });
});

// ==================== Trạng thái hệ thống ====================
async function checkSystemState() {
  const el = $('system-status');
  try {
    const res = await fetch('/api/system-state');
    const data = await res.json();
    if (data.status === 'ok') {
      el.textContent = `✅ API hoạt động | v${data.api_version} | uptime ${data.uptime}`;
      el.classList.add('ok');
    } else {
      el.textContent = '⚠️ API không ổn định';
      el.classList.add('error');
    }
  } catch {
    el.textContent = '❌ Không kết nối được API';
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
    showToast('Không đọc được file advertisers.json');
  }
}

// ==================== PHẦN 1: Tải danh sách quảng cáo (KHÔNG cào website) ====================
async function loadAds() {
  const advertiserId = $('advertiser-select').value;
  const onlyToday = $('only-today').checked;
  currentOnlyToday = onlyToday;

  $('results').innerHTML = '';
  $('toolbar').style.display = 'none';
  $('loading').style.display = 'flex';
  $('loading-text').textContent = 'Đang tải TẤT CẢ quảng cáo (có thể mất vài phút, xem tiến trình ở terminal server)...';
  $('btn-load').disabled = true;
  currentData = [];

  try {
    const qs = `only_today=${onlyToday}&max_pages=all&with_details=false`;
    let blocks;

    if (advertiserId === 'all') {
      const res = await fetch(`/api/ads/all?${qs}`);
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Lỗi không xác định');
      blocks = data.results;
    } else {
      const res = await fetch(`/api/ads?advertiser_id=${encodeURIComponent(advertiserId)}&${qs}`);
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Lỗi không xác định');
      const opt = $('advertiser-select').selectedOptions[0];
      blocks = [
        {
          advertiser: { name: opt.dataset.name || opt.textContent, advertiser_id: advertiserId },
          total_fetched: data.total_fetched,
          total_after_filter: data.total_after_filter,
          number_of_ads_estimate: data.number_of_ads_estimate,
          ads: data.ads
        }
      ];
    }

    // Xây dựng currentData phẳng
    blocks.forEach((block) => {
      if (block.error) {
        currentData.push({ _blockError: block.error, _advertiser: block.advertiser });
        return;
      }
      block.ads.forEach((ad) => {
        currentData.push({
          ...ad,
          _advertiserName: block.advertiser.name,
          _blockMeta: null
        });
      });
      // Gắn meta vào phần tử đầu của block để render tiêu đề
      currentData._blocks = currentData._blocks || [];
      currentData._blocks.push({
        advertiser: block.advertiser,
        total_fetched: block.total_fetched,
        total_after_filter: block.total_after_filter,
        number_of_ads_estimate: block.number_of_ads_estimate,
        error: block.error || null,
        creativeIds: (block.ads || []).map((a) => a.creativeId)
      });
    });

    renderResults();
  } catch (err) {
    $('results').innerHTML = `<div class="error-msg">❌ ${escapeHtml(err.message)}</div>`;
  } finally {
    $('loading').style.display = 'none';
    $('btn-load').disabled = false;
  }
}

// ==================== Render kết quả ====================
function renderResults() {
  const container = $('results');
  container.innerHTML = '';
  const blocks = currentData._blocks || [];
  let totalAds = 0;

  blocks.forEach((blockMeta, blockIndex) => {
    const div = document.createElement('div');
    div.className = 'advertiser-block';

    if (blockMeta.error) {
      div.innerHTML = `
        <h2>${escapeHtml(blockMeta.advertiser.name)}</h2>
        <div class="error-msg">❌ Lỗi: ${escapeHtml(String(blockMeta.error))}</div>`;
      container.appendChild(div);
      return;
    }

    const ads = currentData.filter((d) => blockMeta.creativeIds.includes(d.creativeId));
    totalAds += ads.length;

    const rows = ads
      .map(
        (ad) => `
      <tr data-creative="${escapeHtml(ad.creativeId)}">
        <td style="text-align:center;">
          <input type="checkbox" class="ad-check" data-creative="${escapeHtml(ad.creativeId)}"
            ${ad._selected ? 'checked' : ''} onchange="onAdCheckChange(this)" />
        </td>
        <td>${
          ad.imageUrl
            ? `<img src="${escapeHtml(ad.imageUrl)}" class="ad-thumb" loading="lazy" alt="ad" />`
            : '—'
        }</td>
        <td><span class="badge ${escapeHtml(ad.format)}">${escapeHtml(ad.format)}</span></td>
        <td><strong>${escapeHtml(ad.domain || '—')}</strong></td>
        <td class="dest-cell" id="dest-${escapeHtml(ad.creativeId)}">${renderDestinations(ad)}</td>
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
      </tr>`
      )
      .join('');

    div.innerHTML = `
      <h2>
        <span>${escapeHtml(blockMeta.advertiser.name)}</span>
        <span class="meta">
          Hiển thị: ${ads.length} ads
          ${currentOnlyToday ? '(đang chạy hôm nay)' : ''}
          | Đã tải: ${blockMeta.total_fetched}
          | Ước tính tổng: ${blockMeta.number_of_ads_estimate ?? '?'}
        </span>
      </h2>
      ${
        ads.length === 0
          ? '<div class="empty-msg">Không có quảng cáo nào phù hợp.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style="text-align:center;">
                      <input type="checkbox" class="check-all" data-block="${blockIndex}"
                        onchange="onCheckAllChange(this)" title="Chọn tất cả" />
                    </th>
                    <th>Ảnh</th><th>Định dạng</th><th>Domain</th><th>Website đích</th>
                    <th>Chạy từ</th><th>Chạy đến</th><th>Số ngày</th>
                    <th>Trạng thái</th><th>Liên kết</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>`
      }`;
    container.appendChild(div);
  });

  updateSelectedCount();
  $('result-summary').textContent = `Tổng cộng: ${totalAds} quảng cáo`;
  $('toolbar').style.display = totalAds > 0 ? 'flex' : 'none';

  if (totalAds === 0 && !container.querySelector('.error-msg')) {
    container.innerHTML += '<div class="empty-msg">Không tìm thấy quảng cáo nào.</div>';
  }
}

function renderDestinations(ad) {
  if (ad.destinationUrls && ad.destinationUrls.length > 0) {
    return ad.destinationUrls
      .map((u) => {
        const href = u.startsWith('http') ? u : `https://${u}`;
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(u)}</a>`;
      })
      .join('<br/>');
  }
  if (ad.detailError) return `<span style="color:#c0392b;">lỗi: ${escapeHtml(ad.detailError)}</span>`;
  return '<span style="color:#95a5a6;">chưa tìm</span>';
}

// ==================== Checkbox chọn ads ====================
function onAdCheckChange(checkbox) {
  const creativeId = checkbox.dataset.creative;
  const ad = currentData.find((d) => d.creativeId === creativeId);
  if (ad) ad._selected = checkbox.checked;
  updateSelectedCount();
}

function onCheckAllChange(checkbox) {
  // Chọn/bỏ chọn tất cả ads trong block chứa checkbox này
  const table = checkbox.closest('table');
  table.querySelectorAll('.ad-check').forEach((cb) => {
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
    if (cell) cell.innerHTML = '<span style="color:#2980b9;">đang tìm...</span>';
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
        ad.destinationUrls = r.destinationUrls || [];
        ad.headline = r.headline || ad.headline;
        ad.detailError = r.error || null;
        if (!r.error) okCount++;
      }
      const cell = $(`dest-${ad.creativeId}`);
      if (cell) cell.innerHTML = renderDestinations(ad);
    });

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
      <p style="margin-top:10px;font-size:0.85rem;color:#7f8c8d;">
        💡 Copy ID và thêm vào file <code>advertisers.json</code> để theo dõi.
      </p>`;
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
  'Link quảng cáo'
];

function rowsForExport() {
  return currentData
    .filter((d) => d.creativeId)
    .map((d) => [
      d._advertiserName || d.advertiserName || '',
      d.advertiserId || '',
      d.domain || '',
      (d.destinationUrls || []).join(' | '),
      d.headline || '',
      d.format || '',
      formatDate(d.firstShown),
      formatDate(d.lastShown),
      d.runningDays ?? '',
      d.isRunningToday ? 'Yes' : 'No',
      d.creativeId,
      d.adUrl || ''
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
