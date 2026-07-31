import express from 'express';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY;
const RAPIDAPI_HOST = process.env.RAPIDAPI_HOST || 'google-ads-library-scraper-api.p.rapidapi.com';
const BASE_URL = `https://${RAPIDAPI_HOST}`;
const TRAFFIC_API_HOST = process.env.TRAFFIC_API_HOST || 'similarweb-traffic-api-for-bulk.p.rapidapi.com';
const TRAFFIC_API_URL = `https://${TRAFFIC_API_HOST}/rapidapi.php`;

// Giới hạn an toàn khi lấy "tất cả" (tránh vòng lặp vô hạn / cháy credits)
const HARD_PAGE_CAP = 200;         // tối đa 200 trang (~8000 ads) mỗi advertiser
const DETAIL_CONCURRENCY = 4;      // số request /ad chạy song song

const apiHeaders = {
  'x-rapidapi-key': RAPIDAPI_KEY,
  'x-rapidapi-host': RAPIDAPI_HOST,
  'Content-Type': 'application/json'
};

// ---------- Cache đơn giản để tiết kiệm credits ----------
const cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;          // 10 phút cho danh sách ads
const DETAIL_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 giờ cho chi tiết ad (destination URL ít thay đổi)
const TRAFFIC_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 giờ cho dữ liệu traffic

function getCache(key, ttl = CACHE_TTL_MS) {
  const item = cache.get(key);
  if (item && Date.now() - item.time < ttl) return item.data;
  cache.delete(key);
  return null;
}

function setCache(key, data) {
  cache.set(key, { time: Date.now(), data });
}

// ---------- Đọc danh sách nhà quảng cáo từ Google Sheet ----------
const GOOGLE_SHEET_URL = process.env.GOOGLE_SHEET_URL || 'https://docs.google.com/spreadsheets/d/1ws9E_g4Xxq93y_p9MuKe_wMLNRW-4LXJP9WKrwvp8Rk/edit?gid=0';
const ADVERTISERS_CACHE_TTL_MS = 5 * 60 * 1000; // cache danh sách advertisers 5 phút

// Chuyển link Google Sheet bất kỳ thành link CSV export
function toCsvExportUrl(sheetUrl) {
  // Nếu đã là link export/gviz csv thì dùng luôn
  if (/[?&]format=csv|tqx=out:csv|output=csv/.test(sheetUrl)) return sheetUrl;

  const idMatch = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) return null;
  const sheetId = idMatch[1];

  const gidMatch = sheetUrl.match(/[#&?]gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '0';

  return `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
}

// Parse CSV đơn giản (hỗ trợ giá trị trong dấu ngoặc kép)
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

async function fetchAdvertisersFromSheet() {
  const csvUrl = toCsvExportUrl(GOOGLE_SHEET_URL);
  if (!csvUrl) throw new Error('GOOGLE_SHEET_URL không hợp lệ');

  const response = await axios.get(csvUrl, { timeout: 30000, responseType: 'text' });
  const rows = parseCsv(String(response.data));
  if (rows.length < 2) return [];

  // Dòng đầu là header: xác định vị trí cột name & advertiser_id
  const header = rows[0].map(h => h.trim().toLowerCase());
  let nameIdx = header.indexOf('name');
  let idIdx = header.indexOf('advertiser_id');
  if (nameIdx === -1) nameIdx = 0;
  if (idIdx === -1) idIdx = 1;

  const advertisers = [];
  const seen = new Set();
  for (let i = 1; i < rows.length; i++) {
    const name = (rows[i][nameIdx] || '').trim();
    const advertiserId = (rows[i][idIdx] || '').trim();
    if (!advertiserId || !advertiserId.startsWith('AR')) continue; // bỏ dòng trống / không hợp lệ
    if (seen.has(advertiserId)) continue; // bỏ trùng lặp
    seen.add(advertiserId);
    advertisers.push({ name: name || advertiserId, advertiser_id: advertiserId });
  }
  return advertisers;
}

async function loadAdvertisers() {
  const cached = getCache('advertisers-sheet', ADVERTISERS_CACHE_TTL_MS);
  if (cached) return cached;

  const advertisers = await fetchAdvertisersFromSheet();
  setCache('advertisers-sheet', advertisers);
  return advertisers;
}

// ---------- Gọi API /company/ads với phân trang cursor (lấy TẤT CẢ) ----------
async function fetchAdsForAdvertiser({ advertiserId, domain, startDate, endDate, maxPages = HARD_PAGE_CAP, onProgress, onPage, shouldStop }) {
  const allAds = [];
  const pageLimit = Math.min(maxPages, HARD_PAGE_CAP);
  let cursor = null;
  let numberOfAdsEstimate = 0;

  for (let page = 0; page < pageLimit; page++) {
    if (shouldStop && shouldStop()) break;

    const params = {};
    if (advertiserId) params.advertiser_id = advertiserId;
    if (domain) params.domain = domain;
    if (startDate) params.start_date = startDate;
    if (endDate) params.end_date = endDate;
    if (cursor) params.cursor = cursor;

    const response = await axios.get(`${BASE_URL}/company/ads`, {
      params,
      headers: apiHeaders,
      timeout: 60000
    });

    const data = response.data;
    if (!data.success) break;

    numberOfAdsEstimate = data.number_of_ads_estimate || numberOfAdsEstimate;

    if (Array.isArray(data.ads)) {
      allAds.push(...data.ads);
      // Đẩy ngay ads của trang này ra ngoài (dùng cho streaming)
      if (onPage && data.ads.length > 0) onPage(data.ads);
    }

    if (onProgress) onProgress({ page: page + 1, fetched: allAds.length, estimate: numberOfAdsEstimate });

    cursor = data.cursor;
    if (!cursor || !data.ads || data.ads.length === 0) break;
  }

  return { ads: allAds, numberOfAdsEstimate };
}

// ---------- Lấy chi tiết 1 ad (destination URL) ----------
async function fetchAdDetail(adUrl) {
  const cacheKey = `ad-detail:${adUrl}`;
  const cached = getCache(cacheKey, DETAIL_CACHE_TTL_MS);
  if (cached) return cached;

  const response = await axios.get(`${BASE_URL}/ad`, {
    params: { url: adUrl },
    headers: apiHeaders,
    timeout: 60000
  });
  setCache(cacheKey, response.data);
  return response.data;
}

// Trích danh sách website đích (unique) từ chi tiết ad
function extractDestinations(detail) {
  if (!detail || !Array.isArray(detail.variations)) return [];
  const set = new Set();
  for (const v of detail.variations) {
    if (v.destinationUrl) set.add(v.destinationUrl.trim());
  }
  return [...set];
}

// Chạy các promise với giới hạn song song
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const i = index++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        results[i] = { error: err.message };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Gắn destination URLs vào danh sách ads (gọi /ad cho từng cái)
async function enrichWithDestinations(ads) {
  await mapWithConcurrency(ads, DETAIL_CONCURRENCY, async (ad) => {
    try {
      const detail = await fetchAdDetail(ad.adUrl);
      ad.destinationUrls = extractDestinations(detail);
      ad.headline = detail.variations?.[0]?.headline || null;
    } catch (err) {
      ad.destinationUrls = [];
      ad.detailError = err.response?.status ? `HTTP ${err.response.status}` : err.message;
    }
    return ad;
  });
  return ads;
}

// ---------- Kiểm tra quảng cáo đang chạy "hôm nay" ----------
function isRunningToday(ad) {
  if (!ad.lastShown) return false;
  const lastShown = new Date(ad.lastShown);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return lastShown >= startOfToday;
}

// ---------- Tính số ngày chạy ----------
function runningDays(ad) {
  if (!ad.firstShown || !ad.lastShown) return null;
  const first = new Date(ad.firstShown);
  const last = new Date(ad.lastShown);
  return Math.max(1, Math.round((last - first) / (1000 * 60 * 60 * 24)));
}

function parseMaxPages(value) {
  if (!value || value === 'all') return HARD_PAGE_CAP;
  const n = parseInt(value);
  return isNaN(n) ? 3 : Math.min(Math.max(n, 1), HARD_PAGE_CAP);
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ==================== API ROUTES ====================

// Trạng thái hệ thống (proxy /system/state)
app.get('/api/system-state', async (req, res) => {
  try {
    const cached = getCache('system-state');
    if (cached) return res.json(cached);

    const response = await axios.get(`${BASE_URL}/system/state`, { headers: apiHeaders, timeout: 30000 });
    setCache('system-state', response.data);
    res.json(response.data);
  } catch (err) {
    res.status(500).json({ error: 'Không lấy được trạng thái hệ thống', detail: err.message });
  }
});

// Danh sách nhà quảng cáo từ Google Sheet
app.get('/api/advertisers', async (req, res) => {
  try {
    if (req.query.no_cache === 'true') cache.delete('advertisers-sheet');
    res.json(await loadAdvertisers());
  } catch (err) {
    res.status(500).json({ error: 'Không lấy được danh sách nhà quảng cáo', detail: err.message });
  }
});

// Traffic website từ Similarweb RapidAPI
app.get('/api/traffic', async (req, res) => {
  const rawDomain = String(req.query.domain || '').trim();
  let domain;
  try {
    const normalized = /^https?:\/\//i.test(rawDomain) ? rawDomain : `https://${rawDomain}`;
    domain = new URL(normalized).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return res.status(400).json({ error: 'Domain không hợp lệ' });
  }
  if (!domain || !domain.includes('.')) return res.status(400).json({ error: 'Domain không hợp lệ' });

  try {
    const cacheKey = `traffic:${domain}`;
    const cached = getCache(cacheKey, TRAFFIC_CACHE_TTL_MS);
    if (cached) return res.json({ success: true, domain, from_cache: true, data: cached });

    const response = await axios.get(TRAFFIC_API_URL, {
      params: { domain },
      headers: {
        'x-rapidapi-key': RAPIDAPI_KEY,
        'x-rapidapi-host': TRAFFIC_API_HOST,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    });
    setCache(cacheKey, response.data);
    res.json({ success: true, domain, from_cache: false, data: response.data });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({
      error: 'Không lấy được traffic website',
      detail: err.response?.data?.message || err.message
    });
  }
});

// Tìm kiếm nhà quảng cáo (proxy /advertisers-search) — dùng để tìm ID mới
app.get('/api/search', async (req, res) => {
  const query = req.query.query;
  if (!query) return res.status(400).json({ error: 'Thiếu tham số query' });
  try {
    const cacheKey = `search:${query.toLowerCase()}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    const response = await axios.get(`${BASE_URL}/advertisers-search`, {
      params: { query },
      headers: apiHeaders,
      timeout: 30000
    });
    setCache(cacheKey, response.data);
    res.json(response.data);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tìm kiếm nhà quảng cáo', detail: err.message });
  }
});

// Lấy quảng cáo của 1 nhà quảng cáo
// Query:
//   advertiser_id | domain  : bắt buộc 1 trong 2
//   only_today=true/false   : mặc định true (chỉ ads đang chạy hôm nay)
//   max_pages=all|số        : mặc định all (lấy hết)
//   with_details=true/false : mặc định false — nếu true sẽ gọi /ad cho từng quảng cáo để lấy website đích (tốn 1 credit/ad)
//   start_date, end_date, no_cache
app.get('/api/ads', async (req, res) => {
  const { advertiser_id, domain, start_date, end_date } = req.query;
  const onlyToday = req.query.only_today !== 'false';
  const maxPages = parseMaxPages(req.query.max_pages || 'all');
  const withDetails = req.query.with_details === 'true';
  const noCache = req.query.no_cache === 'true';

  if (!advertiser_id && !domain) {
    return res.status(400).json({ error: 'Cần advertiser_id hoặc domain' });
  }

  try {
    const cacheKey = `ads:${advertiser_id || domain}:${start_date || ''}:${end_date || ''}:${maxPages}`;
    let result = noCache ? null : getCache(cacheKey);

    if (!result) {
      console.log(`⏳ Đang tải TẤT CẢ ads cho ${advertiser_id || domain} (tối đa ${maxPages} trang)...`);
      result = await fetchAdsForAdvertiser({
        advertiserId: advertiser_id,
        domain,
        startDate: start_date,
        endDate: end_date,
        maxPages,
        onProgress: (p) => console.log(`   trang ${p.page}: đã lấy ${p.fetched}/${p.estimate} ads`)
      });
      setCache(cacheKey, result);
    }

    let ads = result.ads;
    if (onlyToday) {
      ads = ads.filter(isRunningToday);
    }

    let enriched = ads.map(ad => ({
      ...ad,
      runningDays: runningDays(ad),
      isRunningToday: isRunningToday(ad)
    }));

    if (withDetails && enriched.length > 0) {
      console.log(`⏳ Đang cào website đích cho ${enriched.length} ads (tốn ${enriched.length} credits)...`);
      enriched = await enrichWithDestinations(enriched);
      console.log(`✅ Xong cào website đích.`);
    }

    res.json({
      success: true,
      total_fetched: result.ads.length,
      total_after_filter: enriched.length,
      number_of_ads_estimate: result.numberOfAdsEstimate,
      with_details: withDetails,
      ads: enriched
    });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({
      error: 'Lỗi lấy dữ liệu quảng cáo',
      detail: err.response?.data || err.message
    });
  }
});

// Lấy quảng cáo cho TẤT CẢ nhà quảng cáo trong file (tuần tự để tránh rate-limit)
app.get('/api/ads/all', async (req, res) => {
  const onlyToday = req.query.only_today !== 'false';
  const maxPages = parseMaxPages(req.query.max_pages || 'all');
  const withDetails = req.query.with_details === 'true';

  try {
    const advertisers = await loadAdvertisers();
    const results = [];

    for (const adv of advertisers) {
      try {
        const cacheKey = `ads:${adv.advertiser_id}:::${maxPages}`;
        let result = getCache(cacheKey);
        if (!result) {
          console.log(`⏳ [ALL] Đang tải ads cho ${adv.name} (${adv.advertiser_id})...`);
          result = await fetchAdsForAdvertiser({
            advertiserId: adv.advertiser_id,
            maxPages,
            onProgress: (p) => console.log(`   [${adv.name}] trang ${p.page}: ${p.fetched}/${p.estimate} ads`)
          });
          setCache(cacheKey, result);
        }

        let ads = result.ads;
        if (onlyToday) ads = ads.filter(isRunningToday);

        let enriched = ads.map(ad => ({
          ...ad,
          runningDays: runningDays(ad),
          isRunningToday: isRunningToday(ad)
        }));

        if (withDetails && enriched.length > 0) {
          console.log(`⏳ [${adv.name}] Cào website đích cho ${enriched.length} ads...`);
          enriched = await enrichWithDestinations(enriched);
        }

        results.push({
          advertiser: adv,
          total_fetched: result.ads.length,
          total_after_filter: enriched.length,
          number_of_ads_estimate: result.numberOfAdsEstimate,
          ads: enriched
        });
      } catch (err) {
        results.push({
          advertiser: adv,
          error: err.response?.data?.error || err.message,
          ads: []
        });
      }
    }

    res.json({ success: true, with_details: withDetails, results });
  } catch (err) {
    res.status(500).json({ error: 'Lỗi lấy dữ liệu tất cả nhà quảng cáo', detail: err.message });
  }
});

// ==================== SSE STREAM: tải ads + đẩy tiến trình realtime ====================
// GET /api/ads/stream?advertiser_id=all|AR...&only_today=true/false&max_pages=all|số&no_cache=true/false
//   hoặc ?domain=example.com (check theo domain, bỏ qua advertiser_id)
// Sự kiện gửi về client:
//   start            { advertisers: [...] }
//   advertiser_start { index, advertiser }
//   progress         { index, page, fetched, estimate }
//   ads              { index, ads: [...] }        (batch từng trang — đã filter + enrich)
//   advertiser_done  { index, total_fetched, total_after_filter, number_of_ads_estimate, from_cache, error? }
//   done             {}
//   stream_error     { message }
app.get('/api/ads/stream', async (req, res) => {
  const advertiserIdParam = req.query.advertiser_id || 'all';
  // Chuẩn hoá domain: bỏ protocol, www., path/query -> chỉ giữ hostname
  const domainParam = (req.query.domain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[\/?#].*$/, '')
    .toLowerCase();
  const onlyToday = req.query.only_today !== 'false';
  const maxPages = parseMaxPages(req.query.max_pages || 'all');
  const noCache = req.query.no_cache === 'true';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  let closed = false;
  req.on('close', () => { closed = true; });

  const send = (event, data) => {
    if (closed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Filter + enrich cho 1 batch ads
  const decorate = (ads) => ads
    .filter((ad) => !onlyToday || isRunningToday(ad))
    .map((ad) => ({
      ...ad,
      runningDays: runningDays(ad),
      isRunningToday: isRunningToday(ad)
    }));

  try {
    let advertisers;
    if (domainParam) {
      // Chế độ check theo domain: 1 "advertiser ảo" đại diện cho domain
      advertisers = [{ name: domainParam, domain: domainParam }];
    } else if (advertiserIdParam === 'all') {
      advertisers = await loadAdvertisers();
    } else {
      const all = await loadAdvertisers().catch(() => []);
      const found = all.find((a) => a.advertiser_id === advertiserIdParam);
      advertisers = [found || { name: advertiserIdParam, advertiser_id: advertiserIdParam }];
    }

    send('start', { advertisers, only_today: onlyToday });

    for (let i = 0; i < advertisers.length; i++) {
      if (closed) break;
      const adv = advertisers[i];
      send('advertiser_start', { index: i, advertiser: adv });

      try {
        const cacheKey = `ads:${adv.advertiser_id || adv.domain}:::${maxPages}`;
        const cachedResult = noCache ? null : getCache(cacheKey);

        if (cachedResult) {
          const enriched = decorate(cachedResult.ads);
          if (enriched.length > 0) send('ads', { index: i, ads: enriched });
          send('advertiser_done', {
            index: i,
            total_fetched: cachedResult.ads.length,
            total_after_filter: enriched.length,
            number_of_ads_estimate: cachedResult.numberOfAdsEstimate,
            from_cache: true
          });
          continue;
        }

        console.log(`⏳ [STREAM] Đang tải ads cho ${adv.name} (${adv.advertiser_id || adv.domain})...`);
        const result = await fetchAdsForAdvertiser({
          advertiserId: adv.advertiser_id,
          domain: adv.domain,
          maxPages,
          shouldStop: () => closed,
          onProgress: (p) => {
            console.log(`   [${adv.name}] trang ${p.page}: ${p.fetched}/${p.estimate} ads`);
            send('progress', { index: i, ...p });
          },
          onPage: (pageAds) => {
            const enriched = decorate(pageAds);
            if (enriched.length > 0) send('ads', { index: i, ads: enriched });
          }
        });

        if (!closed) setCache(cacheKey, result);

        send('advertiser_done', {
          index: i,
          total_fetched: result.ads.length,
          total_after_filter: result.ads.filter((ad) => !onlyToday || isRunningToday(ad)).length,
          number_of_ads_estimate: result.numberOfAdsEstimate,
          from_cache: false
        });
      } catch (err) {
        send('advertiser_done', {
          index: i,
          error: err.response?.data?.error || err.message
        });
      }
    }

    send('done', {});
  } catch (err) {
    send('stream_error', { message: err.message });
  } finally {
    res.end();
  }
});

// Cào website đích cho NHIỀU quảng cáo đã chọn (POST body: { urls: [adUrl, ...] })
app.post('/api/ad-details', async (req, res) => {
  const urls = req.body?.urls;
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: 'Body cần { urls: [adUrl, ...] }' });
  }

  console.log(`⏳ Đang cào website đích cho ${urls.length} ads đã chọn...`);
  const results = await mapWithConcurrency(urls, DETAIL_CONCURRENCY, async (adUrl) => {
    try {
      const detail = await fetchAdDetail(adUrl);
      return {
        url: adUrl,
        destinationUrls: extractDestinations(detail),
        headline: detail.variations?.[0]?.headline || null,
        creativeRegions: detail.creativeRegions || detail.creative_regions || detail.regions || []
      };
    } catch (err) {
      return {
        url: adUrl,
        destinationUrls: [],
        error: err.response?.status ? `HTTP ${err.response.status}` : err.message
      };
    }
  });
  console.log(`✅ Xong cào website đích (${urls.length} ads).`);

  res.json({ success: true, results });
});

// Chi tiết 1 quảng cáo (proxy /ad) — để xem destination URL (trang web đang chạy)
app.get('/api/ad-detail', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'Thiếu tham số url' });
  try {
    const data = await fetchAdDetail(url);
    res.json(data);
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: 'Lỗi lấy chi tiết quảng cáo', detail: err.response?.data || err.message });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Server đang chạy tại http://localhost:${PORT}`);
});
