/**
 * 首屏之后再加载的挂件（2026-09-28）
 * 以前：看板娘 + APlayer + Meting 在 <head>/<body> 里同步加载，Meting 还 preload=auto，
 *       一进页面就去拉 250 首歌的列表，拖慢首屏。
 * 现在：等 window.load 之后、浏览器空闲时再加载；播放器默认不预加载音频。
 * pjax 切页时本脚本不会重复执行（没有 data-pjax），播放器挂在 <body> 下，切页不中断。
 */
(function () {
  if (window.__deferredWidgetsLoaded) return;
  window.__deferredWidgetsLoaded = true;

  var MUSIC = {
    // 2026-09-29 实测：QQ 歌单 7988378536 共 164 首，71 首需 VIP（pay_play），接口对约 80 首返回空地址 → 频繁跳歌
    //             网易云歌单 7503299453 共 33 首，27 首免费（fee 0/8），接口 31/33 可解析 → 改用网易云
    // 2026-09-29 按用户选择继续用 QQ（想换网易云：server 'netease' + id '7503299453'）
    server: 'tencent',        // tencent = QQ 音乐；netease = 网易云
    type: 'playlist',
    id: '7988378536',         // QQ myblog 歌单
    api: 'https://api.injahow.cn/meting/?server=:server&type=:type&id=:id&r=:r'
  };
  var CDN = {
    aplayerCss: 'https://cdn.jsdelivr.net/npm/aplayer@1.10.1/dist/APlayer.min.css',
    aplayerJs: 'https://cdn.jsdelivr.net/npm/aplayer@1.10.1/dist/APlayer.min.js',
    metingJs: 'https://cdn.jsdelivr.net/npm/meting@2.0.1/dist/Meting.min.js'
  };

  function load(url, type) {
    return new Promise(function (resolve, reject) {
      var el;
      if (type === 'css') { el = document.createElement('link'); el.rel = 'stylesheet'; el.href = url; }
      else { el = document.createElement('script'); el.src = url; el.async = true; }
      el.onload = resolve; el.onerror = reject;
      document.head.appendChild(el);
    });
  }
  function idle(fn, timeout) {
    if ('requestIdleCallback' in window) requestIdleCallback(fn, { timeout: timeout || 3000 });
    else setTimeout(fn, 1200);
  }

  function initMusic() {
    window.meting_api = MUSIC.api;
    var m = document.createElement('meting-js');
    m.className = 'no-destroy';
    m.setAttribute('server', MUSIC.server);
    m.setAttribute('type', MUSIC.type);
    m.setAttribute('id', MUSIC.id);
    m.setAttribute('fixed', 'true');
    m.setAttribute('mini', 'true');
    m.setAttribute('autoplay', 'false');     // 浏览器本来就会拦截自动播放
    m.setAttribute('order', 'random');
    m.setAttribute('preload', 'none');       // 不预加载音频
    m.setAttribute('mutex', 'true');
    m.setAttribute('theme', '#408fda');
    m.setAttribute('list-folded', 'true');
    m.setAttribute('list-max-height', '340px');
    document.body.appendChild(m);

    load(CDN.aplayerCss, 'css');
    load(CDN.aplayerJs, 'js')
      .then(function () { return load(CDN.metingJs, 'js'); })
      .then(function () {
        var tries = 0;
        var timer = setInterval(function () {
          var ap = m.aplayer;
          if (!ap && ++tries < 40) return;
          clearInterval(timer);
          if (ap) guardPlayer(ap, m);
        }, 250);
      })
      .catch(function (e) { console.warn('[music] load failed', e); });
  }

  /**
   * 自动过滤放不了的歌（2026-11-15）
   * 歌单里哪些歌要 VIP 是会变的，接口也不告诉我们，所以只能"试了才知道"：
   *  1. 某首歌加载失败 → 不弹 "An audio error has occurred"，直接从列表里拿掉并切到下一首；
   *  2. 访客第一次点播放器之后，在后台慢慢把其余的歌挨个试一遍（只读文件头，不下载整首），放不了的拿掉；
   *  3. 结果记在浏览器里 12 小时，下次打开页面直接按记录过滤，12 小时后重新试（歌可能又能放了）。
   * 保险：连续失败 6 首且没有一首成功 = 多半是接口挂了或断网，这时停下来，不记录、不再试。
   */
  var MUSIC_CACHE_KEY = 'music-playable-v1';
  var MUSIC_CACHE_TTL = 12 * 3600 * 1000;

  function songKey(audio) {
    var u = (audio && audio.url) || '';
    var hit = /[?&]id=([^&]+)/.exec(u);
    return hit ? hit[1] : u;
  }
  function readCache() {
    try {
      var c = JSON.parse(localStorage.getItem(MUSIC_CACHE_KEY) || 'null');
      if (c && c.list === MUSIC.server + ':' + MUSIC.id && Date.now() - c.t < MUSIC_CACHE_TTL) return c;
    } catch (e) {}
    return { list: MUSIC.server + ':' + MUSIC.id, t: Date.now(), bad: {}, ok: {} };
  }
  function writeCache(c) {
    try { localStorage.setItem(MUSIC_CACHE_KEY, JSON.stringify(c)); } catch (e) {}
  }
  function shuffled(n) {
    var a = [], i, j, t;
    for (i = 0; i < n; i++) a.push(i);
    for (i = n - 1; i > 0; i--) { j = Math.floor(Math.random() * (i + 1)); t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }

  function guardPlayer(ap, host) {
    var cache = readCache();
    var pending = [];          // 本次会话里判定为"放不了"、但还没确认接口正常的歌
    var sawSuccess = false;    // 本次会话里至少有一首歌能放 → 说明接口是好的，失败记录才可信
    var failStreak = 0;
    var stopped = false;

    // 1) 不显示 APlayer 自带的报错提示
    var notice = ap.notice;
    ap.notice = function (text) {
      if (/audio error/i.test(String(text))) return;
      return notice.apply(ap, arguments);
    };

    function indexOfKey(key) {
      for (var i = 0; i < ap.list.audios.length; i++) if (songKey(ap.list.audios[i]) === key) return i;
      return -1;
    }
    function removeAt(i) {
      if (i < 0 || ap.list.audios.length <= 1) return false;
      ap.list.remove(i);
      ap.randomOrder = shuffled(ap.list.audios.length);   // APlayer 删歌后不会更新随机顺序，这里补上
      return true;
    }
    function commit() {
      if (!sawSuccess) return;
      while (pending.length) cache.bad[pending.pop()] = 1;
      writeCache(cache);
    }
    function markOk(key) {
      sawSuccess = true; failStreak = 0;
      cache.ok[key] = 1; delete cache.bad[key];
      commit();
    }
    function markBad(key) {
      failStreak++;
      if (pending.indexOf(key) < 0) pending.push(key);
      commit();
      if (!sawSuccess && failStreak >= 6) {       // 接口挂了/断网：停手，不记录
        stopped = true; pending = [];
        if (!ap.paused) ap.pause();
        return false;
      }
      return true;
    }

    // 2) 按上次的记录先过滤一遍（至少留一首）
    var badKeys = Object.keys(cache.bad);
    if (badKeys.length && badKeys.length < ap.list.audios.length) {
      for (var i = ap.list.audios.length - 1; i >= 0; i--) {
        if (cache.bad[songKey(ap.list.audios[i])]) removeAt(i);
      }
    }

    // 3) 播放时遇到放不了的：拿掉，接着放下一首
    ap.on('error', function () {
      if (stopped) return;
      var cur = ap.list.audios[ap.list.index];
      if (!cur) return;
      var wasPlaying = !ap.paused;
      if (!markBad(songKey(cur))) return;
      if (removeAt(ap.list.index) && wasPlaying) ap.play();
    });
    ap.on('canplay', function () {
      var cur = ap.list.audios[ap.list.index];
      if (cur) markOk(songKey(cur));
    });

    // 4) 访客第一次碰播放器后，后台挨个试剩下的歌
    var probing = false;
    function probe(url, done) {
      var a = new Audio(), finished = false, t;
      function fin(result) {
        if (finished) return;
        finished = true; clearTimeout(t);
        a.removeAttribute('src');
        try { a.load(); } catch (e) {}
        done(result);
      }
      a.preload = 'metadata'; a.muted = true;
      a.addEventListener('loadedmetadata', function () { fin(true); });
      a.addEventListener('error', function () { fin(false); });
      t = setTimeout(function () { fin(null); }, 8000);   // 超时 = 不确定，不算失败
      a.src = url;
    }
    function startProbe() {
      if (probing || stopped) return;
      var conn = navigator.connection;
      if (conn && conn.saveData) return;                    // 省流量模式下不做后台探测
      probing = true;
      var queue = ap.list.audios.map(function (x) { return { key: songKey(x), url: x.url }; })
        .filter(function (x) { return !cache.ok[x.key] && !cache.bad[x.key]; });
      var timeouts = 0;
      (function next() {
        if (stopped || !queue.length || timeouts >= 3) return;
        var item = queue.shift();
        var cur = ap.list.audios[ap.list.index];
        if (indexOfKey(item.key) < 0 || (cur && songKey(cur) === item.key)) return next();   // 已被拿掉 / 正在放的那首交给播放器自己判断
        probe(item.url, function (result) {
          if (result === true) { timeouts = 0; markOk(item.key); }
          else if (result === false) {
            timeouts = 0;
            if (markBad(item.key)) {
              var now = ap.list.audios[ap.list.index];
              if (!now || songKey(now) !== item.key) removeAt(indexOfKey(item.key));
            }
          } else { timeouts++; }
          setTimeout(next, 1200);
        });
      })();
    }
    host.addEventListener('pointerdown', startProbe, { once: true, passive: true });
    ap.on('play', startProbe);
  }

  function initLive2d() {
    if (screen.width < 768) return;               // 手机端不加载看板娘
    load('/live2d-widget/autoload.js', 'js').catch(function () {});
  }


  function start() {
    idle(function () {
      initLive2d();
      initMusic();
    });
  }
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start);
})();
