// ========== 猫眼电影售票监控 ==========
// Node.js >= 20, 纯原生模块, 零第三方依赖
//
// 两种运行模式:
//   1) 单次执行: node index.js --once   (供 GitHub Actions 定时任务调用, 跑完即退出)
//   2) 常驻服务: node index.js          (带 HTTP 健康检查 + 内部定时轮询)

import { CONFIG } from './config.js';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ONCE = process.argv.includes('--once') || process.env.RUN_ONCE === '1';

// ---------- 运行状态 ----------
const state = {
  queryCount: 0,
  lastCheck: null,
  lastError: null,
  currentShows: [],
  hitDates: [],
};

// ---------- 持久化状态 (跨次运行去重) ----------
// 结构: { notified: { "2026-12-26": 时间戳 }, heartbeats: { "2026-12-16-8": true } }
const STATE_FILE = join(CONFIG.stateDir, 'state.json');

function loadPersisted() {
  try {
    if (!existsSync(STATE_FILE)) return { notified: {}, heartbeats: {} };
    const obj = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return { notified: obj.notified || {}, heartbeats: obj.heartbeats || {} };
  } catch {
    return { notified: {}, heartbeats: {} };
  }
}

function savePersisted(data) {
  try {
    mkdirSync(CONFIG.stateDir, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    log(`⚠️ 状态写入失败: ${e.message}`);
  }
}

const persisted = loadPersisted();

// ---------- 日志 ----------
function log(...args) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${ts}]`, ...args);
}

// ---------- 北京时间辅助 ----------
function beijingNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find(p => p.type === t)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: parseInt(get('hour'), 10),
    minute: parseInt(get('minute'), 10),
  };
}

// ---------- 猫眼排片查询 ----------
async function fetchMaoyanSchedule() {
  const url = `${CONFIG.maoyanApi}?cinemaId=${CONFIG.cinemaId}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'GET',
        headers: {
          'User-Agent': CONFIG.userAgent,
          'Referer': CONFIG.referer,
          'Connection': 'close',
        },
      });

      if (!resp.ok) {
        throw new Error(`猫眼API返回 ${resp.status} ${resp.statusText}`);
      }

      // 被风控重定向到验证页时会返回 HTML, 解析失败则重试
      const text = await resp.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`猫眼API返回非JSON(可能触发风控): ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
      }
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise(r => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

// ---------- 从返回数据中提取目标电影的排片 ----------
function extractMovieShows(apiData) {
  const movies = apiData?.showData?.movies || [];
  const target = movies.find(m => String(m.id) === String(CONFIG.movieId));

  if (!target) return { found: false, shows: [] };
  return { found: true, shows: target.shows || [] };
}

// ---------- 检查目标日期是否开售 ----------
function checkTargetDates(shows) {
  const availableDates = shows.filter(s => s.hasShow === 1).map(s => s.showDate);
  return CONFIG.targetDates.filter(d => availableDates.includes(d));
}

// ---------- WxPusher 微信推送 ----------
async function sendNotify(title, contentMarkdown) {
  if (!CONFIG.wxpusherAppToken || CONFIG.wxpusherUids.length === 0) {
    throw new Error('WxPusher 未配置 (需要 WXPUSHER_APPTOKEN 和 WXPUSHER_UIDS)');
  }

  const resp = await fetch('https://wxpusher.zjiecode.com/api/send/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connection': 'close' },
    body: JSON.stringify({
      appToken: CONFIG.wxpusherAppToken,
      uids: CONFIG.wxpusherUids,
      content: contentMarkdown,
      summary: title,
      contentType: 2, // Markdown
    }),
  });

  const text = await resp.text();
  if (!resp.ok) throw new Error(`WxPusher推送失败 ${resp.status}: ${text}`);

  const obj = JSON.parse(text);
  if (obj.code !== 1000) throw new Error(`WxPusher返回错误: ${text}`);
}

// ---------- 开售通知 (Markdown) ----------
function buildNotifyMarkdown(hitDates) {
  const dateList = hitDates.map(d => `- **${d}**`).join('\n');
  return [
    `### 🎬 ${CONFIG.movieName} 开售提醒 🎬`,
    ``,
    `**影院**: ${CONFIG.cinemaName}`,
    ``,
    `✅ **以下日期已开售**:`,
    dateList,
    ``,
    `🎫 [点击跳转猫眼购票页](https://m.maoyan.com/cinema/${CONFIG.cinemaId}?movieId=${CONFIG.movieId})`,
    ``,
    `---`,
    `*猫眼自动监控 · ${beijingNow().date}*`,
  ].join('\n');
}

// ---------- 心跳通知 (Markdown) ----------
function buildHeartbeatMarkdown(shows, hitDates) {
  const allDates = shows.map(s => s.showDate).join(', ') || '无';
  const hitStr = hitDates.length > 0 ? `**已开售**: ${hitDates.join(', ')}` : '未开售';
  return [
    `### 📊 ${CONFIG.movieName} 监控心跳`,
    ``,
    `**影院**: ${CONFIG.cinemaName}`,
    ``,
    `**当前排片**: ${allDates}`,
    ``,
    `**目标日期状态**: ${hitStr}`,
    ``,
    `监控正常, 每 ${CONFIG.intervalMs / 60000} 分钟自动查询一次。`,
  ].join('\n');
}

// ---------- 冷却判断 ----------
function shouldNotify(date) {
  const last = persisted.notified[date];
  if (!last) return true;
  return (Date.now() - last) > CONFIG.notifyCooldownMs;
}

// ---------- 单次查询 ----------
async function doCheck() {
  state.queryCount++;
  log(`--- 第 ${state.queryCount} 次查询 (${ONCE ? '单次模式' : '常驻模式'}) ---`);

  try {
    const apiData = await fetchMaoyanSchedule();
    const { found, shows } = extractMovieShows(apiData);

    state.lastCheck = new Date();

    if (!found) {
      log(`⚠️  猫眼排片中暂未找到「${CONFIG.movieName}」`);
      state.lastError = '电影未找到';
      return { shows: [], hitDates: [], found: false };
    }

    const hitDates = checkTargetDates(shows);
    state.currentShows = shows;
    state.hitDates = hitDates;
    state.lastError = null;

    log(`📅 排片: ${shows.map(s => s.showDate).join(', ')}`);
    log(`🎯 目标: ${CONFIG.targetDates.join(', ')} | 命中: ${hitDates.join(', ') || '无'}`);

    if (hitDates.length > 0) {
      const newHits = hitDates.filter(shouldNotify);
      if (newHits.length > 0) {
        log(`🎉 开售!!! ${newHits.join(', ')}`);
        try {
          await sendNotify(`🎬 ${CONFIG.movieName} 开售提醒!`, buildNotifyMarkdown(newHits));
          log(`✅ WxPusher 通知已发送`);
          newHits.forEach(d => { persisted.notified[d] = Date.now(); });
        } catch (e) {
          log(`❌ 通知失败: ${e.message}`);
        }
      } else {
        log(`📌 ${hitDates.join(', ')} 冷却中, 跳过`);
      }
    } else {
      log(`⏳ 尚未开售, 继续等待...`);
    }

    return { shows, hitDates, found: true };
  } catch (e) {
    state.lastError = e.message;
    state.lastCheck = new Date();
    log(`❌ 查询出错: ${e.message}`);
    return { shows: [], hitDates: [], found: false };
  }
}

// ---------- 心跳判断 ----------
// 只要当前小时命中配置, 且当天该时段还没发过, 就发一条。
// 用「小时窗口」而不是「整点第0分钟」, 避免定时任务稍有延迟就漏发。
async function tryHeartbeat(shows, hitDates) {
  const bj = beijingNow();
  if (!CONFIG.heartbeatHours.includes(bj.hour)) return false;

  const key = `${bj.date}-${bj.hour}`;
  if (persisted.heartbeats[key]) return false;

  try {
    await sendNotify(`📊 ${CONFIG.movieName} 监控心跳`, buildHeartbeatMarkdown(shows, hitDates));
    persisted.heartbeats[key] = true;
    log(`💓 心跳已发送 (${key})`);
    return true;
  } catch (e) {
    log(`💓 心跳失败: ${e.message}`);
    return false;
  }
}

// ---------- 清理过期的持久化记录 ----------
function prunePersisted() {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [d, ts] of Object.entries(persisted.notified)) {
    if (ts < cutoff) delete persisted.notified[d];
  }
  const today = beijingNow().date;
  for (const k of Object.keys(persisted.heartbeats)) {
    if (!k.startsWith(today)) delete persisted.heartbeats[k];
  }
}

// ---------- HTTP 健康检查服务器 (仅常驻模式) ----------
function startHttpServer() {
  const port = parseInt(process.env.PORT || '8000', 10);

  const server = createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      const body = JSON.stringify({
        status: 'ok',
        service: 'maoyan-ticket-monitor',
        movie: CONFIG.movieName,
        cinema: CONFIG.cinemaName,
        targetDates: CONFIG.targetDates,
        queryCount: state.queryCount,
        lastCheck: state.lastCheck?.toISOString() || null,
        lastError: state.lastError,
        currentShows: state.currentShows.map(s => s.showDate),
        hitDates: state.hitDates,
      }, null, 2);

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(body);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  });

  server.listen(port, '0.0.0.0', () => {
    log(`🌐 HTTP健康检查服务已启动: http://0.0.0.0:${port}/health`);
  });

  return server;
}

// ---------- 单次模式入口 ----------
async function runOnce() {
  log('========================================');
  log(`  ${CONFIG.movieName} 售票监控 - 单次执行`);
  log('========================================');
  log(`🏪 影院: ${CONFIG.cinemaName} (id=${CONFIG.cinemaId})`);
  log(`🎯 监控日期: ${CONFIG.targetDates.join(', ')}`);
  const bj = beijingNow();
  log(`🕐 北京时间: ${bj.date} ${String(bj.hour).padStart(2, '0')}:${String(bj.minute).padStart(2, '0')}`);

  const { shows, hitDates } = await doCheck();

  // 心跳: 只在查到有效排片时附带, 避免误报
  if (shows.length > 0) {
    await tryHeartbeat(shows, hitDates);
  } else {
    log('⏭️ 未获取到排片, 跳过心跳');
  }

  prunePersisted();
  savePersisted(persisted);

  log('✅ 单次执行结束');
  return 0;
}

// ---------- 常驻模式入口 ----------
async function runServer() {
  log('========================================');
  log(`  ${CONFIG.movieName} 售票监控 - 常驻模式`);
  log('========================================');
  log(`🏪 影院: ${CONFIG.cinemaName} (id=${CONFIG.cinemaId})`);
  log(`🎯 监控日期: ${CONFIG.targetDates.join(', ')}`);
  log(`⏰ 轮询间隔: ${CONFIG.intervalMs / 60000} 分钟`);

  const server = startHttpServer();

  await doCheck();
  setInterval(async () => {
    const { shows, hitDates } = await doCheck();
    if (shows.length > 0) await tryHeartbeat(shows, hitDates);
    prunePersisted();
    savePersisted(persisted);
  }, CONFIG.intervalMs);

  const shutdown = (sig) => {
    log(`\n收到 ${sig}, 正在退出...`);
    savePersisted(persisted);
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ---------- 程序入口 ----------
(ONCE ? runOnce() : runServer())
  .then(code => {
    if (!ONCE) return;
    process.exitCode = code ?? 0;
    // 兜底: 若连接池计时器让进程不退出, 最多等 2 秒强制结束
    setTimeout(() => process.exit(code ?? 0), 2000).unref();
  })
  .catch(e => {
    console.error('❌ 程序执行失败:', e);
    process.exit(1);
  });
