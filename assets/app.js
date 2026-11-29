/* AI 电商用户行为洞察助手
 * 纯前端实现：解析 CSV → 本地计算指标 → 渲染图表 → 规则引擎生成洞察
 * 数据格式：user_id, item_id, category_id, behavior_type, timestamp
 */
(function () {
  'use strict';

  var DAY_SEC = 86400;
  var TZ_SEC = 8 * 3600;          // 数据按北京时间解读

  var COLORS = {
    blue: '#185fa5',
    blueSoft: '#e6f1fb',
    teal: '#0f6e56',
    amber: '#ba7517',
    red: '#a32d2d',
    gray: '#8a8f98'
  };

  var BEHAVIOR_LABEL = ['pv', 'buy', 'cart', 'fav'];

  var state = {
    meta: null,
    metrics: null,
    rows: null,
    trendMetric: 'pv',
    tableOpen: false
  };

  var charts = {};

  /* ---------------- 工具函数 ---------------- */

  function fmtInt(n) {
    return Number(n).toLocaleString('zh-CN');
  }

  function fmtPct(x, digits) {
    if (!isFinite(x)) return '—';
    return (x * 100).toFixed(digits === undefined ? 1 : digits) + '%';
  }

  function fmtNum(n) {
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
    return fmtInt(Math.round(n));
  }

  function dayToDate(dayIdx) {
    // dayIdx 是按北京时间切出来的日序号，其 0 点对应 dayIdx*86400 秒（UTC）
    var d = new Date(dayIdx * DAY_SEC * 1000);
    var m = ('0' + (d.getUTCMonth() + 1)).slice(-2);
    var dd = ('0' + d.getUTCDate()).slice(-2);
    return m + '-' + dd;
  }

  function median(arr) {
    if (!arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  /* ---------------- 解析 CSV ---------------- */

  function parseCSV(text) {
    var lines = text.split('\n');
    var start = 0;
    if (lines.length && lines[0] && /[A-Za-z_]/.test(lines[0].charAt(0))) start = 1;

    var cap = lines.length - start;
    var uid = new Int32Array(cap);
    var iid = new Int32Array(cap);
    var cid = new Int32Array(cap);
    var beh = new Uint8Array(cap);
    var ts = new Int32Array(cap);
    var k = 0;

    for (var i = start; i < lines.length; i++) {
      var line = lines[i];
      if (!line || line.length < 9) continue;
      var p = line.split(',');
      if (p.length < 5) continue;
      var b = p[3];
      var code;
      if (b === 'pv') code = 0;
      else if (b === 'buy') code = 1;
      else if (b === 'cart') code = 2;
      else if (b === 'fav') code = 3;
      else continue;

      uid[k] = +p[0];
      iid[k] = +p[1];
      cid[k] = +p[2];
      beh[k] = code;
      ts[k] = +p[4];
      k++;
    }

    return { uid: uid, iid: iid, cid: cid, beh: beh, ts: ts, len: k };
  }

  /* ---------------- 指标计算 ---------------- */

  function analyze(d) {
    var uid = d.uid, iid = d.iid, cid = d.cid, beh = d.beh, ts = d.ts, len = d.len;

    var minDay = Infinity, maxDay = -Infinity, maxUid = 0;
    var i;

    for (i = 0; i < len; i++) {
      var day = Math.floor((ts[i] + TZ_SEC) / DAY_SEC);
      if (day < minDay) minDay = day;
      if (day > maxDay) maxDay = day;
      if (uid[i] > maxUid) maxUid = uid[i];
    }

    // 按实际最大用户 ID 分配，避免越界写入被静默丢弃
    var slot = maxUid + 1;

    var nDays = maxDay - minDay + 1;
    var dayPv = new Float64Array(nDays);
    var dayUsers = [];
    var dayBuyUsers = [];
    for (i = 0; i < nDays; i++) { dayUsers.push(new Set()); dayBuyUsers.push(new Set()); }

    var hourMatrix = [];
    for (i = 0; i < nDays; i++) hourMatrix.push(new Array(24).fill(0));

    var userFlag = new Uint8Array(slot);      // 1=pv 2=cart/fav 4=buy
    var firstDay = new Int32Array(slot);      // 0 表示未见过
    var buyCount = new Uint16Array(slot);
    var lastBuyDay = new Int32Array(slot);
    var pvCountPerUser = new Uint16Array(slot);

    var behaviorCount = [0, 0, 0, 0];
    var catStat = new Map();
    var itemStat = new Map();
    var sessionSet = new Set();               // uid*16 + 日偏移，用于留存去重

    var allUsers = new Set();

    for (i = 0; i < len; i++) {
      var u = uid[i];
      var c = beh[i];
      var t = ts[i];
      var dayIdx = Math.floor((t + TZ_SEC) / DAY_SEC);
      var dOff = dayIdx - minDay;
      var local = t + TZ_SEC;
      var hour = Math.floor((local % DAY_SEC) / 3600);

      behaviorCount[c]++;
      dayPv[dOff] += 1;
      hourMatrix[dOff][hour] += 1;

      allUsers.add(u);

      if (!firstDay[u]) firstDay[u] = dayIdx;
      sessionSet.add(u * 16 + dOff);

      if (c === 0) {
        userFlag[u] |= 1;
        pvCountPerUser[u]++;
        dayUsers[dOff].add(u);
      } else if (c === 1) {
        userFlag[u] |= 4;
        buyCount[u]++;
        lastBuyDay[u] = dayIdx;
        dayBuyUsers[dOff].add(u);
        dayUsers[dOff].add(u);
      } else {
        userFlag[u] |= 2;
        dayUsers[dOff].add(u);
      }

      var cs = catStat.get(cid[i]);
      if (!cs) { cs = { pv: 0, cart: 0, fav: 0, buy: 0, items: new Set() }; catStat.set(cid[i], cs); }
      if (c === 0) cs.pv++;
      else if (c === 1) cs.buy++;
      else if (c === 2) cs.cart++;
      else cs.fav++;
      if (cs.items.size < 200) cs.items.add(iid[i]);

      var is = itemStat.get(iid[i]);
      if (!is) { is = { pv: 0, buy: 0, cat: cid[i] }; itemStat.set(iid[i], is); }
      if (c === 0) is.pv++;
      else if (c === 1) is.buy++;
    }

    /* 漏斗（用户级去重） */
    var pvUsers = 0, cartFavUsers = 0, buyUsers = 0, cartUsers = 0, favUsers = 0;
    var userList = [];
    allUsers.forEach(function (u) {
      var f = userFlag[u];
      if (f & 1) pvUsers++;
      if (f & 2) cartFavUsers++;
      if (f & 4) buyUsers++;
      userList.push(u);
    });

    /* 日汇总 */
    var daily = [];
    for (i = 0; i < nDays; i++) {
      daily.push({
        date: dayToDate(minDay + i),
        pv: dayPv[i],
        uv: dayUsers[i].size,
        buyUsers: dayBuyUsers[i].size
      });
    }

    /* 时段汇总 */
    var hourTotal = new Array(24).fill(0);
    for (i = 0; i < nDays; i++) {
      for (var h = 0; h < 24; h++) hourTotal[h] += hourMatrix[i][h];
    }
    var peakHour = 0;
    for (h = 1; h < 24; h++) if (hourTotal[h] > hourTotal[peakHour]) peakHour = h;

    /* 留存矩阵：按首次活跃日分组 */
    var cohortSize = new Array(nDays).fill(0);
    var cohortBack = [];
    for (i = 0; i < nDays; i++) cohortBack.push(new Array(nDays).fill(0));

    userList.forEach(function (u) {
      var cDay = firstDay[u] - minDay;
      cohortSize[cDay]++;
      for (var o = 0; o < nDays - cDay; o++) {
        if (sessionSet.has(u * 16 + (cDay + o))) cohortBack[cDay][o]++;
      }
    });

    var d1 = 0, d1base = 0;
    if (nDays > 1) {
      for (i = 0; i < nDays - 1; i++) {
        if (cohortSize[i] > 0) { d1 += cohortBack[i][1]; d1base += cohortSize[i]; }
      }
    }
    var d1Rate = d1base ? d1 / d1base : 0;

    /* 品类 TOP */
    var catArr = [];
    catStat.forEach(function (v, k2) {
      catArr.push({
        id: k2,
        pv: v.pv,
        buy: v.buy,
        cart: v.cart,
        fav: v.fav,
        items: v.items.size,
        buyRate: v.pv ? v.buy / v.pv : 0
      });
    });
    catArr.sort(function (a, b) { return b.pv - a.pv; });
    var topCats = catArr.slice(0, 10);
    var totalPv = 0;
    catArr.forEach(function (c) { totalPv += c.pv; });
    var cr5 = 0;
    for (i = 0; i < Math.min(5, catArr.length); i++) cr5 += catArr[i].pv;
    var cr5Share = totalPv ? cr5 / totalPv : 0;

    /* 商品 TOP */
    var itemArr = [];
    itemStat.forEach(function (v, k2) { itemArr.push({ id: k2, pv: v.pv, buy: v.buy, cat: v.cat }); });
    itemArr.sort(function (a, b) { return b.pv - a.pv; });

    /* 用户价值分层 R × F */
    var buyers = [];
    userList.forEach(function (u) {
      if (buyCount[u] > 0) {
        buyers.push({ r: maxDay - lastBuyDay[u], f: buyCount[u] });
      }
    });
    var rMed = median(buyers.map(function (b) { return b.r; }));
    var fMed = median(buyers.map(function (b) { return b.f; }));
    var seg = [
      { key: 'core', name: '高价值核心', desc: '近期成交且频次高', count: 0 },
      { key: 'new', name: '新近尝试', desc: '近期成交但频次低', count: 0 },
      { key: 'risk', name: '流失预警', desc: '久未成交但频次高', count: 0 },
      { key: 'sleep', name: '沉睡一次客', desc: '久未成交且频次低', count: 0 }
    ];
    buyers.forEach(function (b) {
      var recent = b.r <= rMed;
      var freq = b.f >= fMed;
      if (recent && freq) seg[0].count++;
      else if (recent) seg[1].count++;
      else if (freq) seg[2].count++;
      else seg[3].count++;
    });

    return {
      minDay: minDay,
      maxDay: maxDay,
      nDays: nDays,
      rows: len,
      users: allUsers.size,
      items: itemStat.size,
      categories: catStat.size,
      behaviorCount: behaviorCount,
      daily: daily,
      hourMatrix: hourMatrix,
      hourTotal: hourTotal,
      peakHour: peakHour,
      funnel: {
        pvUsers: pvUsers,
        cartFavUsers: cartFavUsers,
        buyUsers: buyUsers
      },
      retention: {
        cohortSize: cohortSize,
        cohortBack: cohortBack,
        d1Rate: d1Rate
      },
      topCats: topCats,
      cr5Share: cr5Share,
      totalPv: totalPv,
      itemsTop: itemArr.slice(0, 10),
      segments: seg,
      buyers: buyers.length,
      rMedian: rMed,
      fMedian: fMed,
      pvPerUser: pvUsers ? (behaviorCount[0] / pvUsers) : 0
    };
  }

  /* ---------------- 图表库按需加载 ---------------- */

  var echartsPromise = null;

  function ensureEcharts() {
    if (window.echarts) return Promise.resolve();
    if (echartsPromise) return echartsPromise;
    echartsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'assets/vendor/echarts.min.js';
      s.onload = resolve;
      s.onerror = function () { reject(new Error('图表库加载失败')); };
      document.head.appendChild(s);
    });
    return echartsPromise;
  }

  /* ---------------- 图表 ---------------- */

  function getChart(id) {
    if (!charts[id]) {
      var box = document.getElementById(id);
      if (box) box.textContent = '';
      charts[id] = echarts.init(box, null, { renderer: 'canvas' });
    }
    return charts[id];
  }

  function renderTrend(m) {
    var metric = state.trendMetric;
    var series, name, color, axisLabel;
    if (metric === 'pv') {
      series = m.daily.map(function (d) { return d.pv; });
      name = '浏览量'; color = COLORS.blue;
    } else if (metric === 'uv') {
      series = m.daily.map(function (d) { return d.uv; });
      name = '活跃用户'; color = COLORS.teal;
    } else {
      series = m.daily.map(function (d) { return d.buyUsers; });
      name = '成交用户'; color = COLORS.amber;
    }

    var opt = {
      grid: { left: 8, right: 16, top: 28, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        valueFormatter: function (v) { return fmtInt(v); }
      },
      xAxis: {
        type: 'category',
        data: m.daily.map(function (d) { return d.date; }),
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        scale: true,
        splitLine: { lineStyle: { color: '#f0f2f5' } },
        axisLabel: {
          color: '#767d88', fontSize: 11,
          formatter: function (v) { return v >= 10000 ? (v / 10000) + '万' : v; }
        }
      },
      series: [{
        name: name,
        type: 'line',
        data: series,
        smooth: false,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { width: 2, color: color },
        itemStyle: { color: color },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: color + '26' },
            { offset: 1, color: color + '00' }
          ])
        }
      }]
    };
    getChart('chartTrend').setOption(opt, true);
    getChart('chartTrend').hideLoading();
    $('noteTrend').textContent = '纵轴按数据范围自适应，便于观察逐日波动；绝对量级以上方指标卡为准。';
  }

  function renderFunnel(m) {
    var f = m.funnel;
    var data = [
      { name: '浏览商品', value: f.pvUsers },
      { name: '加购或收藏', value: f.cartFavUsers },
      { name: '完成成交', value: f.buyUsers }
    ];
    var opt = {
      tooltip: {
        trigger: 'item',
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: function (p) {
          var base = f.pvUsers || 1;
          return p.name + '<br/>用户数：' + fmtInt(p.value) +
            '<br/>占浏览用户：' + fmtPct(p.value / base);
        }
      },
      series: [{
        type: 'funnel',
        left: '8%', right: '8%', top: 16, bottom: 8,
        minSize: '26%',
        sort: 'descending',
        gap: 4,
        label: {
          show: true,
          position: 'inside',
          color: '#fff',
          fontSize: 12,
          formatter: function (p) {
            var base = f.pvUsers || 1;
            return p.name + '  ' + fmtInt(p.value) + '（' + fmtPct(p.value / base) + '）';
          }
        },
        itemStyle: { borderWidth: 0 },
        data: data
      }]
    };
    var inst = getChart('chartFunnel');
    inst.setOption(opt, true);
    inst.setOption({
      color: [COLORS.blue, '#4a90c9', COLORS.teal]
    });
    inst.hideLoading();
    $('noteFunnel').textContent =
      '漏斗以浏览用户为基数：浏览到加购/收藏的转化率为 ' + fmtPct(f.cartFavUsers / (f.pvUsers || 1)) +
      '，加购/收藏到成交的转化率为 ' + fmtPct(f.buyUsers / (f.cartFavUsers || 1)) +
      '。注意：该数据集为推荐算法研究样本，只包含窗口内有行为的活跃用户，' +
      '成交比例明显高于真实店铺的日常水平，指标用于横向对比而非绝对值参考。';
  }

  function renderHeat(m) {
    var days = m.daily.map(function (d) { return d.date; });
    var hours = [];
    for (var h = 0; h < 24; h++) hours.push(h + '时');

    var data = [];
    var max = 0;
    for (var i = 0; i < m.nDays; i++) {
      for (var j = 0; j < 24; j++) {
        var v = m.hourMatrix[i][j];
        if (v > max) max = v;
        data.push([j, i, v]);
      }
    }

    var opt = {
      grid: { left: 8, right: 12, top: 12, bottom: 44, containLabel: true },
      tooltip: {
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: function (p) {
          return days[p.value[1]] + ' ' + p.value[0] + '时<br/>行为量：' + fmtInt(p.value[2]);
        }
      },
      xAxis: {
        type: 'category',
        data: hours,
        splitArea: { show: true },
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 10, interval: 2 }
      },
      yAxis: {
        type: 'category',
        data: days,
        splitArea: { show: true },
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 10 }
      },
      visualMap: {
        min: 0,
        max: max || 1,
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        itemWidth: 10,
        itemHeight: 80,
        textStyle: { color: '#767d88', fontSize: 10 },
        inRange: { color: ['#f2f7fc', '#cfe3f7', '#85b7eb', '#378add', '#185fa5', '#0c447c'] }
      },
      series: [{
        type: 'heatmap',
        data: data,
        itemStyle: { borderColor: '#fff', borderWidth: 1 },
        emphasis: { itemStyle: { shadowBlur: 0, borderColor: '#0c447c' } }
      }]
    };
    getChart('chartHeat').setOption(opt, true);
    getChart('chartHeat').hideLoading();
  }

  function renderRetention(m) {
    var n = m.nDays;
    if (n < 2) {
      getChart('chartRetention').setOption({
        title: {
          text: '当前数据仅覆盖 1 天，无法计算留存',
          left: 'center', top: 'middle',
          textStyle: { color: '#767d88', fontSize: 13, fontWeight: 'normal' }
        }
      }, true);
      getChart('chartRetention').hideLoading();
      return;
    }

    var cohorts = [];
    for (var i = 0; i < n - 1; i++) cohorts.push(m.daily[i].date);
    var offsets = [];
    for (var o = 1; o < n; o++) offsets.push('第' + o + '天');

    var data = [];
    var maxRate = 0;
    for (i = 0; i < n - 1; i++) {
      for (o = 1; o < n - i; o++) {
        var base = m.retention.cohortSize[i];
        if (!base) continue;
        var rate = m.retention.cohortBack[i][o] / base;
        if (rate > maxRate) maxRate = rate;
        data.push([o - 1, i, +(rate * 100).toFixed(1)]);
      }
    }

    var opt = {
      grid: { left: 8, right: 12, top: 12, bottom: 44, containLabel: true },
      tooltip: {
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: function (p) {
          return cohorts[p.value[1]] + ' 首活<br/>' + offsets[p.value[0]] +
            '留存：' + p.value[2] + '%';
        }
      },
      xAxis: {
        type: 'category',
        data: offsets,
        splitArea: { show: true },
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 10 }
      },
      yAxis: {
        type: 'category',
        data: cohorts,
        splitArea: { show: true },
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 10 }
      },
      visualMap: {
        min: 0,
        max: Math.max(maxRate * 100, 1),
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        itemWidth: 10,
        itemHeight: 80,
        textStyle: { color: '#767d88', fontSize: 10 },
        inRange: { color: ['#f2fbf7', '#c8e9dd', '#9fe1cb', '#5dcaa5', '#1d9e75', '#0f6e56'] }
      },
      series: [{
        type: 'heatmap',
        data: data,
        label: {
          show: true,
          fontSize: 10,
          color: '#16191d',
          formatter: function (p) { return p.value[2] + '%'; }
        },
        itemStyle: { borderColor: '#fff', borderWidth: 1 }
      }]
    };
    getChart('chartRetention').setOption(opt, true);
    getChart('chartRetention').hideLoading();
  }

  function renderCategory(m) {
    var cats = m.topCats.slice().reverse();
    var opt = {
      grid: { left: 8, right: 60, top: 12, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: function (ps) {
          var c = cats[ps[0].dataIndex];
          return '类目 ' + c.id + '<br/>浏览量：' + fmtInt(c.pv) +
            '<br/>成交事件：' + fmtInt(c.buy) +
            '<br/>事件级成交率：' + fmtPct(c.buyRate, 2) +
            '<br/>覆盖商品：' + fmtInt(c.items);
        }
      },
      xAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#f0f2f5' } },
        axisLabel: {
          color: '#767d88', fontSize: 10,
          formatter: function (v) { return v >= 10000 ? (v / 10000) + '万' : v; }
        }
      },
      yAxis: {
        type: 'category',
        data: cats.map(function (c) { return String(c.id); }),
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#767d88', fontSize: 10, fontFamily: 'monospace' }
      },
      series: [{
        type: 'bar',
        data: cats.map(function (c) { return c.pv; }),
        barWidth: '62%',
        itemStyle: { color: COLORS.blue, borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          fontSize: 10,
          color: '#767d88',
          formatter: function (p) { return fmtNum(p.value); }
        }
      }]
    };
    getChart('chartCategory').setOption(opt, true);
    getChart('chartCategory').hideLoading();

    var top1 = m.topCats[0];
    $('noteCategory').textContent =
      '浏览量最高的类目是 ' + top1.id + '（' + fmtNum(top1.pv) + ' 次浏览，占全站 ' +
      fmtPct(top1.pv / (m.totalPv || 1)) + '）；前 5 类目贡献了 ' +
      fmtPct(m.cr5Share) + ' 的浏览量。';
  }

  function renderSegment(m) {
    var seg = m.segments;
    var total = m.buyers || 1;
    var opt = {
      grid: { left: 8, right: 16, top: 12, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: '#fff',
        borderColor: '#e4e7ec',
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: function (ps) {
          var s = seg[ps[0].dataIndex];
          return s.name + '（' + s.desc + '）<br/>人数：' + fmtInt(s.count) +
            '<br/>占成交用户：' + fmtPct(s.count / total);
        }
      },
      xAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#f0f2f5' } },
        axisLabel: { color: '#767d88', fontSize: 10 }
      },
      yAxis: {
        type: 'category',
        data: seg.map(function (s) { return s.name; }),
        axisLine: { lineStyle: { color: '#e4e7ec' } },
        axisTick: { show: false },
        axisLabel: { color: '#454b54', fontSize: 11 }
      },
      series: [{
        type: 'bar',
        data: seg.map(function (s) {
          return { value: s.count, itemStyle: { color: [COLORS.teal, '#5dcaa5', COLORS.amber, COLORS.gray][seg.indexOf(s)] } };
        }),
        barWidth: '52%',
        itemStyle: { borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          fontSize: 10,
          color: '#767d88',
          formatter: function (p) { return fmtInt(p.value) + '（' + fmtPct(p.value / total) + '）'; }
        }
      }]
    };
    getChart('chartSegment').setOption(opt, true);
    getChart('chartSegment').hideLoading();
  }

  /* ---------------- 洞察生成 ---------------- */

  function buildInsights(m) {
    var out = [];
    var f = m.funnel;
    var base = f.pvUsers || 1;
    var r1 = f.cartFavUsers / base;
    var r2 = f.cartFavUsers ? f.buyUsers / f.cartFavUsers : 0;
    var rAll = f.buyUsers / base;

    if (r1 < r2) {
      out.push({
        level: 'risk',
        title: '流失主要发生在「浏览到加购/收藏」这一步',
        body: '浏览用户中只有 ' + fmtPct(r1) + ' 会加购或收藏，而加购/收藏用户里有 ' +
          fmtPct(r2) + ' 最终成交。漏斗最窄的一环在前端，而不是成交环节。' +
          '整体浏览到成交的转化率为 ' + fmtPct(rAll, 2) + '。',
        action: '优先优化商品详情页：主图与价格对比、评价与问大家、规格与库存提示。' +
          '成交环节本身没有明显堵塞，先把预算放在「让用户愿意加购」上。'
      });
    } else {
      out.push({
        level: 'risk',
        title: '流失主要发生在「加购/收藏到成交」这一步',
        body: '浏览到加购/收藏的转化率为 ' + fmtPct(r1) + '，属于正常水平；' +
          '但加购/收藏用户只有 ' + fmtPct(r2) + ' 最终成交，说明用户已经产生兴趣却在下单前流失。' +
          '整体浏览到成交的转化率为 ' + fmtPct(rAll, 2) + '。',
        action: '针对加购未付款人群做召回：限时优惠券、免运费门槛提示、库存紧张提醒。' +
          '同时检查结算流程的步骤数与支付方式覆盖。'
      });
    }

    var avgHour = m.rows / 24;
    var peak = m.peakHour;
    var peakShare = m.hourTotal[peak] / (m.rows || 1);
    if (m.rows && m.hourTotal[peak] / avgHour >= 1.5) {
      out.push({
        level: 'warn',
        title: '流量高度集中在 ' + peak + ' 点前后',
        body: '全天 ' + peak + ' 点的行为量最高，占全天的 ' + fmtPct(peakShare) +
          '，是小时均值的 ' + (m.hourTotal[peak] / avgHour).toFixed(1) + ' 倍。' +
          '低活跃时段的投入产出比明显更差。',
        action: '把推送、直播和优惠券发放集中在 ' + (peak > 1 ? peak - 1 : 23) +
          ' 点到 ' + peak + ' 点之间，抢在用户活跃高峰前触达；' +
          '低峰时段用于系统维护或低价清库存。'
      });
    }

    if (m.cr5Share > 0.6) {
      out.push({
        level: 'warn',
        title: '流量结构过度集中，前 5 个类目占了 ' + fmtPct(m.cr5Share) + ' 的浏览',
        body: '头部类目 ' + m.topCats[0].id + ' 单独就占 ' +
          fmtPct(m.topCats[0].pv / (m.totalPv || 1)) + '。' +
          '这种结构在头部类目季节性波动时抗风险能力较弱，且长尾类目曝光严重不足。',
        action: '在推荐位和搜索排序中给腰部类目设置保底曝光；' +
          '同时评估头部类目的库存与供应链弹性，避免单点依赖。'
      });
    }

    var lowConv = null;
    m.topCats.forEach(function (c) {
      if (c.pv > m.totalPv * 0.03 && c.buyRate < 0.02 && (!lowConv || c.buyRate < lowConv.buyRate)) {
        lowConv = c;
      }
    });
    if (lowConv) {
      out.push({
        level: 'warn',
        title: '类目 ' + lowConv.id + ' 流量不小但成交偏弱',
        body: '该品类拿到 ' + fmtNum(lowConv.pv) + ' 次浏览（占全站 ' +
          fmtPct(lowConv.pv / (m.totalPv || 1)) + '），事件级成交率却只有 ' +
          fmtPct(lowConv.buyRate, 2) + '，低于全站平均水平。',
        action: '先判断是高客单决策周期长，还是选品与人群不匹配：' +
          '前者用内容种草和收藏召回承接，后者需要换品或调整投放定向，不要盲目加曝光。'
      });
    }

    if (m.nDays > 1) {
      var d1 = m.retention.d1Rate;
      out.push({
        level: d1 < 0.25 ? 'risk' : 'good',
        title: d1 < 0.25 ? '次日留存偏低，拉新承接不足' : '次日留存处于健康区间',
        body: '首日活跃用户在第二天的回访率为 ' + fmtPct(d1) +
          (d1 < 0.25
            ? '，说明大部分用户看完就走，新客承接链路没有形成回访理由。'
            : '，说明新客承接基本有效，可以把预算更多投向成交转化而非继续拉新。'),
        action: d1 < 0.25
          ? '设计首日可完成的轻动作：签到、领券、订阅降价提醒；' +
            '对首日浏览未加购的用户在 24 小时内做一次个性化召回。'
          : '把留存人群与成交人群做交叉，找出「来了但不买」的细分，再针对性给权益。'
      });
    }

    var core = m.segments[0];
    var risk = m.segments[2];
    if (m.buyers) {
      out.push({
        level: 'warn',
        title: '核心用户占比 ' + fmtPct(core.count / m.buyers) +
          '，另有 ' + fmtPct(risk.count / m.buyers) + ' 属于流失预警',
        body: '按近度与频次中位数切分，' + fmtInt(core.count) + ' 人属于高价值核心，' +
          fmtInt(risk.count) + ' 人曾经高频但近期未成交。后者是最容易被忽视、也最容易挽回的一群。',
        action: '对流失预警人群做定向唤回：专属优惠 + 新品优先购；' +
          '核心用户则侧重权益升级与专属客服，避免用统一折扣稀释利润。'
      });
    }

    return out;
  }

  function renderInsights(list) {
    var box = $('insightList');
    box.innerHTML = '';
    list.forEach(function (it, idx) {
      var card = el('div', 'insight level-' + it.level);
      var head = el('div', 'insight-head');
      head.appendChild(el('span', 'insight-index', '0' + (idx + 1)));
      head.appendChild(el('span', 'insight-title', it.title));
      card.appendChild(head);

      var body = el('p', 'insight-body');
      body.textContent = it.body;
      card.appendChild(body);

      if (it.action) {
        var act = el('p', 'insight-action');
        act.textContent = '建议：' + it.action;
        card.appendChild(act);
      }
      box.appendChild(card);
    });
  }

  /* ---------------- 渲染入口 ---------------- */

  function renderAll(m) {
    var rows = m.rows, users = m.users;
    var buyRate = users ? m.funnel.buyUsers / users : 0;
    var cartRate = users ? (m.funnel.cartFavUsers / users) : 0;

    $('heroTitle').textContent =
      '覆盖 ' + m.nDays + ' 天、' + fmtInt(users) + ' 名用户、' + fmtInt(rows) + ' 条行为记录';
    $('heroSub').textContent =
      '时间范围 ' + m.daily[0].date + ' 至 ' + m.daily[m.nDays - 1].date +
      '（北京时间），共 ' + fmtInt(m.items) + ' 个商品、' + fmtInt(m.categories) + ' 个类目。' +
      '以下指标全部由浏览器本地计算得出。';

    var meta = $('heroMeta');
    meta.innerHTML = '';
    [
      ['记录数', fmtNum(rows)],
      ['用户数', fmtNum(users)],
      ['商品数', fmtNum(m.items)]
    ].forEach(function (p) {
      var d = el('div');
      d.appendChild(el('dt', null, p[0]));
      d.appendChild(el('dd', null, p[1]));
      meta.appendChild(d);
    });

    var kpis = [
      { label: '行为记录', value: fmtNum(rows), hint: m.behaviorCount[0] > 0 ? '浏览占 ' + fmtPct(m.behaviorCount[0] / rows) : '' },
      { label: '活跃用户', value: fmtNum(users), hint: '人均 ' + (rows / users).toFixed(1) + ' 条行为' },
      { label: '浏览人均次数', value: m.pvPerUser.toFixed(1), hint: '单用户浏览深度' },
      { label: '加购/收藏率', value: fmtPct(cartRate), hint: '占活跃用户；' + fmtInt(m.funnel.cartFavUsers) + ' 人加购或收藏过' },
      { label: '付费用户率', value: fmtPct(buyRate), hint: '占活跃用户；' + fmtInt(m.funnel.buyUsers) + ' 人成交', accent: true },
      {
        label: '次日留存',
        value: m.nDays > 1 ? fmtPct(m.retention.d1Rate) : '—',
        hint: m.nDays > 1 ? '首日活跃用户次日回访比例' : '数据仅 1 天，无法计算'
      }
    ];

    var grid = $('kpiGrid');
    grid.innerHTML = '';
    kpis.forEach(function (k) {
      var card = el('div', 'kpi');
      card.appendChild(el('div', 'kpi-label', k.label));
      var v = el('div', 'kpi-value', k.value);
      if (k.accent) v.style.color = COLORS.teal;
      card.appendChild(v);
      if (k.hint) card.appendChild(el('div', 'kpi-hint', k.hint));
      grid.appendChild(card);
    });

    var insights = buildInsights(m);
    state.metrics = m;
    state.insights = insights;
    window.__metrics = m;      // 供导出脚本读取，便于生成预聚合结果
    window.__rows = state.rows;
    renderInsights(insights);

    var tbodyCount = Math.min(100, rows);
    $('tableCount').textContent = '共 ' + fmtInt(rows) + ' 行';
    renderTable(m);

    $('datasetName').textContent = state.meta.name + ' · ' + fmtNum(rows) + ' 行';

    // 文字结论先出，图表库随后异步加载，避免 1MB 脚本挡住首屏
    ensureEcharts()
      .then(function () { renderCharts(m); })
      .catch(function (e) { console.error(e); });
  }

  function renderCharts(m) {
    renderTrend(m);
    renderFunnel(m);
    renderHeat(m);
    renderRetention(m);
    renderCategory(m);
    renderSegment(m);
  }

  function renderTable(m) {
    var table = $('dataTable');
    table.innerHTML = '';
    var thead = document.createElement('thead');
    var tr = document.createElement('tr');
    ['user_id', 'item_id', 'category_id', 'behavior', 'timestamp'].forEach(function (h) {
      tr.appendChild(el('th', null, h));
    });
    thead.appendChild(tr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');

    function addRow(u, it, ca, b, t) {
      var row = document.createElement('tr');
      row.appendChild(el('td', null, u));
      row.appendChild(el('td', null, it));
      row.appendChild(el('td', null, ca));
      row.appendChild(el('td', null, BEHAVIOR_LABEL[b]));
      row.appendChild(el('td', null, t));
      tbody.appendChild(row);
    }

    if (state.preview && state.preview.length) {
      state.preview.forEach(function (r) { addRow(r[0], r[1], r[2], r[3], r[4]); });
    } else if (state.rows) {
      var d = state.rows;
      var n = Math.min(100, d.len);
      for (var i = 0; i < n; i++) addRow(d.uid[i], d.iid[i], d.cid[i], d.beh[i], d.ts[i]);
    }

    table.appendChild(tbody);
  }

  /* ---------------- 大模型解读 ---------------- */

  function buildPrompt(m) {
    var f = m.funnel;
    var payload = {
      时间范围: m.daily[0].date + ' 至 ' + m.daily[m.nDays - 1].date,
      记录数: m.rows,
      用户数: m.users,
      商品数: m.items,
      类目数: m.categories,
      行为分布: {
        浏览: m.behaviorCount[0],
        成交: m.behaviorCount[1],
        加购: m.behaviorCount[2],
        收藏: m.behaviorCount[3]
      },
      漏斗: {
        浏览用户: f.pvUsers,
        加购或收藏用户: f.cartFavUsers,
        成交用户: f.buyUsers
      },
      次日留存率: +(m.retention.d1Rate * 100).toFixed(1) + '%',
      峰值时段: m.peakHour + '点',
      前五类目浏览占比: +(m.cr5Share * 100).toFixed(1) + '%',
      头部类目: m.topCats.slice(0, 5).map(function (c) {
        return { 类目: c.id, 浏览: c.pv, 成交事件: c.buy };
      }),
      用户分层: m.segments.map(function (s) { return { 分层: s.name, 人数: s.count }; })
    };

    return '你是一名电商数据运营分析师。下面是从淘宝用户行为日志中计算出的指标，' +
      '请用简洁的中文给出 4 条可直接执行的运营建议。每条建议必须：' +
      '先点明依据的具体数字，再说明动作，最后说明预期改善的指标。' +
      '不要写套话，不要重复罗列数据，不要编造上面没有的数字。\n\n' +
      JSON.stringify(payload, null, 2);
  }

  function runLLM() {
    var base = $('llmBase').value.trim().replace(/\/$/, '');
    var model = $('llmModel').value.trim();
    var key = $('llmKey').value.trim();
    var status = $('llmStatus');

    if (!base || !key) {
      status.textContent = '请填写接口地址和 API Key。';
      return;
    }
    localStorage.setItem('insight_llm_base', base);
    localStorage.setItem('insight_llm_model', model);
    sessionStorage.setItem('insight_llm_key', key);

    status.textContent = '正在请求模型…';
    $('llmRun').disabled = true;

    fetch(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key
      },
      body: JSON.stringify({
        model: model || 'deepseek-chat',
        messages: [
          { role: 'system', content: '你是电商数据运营分析师，回答要具体、克制、可执行。' },
          { role: 'user', content: buildPrompt(state.metrics) }
        ],
        temperature: 0.4
      })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var text = j.choices && j.choices[0] && j.choices[0].message
        ? j.choices[0].message.content : '';
      if (!text) throw new Error('返回内容为空');
      renderLLMResult(text);
      status.textContent = '已生成，结果在下方展示。';
      closeDrawer();
    }).catch(function (e) {
      status.textContent = '调用失败：' + e.message + '。可检查地址、密钥或浏览器跨域限制。';
    }).then(function () {
      $('llmRun').disabled = false;
    });
  }

  function renderLLMResult(text) {
    var box = $('insightList');
    box.innerHTML = '';
    var card = el('div', 'insight level-good');
    var head = el('div', 'insight-head');
    head.appendChild(el('span', 'insight-index', 'AI'));
    head.appendChild(el('span', 'insight-title', '大模型解读'));
    card.appendChild(head);

    text.split(/\n+/).forEach(function (para) {
      if (!para.trim()) return;
      var p = el('p', 'insight-body', para.trim());
      p.style.margin = '0 0 8px';
      card.appendChild(p);
    });
    box.appendChild(card);
    $('insightSource').textContent = '大模型';
  }

  /* ---------------- 事件绑定 ---------------- */

  function openDrawer() { $('llmDrawer').hidden = false; }
  function closeDrawer() { $('llmDrawer').hidden = true; }

  function bind() {
    $('fileInput').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = parseCSV(String(reader.result));
          if (!parsed.len) throw new Error('没有解析到有效记录');
          state.rows = parsed;
          state.meta = { name: file.name };
          renderAll(analyze(parsed));
        } catch (err) {
          alert('解析失败：' + err.message);
        }
      };
      reader.readAsText(file);
    });

    document.querySelectorAll('[data-trend]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('[data-trend]').forEach(function (b) { b.classList.remove('is-active'); });
        btn.classList.add('is-active');
        state.trendMetric = btn.getAttribute('data-trend');
        if (state.metrics && window.echarts) renderTrend(state.metrics);
      });
    });

    $('toggleTable').addEventListener('click', function () {
      state.tableOpen = !state.tableOpen;
      $('tableWrap').hidden = !state.tableOpen;
      $('toggleTable').textContent = state.tableOpen ? '收起' : '展开';
    });

    $('llmBtn').addEventListener('click', function () {
      $('llmBase').value = localStorage.getItem('insight_llm_base') || '';
      $('llmModel').value = localStorage.getItem('insight_llm_model') || 'deepseek-chat';
      $('llmKey').value = sessionStorage.getItem('insight_llm_key') || '';
      openDrawer();
    });

    $('llmRun').addEventListener('click', runLLM);
    document.querySelectorAll('[data-close]').forEach(function (n) {
      n.addEventListener('click', closeDrawer);
    });

    $('copyInsight').addEventListener('click', function () {
      var lines = (state.insights || []).map(function (it, i) {
        return (i + 1) + '. ' + it.title + '\n' + it.body + '\n建议：' + (it.action || '');
      });
      var text = lines.join('\n\n');
      navigator.clipboard.writeText(text).then(function () {
        $('copyInsight').textContent = '已复制';
        setTimeout(function () { $('copyInsight').textContent = '复制全文'; }, 1600);
      });
    });

    window.addEventListener('resize', function () {
      Object.keys(charts).forEach(function (k) { charts[k].resize(); });
    });
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    bind();
    ['chartTrend', 'chartFunnel', 'chartHeat', 'chartRetention', 'chartCategory', 'chartSegment']
      .forEach(function (id) {
        var box = document.getElementById(id);
        if (box) box.textContent = '图表加载中…';
      });

    loadSummary()
      .catch(function (e) {
        console.warn('预聚合数据不可用，回退到原始 CSV：', e.message);
        return loadCSV();
      })
      .catch(function (e) {
        $('heroTitle').textContent = '示例数据加载失败';
        $('heroSub').textContent =
          '如果是在本地直接双击打开的页面，浏览器会拦截本地文件读取。' +
          '请在本目录执行 python -m http.server 8000 后访问 http://localhost:8000 。';
        console.error(e);
      });
  }

  // 优先读取预聚合结果：几十 KB，首屏秒开；缺失时回退到原始 CSV 现场计算
  function loadSummary() {
    return fetch('data/summary.json')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (s) {
        state.meta = { name: '淘宝用户行为示例' };
        state.preview = s.preview || [];
        renderAll(s.metrics);
      });
  }

  function loadCSV() {
    return fetch('data/UserBehavior_sample.csv')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        var parsed = parseCSV(text);
        state.rows = parsed;
        state.meta = { name: '淘宝用户行为示例' };
        renderAll(analyze(parsed));
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
