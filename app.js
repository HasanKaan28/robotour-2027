/* Robotour 2027 dosyası: küçük etkileşimler (build adımı yok, file:// ile çalışır). */
(function () {
  "use strict";

  /* Görsel yüklenmezse: açıklama + kaynak bağlantısı göster */
  function imgFallback(img) {
    if (img.dataset.failed) return;
    img.dataset.failed = "1";
    var box = document.createElement("div");
    box.className = "img-fail";
    var label = img.getAttribute("alt") || "Görsel";
    var src = img.getAttribute("src");
    box.innerHTML = "<span></span>";
    box.firstChild.textContent = label + ": görsel yüklenemedi. ";
    var a = document.createElement("a");
    a.href = src; a.target = "_blank"; a.rel = "noopener";
    a.textContent = "Kaynakta aç";
    box.firstChild.appendChild(a);
    var parentLink = img.closest("a");
    if (parentLink) {
      parentLink.replaceWith(box);
    } else {
      img.replaceWith(box);
    }
  }
  document.querySelectorAll("img[src]:not(#lb-img)").forEach(function (img) {
    img.addEventListener("error", function () { imgFallback(img); });
    if (img.complete && img.naturalWidth === 0 && img.getAttribute("loading") !== "lazy") imgFallback(img);
  });

  /* Adresle (#bolum) açılınca yazı tipleri yüklendikten sonra hedefe yeniden kaydır */
  if (location.hash.length > 1 && document.fonts && document.fonts.ready) {
    var target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    var startY = window.scrollY;
    if (target) document.fonts.ready.then(function () {
      if (Math.abs(window.scrollY - startY) < 50) target.scrollIntoView();
    });
  }

  /* Aktif bölümü navigasyonda işaretle */
  var navLinks = Array.prototype.slice.call(document.querySelectorAll(".nav a"));
  var byId = {};
  navLinks.forEach(function (a) { byId[a.getAttribute("href").slice(1)] = a; });
  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && byId[e.target.id]) {
          navLinks.forEach(function (a) { a.classList.remove("is-active"); a.removeAttribute("aria-current"); });
          byId[e.target.id].classList.add("is-active");
          byId[e.target.id].setAttribute("aria-current", "true");
          var nav = document.querySelector(".nav");
          var link = byId[e.target.id];
          if (nav.scrollWidth > nav.clientWidth) {
            nav.scrollTo({ left: link.offsetLeft - 20, behavior: "auto" });
          }
        }
      });
    }, { rootMargin: "-45% 0px -50% 0px" });
    Object.keys(byId).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) io.observe(el);
    });
  }

  /* Lightbox: galeri bağlantıları JS yoksa yeni sekmede açılır */
  var dlg = document.getElementById("lightbox");
  var shots = Array.prototype.slice.call(document.querySelectorAll("a.lb"));
  var current = -1, opener = null;
  var lbImg = document.getElementById("lb-img");
  var lbCap = document.getElementById("lb-cap");
  var lbOpen = document.getElementById("lb-open");

  function show(i) {
    current = (i + shots.length) % shots.length;
    var a = shots[current];
    var img = a.querySelector("img");
    lbImg.src = a.href;
    lbImg.alt = img ? img.alt : "";
    lbCap.textContent = a.dataset.caption + " (" + (current + 1) + "/" + shots.length + ")";
    lbOpen.href = a.href;
  }
  if (dlg && typeof dlg.showModal === "function") {
    shots.forEach(function (a, i) {
      a.addEventListener("click", function (ev) {
        ev.preventDefault();
        opener = a;
        show(i);
        dlg.showModal();
        document.getElementById("lb-close").focus();
      });
    });
    document.getElementById("lb-prev").addEventListener("click", function () { show(current - 1); });
    document.getElementById("lb-next").addEventListener("click", function () { show(current + 1); });
    document.getElementById("lb-close").addEventListener("click", function () { dlg.close(); });
    dlg.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowRight") { ev.preventDefault(); show(current + 1); }
      if (ev.key === "ArrowLeft") { ev.preventDefault(); show(current - 1); }
    });
    dlg.addEventListener("click", function (ev) { if (ev.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () {
      lbImg.removeAttribute("src");
      if (opener) opener.focus();
    });
  }

  /* Sepet filtresi */
  var filterBtns = Array.prototype.slice.call(document.querySelectorAll(".filter-btn"));
  var rows = Array.prototype.slice.call(document.querySelectorAll("#basket-table tbody tr"));
  var status = document.getElementById("filter-status");
  var foot = document.querySelector("#basket-table tfoot");
  function applyFilter(group) {
    var shown = 0;
    rows.forEach(function (tr) {
      var g = tr.dataset.group;
      var ok = group === "all" || g === group;
      tr.hidden = !ok;
      if (ok) shown++;
    });
    filterBtns.forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.filter === group)); });
    var foots = foot ? foot.querySelectorAll("tr") : [];
    Array.prototype.forEach.call(foots, function (tr) {
      tr.hidden = !(group === "all" ? tr.dataset.group === "all" : tr.dataset.group === group);
    });
    var labels = { all: "tüm kalemler", bosna: "Bosna'dan alınacaklar", yurtdisi: "yurt dışından alınacaklar", sonra: "sonra eklenebilecekler" };
    if (status) status.textContent = shown + " kalem gösteriliyor (" + labels[group] + ").";
  }
  filterBtns.forEach(function (b) {
    b.addEventListener("click", function () { applyFilter(b.dataset.filter); });
  });
  if (filterBtns.length) applyFilter("all");
})();
