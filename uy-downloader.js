(async () => {
  if (window.__UYAP_DOWNLOADER_RUNNING__) {
    console.warn("Already running. To force reset: window.__UYAP_DOWNLOADER_RUNNING__ = false");
    return;
  }

  window.__UYAP_DOWNLOADER_RUNNING__ = true;

  const CFG = {
    minDelayMs: 4000,
    maxDelayMs: 9000,
    expandDelayMinMs: 1000,
    expandDelayMaxMs: 2200,
    longBreakEvery: 20,
    longBreakMinMs: 30000,
    longBreakMaxMs: 80000,
    dssMaxAttempts: 3,
    dssBackoffBaseMs: 5000,
    requestTimeoutMs: 60000,
    stateKey: "UYAP_RECURSIVE_DOWNLOAD_STATE_FAST_V1",
    // "evrak bulunamadı" bounce handling:
    maxNotFoundAttempts: 1,      // 1 = never re-click an evrak that bounced us; 2 = allow one retry
    maxRecoveries: 15,           // stop the run if UYAP keeps kicking us out this many times
    recoveryGridTimeoutMs: 30000,
    recoveryTreeTimeoutMs: 45000,
    afterDate: "",               // optional default cutoff date (e.g. "18/06/2026"); prompt asks on start
  };

  const SKIP_TERMS = [
    "teblig", "tebligat", "mazeret", "adres", "talimat",
    "mutemet", "yakalama", "makbuz", "vekalet"
  ];
  const TREE_NODE = 'li.dx-treeview-node[role="treeitem"]';
  const DSS_RE = /\bdssreadexception\b|dokuman saklama|belge alma isleminde hata/;
  const NOT_FOUND_RE = /(?:evrak|belge)\s+bulunamadi/;
  const AUTH_RE = /\b(?:http(?:\s+status)?|error|hata|returned)\s*(?:401|403)\b|unauthorized|forbidden|yetkisiz|oturum.*(?:sonlandi|suresi|doldu)/;

  class AuthError extends Error {}
  class NotFoundError extends Error {}
  class DssError extends Error {
    constructor(message, pid = null) {
      super(message);
      this.pid = pid;
    }
  }

  function normalizeTR(s) {
    return String(s || "").replace(/[ıİ]/g, "i").toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  function getSkipReason(label) {
    const normalized = normalizeTR(label);
    return SKIP_TERMS.find(term => normalized.includes(term)) || null;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
  const waitDownload = () => sleep(rand(CFG.minDelayMs, CFG.maxDelayMs));
  const waitExpand = () => sleep(rand(CFG.expandDelayMinMs, CFG.expandDelayMaxMs));
  const waitLong = () => sleep(rand(CFG.longBreakMinMs, CFG.longBreakMaxMs));

  let recoveries = 0;

  function loadState() {
    let saved;
    try {
      saved = JSON.parse(localStorage.getItem(CFG.stateKey));
    } catch {}
    const state = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    for (const name of ["done", "skipped", "notFound", "dssFailed"]) {
      if (!state[name] || typeof state[name] !== "object" || Array.isArray(state[name])) state[name] = {};
    }
    if (!Array.isArray(state.failed)) state.failed = [];
    return state;
  }

  function saveState(s) {
    localStorage.setItem(CFG.stateKey, JSON.stringify(s));
  }

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
  }

  function txt(el) {
    return (el?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
  }

  function getNodeLabel(node) {
    return txt(node.querySelector(":scope > .dx-item")) ||
           node.getAttribute("aria-label") ||
           node.getAttribute("data-item-id") ||
           "evrak";
  }

  // Parse D/M/YYYY, D.M.YYYY, D-M-YYYY, or YYYY-MM-DD into a timezone-free "YYYY-MM-DD" string.
  function parseDateStr(str) {
    const s = String(str || "").trim();
    let y, m, d;
    let match = s.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
    if (match) {
      y = Number(match[1]);
      m = Number(match[2]);
      d = Number(match[3]);
    } else {
      match = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
      if (!match) return null;
      d = Number(match[1]);
      m = Number(match[2]);
      y = Number(match[3]);
    }
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function formatDateTR(iso) {
    if (!iso) return "";
    const [y, m, d] = iso.split("-");
    return `${d}/${m}/${y}`;
  }

  function getOwnNodeDate(node) {
    const title = node.querySelector(":scope > .dx-item div.w-100[title]")?.getAttribute("title") || "";
    const candidates = [
      title.match(/Sisteme Gönderildiği Tarih:\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/)?.[1],
      title.match(/Onaylandığı Tarih:\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/)?.[1],
      getNodeLabel(node).match(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{4})\s*$/)?.[1],
    ];
    for (const raw of candidates) {
      const parsed = raw && parseDateStr(raw);
      if (parsed) return parsed;
    }
    return null;
  }

  // Attachments ("Ek 1 - ...") carry no date of their own; inherit from parent evrak.
  function getNodeDate(node) {
    let cur = node;
    while (cur) {
      const d = getOwnNodeDate(cur);
      if (d) return d;
      cur = cur.parentElement?.closest?.("li.dx-treeview-node") || null;
    }
    return null;
  }

  function askAfterDate() {
    let hint = "";
    while (true) {
      const raw = window.prompt(
        (hint ? hint + "\n\n" : "") +
        "Enter cutoff date (DD/MM/YYYY, DD.MM.YYYY, or YYYY-MM-DD).\n" +
        "Only files strictly AFTER this date will be downloaded.\n" +
        "Leave blank to download all dates, or Cancel to stop:",
        CFG.afterDate || ""
      );
      if (raw === null) return { cancelled: true, date: null };
      const trimmed = raw.trim();
      if (!trimmed) return { cancelled: false, date: null };
      const parsed = parseDateStr(trimmed);
      if (parsed) return { cancelled: false, date: parsed };
      hint = `Invalid date: "${trimmed}". Example: 18/06/2026`;
    }
  }

  // "Birim Evrak No" from the tooltip is stable across tree reloads;
  // data-item-id is positional and shifts when the tree is rebuilt.
  function getEvrakNo(node) {
    const el = node.querySelector(":scope > .dx-item div.w-100[title]");
    const m = (el?.getAttribute("title") || "").match(/Birim Evrak No:\s*(\S+)/);
    return m ? m[1] : null;
  }

  function getNodeKey(node) {
    const label = getNodeLabel(node);
    const no = getEvrakNo(node);
    if (no) return `no:${no} | ${label}`;
    // Attachments ("Ek 1 - ...") have no tooltip; anchor them to their parent evrak.
    const parent = node.parentElement?.closest?.("li.dx-treeview-node");
    const parentNo = parent ? getEvrakNo(parent) : null;
    if (parentNo) return `no:${parentNo}/ek | ${label}`;
    return getLegacyNodeKey(node);
  }

  // Old key format — still checked so progress saved by earlier runs is honored.
  function getLegacyNodeKey(node) {
    return [
      node.getAttribute("data-item-id") || "",
      node.getAttribute("aria-level") || "",
      node.getAttribute("aria-label") || "",
      getNodeLabel(node)
    ].join(" | ");
  }

  function getDirectDownloadButton(node) {
    return node.querySelector(
      ':scope > .dx-item div[role="button"][title="Evrak İndir"], ' +
      ':scope > .dx-item div[role="button"][aria-label="fe icon-download"], ' +
      ':scope > .dx-item .dx-button[title="Evrak İndir"], ' +
      ':scope > .dx-item a[title="Evrak İndir"], ' +
      ':scope > .dx-item a[aria-label="Evrak İndir"]'
    );
  }

  function getDirectExpandButton(node) {
    return node.querySelector(":scope > .dx-item .dx-treeview-toggle-item-visibility");
  }

  function getRootLabel() {
    const root = document.querySelector("li.dx-treeview-root-node[aria-label]") ||
                 document.querySelector(TREE_NODE + '[aria-level="1"]');
    if (!root || !visible(root)) return null;
    return (root.getAttribute("aria-label") || getNodeLabel(root)).replace(/\s+/g, " ").trim();
  }

  function treePresent(caseRef) {
    return getRootLabel() === caseRef.rootLabel;
  }

  function getSwalText() {
    const c = document.querySelector(".swal2-container");
    if (!c || !visible(c)) return "";
    const title = txt(c.querySelector(".swal2-title"));
    const body = txt(c.querySelector(".swal2-html-container"));
    return [title, body].filter(Boolean).join(" — ");
  }

  function dismissSwal() {
    const btn = document.querySelector(
      ".swal2-container .swal2-confirm, .swal2-container .swal2-close"
    );
    if (btn && visible(btn)) btn.click();
  }

  async function waitFor(fn, timeoutMs, stepMs = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const v = fn();
        if (v) return v;
      } catch {}
      await sleep(stepMs);
    }
    return null;
  }

  function fatal(msg) {
    alert(msg);
    const err = new Error(msg);
    err.__fatal = true;
    return err;
  }

  function stopIfLoggedOut() {
    const body = normalizeTR(document.body?.innerText);
    const login = document.querySelector('input[type="password"]');
    const sessionPrompt = /giris yap|oturum.*(?:sonlandi|suresi|doldu)/.test(body) &&
                          !body.includes("guvenli cikis");
    const modal = normalizeTR(getSwalText());
    if (visible(login) || sessionPrompt || AUTH_RE.test(modal) || /^(?:401|403)\b/.test(modal)) {
      throw new AuthError("UYAP oturumu kapandı veya erişim reddedildi.");
    }
  }

  async function settle() {
    await sleep(rand(500, 1200));
  }

  function documentError(text) {
    const normalized = normalizeTR(text);
    if (DSS_RE.test(normalized)) {
      return new DssError("UYAP belge saklama hizmeti hatası.", text.match(/\bpid:\s*(\d+)/i)?.[1]);
    }
    if (NOT_FOUND_RE.test(normalized)) return new NotFoundError("UYAP evrakı bulamadı.");
    if (AUTH_RE.test(normalized)) return new AuthError("UYAP oturumu kapandı veya erişim reddedildi.");
    return null;
  }

  function getDownloadUrl(btn) {
    for (const attribute of ["href", "data-href", "data-url"]) {
      const value = btn.getAttribute(attribute)?.trim();
      if (!value || value.startsWith("#")) continue;
      let url;
      try {
        url = new URL(value, window.location.href);
      } catch {
        continue;
      }
      const endpoint = /\/download_document(?:_[a-z0-9]+)*\.uyap$/i.test(url.pathname);
      const downloadLink = attribute === "href" && btn.hasAttribute("download");
      if ((endpoint || downloadLink) && url.origin === window.location.origin &&
          /^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
    }
    return null;
  }

  function downloadFilename(disposition, fallback, isPdf) {
    const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1];
    let filename;
    if (encoded) {
      try { filename = decodeURIComponent(encoded.trim()); } catch {}
    }
    const simple = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
    filename ||= (simple?.[1] ?? simple?.[2])?.trim();
    filename ||= isPdf && !/\.pdf$/i.test(fallback) ? fallback + ".pdf" : fallback;
    filename = filename.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().replace(/[. ]+$/, "") || "evrak";
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename)) filename = "_" + filename;
    const extension = filename.match(/\.[a-z0-9]{1,10}$/i)?.[0] || "";
    return filename.length > 150 ? filename.slice(0, 150 - extension.length) + extension : filename;
  }

  async function fetchDocument(url, fallback) {
    const response = await fetch(url, {
      mode: "same-origin",
      credentials: "same-origin",
      signal: AbortSignal.timeout(CFG.requestTimeoutMs)
    });
    if (response.status === 401 || response.status === 403) throw new AuthError("HTTP " + response.status);

    const type = (response.headers.get("content-type") || "").toLowerCase();
    const disposition = response.headers.get("content-disposition") || "";
    const blob = await response.blob();
    const prefix = await blob.slice(0, 4096).text();
    const html = /text\/html|application\/xhtml\+xml/.test(type) ||
                 /^\s*(?:<!doctype html\b|<html\b|<head\b|<body\b|<form\b)/i.test(prefix);
    const json = /\b(?:json|problem\+json)\b/.test(type);
    const pdf = prefix.startsWith("%PDF-");
    if (!response.ok || html || (!pdf && (blob.size <= 4096 || type.startsWith("text/") || json))) {
      const error = documentError(prefix);
      if (error) throw error;
    }
    if (response.status === 404 || response.status === 410) throw new NotFoundError("HTTP " + response.status);
    if (response.status >= 500) throw new DssError("HTTP " + response.status);
    if (!response.ok) throw new Error("HTTP " + response.status);
    if (html && /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(prefix)) {
      throw new AuthError("UYAP giriş sayfasına yönlendirdi.");
    }
    if (!blob.size || html || (json && !/\battachment\b/i.test(disposition))) {
      throw new Error("UYAP indirilebilir bir belge döndürmedi.");
    }

    const anchor = document.createElement("a");
    const blobUrl = URL.createObjectURL(blob);
    anchor.href = blobUrl;
    anchor.download = downloadFilename(disposition, fallback, pdf);
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
    }
  }

  async function requestDownload(node, btn, caseRef, label) {
    node.scrollIntoView({ block: "center", inline: "nearest" });
    await sleep(rand(300, 900));
    node.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    btn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await sleep(rand(200, 500));

    stopIfLoggedOut();
    if (!node.isConnected || !btn.isConnected || !treePresent(caseRef)) return null;
    const openDialog = getSwalText();
    if (openDialog) throw fatal("Close the open UYAP dialog and rerun: " + openDialog);

    const url = getDownloadUrl(btn);
    if (url) {
      await fetchDocument(url, btn.getAttribute("download") || label);
      return "link";
    }

    btn.click();
    await waitDownload();
    stopIfLoggedOut();
    const dialog = getSwalText();
    if (dialog) {
      dismissSwal();
      throw documentError(dialog) || new Error(dialog);
    }
    if (!treePresent(caseRef)) throw new Error("UYAP left the evrak tree after the download request.");
    return "button";
  }

  async function downloadWithRetry(node, btn, caseRef, label) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await requestDownload(node, btn, caseRef, label);
      } catch (error) {
        if (!(error instanceof DssError) || attempt >= CFG.dssMaxAttempts ||
            !node.isConnected || !treePresent(caseRef)) throw error;

        console.warn("Retrying DSS error:", label, attempt);
        await sleep(CFG.dssBackoffBaseMs * 3 ** (attempt - 1) + rand(0, 2000));
      }
    }
  }

  // ---- "bu evrak bulunamadı" bounce recovery -------------------------------
  // Clicking download on some evrak makes UYAP show an error and route back to
  // the Görevlendirmelerim grid (SPA navigation, so this script keeps running).
  // We reopen the same dosya via its "Dosya Görüntüle" button and resume;
  // localStorage state makes the rescan skip everything already downloaded.

  function findCaseRow(rows, caseRef) {
    const rootWords = normalizeTR(caseRef.rootLabel).split(/[^a-z0-9]+/).filter(Boolean).join(" ");
    const matches = rows.filter(tr => {
      const cells = [...tr.querySelectorAll("td")].map(td => (td.textContent || "").trim());
      const birim = cells[1] || "";
      const dosyaNo = cells[3] || "";
      if (!birim || !dosyaNo) return false;
      const noMatches = caseRef.dosyaNo
        ? dosyaNo === caseRef.dosyaNo
        : caseRef.rootLabel.includes(dosyaNo);
      const courtWords = normalizeTR(birim).split(/[^a-z0-9]+/).filter(Boolean).join(" ");
      return noMatches && courtWords && (" " + rootWords + " ").includes(" " + courtWords + " ");
    });
    return matches.length === 1 ? matches[0] : null;
  }

  async function typeIntoGridSearch(text) {
    const input = document.querySelector(".dx-datagrid-search-panel input.dx-texteditor-input");
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) return false;
    input.focus();
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  async function recoverToCase(caseRef) {
    recoveries++;
    if (recoveries > CFG.maxRecoveries) {
      throw fatal(
        `UYAP kicked us out ${recoveries} times — stopping to be safe.\n` +
        "Check the notFound list in the final report / localStorage state."
      );
    }
    console.warn(`Recovering back into "${caseRef.rootLabel}" (recovery #${recoveries})`);

    dismissSwal();
    await sleep(rand(1500, 3000));
    stopIfLoggedOut();

    if (treePresent(caseRef)) {
      await settle();
      return;
    }

    const rows = await waitFor(() => {
      const r = [...document.querySelectorAll("tr.dx-data-row")];
      return r.length ? r : null;
    }, CFG.recoveryGridTimeoutMs, 600);

    if (!rows) {
      throw fatal(
        "Recovery failed: Görevlendirmelerim grid not found after the redirect.\n" +
        "Open the dosya manually and rerun the script — it will continue where it left off."
      );
    }

    let row = findCaseRow(rows, caseRef);

    if (!row && caseRef.dosyaNo && await typeIntoGridSearch(caseRef.dosyaNo)) {
      // Row may be on another grid page — filter via the search box and retry.
      await sleep(rand(1500, 2500));
      row = findCaseRow([...document.querySelectorAll("tr.dx-data-row")], caseRef);
    }

    if (!row) {
      throw fatal(
        `Recovery failed: no row matching "${caseRef.rootLabel}" in the assignment list.\n` +
        "Open the dosya manually and rerun the script — it will continue where it left off."
      );
    }

    const openBtn = [...row.querySelectorAll('div[role="button"]')].find(b =>
      ((b.getAttribute("aria-label") || "") + (b.textContent || "")).includes("Dosya Görüntüle")
    );
    if (!openBtn || !visible(openBtn)) {
      throw fatal('Recovery failed: "Dosya Görüntüle" button not found on the matching row.');
    }

    openBtn.scrollIntoView({ block: "center" });
    await sleep(rand(400, 900));
    openBtn.click();

    const treeBack = await waitFor(() => treePresent(caseRef), CFG.recoveryTreeTimeoutMs, 700);
    if (!treeBack) {
      throw fatal("Recovery failed: evrak tree did not load after reopening the dosya.");
    }

    console.log("Recovered — evrak tree is back, continuing where we left off.");
    await sleep(rand(1500, 2500));
  }

  async function processVisibleNodesPass(caseRef, afterDate, run) {
    const nodes = [...document.querySelectorAll(TREE_NODE)];
    for (const node of nodes) {
      stopIfLoggedOut();
      if (!node.isConnected || !treePresent(caseRef)) return true;

      const btn = getDirectDownloadButton(node);
      if (!visible(btn)) continue;

      const key = getNodeKey(node);
      const legacyKey = getLegacyNodeKey(node);
      const label = getNodeLabel(node);
      const nodeDate = afterDate && getNodeDate(node);
      if (nodeDate && nodeDate <= afterDate) {
        run.dateFilteredKeys.add(key);
        continue;
      }

      let state = loadState();
      const absent = state.notFound[key] || state.notFound[legacyKey];
      if (run.failedKeys.has(key) ||
          state.done[key] || state.done[legacyKey] ||
          state.skipped[key] || state.skipped[legacyKey] ||
          state.dssFailed[key] || state.dssFailed[legacyKey] ||
          (absent && (absent.attempts || 1) >= CFG.maxNotFoundAttempts)) continue;

      const skipReason = getSkipReason(label);
      if (skipReason) {
        state.skipped[key] = { label, reason: skipReason, at: new Date().toISOString() };
        saveState(state);
        continue;
      }
      if (afterDate && !nodeDate) console.warn("Unknown document date; requesting download:", label);

      let method;
      try {
        method = await downloadWithRetry(node, btn, caseRef, label);
      } catch (error) {
        if (error instanceof AuthError || error.__fatal) throw error;

        state = loadState();
        const entry = { label, at: new Date().toISOString() };
        if (error instanceof DssError && node.isConnected && treePresent(caseRef)) {
          state.dssFailed[key] = { ...entry, pid: error.pid, message: error.message };
        } else if (error instanceof NotFoundError) {
          state.notFound[key] = { ...entry, message: error.message, attempts: (absent?.attempts || 0) + 1 };
        } else {
          state.failed.push({ ...entry, key, error: String(error.message || error) });
        }
        run.failedKeys.add(key);
        saveState(state);
        console.warn("Download failed:", label, error.message);
        if (!treePresent(caseRef)) return true;
        await waitDownload();
        continue;
      }

      if (!method) return true;
      state = loadState();
      state.done[key] = { label, method, at: new Date().toISOString() };
      if (state.noUrl && typeof state.noUrl === "object") {
        delete state.noUrl[key];
        delete state.noUrl[legacyKey];
      }
      saveState(state);
      run.requested++;
      if (run.requested % CFG.longBreakEvery === 0) await waitLong();
      else if (method === "link") await waitDownload();
    }
    return false;
  }

  async function expandOneVisibleCollapsedFolder(triedFolders) {
    // A child can have a more recent date than the folder containing it.
    const nodes = [...document.querySelectorAll(TREE_NODE + '[aria-expanded="false"]')];
    for (const node of nodes) {
      const toggle = getDirectExpandButton(node);
      if (!visible(node) || !toggle || triedFolders.has(node)) continue;

      triedFolders.add(node);
      console.log("Expanding:", getNodeLabel(node));
      node.scrollIntoView({ block: "center", inline: "nearest" });
      await sleep(rand(300, 800));
      if (toggle.isConnected) toggle.click();
      await waitExpand();
      await settle();
      if (node.isConnected && node.getAttribute("aria-expanded") === "false") {
        console.warn("Folder did not expand:", getNodeLabel(node));
      }
      return true;
    }
    return false;
  }

  window.uyapReport = function () {
    const rows = Object.values(loadState().dssFailed);
    console.table(rows);
    return rows;
  };

  window.uyapRetryDssFailed = function () {
    if (window.__UYAP_DOWNLOADER_RUNNING__) {
      console.warn("Wait for the current run to end before clearing DSS failures.");
      return;
    }
    const state = loadState();
    const count = Object.keys(state.dssFailed).length;
    state.dssFailed = {};
    saveState(state);
    console.log(count + " DSS failures cleared. Rerun the downloader to retry.");
  };

  try {
    stopIfLoggedOut();
    const rootLabel = getRootLabel();
    if (!rootLabel) {
      alert("Evrak tree not found. Open a dosya (Dosya Görüntüle) so the evrak tree is visible, then rerun.");
      return;
    }

    const { cancelled, date: afterDate } = askAfterDate();
    if (cancelled) return;
    console.log(afterDate ? "Downloading files after " + formatDateTR(afterDate) : "Downloading all dates");

    const caseRef = { rootLabel, dosyaNo: rootLabel.match(/\b\d{4}\/\d+\b/)?.[0] };
    const run = { requested: 0, dateFilteredKeys: new Set(), failedKeys: new Set() };
    let triedFolders = new WeakSet();
    let foldersTried = 0;

    while (true) {
      stopIfLoggedOut();
      if (!treePresent(caseRef)) {
        await recoverToCase(caseRef);
        triedFolders = new WeakSet();
      }
      if (await processVisibleNodesPass(caseRef, afterDate, run)) {
        await settle();
        continue;
      }
      if (!await expandOneVisibleCollapsedFolder(triedFolders)) break;

      foldersTried++;
      if (foldersTried % 25 === 0) await sleep(rand(8000, 16000));
    }

    const state = loadState();
    console.table({
      foldersTried,
      downloadRequestsThisRun: run.requested,
      skippedByDate: run.dateFilteredKeys.size,
      savedProgress: Object.keys(state.done).length,
      notFound: Object.keys(state.notFound).length,
      dssFailed: Object.keys(state.dssFailed).length,
      failuresThisRun: run.failedKeys.size,
      recoveries
    });
    if (Object.keys(state.notFound).length) console.table(Object.values(state.notFound));
    if (Object.keys(state.dssFailed).length) console.log("DSS failure details: uyapReport()");
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    alert("UYAP oturumu sona erdi veya erişim reddedildi.\n\nTekrar giriş yapıp aynı evrak ağacında scripti çalıştır.");

  } finally {
    window.__UYAP_DOWNLOADER_RUNNING__ = false;
  }
})();
