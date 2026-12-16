// ========== 猫眼电影监控配置 ==========

export const CONFIG = {
  // --- 监控目标 ---
  cinemaId: '16657',                    // 万达影城(槐房万达广场IMAX店)
  cinemaName: '万达影城(槐房万达广场IMAX店)',
  movieId: '1474442',                   // 复仇者联盟5
  movieName: '复仇者联盟5',

  // --- 监控日期 (YYYY-MM-DD) ---
  targetDates: ['2026-12-26', '2026-12-27'],

  // --- 轮询间隔 (毫秒) ---
  intervalMs: 5 * 60 * 1000,            // 5分钟

  // --- 猫眼API ---
  maoyanApi: 'https://m.maoyan.com/ajax/cinemaDetail',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1',
  referer: 'https://m.maoyan.com/',

  // --- WxPusher (微信推送) ---
  // 通过环境变量注入, 不要把密钥写进仓库:
  //   WXPUSHER_APPTOKEN  形如 AT_xxxxx
  //   WXPUSHER_UIDS      形如 UID_xxxxx (多个用英文逗号分隔)
  wxpusherAppToken: process.env.WXPUSHER_APPTOKEN || '',
  wxpusherUids: (process.env.WXPUSHER_UIDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),

  // --- 心跳时间 (24小时制, 北京时间) ---
  // 命中该小时后第一条成功查询会发一条心跳, 当天该时段只发一次
  heartbeatHours: [8, 22],

  // --- 去重/冷却 ---
  // 同一日期通知后多少毫秒内不重复通知
  notifyCooldownMs: 6 * 60 * 60 * 1000,  // 6小时

  // --- 跨次运行状态目录 (GitHub Actions 中用缓存持久化) ---
  stateDir: process.env.STATE_DIR || '.state',
};
