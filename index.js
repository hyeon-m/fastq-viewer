// AutoPipe Plugin: fastq-viewer
// FASTQ read viewer with quality score heatmap

(function() {
  // ── Inlined plain-gzip reader ──
// Shared plain-gzip streaming line reader for AutoPipe text viewers.
//
// Unlike BGZF (vcf.gz/bed.gz), a .fastq.gz / .fasta.gz / .csv.gz is a single
// gzip stream with no block index — you cannot jump to an arbitrary offset,
// only read forward. That is fine for a viewer: fetch the file as a stream,
// pipe it through DecompressionStream, and stop once a page is filled. Only
// the leading bytes are ever downloaded, so a multi-GB fastq.gz never lands
// in memory whole.
//
// Exposes window.AutoPipeGz = { available, lineReader(fileUrl) -> { readLines(n) } }.
// Sequential paging only: going back to page 0 reopens the stream from the top.

(function () {
  if (window.AutoPipeGz) return;

  function lineReader(fileUrl) {
    var st = { reader: null, tail: '', eof: false, decoder: new TextDecoder(), done: false };

    function open() {
      return fetch(fileUrl).then(function (resp) {
        if (!resp.ok || !resp.body) throw new Error('fetch failed: ' + resp.status);
        var stream = resp.body.pipeThrough(new DecompressionStream('gzip'));
        st.reader = stream.getReader();
      });
    }

    function pump() {
      if (!st.reader) return open().then(pump);
      return st.reader.read().then(function (r) {
        if (r.done) { st.eof = true; return false; }
        st.tail += st.decoder.decode(r.value, { stream: true });
        return true;
      });
    }

    // Read up to `n` complete lines; fewer means end of stream.
    function readLines(n) {
      var out = [];
      function step() {
        var nl;
        while (out.length < n && (nl = st.tail.indexOf('\n')) >= 0) {
          out.push(st.tail.slice(0, nl));
          st.tail = st.tail.slice(nl + 1);
        }
        if (out.length >= n) return Promise.resolve(out);
        if (st.eof) {
          if (st.tail.length) { out.push(st.tail); st.tail = ''; }
          return Promise.resolve(out);
        }
        return pump().then(step);
      }
      return step();
    }

    // Release the underlying network stream when the reader is discarded.
    function cancel() {
      if (st.reader) { try { st.reader.cancel(); } catch (e) { /* already closed */ } }
    }

    return { readLines: readLines, cancel: cancel, state: st };
  }

  window.AutoPipeGz = {
    available: typeof DecompressionStream !== 'undefined',
    lineReader: lineReader
  };
})();


  var PAGE_SIZE = 50;
  var MAX_READS = 5000;
  var allReads = [];
  var filteredReads = [];
  var currentPage = 0;
  var filterText = '';
  var expandedIdx = {};
  var rootEl = null;

  function parse(text) {
    var lines = text.split('\n');
    var reads = [];
    var i = 0;
    while (i < lines.length && reads.length < MAX_READS) {
      var l1 = (lines[i] || '').trim();
      if (!l1 || l1[0] !== '@') { i++; continue; }
      var seq = (lines[i + 1] || '').trim();
      var qual = (lines[i + 3] || '').trim();
      if (seq) {
        reads.push({ header: l1.substring(1), seq: seq.toUpperCase(), qual: qual });
      }
      i += 4;
    }
    return reads;
  }

  function meanQual(qual) {
    if (!qual) return 0;
    var sum = 0;
    for (var i = 0; i < qual.length; i++) {
      sum += qual.charCodeAt(i) - 33;
    }
    return qual.length > 0 ? sum / qual.length : 0;
  }

  function qualColor(q) {
    if (q >= 30) return '#2e7d32';
    if (q >= 20) return '#e65100';
    return '#c62828';
  }

  function qualBadgeClass(q) {
    if (q >= 30) return 'q-good';
    if (q >= 20) return 'q-ok';
    return 'q-bad';
  }

  function computeStats(reads) {
    var totalBases = 0, q20 = 0, q30 = 0, totalQ = 0;
    var minLen = Infinity, maxLen = 0;
    for (var i = 0; i < reads.length; i++) {
      var len = reads[i].seq.length;
      totalBases += len;
      if (len < minLen) minLen = len;
      if (len > maxLen) maxLen = len;
      for (var j = 0; j < reads[i].qual.length; j++) {
        var q = reads[i].qual.charCodeAt(j) - 33;
        totalQ += q;
        if (q >= 20) q20++;
        if (q >= 30) q30++;
      }
    }
    if (reads.length === 0) minLen = 0;
    return {
      totalBases: totalBases,
      avgLen: reads.length > 0 ? Math.round(totalBases / reads.length) : 0,
      minLen: minLen, maxLen: maxLen,
      avgQ: totalBases > 0 ? (totalQ / totalBases).toFixed(1) : 0,
      q20pct: totalBases > 0 ? (q20 / totalBases * 100).toFixed(1) : 0,
      q30pct: totalBases > 0 ? (q30 / totalBases * 100).toFixed(1) : 0
    };
  }

  function formatNum(n) { return n.toLocaleString(); }

  function applyFilter() {
    var ft = filterText.toLowerCase();
    filteredReads = [];
    for (var i = 0; i < allReads.length; i++) {
      if (!ft || allReads[i].header.toLowerCase().indexOf(ft) >= 0) {
        filteredReads.push({ idx: i, data: allReads[i] });
      }
    }
    currentPage = 0;
  }

  function renderBases(seq, maxLen) {
    var s = seq.substring(0, maxLen || 300);
    var html = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      html += '<span class="base-' + ch + '">' + ch + '</span>';
    }
    if (seq.length > (maxLen || 300)) html += '<span style="color:#999">...</span>';
    return html;
  }

  function renderQualBar(qual, maxLen) {
    var q = qual.substring(0, maxLen || 300);
    var html = '';
    for (var i = 0; i < q.length; i++) {
      var score = q.charCodeAt(i) - 33;
      html += '<span class="qual-cell" style="background:' + qualColor(score) + '">' + '</span>';
    }
    return html;
  }

  function render() {
    if (!rootEl) return;
    var stats = computeStats(allReads);
    var totalPages = Math.max(1, Math.ceil(_totalReads / PAGE_SIZE));
    var startIdx = currentPage * PAGE_SIZE;
    var pageReads = filteredReads;

    var html = '<div class="fastq-plugin">';

    // Summary
    html += '<div class="fastq-summary">';
    html += '<span class="stat"><b>' + formatNum(_totalReads) + '</b> reads</span>';
    html += '<span class="stat"><b>' + formatNum(stats.totalBases) + '</b> total bases</span>';
    html += '<span class="stat">Length: <b>' + formatNum(stats.minLen) + ' - ' + formatNum(stats.maxLen) + '</b> (avg ' + formatNum(stats.avgLen) + ')</span>';
    html += '<span class="stat">Mean Q: <b>' + stats.avgQ + '</b></span>';
    var q20cls = parseFloat(stats.q20pct) >= 80 ? 'good' : 'warn';
    var q30cls = parseFloat(stats.q30pct) >= 70 ? 'good' : 'warn';
    html += '<span class="stat">Q20: <b class="' + q20cls + '">' + stats.q20pct + '%</b></span>';
    html += '<span class="stat">Q30: <b class="' + q30cls + '">' + stats.q30pct + '%</b></span>';
    if (allReads.length >= MAX_READS) {
      html += '<span class="stat" style="color:#c62828">(showing first ' + formatNum(MAX_READS) + ' reads)</span>';
    }
    html += '</div>';

    // Controls
    html += '<div class="fastq-controls">';
    html += '<input type="text" id="fastqFilter" placeholder="Search read headers..." value="' + filterText.replace(/"/g, '&quot;') + '">';
    html += '</div>';

    // Read list
    html += '<div class="fastq-list">';
    for (var ri = 0; ri < pageReads.length; ri++) {
      var entry = pageReads[ri];
      var read = entry.data;
      var gIdx = entry.idx;
      var mq = meanQual(read.qual);
      var isOpen = !!expandedIdx[gIdx];

      html += '<div class="fastq-entry">';
      html += '<div class="fastq-read-header" data-idx="' + gIdx + '">';
      html += '<span class="fastq-read-name">' + (isOpen ? '\u25BC ' : '\u25B6 ') + read.header + '</span>';
      html += '<span class="fastq-read-meta">';
      html += '<span>' + read.seq.length + ' bp</span>';
      html += '<span class="q-badge ' + qualBadgeClass(mq) + '">Q' + mq.toFixed(0) + '</span>';
      html += '</span>';
      html += '</div>';

      if (isOpen) {
        html += '<div class="fastq-detail">';
        html += '<div class="fastq-bases">' + renderBases(read.seq, 500) + '</div>';
        html += '<div class="fastq-qual-row">' + renderQualBar(read.qual, 500) + '</div>';
        html += '</div>';
      }
      html += '</div>';
    }
    html += '</div>';

    // Pagination
    if (totalPages > 1) {
      html += '<div class="fastq-pagination">';
      html += '<button data-page="prev">&laquo; Prev</button>';
      var startP = Math.max(0, currentPage - 3);
      var endP = Math.min(totalPages, startP + 7);
      if (startP > 0) html += '<button data-page="0">1</button><span>...</span>';
      for (var p = startP; p < endP; p++) {
        html += '<button data-page="' + p + '"' + (p === currentPage ? ' class="current"' : '') + '>' + (p + 1) + '</button>';
      }
      if (endP < totalPages) html += '<span>...</span><button data-page="' + (totalPages - 1) + '">' + totalPages + '</button>';
      html += '<button data-page="next">Next &raquo;</button>';
      html += '<span class="page-info">Page ' + (currentPage + 1) + ' of ' + totalPages + '</span>';
      html += '</div>';
    }

    html += '</div>';
    var __sf = rootEl.querySelector('#fastqFilter');
    var __sfFocused = !!__sf && document.activeElement === __sf;
    var __sfS = __sfFocused ? __sf.selectionStart : null;
    var __sfE = __sfFocused ? __sf.selectionEnd : null;
    rootEl.innerHTML = html;

    // Events
    var fi = rootEl.querySelector('#fastqFilter');
    if (fi) fi.addEventListener('input', function() { filterText = this.value; applyFilter(); render(); });
    if (fi && __sfFocused) { fi.focus(); try { fi.setSelectionRange(__sfS, __sfE); } catch (e) {} }
    var hdrs = rootEl.querySelectorAll('.fastq-read-header');
    for (var i = 0; i < hdrs.length; i++) {
      hdrs[i].addEventListener('click', function() {
        var idx = parseInt(this.getAttribute('data-idx'), 10);
        expandedIdx[idx] = !expandedIdx[idx];
        render();
      });
    }
    var pbs = rootEl.querySelectorAll('.fastq-pagination button');
    for (var i = 0; i < pbs.length; i++) {
      pbs[i].addEventListener('click', function() {
        var pg = this.getAttribute('data-page');
        var tp = Math.ceil(_totalReads / PAGE_SIZE);
        if (pg === 'prev') { if (currentPage > 0) _loadPage(currentPage - 1); }
        else if (pg === 'next') { if (currentPage < tp - 1) _loadPage(currentPage + 1); }
        else { _loadPage(parseInt(pg, 10)); }
      });
    }
  }

  var _totalReads = 0;
  var _savedFileUrl = '';
  var _currentFilename = '';

  function _isGz(name) { return /\.gz$/i.test(name); }

  var _gzCur = null;

  // A .fastq.gz is a single gzip stream: read it forward in the browser so no
  // server tool is needed and only the leading bytes download. Sequential
  // paging only (no random seek); plain files keep using /data/.
  function _fetchPage(filename, page) {
    if (_isGz(filename) && window.AutoPipeGz && window.AutoPipeGz.available) {
      return _fetchPageGz(filename, page).catch(function() {
        return _fetchPageServer(filename, page);
      });
    }
    return _fetchPageServer(filename, page);
  }

  function _fetchPageServer(filename, page) {
    return fetch('/data/' + encodeURIComponent(filename) + '?page=' + page + '&page_size=' + PAGE_SIZE)
      .then(function(resp) { return resp.json(); });
  }

  function _gzFileUrl(filename) {
    return (typeof _savedFileUrl !== 'undefined' && _savedFileUrl)
      ? _savedFileUrl : ('/file/' + encodeURIComponent(filename));
  }

  // Pages by line; 4 line(s) per record. Sequential only: reopen from the
  // top unless paging forward from the current cursor.
  function _fetchPageGz(filename, page) {
    var LINES = PAGE_SIZE * 4;
    var reuse = _gzCur && _gzCur.name === filename && _gzCur.page === page - 1;
    if (!reuse) {
      if (_gzCur && _gzCur.rd) _gzCur.rd.cancel();
      _gzCur = { name: filename, page: -1, rd: window.AutoPipeGz.lineReader(_gzFileUrl(filename)) };
      var skip = page * LINES;
      var doSkip = function() {
        if (skip <= 0) return Promise.resolve();
        return _gzCur.rd.readLines(Math.min(skip, LINES)).then(function(ls) {
          if (!ls.length) return; skip -= ls.length; return doSkip();
        });
      };
      return doSkip().then(function() { return _gzTake(page, LINES); });
    }
    return _gzTake(page, LINES);
  }

  function _gzTake(page, LINES) {
    return _gzCur.rd.readLines(LINES).then(function(lines) {
      _gzCur.page = page;
      return { rows: lines, total: page * PAGE_SIZE + Math.ceil(lines.length/4), page: page, page_size: PAGE_SIZE };
    });
  }

  function _loadPage(page) {
    if (!rootEl) return;
    rootEl.innerHTML = '<div class="ap-loading">Loading...</div>';

    _fetchPage(_currentFilename, page).then(function(data) {
      if (data.error) {
        rootEl.innerHTML = '<p style="color:red;padding:16px;">Error: ' + data.error + '</p>';
        return;
      }
      _totalReads = data.total || _totalReads;
      currentPage = page;
      var text = '';
      if (data.rows) {
        for (var i = 0; i < data.rows.length; i++) {
          var row = data.rows[i];
          text += (Array.isArray(row) ? row.join('\t') : row) + '\n';
        }
      }
      allReads = parse(text);
      filteredReads = [];
      for (var i = 0; i < allReads.length; i++) {
        filteredReads.push({ idx: i, data: allReads[i] });
      }
      expandedIdx = {};
      render();
    }).catch(function(err) {
      rootEl.innerHTML = '<p style="color:red;padding:16px;">Error: ' + err.message + '</p>';
    });
  }

  window.AutoPipePlugin = {
    render: function(container, fileUrl, filename) {
      rootEl = container;
      _savedFileUrl = fileUrl; _gzCur = null;
      rootEl.innerHTML = '<div class="ap-loading">Loading...</div>';
      allReads = []; filteredReads = []; currentPage = 0; filterText = ''; expandedIdx = {};
      _currentFilename = filename;
      _loadPage(0);
    },
    destroy: function() { allReads = []; filteredReads = []; rootEl = null; }
  };
})();
