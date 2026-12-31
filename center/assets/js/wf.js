/* Small helpers shared by the workflow pages (requests, contracts, shoots, ...). */
(function () {
  "use strict";
  var FA = "۰۱۲۳۴۵۶۷۸۹";

  window.fa = function (v) {
    return String(v === null || v === undefined ? "" : v).replace(/\d/g, function (d) { return FA[d]; });
  };
  window.latin = function (v) {
    return String(v || "").replace(/[۰-۹]/g, function (d) { return String(FA.indexOf(d)); }).replace(/[٠-٩]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); });
  };
  window.money = function (n) {
    var v = Math.round(Number(n) || 0);
    return window.fa(String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")) + (v < 0 ? "−" : "") + " تومان";
  };
  window.faDateTime = function (iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleString("fa-IR", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    } catch (e) { return iso; }
  };
  window.todayJalali = function () {
    return window.latin(new Intl.DateTimeFormat("fa-IR-u-nu-latn", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())).replace(/-/g, "/");
  };
  window.jalaliYearMonth = function () {
    var t = window.todayJalali().split("/").map(Number);
    return { year: t[0], month: t[1] };
  };
  window.addDaysJalali = function (jalali, days) {
    if (!window.jalaali) return jalali;
    var p = window.latin(jalali).split("/").map(Number);
    var g = window.jalaali.toGregorian(p[0], p[1], p[2]);
    var d = new Date(g.gy, g.gm - 1, g.gd + days);
    var j = window.jalaali.toJalaali(d);
    return j.jy + "/" + String(j.jm).padStart(2, "0") + "/" + String(j.jd).padStart(2, "0");
  };
  window.JALALI_MONTHS = ["فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور", "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"];

  /** JSON API call; shows the server's message on failure and resolves to the body (or null). */
  window.api = async function (url, body, opts) {
    opts = opts || {};
    try {
      var res = await fetch(url, body === undefined ? undefined : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || (data.status && data.status === "error")) {
        if (!opts.quiet && window.showToast) window.showToast(data.message || "خطا در ارتباط با سرور", "error");
        return opts.raw ? data : null;
      }
      if (opts.success && window.showToast) window.showToast(data.message || opts.success, "success");
      return data;
    } catch (e) {
      if (!opts.quiet && window.showToast) window.showToast("خطا در ارتباط با سرور", "error");
      return null;
    }
  };

  // ---------- modal ----------
  window.wfModal = function (title, html, opts) {
    opts = opts || {};
    var overlay = document.createElement("div");
    overlay.className = "wf-overlay";
    overlay.innerHTML =
      '<div class="wf-modal' + (opts.wide ? " wide" : "") + '" role="dialog" aria-modal="true" aria-label="' + window.escapeHtml(title) + '">' +
      '<div class="wf-modal-head"><h3>' + window.escapeHtml(title) + '</h3><button type="button" class="wf-x" aria-label="بستن">&times;</button></div>' +
      '<div class="wf-modal-body">' + html + "</div></div>";
    var close = function () {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      if (opts.onClose) opts.onClose();
    };
    // Esc closes only the topmost dialog (a prompt can sit on top of another dialog).
    var onKey = function (e) {
      if (e.key !== "Escape") return;
      var all = document.querySelectorAll(".wf-overlay");
      if (all[all.length - 1] === overlay) close();
    };
    overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
    overlay.querySelector(".wf-x").onclick = close;
    document.addEventListener("keydown", onKey);
    document.body.appendChild(overlay);
    if (window.wfDatePickers) window.wfDatePickers(overlay);
    var first = overlay.querySelector("input,select,textarea");
    if (first) setTimeout(function () { if (!overlay.contains(document.activeElement)) first.focus(); }, 50);
    return { el: overlay, close: close, q: function (s) { return overlay.querySelector(s); } };
  };

  /**
   * The app's own text prompt (the browser's prompt() looks foreign, is tiny on
   * phones and cannot validate). Resolves to the text, or null when cancelled.
   */
  window.wfPrompt = function (title, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var done = false;
      var field = opts.multiline
        ? '<textarea class="form-control" id="wfPromptInput" rows="4" placeholder="' + window.escapeHtml(opts.placeholder || "") + '">' + window.escapeHtml(opts.value || "") + "</textarea>"
        : '<input type="' + (opts.password ? "password" : "text") + '" class="form-control' + (opts.ltr ? " ltr" : "") + '" id="wfPromptInput" placeholder="' + window.escapeHtml(opts.placeholder || "") + '" value="' + window.escapeHtml(opts.value || "") + '">';
      var m = window.wfModal(title,
        (opts.message ? '<p class="muted" style="margin-top:0">' + window.escapeHtml(opts.message) + "</p>" : "") +
        '<label class="wf-label">' + window.escapeHtml(opts.label || "") + field + '</label><div id="wfPromptError" style="color:var(--error-color);font-size:.85rem;min-height:1.2em"></div>' +
        '<div class="wf-actions"><button type="button" class="wf-btn" id="wfPromptCancel">انصراف</button><button type="button" class="btn-primary" id="wfPromptOk">' + window.escapeHtml(opts.okText || "تایید") + "</button></div>",
        { onClose: function () { if (!done) { done = true; resolve(null); } } });
      var input = m.q("#wfPromptInput");
      var ok = function () {
        var v = input.value.trim();
        if (opts.required && !v) { m.q("#wfPromptError").textContent = opts.requiredText || "این فیلد را پر کنید"; input.focus(); return; }
        if (opts.validate) { var err = opts.validate(v); if (err) { m.q("#wfPromptError").textContent = err; input.focus(); return; } }
        done = true;
        m.close();
        resolve(v);
      };
      m.q("#wfPromptOk").onclick = ok;
      m.q("#wfPromptCancel").onclick = function () { m.close(); };
      if (!opts.multiline) input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); ok(); } });
      setTimeout(function () { input.focus(); }, 60);
    });
  };

  /** After a client decision: a bar with a countdown that can take the decision back. */
  window.wfUndoBar = function (contentId, action, onUndo) {
    var old = document.getElementById("wfUndoBar");
    if (old) old.remove();
    var secs = 20;
    var bar = document.createElement("div");
    bar.id = "wfUndoBar";
    bar.className = "wf-undo-bar";
    bar.setAttribute("role", "status");
    bar.innerHTML = '<span>' + (action === "approve" ? "محتوا تایید شد." : "درخواست اصلاح برای تیم ارسال شد.") + '</span>' +
      '<button type="button" class="wf-btn sm">برگرداندن (<span class="n"></span>)</button>';
    var n = bar.querySelector(".n");
    var tick = function () { n.textContent = window.fa ? window.fa(secs) : secs; };
    tick();
    var timer = setInterval(function () { secs--; if (secs <= 0) { clearInterval(timer); bar.remove(); } else tick(); }, 1000);
    bar.querySelector("button").onclick = async function () {
      clearInterval(timer);
      bar.remove();
      var r = await window.api("/api/client_review_undo", { content_id: contentId }, { success: "تصمیم برگردانده شد" });
      if (r && onUndo) onUndo();
    };
    document.body.appendChild(bar);
  };

  /**
   * Sends cards to the brand for review. Cards with something missing (file, caption,
   * date) are listed first, with the choice to send them anyway.
   */
  window.wfSendToClient = async function (ids, onDone) {
    ids = [].concat(ids);
    var r = await window.api("/api/send_to_client", { ids: ids });
    if (!r) return;
    var e = window.escapeHtml;
    var blocked = r.blocked || [];
    if (r.sent && r.sent.length && window.showToast) window.showToast(r.message, "success");
    if (!blocked.length) { if (onDone) onDone(r); return; }
    var forcible = blocked.filter(function (b) { return b.gaps.indexOf("کارفرما") === -1 && b.gaps.indexOf("تایید داخلی") === -1; });
    var m = window.wfModal("پیش از ارسال برای کارفرما",
      '<p class="muted" style="margin-top:0">این محتواها هنوز کامل نیستند:</p><ul class="wf-send-gaps">' + blocked.map(function (b) {
        return "<li><b>" + e(b.title) + "</b><span>" + b.gaps.map(function (g) { return '<span class="wf-chip red">' + e(g) + "</span>"; }).join(" ") + "</span></li>";
      }).join("") + "</ul>" +
      '<div class="wf-actions"><button type="button" class="wf-btn" id="sgClose">بستن و تکمیل</button>' +
      (forcible.length ? '<button type="button" class="btn-primary" id="sgForce">ارسال ' + (forcible.length > 1 ? window.fa(forcible.length) + " مورد " : "") + "با وجود این</button>" : "") + "</div>",
      { onClose: function () { if (onDone) onDone(r); } });
    m.q("#sgClose").onclick = function () { m.close(); };
    var f = m.q("#sgForce");
    if (f) f.onclick = async function () {
      var r2 = await window.api("/api/send_to_client", { ids: forcible.map(function (b) { return b.id; }), force: true }, { success: "ارسال شد" });
      m.close();
      if (r2 && onDone) onDone(r2);
    };
  };

  /** Board-card extras: the brand's change request, its unread messages and a quick "send to brand". */
  var SENDABLE = ["in_progress", "doing", "review", "done", "needs_revision"];
  window.cardExtrasHtml = function (item) {
    if (!item) return "";
    var e = window.escapeHtml;
    var html = "";
    if (item.status === "needs_revision" && item.client_comment) {
      html += '<div class="card-client-note" title="' + e(item.client_comment) + '"><b>کارفرما:</b> ' + e(item.client_comment) + "</div>";
    }
    var thread = Array.isArray(item.thread) ? item.thread : [];
    var unread = thread.filter(function (m) { return m.author_type === "client" && !m.read_by_staff; }).length;
    var btns = "";
    if (item.org_id && SENDABLE.indexOf(item.status) !== -1) {
      btns += '<button type="button" class="card-quick-btn send" onclick="event.stopPropagation(); window.wfSendToClient(' + Number(item.id) + ', function(){ if (window.loadDepot) loadDepot(true); else location.reload(); })"><i class=ai data-ic=send></i> ارسال برای کارفرما</button>';
    }
    if (item.org_id && (thread.length || item.status === "client_review" || item.status === "needs_revision")) {
      btns += '<button type="button" class="card-quick-btn msg' + (unread ? " unread" : "") + '" onclick="event.stopPropagation(); window.wfThread(' + Number(item.id) + ', { onClose: function(){ if (window.loadDepot) loadDepot(true); } })"><i class=ai data-ic=message-circle></i> ' +
        (unread ? window.fa(unread) + " پیام تازه کارفرما" : "گفت‌وگو" + (thread.length ? " (" + window.fa(thread.length) + ")" : "")) + "</button>";
    }
    if (btns) html += '<div class="card-quick-row">' + btns + "</div>";
    return html;
  };

  /** The conversation under a content card, shared by the studio and the brand. */
  window.wfThread = async function (contentId, opts) {
    opts = opts || {};
    var res = await window.api("/api/content_thread?id=" + encodeURIComponent(contentId));
    if (!res) return;
    var e = window.escapeHtml;
    var mine = opts.side || "staff";
    var render = function (list) {
      if (!list.length) return '<div class="wf-empty-sm">' + (mine === "client" ? "هنوز پیامی نیست. سؤال یا نکته‌تان را درباره این محتوا بنویسید." : "هنوز پیامی رد و بدل نشده است. پیام شما برای کارفرما هم اعلان می‌شود.") + "</div>";
      return list.map(function (m) {
        var who = m.author_type === mine ? "شما" : (m.author_type === "client" ? "کارفرما" : "استودیو") + " — " + e(m.author);
        if (m.author_type === mine && mine === "staff") who = "استودیو — " + e(m.author);
        return '<div class="wf-msg ' + (m.author_type === "client" ? "client" : "") + '"><div class="meta"><b>' + who + "</b><span>" + e(window.faDateTime ? window.faDateTime(m.at) : m.at) + "</span></div>" + e(m.text) + "</div>";
      }).join("");
    };
    var m = window.wfModal("گفت‌وگو: " + (res.title || ""),
      '<div id="thList" style="max-height:50vh;overflow-y:auto;margin-bottom:10px">' + render(res.data || []) + "</div>" +
      '<div class="wf-row"><textarea class="form-control" id="thText" rows="2" style="flex:1" placeholder="' + (mine === "client" ? "پیام شما برای استودیو…" : "پیام برای کارفرما…") + '" aria-label="پیام"></textarea><button type="button" class="btn-primary" id="thSend">ارسال</button></div>',
      { onClose: opts.onClose });
    var listEl = m.q("#thList");
    listEl.scrollTop = listEl.scrollHeight;
    var send = async function () {
      var text = m.q("#thText").value.trim();
      if (!text) return m.q("#thText").focus();
      m.q("#thSend").disabled = true;
      var r = await window.api("/api/content_thread", { id: contentId, text: text });
      m.q("#thSend").disabled = false;
      if (r) { listEl.innerHTML = render(r.data || []); m.q("#thText").value = ""; listEl.scrollTop = listEl.scrollHeight; }
    };
    m.q("#thSend").onclick = send;
    m.q("#thText").addEventListener("keydown", function (ev) { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); send(); } });
  };

  /** Jalali date picker on inputs marked with data-jdp (pages without the sidebar load it here). */
  window.wfDatePickers = function () {
    if (window.jalaliDatepicker) return;
    if (window.__wfJdpLoading) return;
    window.__wfJdpLoading = true;
    var css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = window.asvaUrl("/assets/css/jalalidatepicker.min.css");
    document.head.appendChild(css);
    window.loadScriptOnce("/assets/js/jalalidatepicker.min.js").then(function () {
      if (window.jalaliDatepicker) window.jalaliDatepicker.startWatch({ persianDigits: true, autoHide: true, hideAfterChange: true, showTodayBtn: true, showEmptyBtn: true });
    });
  };

  // ---------- files ----------
  window.fileIcon = function (f) {
    var n = String((f && (f.name || f.url)) || "").toLowerCase();
    if (/\.(mp4|mov|webm|mkv)$/.test(n)) return "<i class=ai data-ic=clapperboard></i>";
    if (/\.(png|jpe?g|gif|webp)$/.test(n)) return "<i class=ai data-ic=image></i>";
    if (/\.(mp3|wav)$/.test(n)) return "<i class=ai data-ic=music></i>";
    if (/\.pdf$/.test(n)) return "<i class=ai data-ic=file-text></i>";
    if (/\.(zip|rar)$/.test(n)) return "<i class=ai data-ic=file-archive></i>";
    return "<i class=ai data-ic=paperclip></i>";
  };
  window.fileKind = function (f) {
    var n = String((f && (f.url || f.name)) || "").toLowerCase().split("?")[0];
    if (/\.(mp4|mov|webm)$/.test(n)) return "video";
    if (/\.(png|jpe?g|gif|webp)$/.test(n)) return "image";
    if (/\.(mp3|wav)$/.test(n)) return "audio";
    if (/\.pdf$/.test(n)) return "pdf";
    return "other";
  };
  window.fileListHtml = function (files, opts) {
    opts = opts || {};
    if (!files || !files.length) return '<div class="wf-empty-sm">' + (opts.empty || "فایلی ثبت نشده است") + "</div>";
    return '<ul class="wf-files">' + files.map(function (f, i) {
      var url = window.safeUrl(f.url);
      var dl = url && /^(\/[^/]+)*\/uploads\//.test(url) ? url + (url.indexOf("?") === -1 ? "?" : "&") + "download=1" : url;
      return "<li>" +
        '<span class="wf-file-icon">' + window.fileIcon(f) + "</span>" +
        '<a href="' + window.escapeHtml(url) + '" target="_blank" rel="noopener">' + window.escapeHtml(f.name || "فایل") + "</a>" +
        (f.size ? '<small class="muted">' + window.formatFileSize(f.size) + "</small>" : "") +
        (opts.download ? '<a class="wf-btn sm" href="' + window.escapeHtml(dl) + '" download>دانلود</a>' : "") +
        (opts.removable ? '<button type="button" class="wf-btn sm danger" data-remove="' + i + '">حذف</button>' : "") +
        "</li>";
    }).join("") + "</ul>";
  };

  /** A file list with "upload" and "add link" buttons, backed by an array. */
  window.wfFilePicker = function (container, files, onChange) {
    var list = files || [];
    function render() {
      container.innerHTML =
        window.fileListHtml(list, { removable: true }) +
        '<div class="wf-row" style="margin-top:8px">' +
        '<button type="button" class="wf-btn" data-act="upload"><i class=ai data-ic=upload></i> آپلود فایل (حتی حجیم)</button>' +
        '<button type="button" class="wf-btn" data-act="link"><i class=ai data-ic=link></i> افزودن لینک</button>' +
        "</div>";
      container.querySelector('[data-act="upload"]').onclick = async function () {
        var up = await window.asvaPickAndUpload();
        if (up.length) { list.push.apply(list, up); render(); if (onChange) onChange(list); }
      };
      container.querySelector('[data-act="link"]').onclick = function () {
        var m = window.wfModal("افزودن لینک فایل",
          '<label class="wf-label">نام فایل<input class="form-control" id="lnkName"></label>' +
          '<label class="wf-label">لینک (Google Drive، Dropbox و …)<input class="form-control ltr" id="lnkUrl" placeholder="https://"></label>' +
          '<div class="wf-actions"><button type="button" class="btn-primary" id="lnkOk">افزودن</button></div>');
        m.q("#lnkOk").onclick = function () {
          var url = m.q("#lnkUrl").value.trim();
          if (!/^https?:\/\//i.test(url)) return window.showToast("لینک باید با http شروع شود", "error");
          list.push({ name: m.q("#lnkName").value.trim() || url.split("/").pop() || "لینک", url: url });
          m.close();
          render();
          if (onChange) onChange(list);
        };
      };
      container.querySelectorAll("[data-remove]").forEach(function (b) {
        b.onclick = function () { list.splice(Number(b.getAttribute("data-remove")), 1); render(); if (onChange) onChange(list); };
      });
    }
    render();
    return { get: function () { return list; } };
  };

  window.statusChip = function (label, tone) {
    return '<span class="wf-chip ' + (tone || "") + '">' + window.escapeHtml(label) + "</span>";
  };

  window.optionList = function (items, valueKey, labelKey, selected, placeholder) {
    return (placeholder !== undefined ? '<option value="">' + window.escapeHtml(placeholder) + "</option>" : "") +
      (items || []).map(function (it) {
        var v = it[valueKey];
        return '<option value="' + window.escapeHtml(v) + '"' + (String(v) === String(selected) ? " selected" : "") + ">" + window.escapeHtml(it[labelKey]) + "</option>";
      }).join("");
  };

  /** Relative date ranges ("this week" starts on Saturday) as Jalali strings. */
  window.periodRange = function (kind) {
    var today = window.todayJalali();
    var dow = (new Date().getDay() + 1) % 7; // Saturday = 0
    var weekStart = window.addDaysJalali(today, -dow);
    if (kind === "this_week") return { today: today, from: weekStart, to: window.addDaysJalali(weekStart, 6) };
    if (kind === "next_week") return { today: today, from: window.addDaysJalali(weekStart, 7), to: window.addDaysJalali(weekStart, 13) };
    if (kind === "this_month") return { today: today, from: today.slice(0, 8) + "01", to: today.slice(0, 8) + "31" };
    return { today: today, from: "", to: "" };
  };

  /** "Saved views" dropdown: stores the current filter values under a name. */
  window.wfSavedViews = function (opts) {
    var box = opts.container;
    if (!box) return;
    var views = [];
    function current() {
      var f = {};
      opts.fields.forEach(function (id) { var el = document.getElementById(id); if (el) f[id] = el.value; });
      if (opts.getExtra) f.__extra = opts.getExtra();
      return f;
    }
    function apply(v) {
      opts.fields.forEach(function (id) { var el = document.getElementById(id); if (el && v.filters[id] !== undefined) el.value = v.filters[id]; });
      if (opts.setExtra && v.filters.__extra) opts.setExtra(v.filters.__extra);
      opts.apply();
    }
    function render() {
      box.innerHTML = '<select class="form-control" aria-label="نماهای ذخیره‌شده" style="width:auto;padding:12px;border-radius:8px;min-width:150px">' +
        '<option value="">نماهای ذخیره‌شده</option>' + views.map(function (v) { return '<option value="' + window.escapeHtml(v.id) + '">' + window.escapeHtml(v.name) + "</option>"; }).join("") +
        '<option value="__save">ذخیره فیلترهای فعلی…</option>' + (views.length ? '<option value="__delete">حذف یک نما…</option>' : "") + "</select>";
      var sel = box.querySelector("select");
      sel.onchange = async function () {
        var val = sel.value;
        sel.value = "";
        if (val === "__save") {
          var name = await window.wfPrompt("ذخیره فیلترهای فعلی", { label: "نام این نما", placeholder: "مثلاً «ریلزهای این هفته برند X»", required: true, okText: "ذخیره" });
          if (!name) return;
          var res = await window.api("/api/saved_views", { page: opts.page, name: name.trim(), filters: current() }, { success: "نما ذخیره شد" });
          if (res) { views = res.data.filter(function (v) { return v.page === opts.page; }); render(); }
        } else if (val === "__delete") {
          var dm = window.wfModal("حذف نماهای ذخیره‌شده", '<ul class="wf-files" id="svList"></ul>');
          var drawList = function () {
            var ul = dm.q("#svList");
            if (!views.length) { ul.innerHTML = '<li class="muted">نمایی باقی نمانده است.</li>'; return; }
            ul.innerHTML = views.map(function (v) {
              return '<li><span style="flex:1"><i class=ai data-ic=star></i> ' + window.escapeHtml(v.name) + '</span><button type="button" class="wf-btn sm danger" data-del="' + window.escapeHtml(v.id) + '">حذف</button></li>';
            }).join("");
            ul.querySelectorAll("[data-del]").forEach(function (b) {
              b.onclick = async function () {
                var r = await window.api("/api/saved_views", { action: "delete", id: b.getAttribute("data-del") }, { success: "حذف شد" });
                if (r) { views = r.data.filter(function (v) { return v.page === opts.page; }); render(); drawList(); }
              };
            });
          };
          drawList();
        } else if (val) {
          var v = views.find(function (x) { return x.id === val; });
          if (v) apply(v);
        }
      };
    }
    window.api("/api/saved_views?page=" + encodeURIComponent(opts.page), undefined, { quiet: true }).then(function (res) {
      views = (res && res.data) || [];
      render();
    });
  };

  /** Personal channels: messenger chat ids and channels the person opts out of. */
  window.openMyChannels = async function () {
    var res = await window.api("/api/my_channels");
    var d = (res && res.data) || {};
    var off = d.notify_opt_out || [];
    var e = window.escapeHtml;
    var push = window.asvaPush ? await window.asvaPush.state() : "unsupported";
    var pushText = {
      on: '<div class="wf-row"><span class="wf-chip green">اعلان این دستگاه روشن است</span><button type="button" class="wf-btn sm" id="mcTest">پیام آزمایشی</button><button type="button" class="wf-btn sm" id="mcPushOff">خاموش کردن</button></div>',
      off: '<button type="button" class="wf-btn primary" id="mcPushOn"><i class=ai data-ic=bell></i> روشن کردن اعلان این دستگاه</button><div class="muted" style="font-size:.8rem;margin-top:6px">حتی وقتی سایت بسته است، خبر روی همین گوشی یا کامپیوتر می‌آید.</div>',
      denied: '<div class="muted">اعلان این سایت در تنظیمات مرورگر بسته است؛ از آنجا اجازه بدهید.</div>',
      install: '<div class="muted">در آیفون: دکمه‌ی Share را بزنید، Add to Home Screen را انتخاب کنید و سایت را از صفحه‌ی اصلی باز کنید؛ بعد اعلان روشن می‌شود.</div>',
      unsupported: '<div class="muted">این مرورگر اعلان ندارد؛ از تلگرام یا بله استفاده کنید.</div>',
    }[push];
    var m = window.wfModal("دریافت اعلان‌ها",
      '<div style="margin-bottom:16px">' + pushText + "</div>" +
      '<p class="muted" style="margin-top:0;font-size:.85rem">علاوه بر پیامک و ایمیل، اعلان‌ها (درخواست تایید، موعدها، تحویل فایل، فاکتور) را در تلگرام یا بله هم بگیرید. ابتدا ربات استودیو را استارت کنید و شناسه گفت‌وگو (chat id) خود را اینجا وارد کنید.</p>' +
      '<label class="wf-label">شناسه گفت‌وگو در تلگرام<input class="form-control ltr" id="mcTg" value="' + e(d.telegram_chat_id || "") + '"></label>' +
      '<label class="wf-label">شناسه گفت‌وگو در بله<input class="form-control ltr" id="mcBale" value="' + e(d.bale_chat_id || "") + '"></label>' +
      '<div class="wf-label">کانال‌هایی که نمی‌خواهید: ' + [["sms", "پیامک"], ["email", "ایمیل"], ["telegram", "تلگرام"], ["bale", "بله"]].map(function (x) {
        return '<label style="margin-left:12px;white-space:nowrap"><input type="checkbox" value="' + x[0] + '" class="mcOff"' + (off.indexOf(x[0]) !== -1 ? " checked" : "") + "> " + x[1] + "</label>";
      }).join("") + "</div>" +
      '<div class="wf-actions"><button type="button" class="btn-primary" id="mcSave">ذخیره</button></div>');
    var pushDo = function (sel, fn) { var b = m.q(sel); if (b) b.onclick = async function () { if ((await fn()) && sel !== "#mcTest") { m.close(); window.openMyChannels(); } }; };
    pushDo("#mcPushOn", function () { return window.asvaPush.enable(); });
    pushDo("#mcPushOff", function () { return window.asvaPush.disable(); });
    pushDo("#mcTest", function () { return window.asvaPush.test(); });
    m.q("#mcSave").onclick = async function () {
      var r = await window.api("/api/my_channels", {
        telegram_chat_id: m.q("#mcTg").value,
        bale_chat_id: m.q("#mcBale").value,
        notify_opt_out: Array.prototype.map.call(m.el.querySelectorAll(".mcOff:checked"), function (x) { return x.value; }),
      }, { success: "ذخیره شد" });
      if (r) m.close();
    };
  };

  /** Private calendar feed link for Google Calendar / phone calendars. */
  window.showIcsLink = async function () {
    var res = await window.api("/api/ics_link");
    if (!res) return;
    var m = window.wfModal("لینک تقویم",
      '<p class="muted" style="margin-top:0">این لینک را در Google Calendar (افزودن تقویم ← از طریق URL) یا تقویم آیفون/اندروید (Subscribed Calendar) وارد کنید تا موعدها، انتشارها و تصویربرداری‌ها خودکار در تقویم شما بیاید. لینک خصوصی است؛ آن را به اشتراک نگذارید.</p>' +
      '<input class="form-control ltr" readonly value="' + window.escapeHtml(res.url) + '" onclick="this.select()" aria-label="لینک تقویم">' +
      '<div class="wf-actions"><button type="button" class="wf-btn" id="icsNew">ساخت لینک جدید (باطل کردن قبلی)</button><a class="wf-btn" href="' + window.escapeHtml(res.webcal) + '">افزودن به تقویم دستگاه</a><button type="button" class="btn-primary" id="icsCopy">کپی لینک</button></div>');
    m.q("#icsCopy").onclick = function () { window.copyText(res.url); };
    m.q("#icsNew").onclick = async function () {
      var r = await window.api("/api/ics_link", {}, { success: "لینک جدید ساخته شد" });
      if (r) { m.close(); window.showIcsLink(); }
    };
  };

  window.copyText = async function (text) {
    try {
      await navigator.clipboard.writeText(text);
      window.showToast && window.showToast("کپی شد", "success");
    } catch (e) {
      var m = window.wfModal("کپی کنید", '<p class="muted" style="margin-top:0">کپی خودکار ممکن نشد؛ متن انتخاب شده است، Ctrl+C (یا نگه داشتن انگشت و کپی) را بزنید.</p><input class="form-control ltr" id="wfCopyText" readonly value="' + window.escapeHtml(text) + '">');
      var inp = m.q("#wfCopyText");
      setTimeout(function () { inp.focus(); inp.select(); }, 60);
    }
  };
  // ---------- account security ----------
  /** Two-step login and "sign out other devices", for staff and brands alike. */
  window.wfSecurity = async function () {
    var st = await window.api("/api/security_status");
    if (!st) return;
    var s = st.data;
    var m = window.wfModal("امنیت حساب",
      '<div class="wf-card" style="margin:0 0 12px"><h4 style="margin:0 0 6px">رمز عبور</h4>' +
      '<div class="wf-actions" style="justify-content:flex-start"><button type="button" class="wf-btn" id="secPass">تغییر رمز عبور</button></div></div>' +
      '<div class="wf-card" style="margin:0 0 12px"><h4 style="margin:0 0 6px">ورود دومرحله‌ای</h4>' +
      (s.totp_enabled
        ? '<p class="muted" style="margin:0 0 10px">فعال است. هنگام ورود، علاوه بر رمز، کد برنامه‌ی تایید هویت خواسته می‌شود. ' + window.fa(s.backup_left) + ' کد بازیابی استفاده‌نشده دارید.</p>' +
          '<div class="wf-actions" style="justify-content:flex-start"><button type="button" class="wf-btn" id="secCodes">کدهای بازیابی جدید</button><button type="button" class="wf-btn danger" id="secOff">غیرفعال کردن</button></div>'
        : '<p class="muted" style="margin:0 0 10px">با فعال کردن آن، اگر رمزتان لو برود هم کسی بدون گوشی شما وارد حساب نمی‌شود. به یک برنامه مثل Google Authenticator یا Microsoft Authenticator نیاز دارید.</p>' +
          '<div class="wf-actions" style="justify-content:flex-start"><button type="button" class="btn-primary" id="secOn">فعال کردن</button></div>') +
      '</div><div class="wf-card" style="margin:0"><h4 style="margin:0 0 6px">خروج از دستگاه‌های دیگر</h4>' +
      '<p class="muted" style="margin:0 0 10px">اگر گوشی یا لپ‌تاپی گم شده یا روی کامپیوتر دیگری وارد شده‌اید، همه‌ی آن ورودها باطل می‌شود. همین دستگاه وارد می‌ماند.</p>' +
      '<div class="wf-actions" style="justify-content:flex-start"><button type="button" class="wf-btn danger" id="secOut">خروج از همه‌ی دستگاه‌های دیگر</button></div></div>');
    var q = function (sel) { return m.q(sel); };
    if (q("#secPass")) q("#secPass").onclick = function () {
      m.close();
      var w = window.wfModal("تغییر رمز عبور",
        '<label class="wf-label">رمز فعلی<input type="password" class="form-control ltr" id="cpOld" autocomplete="current-password"></label>' +
        '<label class="wf-label">رمز جدید (دست‌کم ۸ نویسه)<input type="password" class="form-control ltr" id="cpNew" autocomplete="new-password"></label>' +
        '<label class="wf-label">تکرار رمز جدید<input type="password" class="form-control ltr" id="cpNew2" autocomplete="new-password"></label>' +
        '<p class="muted" style="margin:0 0 10px">پس از تغییر، دستگاه‌های دیگر از حساب خارج می‌شوند.</p>' +
        '<div class="wf-actions"><button type="button" class="btn-primary" id="cpGo">ذخیره</button></div>');
      w.q("#cpGo").onclick = async function () {
        var res = await window.api("/api/change_password", { current_password: w.q("#cpOld").value, password: w.q("#cpNew").value, password_confirm: w.q("#cpNew2").value }, { success: "رمز عبور عوض شد" });
        if (res) w.close();
      };
    };
    if (q("#secOut")) q("#secOut").onclick = async function () {
      if (window.customConfirm && !(await window.customConfirm("همه‌ی ورودهای این حساب روی دستگاه‌های دیگر باطل شود؟"))) return;
      await window.api("/api/logout_everywhere", {}, { success: "انجام شد" });
    };
    if (q("#secOn")) q("#secOn").onclick = async function () {
      var r = await window.api("/api/twofa_setup", {});
      if (!r) return;
      m.close();
      var d = r.data;
      var w = window.wfModal("فعال کردن ورود دومرحله‌ای",
        '<ol style="margin:0 0 12px;padding-right:18px;line-height:2">' +
        '<li>برنامه‌ی Google Authenticator یا Microsoft Authenticator را روی گوشی باز کنید.</li>' +
        '<li>این کد QR را اسکن کنید (یا کلید زیر را دستی وارد کنید).</li>' +
        '<li>کد ۶ رقمی که برنامه نشان می‌دهد را اینجا بنویسید.</li></ol>' +
        '<div style="display:flex;justify-content:center;margin-bottom:10px"><div style="width:200px;height:200px;background:#fff;padding:8px;border-radius:12px">' + d.qr + '</div></div>' +
        '<label class="wf-label">کلید دستی<input class="form-control ltr" readonly value="' + window.escapeHtml(d.secret.replace(/(.{4})/g, "$1 ").trim()) + '" onclick="this.select()"></label>' +
        '<label class="wf-label">کد ۶ رقمی<input class="form-control ltr" id="secCode" inputmode="numeric" autocomplete="one-time-code" style="text-align:center;letter-spacing:4px"></label>' +
        '<div class="wf-actions"><button type="button" class="btn-primary" id="secConfirm">تایید و فعال کردن</button></div>');
      var svg = w.q("svg"); if (svg) { svg.setAttribute("width", "100%"); svg.setAttribute("height", "100%"); }
      var confirm = async function () {
        var res = await window.api("/api/twofa_enable", { code: w.q("#secCode").value });
        if (!res) return;
        w.close();
        window.wfShowBackupCodes(res.data.backup_codes, true);
      };
      w.q("#secConfirm").onclick = confirm;
      w.q("#secCode").addEventListener("keydown", function (e) { if (e.key === "Enter") confirm(); });
    };
    if (q("#secOff")) q("#secOff").onclick = function () {
      m.close();
      var w = window.wfModal("غیرفعال کردن ورود دومرحله‌ای",
        '<label class="wf-label">رمز عبور<input type="password" class="form-control ltr" id="secPw" autocomplete="current-password"></label>' +
        '<label class="wf-label">کد برنامه یا یکی از کدهای بازیابی<input class="form-control ltr" id="secCode" autocomplete="one-time-code"></label>' +
        '<div class="wf-actions"><button type="button" class="wf-btn danger" id="secConfirm">غیرفعال کن</button></div>');
      w.q("#secConfirm").onclick = async function () {
        var res = await window.api("/api/twofa_disable", { password: w.q("#secPw").value, code: w.q("#secCode").value }, { success: "غیرفعال شد" });
        if (res) { w.close(); window.wfSecurity(); }
      };
    };
    if (q("#secCodes")) q("#secCodes").onclick = async function () {
      var pw = await window.wfPrompt("کدهای بازیابی جدید", { label: "رمز عبور", message: "کدهای قبلی دیگر کار نمی‌کنند.", required: true, ltr: true, password: true });
      if (!pw) return;
      var res = await window.api("/api/twofa_backup_codes", { password: pw });
      if (res) { m.close(); window.wfShowBackupCodes(res.data.backup_codes, false); }
    };
  };

  window.wfShowBackupCodes = function (codes, first) {
    var text = codes.join("\n");
    var w = window.wfModal("کدهای بازیابی",
      (first ? '<p style="margin-top:0;color:var(--success-color);font-weight:600">ورود دومرحله‌ای فعال شد.</p>' : "") +
      '<p class="muted" style="margin-top:0">اگر گوشی‌تان در دسترس نبود، با هر کدام از این کدها یک بار می‌توانید وارد شوید. آن‌ها را جای امنی (بیرون از گوشی) نگه دارید؛ دوباره نمایش داده نمی‌شوند.</p>' +
      '<pre class="ltr" style="background:var(--input-bg, rgba(0,0,0,.05));padding:12px;border-radius:10px;font-size:1rem;line-height:1.8;text-align:center;user-select:all">' + window.escapeHtml(text) + "</pre>" +
      '<div class="wf-actions"><button type="button" class="wf-btn" id="bkCopy">کپی</button><button type="button" class="btn-primary" id="bkDone">ذخیره کردم</button></div>');
    w.q("#bkCopy").onclick = function () { window.copyText(text); };
    w.q("#bkDone").onclick = function () { w.close(); };
  };

  /** For managers: sign a colleague or brand out everywhere (and optionally turn off their two-step login). */
  window.wfResetSecurity = function (kind, id, has2fa) {
    var w = window.wfModal("خروج اجباری از همه‌ی دستگاه‌ها",
      '<p class="muted" style="margin-top:0">همه‌ی ورودهای این حساب روی همه‌ی دستگاه‌ها باطل می‌شود و باید دوباره با رمز وارد شود. برای وقتی که گوشی یا لپ‌تاپ کسی گم شده یا از مجموعه رفته است.</p>' +
      (has2fa ? '<label class="wf-label" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rsOff"> ورود دومرحله‌ای این حساب هم خاموش شود (اگر گوشی‌اش را گم کرده)</label>' : "") +
      '<div class="wf-actions"><button type="button" class="wf-btn" id="rsCancel">انصراف</button><button type="button" class="wf-btn danger" id="rsGo">خروج اجباری</button></div>');
    w.q("#rsCancel").onclick = function () { w.close(); };
    w.q("#rsGo").onclick = async function () {
      var off = w.q("#rsOff") && w.q("#rsOff").checked;
      var r = await window.api("/api/reset_account_security", { kind: kind, id: id, disable_2fa: !!off }, { success: "انجام شد" });
      if (r) { w.close(); if (off && window.loadUsers) window.loadUsers(); }
    };
  };

  /** Links to our own uploads become 7-day share links, so they also open for people without an account. */
  window.wfCopyLink = async function (url) {
    if (/\/uploads\/[^/?#]+/.test(url || "")) {
      var r = await window.api("/api/share_file_link", { url: url }, { quiet: true });
      if (r && r.url) {
        await window.copyText(r.url);
        window.showToast && window.showToast("لینک ۷ روزه کپی شد؛ برای کسی که حساب ندارد هم باز می‌شود", "success");
        return;
      }
    }
    window.copyText(url);
  };
})();
