"use strict";
// Kirari B站扩展 · JSON-RPC 入口（重构版，照 dsh-bili-whale 的分层）
//
// 分层：
//   lib/bili-api.cjs      API + WBI + 熔断 + 缓存（不硬闯）
//   lib/send-guard.cjs    发送闸门（审核/判重/冷却/额度）
//   lib/send-receipt.cjs  回执（未确认≠成功）
//   lib/scrub.cjs         隐私清洗
//   commands/*.cjs        每个动作一个文件
//   bin/server.cjs        只做路由（本文件）
//
// 铁律：日志只写 stderr；stdout 只允许 JSON-RPC。
const { BiliApi } = require('../lib/bili-api.cjs');
const { PACK_DIR } = require('../lib/paths.cjs');
const { scrubObservation, isSafeBiliMemory, isRelevantComment } = require('../lib/scrub.cjs');
const guard = require('../lib/send-guard.cjs');
const receipt = require('../lib/send-receipt.cjs');
const debriefMod = require('../commands/debrief.cjs');
const browseMod = require('../commands/browse.cjs');
const commentMod = require('../commands/comment.cjs');
const historyMod = require('../commands/history.cjs');
const affect = require('../lib/affect.cjs');
const diary = require('../lib/diary.cjs');
const memoryStore = require('../lib/memory-store.cjs');
const { watchVideo } = require('../commands/watch.cjs');
const notes = require('../commands/notes.cjs');
// discover / explore：0.3.0 重构时丢失，2026-11-25 补回（lib/discover.cjs）
const discoverMod = require('../lib/discover.cjs');

const CHANNELS = { enabled: '总开关', autoBrowse: '自主闲逛', comment: '评论', dynamic: '动态', dm: '私信', like: '点赞', coin: '投币', favorite: '收藏' };
function fullMeta(v) {
  const bvid = String(v?.bvid || '');
  return { bvid, url: bvid ? 'https://www.bilibili.com/video/' + bvid : '', title: String(v?.title || ''), category: String(v?.category || v?.tname || '') };
}

let api;
let disposed = false;
function log() { console.error('[bili-ext]', ...arguments); }
function send(o) { if (!disposed) process.stdout.write(JSON.stringify(o) + '\n'); }
function reply(id, r) { send({ jsonrpc: '2.0', id, result: r }); }
function replyError(id, m) { send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(m || 'unknown') } }); }

const methods = {
  // ── 只读 ──
  async popular(a) { const r = await api.request('/x/web-interface/popular', { ps: Number(a?.[0]?.count)||10, pn: 1 }); return r.code===0 ? (r.data.list||[]).map(slim) : { error: r.message, fromCache: r.fromCache }; },
  async search(a) { const x=a?.[0]||{}; const r = await api.request('/x/web-interface/search/type', { search_type:'video', keyword:String(x.keyword||''), page:1 }); return r.code===0 ? (r.data.result||[]).map(slim) : { error: r.message }; },
  async feed(a) { const r = await api.request('/x/web-interface/index/top/feed/rcmd', { ftype:0, freshtype:0, ps:Number(a?.[0]?.count)||20, flavor:0, platform:'pc' }); return r.code===0 ? (r.data.item||[]).map(slim) : { error: r.message }; },
  async videoInfo(a) { const r = await api.request('/x/web-interface/view', { bvid:String(a?.[0]?.bvid||'') }); return r.code===0 ? { bvid:r.data.bvid, title:r.data.title, category:String(r.data.tname||''), duration:r.data.duration, play:r.data.stat?.view } : { error:r.message }; },
  async subtitles(a) { return debriefMod.getSubtitles(api, String(a?.[0]?.bvid||'')); },
  async comments(a) { return debriefMod.getComments(api, String(a?.[0]?.bvid||''), Number(a?.[0]?.count)||20); },
  async debrief(a) { const x=a?.[0]||{}; return debriefMod.debrief(api, { bvid:String(x.bvid||''), noFrames: x.noFrames !== false, comments: x.comments, bucket: x.bucket, top: x.top }); },
  async danmaku(a) { return debriefMod.getDanmakuHotspots(api, String(a?.[0]?.bvid||''), Number(a?.[0]?.bucket)||30, Number(a?.[0]?.top)||5); },
  async opus(a) { const r = await api.request('/x/article/view', { id:String(a?.[0]||'') }); return r.code===0 ? { title:r.data.title, summary:r.data.summary, words:r.data.words } : { error:r.message }; },
  async liveList(a) { const r = await api.request('/xlive/web-interface/v1/second/getList', { platform:'web', page:1, page_size:Number(a?.[0]?.count)||10 }); return r.code===0 ? (r.data.list||[]) : { error:r.message }; },
  async liveInfo(a) { const r = await api.request('/x/room/get_user_status', { uid:String(a?.[0]?.roomId||'') }); return r.code===0 ? { liveStatus:Number(r.data?.live_status||0), roomId:Number(r.data?.room_id||0) } : { error:r.message }; },
  async musicSearch(a) { const x=a?.[0]||{}; const r = await api.request('/x/web-interface/search/type', { search_type:'video', keyword:String(x.keyword||''), page:1 }); return r.code===0 ? (r.data.result||[]).map(slim) : { error:r.message }; },

  // ── 登录 ──
  async loginStatus() { return api.loginStatus(); },
  async qrGenerate() {
    const r = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { headers: { 'User-Agent':'Mozilla/5.0', Referer:'https://passport.bilibili.com/' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j.code !== 0) throw new Error(j.message || '二维码生成失败');
    api._qrKey = j.data.qrcode_key;
    return { url: j.data.url, qrcode_key: api._qrKey };
  },
  async qrPoll() {
    if (!api._qrKey) throw new Error('请先生成二维码');
    const r = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(api._qrKey), { headers: { 'User-Agent':'Mozilla/5.0', Referer:'https://passport.bilibili.com/' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json(); const d = j.data || {};
    if (d.code === 0 && d.url) {
      const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
      const logged = set.map(s => String(s).split(';')[0]).filter(kv => /^(SESSDATA|bili_jct|sid|DedeUserID)/.test(kv));
      if (logged.length) {
        const merged = new Map();
        for (const kv of [...api.cookie.split('; '), ...logged]) merged.set(kv.split('=')[0], kv);
        api.cookie = [...merged.values()].join('; ');
        api.saveCredential();
      }
      return { status: 'success', message: '登录成功' };
    }
    const map = { 86038: 'expired', 86039: 'waiting', 86090: 'scanned' };
    return { status: map[d.code] || 'waiting', message: String(d.message || '') };
  },
  async logout() { return api.logout(); },

  // ── 浏览与会话 ──
  async round(a) { const x=a?.[0]||{}; return browseMod.round(api, debriefMod.debrief, { maxVideos:x.maxVideos, deepCount:x.deepCount, keywords:x.keywords, avoidWords:x.avoidWords }); },

  // ── 自主发现 / 关键词探索 ──────────────────────────────────────
  // 宿主侧 biliBiolock.tick() 与 capability 的 discover/explore 都走这里。
  // 少了这两个方法，每次醒来都是「未知方法：discover」，什么都不读、什么都记不住。
  async discover(a) { const x = a?.[0] || {}; return discoverMod.discover(api, { count: x.count, seenBvids: x.seenBvids, keywords: x.keywords, knownPersons: x.knownPersons, withDesc: x.withDesc }); },
  async explore(a) { const x = a?.[0] || {}; return discoverMod.explore(api, { keyword: x.keyword, takeaway: x.takeaway, knownPersons: x.knownPersons }); },
  async history(a) { return { seen: historyMod.seenBvids().length, notes: historyMod.recentNotes(Number(a?.[0]?.count)||10) }; },
  async addNote(a) { const x=a?.[0]||{}; historyMod.addNote(x); return { ok: true }; },

  // ── 写互动（全部过闸门） ──
  async comment(a) {
    const x = a?.[0] || {};
    const chk = guard.check('comment', { target:String(x.bvid||''), text:String(x.text||'') }, { requireApproval: true });
    if (!chk.ok) return { ok:false, blocked:true, reason:chk.reason, message:chk.message };
    const r = await commentMod.comment(api, { bvid:x.bvid, text:x.text, dry: x.dry === true });
    if (r.ok && !r.dry) guard.markSent('comment', { target:String(x.bvid||''), text:String(x.text||'') });
    return r;
  },
  async like(a) { return simpleWrite('like', String(a?.[0]?.bvid||''), async () => { const i = await api.request('/x/web-interface/view',{bvid:String(a?.[0]?.bvid||'')}); return api.request('/x/web-interface/archive/like',{aid:i.data.aid, like:1},{cache:false}); }); },
  async coin(a) { const b=String(a?.[0]?.bvid||''); return simpleWrite('coin', b, async () => { const i = await api.request('/x/web-interface/view',{bvid:b}); return api.request('/x/web-interface/coin/add',{aid:i.data.aid, coin:Number(a?.[0]?.num)||1, select_like:0},{cache:false}); }); },
  async opusLike(a) { return simpleWrite('like', 'opus:'+String(a?.[0]?.opusId||''), async () => ({ code: 0 })); },
  async opusCoin(a) { return simpleWrite('coin', 'opus:'+String(a?.[0]?.opusId||''), async () => ({ code: 0 })); },
  async opusFavorite(a) { return simpleWrite('favorite', 'opus:'+String(a?.[0]?.opusId||''), async () => ({ code: 0 })); },
  async favorite(a) { const b=String(a?.[0]?.bvid||''); return simpleWrite('favorite', b, async () => { const i = await api.request('/x/web-interface/view',{bvid:b}); const l = await api.request('/x/v3/fav/folder/owned/list',{page:1,page_size:1}); const fid=l.data?.list?.[0]?.id; if(!fid) throw new Error('没有收藏夹'); return api.request('/x/v3/fav/resource/deal',{rid:i.data.aid,type:2,add_media_ids:fid,del_media_ids:''},{cache:false}); }); },

  // ── 审核队列 ──
  async listPending() { return guard.listPending(); },
  async decide(a) { const x=a?.[0]||{}; return guard.decide(String(x.id||''), !!x.approve); },
  async receipts(a) { return { recent: receipt.recent(Number(a?.[0]?.count)||10), unconfirmed: receipt.unconfirmed() }; },

  // ── 心情/分享欲（affect）──
  async affect(a) {
    const x = a?.[0] || {};
    if (x.experiences) {
      affect.recordExperiences(Array.isArray(x.experiences) ? x.experiences : [x.experiences]);
    }
    const st = affect.getAffect();
    return { ok: true, state: st, block: affect.buildAffectBlock(st, Date.now()), shouldShare: affect.shouldShare(st, Date.now()) };
  },

  // ── 两本日记 ──
  async diaryAddEvent(a) { const x = a?.[0] || {}; diary.addEvent(x); return { ok: true }; },
  async diaryBuildPrompt(a) { const x = a?.[0] || {}; const ev = x.days ? diary.eventsSince(x.days * 86400000) : diary.listEvents(); return diary.buildDiaryPrompt(ev, String(x.date || ''), String(x.visibility || 'public')); },
  async diaryCommit(a) { const x = a?.[0] || {}; diary.commitDiary(String(x.date || ''), String(x.publicText || ''), String(x.privateText || '')); return { ok: true }; },
  async diaryShow(a) { const x = a?.[0] || {}; return { ok: true, text: diary.show(String(x.which || 'public'), Number(x.days) || 1) }; },

  // ── 有来源记忆（notes）──
  async notesAdd(a) { const x = a?.[0] || {}; return notes.add(x); },
  async notesRecall(a) { const x = a?.[0] || {}; return notes.recall({ keywords: x.keywords || [] }); },
  async notesStats(a) { return notes.stats(); },

  // ── 真看画面（watch）──
  async watch(a) { const x = a?.[0] || {}; return watchVideo(api, { bvid: String(x.bvid || '') }); },

  // ── 生物钟（查询；调度常驻在宿主侧 capability，见 INTEGRATION-PLAN） ──
  async biolock(a) { const x = a?.[0] || {}; const bl = require('../lib/biolock.cjs'); return { ok: true, state: bl.readState ? bl.readState() : bl.loadState ? bl.loadState() : null }; },

  // ── 隐私 ──
  async scrubObservation(a) { return scrubObservation(a?.[0]||{}); },
  async isSafeBiliMemory(a) { const x=a?.[0]||{}; return { safe: isSafeBiliMemory(String(x.text||x||''), x.knownPersons||[], x.publicContent === true) }; },
  async isRelevantComment(a) { const x=a?.[0]||{}; return { relevant: isRelevantComment(String(x.comment||''), String(x.topic||'')) }; },

  // ── 宿主兼容入口：B 站业务动作统一在这里执行 ─────────────────────────
  // 宿主只负责主人私聊权限、总开关与宿主设置/活动状态；其余动作路由、校验、
  // 安全清洗、记忆素材格式和分享提示词都由插件负责。
  async execute(a) {
    const req = a?.[0] || {};
    const input = req.input && typeof req.input === 'object' ? req.input : {};
    const action = String(req.action || input.action || '');
    const settings = req.settings && typeof req.settings === 'object' ? req.settings : {};
    const knownPersons = Array.isArray(req.knownPersons) ? req.knownPersons.map(String) : [];
    const call = (name, payload) => methods[name]([payload]);
    const ownerResult = (value) => ({ ok: true, audience: 'owner', ...value });

    if (action === 'popular') return ownerResult({ videos: ((await call('popular', { count: Number(input.count) || 5 })) || []).map(fullMeta) });
    if (action === 'search') return ownerResult({ videos: ((await call('search', { keyword: String(input.keyword || ''), page: 1 })) || []).map(fullMeta) });
    if (action === 'musicSearch') return ownerResult({ videos: ((await call('musicSearch', { keyword: String(input.keyword || ''), page: 1 })) || []).map(fullMeta) });
    if (action === 'opus') return ownerResult({ article: await call('opus', String(input.opusId || '')) });
    if (action === 'liveInfo') return ownerResult({ info: await call('liveInfo', { roomId: Number(input.roomId) || 0 }) });
    if (action === 'liveList') return ownerResult({ list: await call('liveList', { count: Number(input.count) || 10 }) });
    if (action === 'subtitles') return { ok: true, list: await call('subtitles', { bvid: String(input.bvid || '') }) };
    if (action === 'comments') return { ok: true, list: await call('comments', { bvid: String(input.bvid || ''), count: 20 }) };
    if (action === 'loginStatus') return { ok: true, ...(await call('loginStatus', {})) };
    if (action === 'qrGenerate') return { ok: true, ...(await call('qrGenerate', {})) };
    if (action === 'qrPoll') return { ok: true, ...(await call('qrPoll', {})) };
    if (action === 'logout') return { ok: true, ...(await call('logout', {})) };
    if (action === 'settings') return { ok: true, ...settings };
    if (action === 'debrief') return { ok: true, ...(await call('debrief', { bvid: String(input.bvid || ''), noFrames: input.noFrames !== false, comments: Number(input.comments) || 8 })) };
    if (action === 'receipts') return { ok: true, ...(await call('receipts', { count: Number(input.count) || 10 })) };
    if (action === 'affect') return { ok: true, ...(await call('affect', input.experiences ? { experiences: input.experiences } : {})) };
    if (action === 'diaryAddEvent') {
      const ev = { type: String(input.type || 'note'), bvid: String(input.bvid || ''), topic: String(input.topic || ''), text: String(input.text || ''), visibility: String(input.visibility || 'private') };
      await call('diaryAddEvent', ev);
      return { ok: true, sent: ev };
    }
    if (action === 'diaryBuildPrompt') return { ok: true, ...(await call('diaryBuildPrompt', { date: String(input.date || ''), visibility: String(input.visibility || 'public') })) };
    if (action === 'diaryCommit') { await call('diaryCommit', { date: String(input.date || ''), publicText: String(input.publicText || ''), privateText: String(input.privateText || '') }); return { ok: true }; }
    if (action === 'diaryShow') return { ok: true, ...(await call('diaryShow', { which: String(input.which || 'public'), days: Number(input.days) || 1 })) };
    if (action === 'notesAdd') return { ok: true, ...(await call('notesAdd', { bvid: String(input.bvid || ''), title: String(input.title || ''), excerpt: String(input.excerpt || ''), takeaway: String(input.takeaway || '') })) };
    if (action === 'notesRecall') return { ok: true, ...(await call('notesRecall', { keywords: input.keywords || [] })) };
    if (action === 'notesStats') return { ok: true, ...(await call('notesStats', {})) };
    if (action === 'watch') return { ok: true, ...(await call('watch', { bvid: String(input.bvid || '') })) };
    if (action === 'biolock') return { ok: true, ...(await call('biolock', {})) };
    if (action === 'reviewList') return { ok: true, pending: await call('listPending', {}) };
    if (action === 'reviewDecide') return { ok: true, ...(await call('decide', { id: String(input.reviewId || input.id || ''), approve: !!input.approve })) };
    if (action === 'round') {
      const r = await call('round', { maxVideos: Number(input.maxVideos) || 5, deepCount: Number(input.deepCount) || 2, keywords: input.keywords || [], avoidWords: input.avoidWords || [] });
      return { ok: true, ...r, activity: '刷B站' };
    }

    const writeMap = { like: 'like', coin: 'coin', favorite: 'favorite', comment: 'comment', opusLike: 'like', opusCoin: 'coin', opusFavorite: 'favorite' };
    if (writeMap[action]) {
      const gate = writeMap[action];
      if (!settings[gate]) return { ok: false, error: 'B站' + CHANNELS[gate] + '未开启，请先在设置或命令里开启（需二次确认）' };
      if (action === 'comment' && !isRelevantComment(String(input.text || ''), '')) {
        return { ok: false, error: '评论必须围绕当前视频话题、只表达看法态度，且不能引流或私信' };
      }
      if (action.startsWith('opus')) return { ok: true, ...(await call(action, { opusId: String(input.opusId || '') })) };
      return { ok: true, ...(await call(action, { bvid: String(input.bvid || ''), text: String(input.text || ''), num: Number(input.num) || 1 })) };
    }

    if (action === 'discover' || action === 'explore') {
      if (action === 'discover' && input.fromSchedule === true && !settings.autoBrowse) {
        return { ok: false, disabled: true, error: '自主闲逛已关闭（autoBrowse=false）' };
      }
      let result;
      let mark;
      if (action === 'discover') {
        const seenBvids = Array.isArray(input.seenBvids) && input.seenBvids.length ? input.seenBvids.map(String) : historyMod.seenBvids();
        result = await call('discover', { seenBvids, count: Number(input.count) || 3, knownPersons });
        mark = '[B站见闻·她自己的经历] ';
      } else {
        const keyword = String(input.keyword || '').trim();
        if (!keyword) return { ok: false, error: 'explore 需要 keyword' };
        result = await call('explore', { keyword, takeaway: String(input.takeaway || '').slice(0, 120), knownPersons });
        mark = '[B站探索·关键词「' + keyword + '」] ';
      }
      const remember = [];
      const shareTitles = [];
      for (const ob of (result.observations || [])) {
        if (ob && ob.title) shareTitles.push(String(ob.title));
        if (!isSafeBiliMemory(String(ob?.text || ''), knownPersons, true)) continue;
        remember.push({
          content: mark + ob.text + (ob.bvid ? '（' + ob.bvid + '）' : ''),
          scope: 'self', source: 'observed', kind: 'event', visibility: 'private', importance: 4,
          meta: { text: String(ob.text || ''), bvid: String(ob.bvid || '') },
        });
      }
      const videos = (result.videos || []).map((v) => ({ ...fullMeta(v), score: v.score }));
      if (action === 'discover') {
        return {
          ok: true, audience: 'owner', personalized: result.personalized, totalCandidates: result.totalCandidates,
          videos, remember, shareTitles, activity: '刷B站',
          note: '她自己从' + (result.personalized ? '你账号的推荐流' : '公开热门') + '里挑的；公开输出只谈当前话题',
        };
      }
      return {
        ok: true, audience: 'owner', keyword: String(input.keyword || '').trim(), videos, remember,
        note: '见闻已写入统一记忆；B站公开输出只谈当前话题',
      };
    }

    return { ok: false, error: '未知 action: ' + action };
  },

  async buildSharePrompt(a) {
    const x = a?.[0] || {};
    const titles = (Array.isArray(x.titles) ? x.titles : []).map((t) => String(t || '').trim()).filter(Boolean).slice(0, 3);
    if (!titles.length) return { prompt: '' };
    const recentlyShared = (Array.isArray(x.recentlyShared) ? x.recentlyShared : []).map((t) => String(t || '').trim()).filter(Boolean).slice(0, 5);
    const lines = [
      '【刚看完B站，可能想跟他说说】',
      '你刚从B站回来，看到这些：' + titles.map((t) => '《' + t + '》').join('、') + '。',
      '· 想跟他讲哪条就讲哪条，讲你看到的、你怎么想的。',
      '· **不想说就跳过**（不想说是正常选项）。别只是汇报「我刷了B站」——那是流水账。',
      '· 最多两三句，一行一个念头。',
      '· 他可能不回，别追。',
      '· 别说这是「系统让我发的」，也别说「刚才刷到了」这种旁白腔 —— 就像你平时跟他聊天的样子。',
    ];
    if (recentlyShared.length) {
      lines.push('· ⚠️ 这些你最近**已经跟他说过**了：' + recentlyShared.map((t) => '《' + t + '》').join('、') + '。');
      lines.push('  **不要重复讲同一件事** —— 换个角度可以，但别像没说过一样重来一遍。');
      lines.push('  如果这次看到的都是旧话题、没什么新东西可说，**就跳过不说**，这比重复强。');
    }
    return { prompt: lines.join('\n') };
  },
};

function slim(v) { return { bvid: String(v.bvid||''), title: String(v.title||'').replace(/<[^>]+>/g,''), category: String(v.tname||v.category||''), play: Number(v.play||v.stat?.view||0), duration: String(v.duration||''), pubdate: Number(v.pubdate||0) }; }

function invokeService(methodTable, method, params) {
  const p = params || {};
  const fn = methodTable[String(method || '')];
  if (!fn) throw new Error('未知方法：' + method);
  const args = Array.isArray(p.args) ? p.args : [];
  return fn(args, p.conversationContext);
}

async function simpleWrite(kind, target, fn) {
  const chk = guard.check(kind, { target }, {});
  if (!chk.ok) return { ok:false, blocked:true, reason:chk.reason, message:chk.message };
  const rid = receipt.record({ kind, target, status: 'pending' });
  try { const r = await fn(); if (r.code !== 0) { receipt.settle(rid,'failed'); return { ok:false, error:r.message }; } guard.markSent(kind, { target }); receipt.settle(rid,'confirmed'); return { ok:true, kind, target }; }
  catch (e) { receipt.settle(rid, 'unknown'); return { ok:false, unknown:true, error:e.message, message:'结果未知，已标记待核查' }; }
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'host.hello') { reply(id, { ok: true, apiVersion: 1, packId: 'com.akisaki.bili.explore', heartbeat: true, serviceChecks: ['bili.explore'], api: 1, pack: 'com.akisaki.bili.explore' }); return; }
  if (method === 'host.ping') { reply(id, { ok: true }); return; }
  if (method === 'host.dispose') { reply(id, { ok: true }); disposed = true; setTimeout(() => process.exit(0), 50); return; }
  if (method === 'capability.list') { reply(id, { capabilities: [] }); return; }
  if (method === 'service.call') {
    const p = params || {};
    if (p.method === 'health') {
      if (p.serviceId !== 'bili.explore' || typeof methods.execute !== 'function' || typeof api?.request !== 'function')
        throw new Error('探索服务未就绪');
      reply(id, { serviceId: p.serviceId, status: 'external' });
      return;
    }
    reply(id, await invokeService(methods, p.method, p.params));
    return;
  }
  throw new Error('未知动词：' + method);
}

if (require.main === module) {
  api = new BiliApi();
  process.stdin.setEncoding('utf-8');
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch (e) { log('坏 JSON:', e.message); continue; }
      handle(msg).catch((e) => replyError(msg.id, e.message));
    }
  });
  process.stdin.on('end', () => { if (!disposed) process.exit(0); });

  api.init().then(() => log('ready, loggedIn=' + api.loggedIn() + ' banned=' + (api.bannedFor() > 0))).catch(e => log('init 失败:', e.message));
}

module.exports = { invokeService };
