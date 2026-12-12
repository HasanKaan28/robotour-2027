// "Katalog" panel: every BOM row of models/catalog.json (mounted or not), with search,
// category filter, specs, prices, links, preparation notes and a "3D'de göster" button.
//
// catalog.json is data from the repo but is still treated as untrusted: every string is
// escaped, attributes are double-quoted, and only https:// links become anchors.

const LEVEL_TR = { datasheet: 'Datasheet', distributor: 'Satıcı verisi', estimate: 'Tahmin' };
// catalog specs.other keys
const OTHER_TR = { contacts: 'Kontaklar', size: 'Boyut', section: 'Kesit', connector: 'Konnektör', firmware: 'Yazılım', mass_kg: 'Kütle (kg)', mass_note: 'Kütle notu', capacity_ah: 'Kapasite (Ah)', config: 'Yapılandırma', output: 'Çıkış', capacity: 'Kapasite', io: 'Giriş/çıkış', polarity: 'Kutup', coil: 'Bobin', spl: 'Ses basıncı', power: 'Güç', load: 'Yük', content: 'İçerik', compute: 'İşlem gücü' };
const SPEC_TR = { interface: 'Arayüz', voltage: 'Gerilim', current_a: 'Akım', power_w: 'Güç', rate: 'Hız/oran', range: 'Menzil', fov: 'Görüş', ip: 'Koruma', rating: 'Değer', efficiency: 'Verim', note: 'Not' };
const CUR_TR = { idle: 'boşta', typ: 'tipik', peak: 'tepe', start: 'başlangıç', coil: 'bobin' };

// Turkish money format: 1.301,14
export function fmtKM(v) {
  if (v == null || !isFinite(v)) return '-';
  const s = (Math.round(v * 100) / 100).toFixed(2), [i, d] = s.split('.');
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d;
}

export const safeUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"<>]+$/.test(u) ? u : null);

// Sums per order group (items + fee lines) compared with the site's totals.
export function catalogTotals(CATD) {
  const groups = {};
  for (const g of CATD.order_groups || []) groups[g.id] = { id: g.id, name: g.name_tr, site: g.total_km_site, sum: 0, n: 0, optional: !!g.optional };
  for (const it of CATD.items || []) { const g = groups[it.order_group]; if (g && isFinite(it.price_km) && it.price_km != null) { g.sum += it.price_km; g.n++; } }
  for (const f of CATD.fee_lines || []) { const g = groups[f.order_group]; if (g && isFinite(f.price_km) && f.price_km != null) g.sum += f.price_km; }
  const rows = Object.values(groups).map((g) => ({ ...g, sum: Math.round(g.sum * 100) / 100, match: g.site == null ? null : Math.abs(g.sum - g.site) < 0.015 }));
  return { rows, ok: rows.every((r) => r.match !== false) };
}

export function buildCatalogPanel(ctx, body, CATD, hooks) {
  const esc = (s) => ctx.ui.esc(s == null ? '' : String(s));
  const items = CATD.items || [];
  const groupName = Object.fromEntries((CATD.order_groups || []).map((g) => [g.id, g.name_tr]));
  const tot = CATD.totals_site || {};
  const T = catalogTotals(CATD);

  const specRows = (sp) => {
    if (!sp) return '';
    const out = [];
    for (const k of Object.keys(SPEC_TR)) {
      const v = sp[k]; if (v == null || v === '') continue;
      let txt;
      if (typeof v === 'object') {
        const parts = [];
        for (const [kk, vv] of Object.entries(v)) {
          if (kk === 'level' || kk === 'note' || vv == null) continue;
          parts.push((CUR_TR[kk] || kk) + ' ' + (typeof vv === 'number' ? ctx.ui.fmt(vv, vv < 1 ? 3 : 2).replace(/0+$/, '').replace(/,$/, '') + (k === 'current_a' ? ' A' : ' W') : vv));
        }
        if (v.note) parts.push(v.note);
        if (v.level) parts.push('(' + (LEVEL_TR[v.level] || v.level).toLowerCase() + ')');
        txt = parts.join(', ');
      } else txt = String(v);
      out.push('<dt>' + esc(SPEC_TR[k]) + '</dt><dd>' + esc(txt) + '</dd>');
    }
    for (const [k, v] of Object.entries(sp.other || {})) if (v != null && v !== '') out.push('<dt>' + esc(OTHER_TR[k] || k) + '</dt><dd>' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</dd>');
    return out.join('');
  };

  const linkHtml = (u, label) => { const s = safeUrl(u); return s ? '<a href="' + esc(s) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + '</a>' : ''; };
  const priceTxt = (it) => (it.price_km != null ? fmtKM(it.price_km) + ' KM' : it.price_km_text ? esc(it.price_km_text) + ' KM' : 'fiyat yok');
  const mountedTxt = (m) => (m === true ? 'robotta' : m === 'payload' ? 'yük (organizatör verir)' : 'robot dışında');

  function itemHtml(it) {
    const cables = hooks.cablesFor(it);
    const lv = it.level || 'estimate';
    const show = it.mounted === true || it.mounted === 'payload';
    const ds = (it.datasheet || []).map((u, i) => linkHtml(u, 'Belge ' + (i + 1))).filter(Boolean).join(' · ');
    return '<details class="m-harness-it" data-id="' + esc(it.id) + '"><summary>' +
      '<span class="m-harness-nm">' + esc(it.name_tr) + (it.qty > 1 ? ' <small>× ' + esc(it.qty) + '</small>' : '') + '</span>' +
      '<span class="m-harness-pr">' + priceTxt(it) + '</span>' +
      '<span class="m-harness-lv m-harness-lv-' + esc(lv) + '">' + esc(LEVEL_TR[lv] || lv) + '</span>' +
      '</summary><div class="m-harness-ib">' +
      '<dl>' +
      (it.bom_no ? '<dt>BOM</dt><dd>#' + esc(it.bom_no) + '</dd>' : '') +
      '<dt>Kategori</dt><dd>' + esc(it.category) + '</dd>' +
      '<dt>Sipariş</dt><dd>' + esc(groupName[it.order_group] || it.order_group) + (it.optional ? ' (isteğe bağlı)' : '') + '</dd>' +
      '<dt>Yer</dt><dd>' + esc(mountedTxt(it.mounted)) + '</dd>' +
      (it.price_text_site ? '<dt>Site fiyatı</dt><dd>' + esc(it.price_text_site) + '</dd>' : '') +
      (it.price_km_approx ? '<dt>Yaklaşık</dt><dd>' + esc(it.price_km_approx) + '</dd>' : '') +
      specRows(it.specs) +
      '</dl>' +
      (it.hazirlik ? '<p class="m-harness-hz"><b>Hazırlık:</b> ' + esc(it.hazirlik) + '</p>' : '') +
      (it.note_site ? '<p class="note">Site notu: ' + esc(it.note_site) + '</p>' : '') +
      '<p class="m-harness-ln">' + [linkHtml(it.link, 'Satıcı sayfası'), ds].filter(Boolean).join(' · ') + '</p>' +
      (cables.length ? '<p class="m-harness-cb">Kablolar: ' + cables.map((id) => '<button type="button" class="tb m-harness-mini" data-cable="' + esc(id) + '">' + esc(id) + '</button>').join(' ') + '</p>' : '') +
      (show ? '<p><button type="button" class="tb m-harness-mini" data-show="' + esc(it.id) + '">3D\'de göster</button> <span class="m-harness-showst" aria-live="polite"></span></p>' : '') +
      '</div></details>';
  }

  const cats = CATD.categories || [...new Set(items.map((i) => i.category))];
  const totRows = T.rows.filter((r) => r.site != null).map((r) =>
    '<div class="stat' + (r.optional ? '' : '') + '"><b>' + esc(r.name) + '</b><span>' + fmtKM(r.site) + ' KM' + (r.match === false ? ' <i class="m-harness-bad" title="Satırların toplamı farklı">(satırlar ' + fmtKM(r.sum) + ')</i>' : '') + '</span></div>').join('');
  body.innerHTML =
    '<p class="note">Robottaki ve robot dışındaki her malzeme (' + items.length + ' satır). Fiyatlar ' + esc(CATD.source || 'site') + '. Tahmin olan değerler “Tahmin” etiketli.</p>' +
    '<div class="stats m-harness-tot">' +
    '<div class="stat w2 ok"><b>Linkli toplam (site)</b><span>' + fmtKM(tot.linked) + ' KM</span></div>' +
    totRows +
    '<div class="stat"><b>İthalat toplamı</b><span>' + fmtKM(tot.import_total) + ' KM</span></div>' +
    '<div class="stat"><b>Linksiz (yaklaşık)</b><span>≈ ' + fmtKM(tot.nolink_approx) + ' KM</span></div>' +
    '<div class="stat w2"><b>Tahminli genel toplam</b><span>≈ ' + fmtKM(tot.with_estimate_approx) + ' KM</span></div>' +
    '</div>' +
    '<div class="form two m-harness-flt">' +
    '<label class="wide">Ara<input type="text" id="mHarnessQ" placeholder="ad, özellik, not…" aria-label="Katalogda ara"></label>' +
    '<label>Kategori<select id="mHarnessCat" aria-label="Kategori"><option value="">Tümü</option>' + cats.map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('') + '</select></label>' +
    '<label class="chk2"><input type="checkbox" id="mHarnessMnt"> Yalnız robottakiler</label>' +
    '</div>' +
    '<p class="note" id="mHarnessCnt" aria-live="polite"></p>' +
    '<div id="mHarnessList">' + cats.map((c) => {
      const L = items.filter((i) => i.category === c);
      return L.length ? '<h3 data-cat="' + esc(c) + '">' + esc(c) + '</h3>' + L.map(itemHtml).join('') : '';
    }).join('') + '</div>' +
    '<details class="m-harness-ft"><summary>Ücret satırları (kargo, gümrük, KDV)</summary><ul>' +
    (CATD.fee_lines || []).map((f) => '<li>' + esc(groupName[f.order_group] || f.order_group) + ': ' + esc(f.name_tr) + ', ' + (f.price_km != null ? fmtKM(f.price_km) : esc(f.price_km_text || '?')) + ' KM' + (f.note_site ? ' <small>(' + esc(f.note_site) + ')</small>' : '') + '</li>').join('') + '</ul></details>' +
    '<details class="m-harness-ft"><summary>KDV uyarıları</summary>' + (CATD.vat_notes || []).map((v) => '<p class="note">' + esc(v.text_tr) + '</p>').join('') + '</details>' +
    ((CATD.nolink_notes || []).length ? '<details class="m-harness-ft"><summary>Linki bulunamayanlar</summary>' + CATD.nolink_notes.map((t) => '<p class="note">' + esc(t) + '</p>').join('') + '</details>' : '');

  const $ = (id) => body.querySelector('#' + id);
  const blob = new Map(items.map((it) => [it.id, [it.name_tr, it.category, it.hazirlik, it.note_site, it.bom_no, JSON.stringify(it.specs || {}), (it.part_ids || []).join(' ')].join(' ').toLocaleLowerCase('tr')]));
  function filter() {
    const q = $('mHarnessQ').value.trim().toLocaleLowerCase('tr'), cat = $('mHarnessCat').value, mnt = $('mHarnessMnt').checked;
    let n = 0;
    for (const el of body.querySelectorAll('.m-harness-it')) {
      const it = items.find((i) => i.id === el.dataset.id);
      const ok = (!cat || it.category === cat) && (!mnt || it.mounted === true) && (!q || blob.get(it.id).includes(q));
      el.hidden = !ok; if (ok) n++;
    }
    for (const h of body.querySelectorAll('h3[data-cat]')) {
      let any = false; for (let e = h.nextElementSibling; e && e.classList.contains('m-harness-it'); e = e.nextElementSibling) if (!e.hidden) { any = true; break; }
      h.hidden = !any;
    }
    $('mHarnessCnt').textContent = n + ' / ' + items.length + ' satır gösteriliyor';
  }
  $('mHarnessQ').addEventListener('input', filter);
  $('mHarnessCat').addEventListener('change', filter);
  $('mHarnessMnt').addEventListener('change', filter);
  body.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.show) {
      const it = items.find((i) => i.id === b.dataset.show), r = hooks.showItem(it);
      const st = b.parentElement.querySelector('.m-harness-showst');
      if (st) st.textContent = r.n ? r.n + ' parça işaretlendi (pembe kutu, 8 sn)' : 'Bu parça şu anki yerleşimde yok';
    } else if (b.dataset.cable) hooks.showCable(b.dataset.cable);
  });
  filter();
  return { totals: T, filter };
}
