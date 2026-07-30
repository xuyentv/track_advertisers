import express from 'express';
import axios from 'axios';
import fs from 'fs';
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

function getCache(key, ttl = CACHE_TTL_MS) {
  const item = cache.get(key);
  if (item && Date.now() - item.time < ttl) return item.data;
  cache.delete(key);
  return null;
}

function setCache(key, data) {
  cache.set(key, { time: Date.now(), data });
}

// ---------- Đọc danh sách nhà quảng cáo từ file ----------
function loadAdvertisers() {
  const filePath = path.join(__dirname, 'advertisers.json');
  const raw = fs.readFileSync(filePath, 'utf-8');
  return JSON.parse(raw);
}

// ---------- Gọi API /company/ads với phân trang cursor (lấy TẤT CẢ) ----------
async function fetchAdsForAdvertiser({ advertiserId, domain, startDate, endDate, maxPages = HARD_PAGE_CAP, onProgress }) {
  const allAds = [];
  const pageLimit = Math.min(maxPages, HARD_PAGE_CAP);
  let cursor = null;
  let numberOfAdsEstimate = 0;

  for (let page = 0; page < pageLimit; page++) {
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

// Danh sách nhà quảng cáo từ file advertisers.json
app.get('/api/advertisers', (req, res) => {
  try {
    res.json(loadAdvertisers());
  } catch (err) {
    res.status(500).json({ error: 'Không đọc được file advertisers.json', detail: err.message });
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
    const advertisers = loadAdvertisers();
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
        headline: detail.variations?.[0]?.headline || null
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
