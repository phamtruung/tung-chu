(() => {
  const MANIFEST_URL = "src/manifest.json";

  // DOM
  const menuWrap = document.getElementById("menuWrap");
  const menuTrigger = document.getElementById("menuTrigger");
  const menuTriggerLabel = document.getElementById("menuTriggerLabel");
  const menuDropdown = document.getElementById("menuDropdown");
  const repeatControl = document.querySelector(".repeat-control");
  const repeatInput = document.getElementById("repeatInput");
  const roundStatusEl = document.getElementById("roundStatus");
  const playStopBtn = document.getElementById("playStopBtn");
  const linesListEl = document.getElementById("linesList");
  const statusMsgEl = document.getElementById("statusMsg");
  const cacheProgressEl = document.getElementById("cacheProgress");
  const cacheProgressFillEl = document.getElementById("cacheProgressFill");

  // Single persistent audio element (critical for iPhone Safari uninterrupted playback)
  const audio = document.getElementById("chantAudio");
  const preloadAudio = new Audio();
  preloadAudio.preload = "auto";

  // State (in-memory only, nothing persisted across refreshes)
  let chants = [];
  let currentChantIndex = 0;
  let currentLines = [];
  let currentLineIndex = 0;
  let repeatTarget = 1;
  let currentRound = 1;
  let isPlaying = false;
  let loadedSrc = "";
  let wakeLock = null;
  const linesCache = new Map();

  function normalizeRepeat(val) {
    const num = parseInt(val, 10);
    if (!Number.isFinite(num) || num < 1) return 1;
    if (num > 999) return 999;
    return num;
  }

  function formatTitleFromTxt(txtFileName) {
    const base = String(txtFileName || "").replace(/\.txt$/i, "");
    return base
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }

  function getChant() {
    return chants[currentChantIndex] || null;
  }

  function getTxtUrl(chant) {
    return `src/${encodeURIComponent(chant.folder)}/${encodeURIComponent(chant.txt)}`;
  }

  function getAudioSrc(chant, index) {
    if (!chant || !chant.files || !chant.files[index]) return "";
    return `src/${encodeURIComponent(chant.folder)}/sound/${encodeURIComponent(chant.files[index])}`;
  }

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  function setStatus(message) {
    if (!message) {
      statusMsgEl.hidden = true;
      statusMsgEl.textContent = "";
    } else {
      statusMsgEl.hidden = false;
      statusMsgEl.textContent = message;
    }
  }

  // Offline caching via Service Worker
  function collectAllAssetUrls(list) {
    const urls = [];
    for (const chant of list) {
      urls.push(getTxtUrl(chant));
      for (let i = 0; i < chant.files.length; i++) {
        const src = getAudioSrc(chant, i);
        if (src) urls.push(src);
      }
    }
    return urls;
  }

  function updateCacheProgress(done, total) {
    if (!cacheProgressEl || !cacheProgressFillEl) return;
    if (!total || done >= total) {
      cacheProgressEl.hidden = true;
      cacheProgressFillEl.style.width = "100%";
      return;
    }
    cacheProgressEl.hidden = false;
    const pct = Math.min(100, Math.round((done / total) * 100));
    cacheProgressFillEl.style.width = `${pct}%`;
  }

  function startOfflinePrecache(list) {
    if (!("serviceWorker" in navigator)) return;
    const urls = collectAllAssetUrls(list);
    if (!urls.length) return;

    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === "PRECACHE_PROGRESS") {
        updateCacheProgress(data.done, data.total);
      } else if (data.type === "PRECACHE_DONE") {
        updateCacheProgress(data.total, data.total);
      }
    });

    navigator.serviceWorker
      .register("./sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        const worker = reg.active || navigator.serviceWorker.controller;
        if (worker) {
          worker.postMessage({ type: "PRECACHE_ALL", urls });
        }
      })
      .catch(() => {
        // Ignore registration errors (e.g. non-HTTPS local preview)
      });
  }

  // Wake Lock API (keeps iPhone screen awake while chanting, iOS 16.4+)
  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    } catch {
      wakeLock = null;
    }
  }

  function releaseWakeLock() {
    if (!wakeLock) return;
    try {
      wakeLock.release();
    } catch {
      // Ignore
    }
    wakeLock = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isPlaying) {
      requestWakeLock();
    }
  });

  // Dropdown menu controls
  function openMenu() {
    menuWrap.classList.add("open");
    menuTrigger.setAttribute("aria-expanded", "true");
    menuDropdown.hidden = false;
  }

  function closeMenu() {
    menuWrap.classList.remove("open");
    menuTrigger.setAttribute("aria-expanded", "false");
    menuDropdown.hidden = true;
  }

  function toggleMenu() {
    if (menuDropdown.hidden) openMenu();
    else closeMenu();
  }

  function renderMenu() {
    const frag = document.createDocumentFragment();
    chants.forEach((chant, idx) => {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(idx === currentChantIndex));

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `menu-option${idx === currentChantIndex ? " active" : ""}`;
      btn.textContent = chant.title;
      btn.addEventListener("click", () => {
        closeMenu();
        selectChant(idx);
      });

      li.appendChild(btn);
      frag.appendChild(li);
    });
    menuDropdown.innerHTML = "";
    menuDropdown.appendChild(frag);

    const active = getChant();
    if (active) {
      menuTriggerLabel.textContent = active.title;
    }
  }

  function renderLines() {
    const frag = document.createDocumentFragment();
    currentLines.forEach((text, idx) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "line-item";
      btn.dataset.index = String(idx);
      btn.innerHTML = `
        <span class="line-badge" aria-hidden="true">
          <span class="badge-num">${pad2(idx + 1)}</span>
          <svg class="badge-icon" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5.5v13l10-6.5L8 5.5Z"/>
          </svg>
        </span>
        <span class="line-text"></span>
      `;
      btn.querySelector(".line-text").textContent = text;
      btn.addEventListener("click", () => handleLineClick(idx));
      li.appendChild(btn);
      frag.appendChild(li);
    });

    linesListEl.innerHTML = "";
    linesListEl.appendChild(frag);
    updateActiveUI(false);
  }

  function updateRoundUI() {
    const counting = repeatTarget > 1 && isPlaying;
    roundStatusEl.hidden = !counting;
    repeatControl.classList.toggle("is-counting", counting);
    if (counting) {
      roundStatusEl.textContent = `${currentRound}/${repeatTarget}`;
    }
  }

  function updateActiveUI(shouldScroll = false) {
    const rows = linesListEl.querySelectorAll(".line-item");
    rows.forEach((row, idx) => {
      row.classList.toggle("active", idx === currentLineIndex);
    });
    document.body.classList.toggle("is-playing", isPlaying);
    playStopBtn.setAttribute("aria-label", isPlaying ? "Dừng" : "Phát");
    updateRoundUI();

    if (shouldScroll) {
      const activeRow = linesListEl.querySelector(".line-item.active");
      if (activeRow) {
        activeRow.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
    updateMediaSession();
  }

  function preloadNextLine() {
    const chant = getChant();
    if (!chant) return;
    let nextIdx = currentLineIndex + 1;
    if (nextIdx >= currentLines.length) {
      if (currentRound < repeatTarget) nextIdx = 0;
      else return;
    }
    const nextSrc = getAudioSrc(chant, nextIdx);
    if (nextSrc && preloadAudio.src !== nextSrc) {
      preloadAudio.src = nextSrc;
    }
  }

  function setAudioSrcIfNeeded(forceReload = false) {
    const chant = getChant();
    const src = getAudioSrc(chant, currentLineIndex);
    if (!src) return false;
    if (forceReload || loadedSrc !== src) {
      audio.src = src;
      loadedSrc = src;
      preloadNextLine();
    }
    return true;
  }

  // Call synchronously inside user gesture or ended handler for iOS Safari compatibility
  function playCurrent(forceReload = false) {
    if (!currentLines.length) return;
    if (!setAudioSrcIfNeeded(forceReload)) return;

    const p = audio.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        isPlaying = true;
        requestWakeLock();
        updateActiveUI(true);
      }).catch(() => {
        isPlaying = false;
        releaseWakeLock();
        updateActiveUI(false);
      });
    } else {
      isPlaying = true;
      requestWakeLock();
      updateActiveUI(true);
    }
  }

  function stopCurrent(resetRound = false) {
    audio.pause();
    audio.currentTime = 0;
    isPlaying = false;
    if (resetRound) currentRound = 1;
    releaseWakeLock();
    updateActiveUI(false);
  }

  function togglePlayStop() {
    if (isPlaying) {
      stopCurrent(false);
    } else {
      if (currentRound > repeatTarget) currentRound = 1;
      playCurrent(false);
    }
  }

  function handleLineClick(idx) {
    if (idx === currentLineIndex && isPlaying) {
      stopCurrent(false);
      return;
    }
    currentLineIndex = idx;
    playCurrent(true);
  }

  async function loadChantText(chant) {
    const cacheKey = chant.folder;
    if (linesCache.has(cacheKey)) {
      return linesCache.get(cacheKey);
    }
    const txtUrl = getTxtUrl(chant);
    const res = await fetch(txtUrl);
    if (!res.ok) throw new Error(`Không đọc được file ${txtUrl}`);
    const raw = await res.text();
    const lines = raw
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    linesCache.set(cacheKey, lines);
    return lines;
  }

  async function selectChant(idx) {
    const chant = chants[idx];
    if (!chant) return;

    stopCurrent(true);
    currentChantIndex = idx;
    currentLineIndex = 0;
    loadedSrc = "";
    renderMenu();

    if (!linesCache.has(chant.folder)) {
      linesListEl.innerHTML = "";
      setStatus("Đang tải nội dung...");
    }

    try {
      const lines = await loadChantText(chant);
      currentLines = lines;
      currentLineIndex = 0;
      setStatus(lines.length ? "" : "File nội dung trống.");
      renderLines();
      setAudioSrcIfNeeded(true);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      currentLines = [];
      setStatus("Không tải được nội dung. Hãy mở trang qua web tĩnh (http/https) và kiểm tra file txt trong src.");
    }
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const chant = getChant();
    const text = currentLines[currentLineIndex] || "";
    if (!chant) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${pad2(currentLineIndex + 1)}. ${text}`,
        artist: repeatTarget > 1 ? `${chant.title} (${currentRound}/${repeatTarget})` : chant.title,
        album: "Tụng Chú"
      });
      navigator.mediaSession.setActionHandler("play", () => playCurrent(false));
      navigator.mediaSession.setActionHandler("pause", () => stopCurrent(false));
      navigator.mediaSession.setActionHandler("stop", () => stopCurrent(true));
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        if (currentLineIndex > 0) {
          currentLineIndex -= 1;
          if (isPlaying) playCurrent(true);
          else {
            setAudioSrcIfNeeded(true);
            updateActiveUI(true);
          }
        }
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        if (currentLineIndex + 1 < currentLines.length) {
          currentLineIndex += 1;
          if (isPlaying) playCurrent(true);
          else {
            setAudioSrcIfNeeded(true);
            updateActiveUI(true);
          }
        }
      });
    } catch {
      // Ignore on unsupported browsers
    }
  }

  // Audio events: sequential line-by-line + repeat count N rounds
  audio.addEventListener("ended", () => {
    if (currentLineIndex + 1 < currentLines.length) {
      currentLineIndex += 1;
      playCurrent(true);
    } else if (currentRound < repeatTarget) {
      currentRound += 1;
      currentLineIndex = 0;
      playCurrent(true);
    } else {
      currentLineIndex = 0;
      setAudioSrcIfNeeded(true);
      stopCurrent(true);
    }
  });

  audio.addEventListener("pause", () => {
    if (!audio.ended && isPlaying) {
      isPlaying = false;
      releaseWakeLock();
      updateActiveUI(false);
    }
  });

  audio.addEventListener("play", () => {
    if (!isPlaying) {
      isPlaying = true;
      requestWakeLock();
      updateActiveUI(false);
    }
  });

  // UI Events
  menuTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu();
  });

  document.addEventListener("click", (e) => {
    if (!menuWrap.contains(e.target)) closeMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenu();
  });

  playStopBtn.addEventListener("click", togglePlayStop);

  repeatInput.addEventListener("change", () => {
    repeatTarget = normalizeRepeat(repeatInput.value);
    repeatInput.value = String(repeatTarget);
    if (currentRound > repeatTarget) currentRound = repeatTarget;
    preloadNextLine();
    updateRoundUI();
  });

  repeatInput.addEventListener("blur", () => {
    repeatTarget = normalizeRepeat(repeatInput.value);
    repeatInput.value = String(repeatTarget);
    updateRoundUI();
  });

  // Boot: read src/manifest.json dynamically, always start from beginning with repeat = 1
  async function init() {
    repeatTarget = 1;
    currentRound = 1;
    repeatInput.value = "1";

    try {
      const res = await fetch(MANIFEST_URL);
      if (!res.ok) throw new Error("Missing manifest");
      const rawList = await res.json();

      chants = (Array.isArray(rawList) ? rawList : [])
        .filter((entry) => entry && entry.folder && entry.txt)
        .map((entry) => ({
          folder: entry.folder,
          txt: entry.txt,
          files: Array.isArray(entry.files) ? entry.files : [],
          title: formatTitleFromTxt(entry.txt)
        }));

      if (!chants.length) {
        menuTriggerLabel.textContent = "Chưa có bài tụng";
        setStatus("Hãy chạy cap_nhat_danh_sach.bat để cập nhật danh sách từ thư mục src.");
        return;
      }

      await selectChant(0);
      startOfflinePrecache(chants);
    } catch {
      menuTriggerLabel.textContent = "Chọn bài tụng";
      setStatus("Không đọc được src/manifest.json. Hãy mở qua web tĩnh (http/https) và đảm bảo đã upload thư mục src.");
    }
  }

  init();
})();
