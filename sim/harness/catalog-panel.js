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
  const i18n = ctx.i18n || null;
  const en = () => !!(i18n && i18n.isEn());
  const trEn = (tr, enTxt) => (en() ? enTxt : tr);
  const money = (v) => (i18n ? i18n.fmtKM(v) : fmtKM(v));
  const items = CATD.items || [];
  const tot = CATD.totals_site || {};
  const T = catalogTotals(CATD);
  const state = { q: '', cat: '', mnt: false };

  const specLabel = (k) => (en() && i18n.CAT_SPEC_EN[k]) || SPEC_TR[k] || k;
  const otherLabel = (k) => (en() && i18n.CAT_OTHER_EN[k]) || OTHER_TR[k] || k;
  const curLabel = (k) => (en() && i18n.CAT_CUR_EN[k]) || CUR_TR[k] || k;
  const levelLabel = (lv) => (en() && i18n.LEVEL_EN[lv]) || LEVEL_TR[lv] || lv;
  const catLabel = (c) => (en() && i18n.CAT_CATEGORY_EN[c]) || c;
  const groupLabel = (id, trName) => (en() && i18n.CAT_GROUP_EN[id]) || trName || id;
  const groupNameMap = () => Object.fromEntries((CATD.order_groups || []).map((g) => [g.id, groupLabel(g.id, g.name_tr)]));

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
          parts.push(curLabel(kk) + ' ' + (typeof vv === 'number' ? ctx.ui.fmt(vv, vv < 1 ? 3 : 2).replace(/0+$/, '').replace(/[,.]$/, '') + (k === 'current_a' ? ' A' : ' W') : vv));
        }
        if (v.note) parts.push(v.note);
        if (v.level) parts.push('(' + levelLabel(v.level).toLowerCase() + ')');
        txt = parts.join(', ');
      } else txt = String(v);
      out.push('<dt>' + esc(specLabel(k)) + '</dt><dd>' + esc(txt) + '</dd>');
    }
    for (const [k, v] of Object.entries(sp.other || {})) if (v != null && v !== '') out.push('<dt>' + esc(otherLabel(k)) + '</dt><dd>' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</dd>');
    return out.join('');
  };

  const linkHtml = (u, label) => { const s = safeUrl(u); return s ? '<a href="' + esc(s) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + '</a>' : ''; };
  const priceTxt = (it) => (it.price_km != null ? money(it.price_km) + ' KM' : it.price_km_text ? esc(en() ? it.price_km_text.replace(/,/g, '.') : it.price_km_text) + ' KM' : trEn('fiyat yok', 'no price'));
  const mountedTxt = (m) => (m === true ? trEn('robotta', 'on robot') : m === 'payload' ? trEn('yük (organizatör verir)', 'payload (organizer provides)') : trEn('robot dışında', 'off-robot'));

  const $ = (id) => body.querySelector('#' + id);
  const blob = new Map(items.map((it) => {
    const enArr = (i18n && i18n.CAT_ITEM_EN[it.id]) || [];
    return [it.id, [it.name_tr, it.category, it.hazirlik, it.note_site, ...enArr, it.bom_no, JSON.stringify(it.specs || {}), (it.part_ids || []).join(' ')].join(' ').toLocaleLowerCase('tr')];
  }));

  function filter() {
    const qEl = $('mHarnessQ'), cEl = $('mHarnessCat'), mEl = $('mHarnessMnt'), cntEl = $('mHarnessCnt');
    if (!qEl || !cEl || !mEl || !cntEl) return;
    state.q = qEl.value; state.cat = cEl.value; state.mnt = mEl.checked;
    const q = state.q.trim().toLocaleLowerCase(en() ? 'en' : 'tr'), cat = state.cat, mnt = state.mnt;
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
    cntEl.textContent = en() ? (n + ' / ' + items.length + ' rows shown') : (n + ' / ' + items.length + ' satır gösteriliyor');
  }

  function render() {
    const openIds = new Set([...body.querySelectorAll('.m-harness-it[open]')].map((d) => d.dataset.id));
    const groupName = groupNameMap();
    const cats = CATD.categories || [...new Set(items.map((i) => i.category))];
    const itemHtml = (it) => {
      const cables = hooks.cablesFor(it);
      const lv = it.level || 'estimate';
      const show = it.mounted === true || it.mounted === 'payload';
      const ds = (it.datasheet || []).map((u, i) => linkHtml(u, trEn('Belge ', 'Doc ') + (i + 1))).filter(Boolean).join(' · ');
      const enIt = en() ? i18n.CAT_ITEM_EN[it.id] : null;
      const nm = enIt && enIt[0] ? enIt[0] : it.name_tr;
      const haz = enIt && enIt[1] !== undefined ? enIt[1] : it.hazirlik;
      const nSite = enIt && enIt[2] ? enIt[2] : it.note_site;
      return '<details class="m-harness-it" data-id="' + esc(it.id) + '"' + (openIds.has(it.id) ? ' open' : '') + '><summary>' +
        '<span class="m-harness-nm">' + esc(nm) + (it.qty > 1 ? ' <small>× ' + esc(it.qty) + '</small>' : '') + '</span>' +
        '<span class="m-harness-pr">' + priceTxt(it) + '</span>' +
        '<span class="m-harness-lv m-harness-lv-' + esc(lv) + '">' + esc(levelLabel(lv)) + '</span>' +
        '</summary><div class="m-harness-ib">' +
        '<dl>' +
        (it.bom_no ? '<dt>BOM</dt><dd>#' + esc(it.bom_no) + '</dd>' : '') +
        '<dt>' + trEn('Kategori', 'Category') + '</dt><dd>' + esc(catLabel(it.category)) + '</dd>' +
        '<dt>' + trEn('Sipariş', 'Order') + '</dt><dd>' + esc(groupName[it.order_group] || it.order_group) + (it.optional ? trEn(' (isteğe bağlı)', ' (optional)') : '') + '</dd>' +
        '<dt>' + trEn('Yer', 'Location') + '</dt><dd>' + esc(mountedTxt(it.mounted)) + '</dd>' +
        (it.price_text_site ? '<dt>' + trEn('Site fiyatı', 'Site price') + '</dt><dd>' + esc(it.price_text_site) + '</dd>' : '') +
        (it.price_km_approx ? '<dt>' + trEn('Yaklaşık', 'Approx.') + '</dt><dd>' + esc(en() ? String(it.price_km_approx).replace(/,/g, '.') : it.price_km_approx) + '</dd>' : '') +
        specRows(it.specs) +
        '</dl>' +
        (haz ? '<p class="m-harness-hz"><b>' + trEn('Hazırlık:', 'Prep note:') + '</b> ' + esc(haz) + '</p>' : '') +
        (nSite ? '<p class="note">' + trEn('Site notu: ', 'Site note: ') + esc(nSite) + '</p>' : '') +
        '<p class="m-harness-ln">' + [linkHtml(it.link, trEn('Satıcı sayfası', 'Vendor page')), ds].filter(Boolean).join(' · ') + '</p>' +
        (cables.length ? '<p class="m-harness-cb">' + trEn('Kablolar:', 'Cables:') + ' ' + cables.map((id) => '<button type="button" class="tb m-harness-mini" data-cable="' + esc(id) + '">' + esc(id) + '</button>').join(' ') + '</p>' : '') +
        (show ? '<p><button type="button" class="tb m-harness-mini" data-show="' + esc(it.id) + '">' + trEn('3D\'de göster', 'Show in 3D') + '</button> <span class="m-harness-showst" aria-live="polite"></span></p>' : '') +
        '</div></details>';
    };

    const totRows = T.rows.filter((r) => r.site != null).map((r) =>
      '<div class="stat"><b>' + esc(groupName[r.id] || r.name) + '</b><span>' + money(r.site) + ' KM' + (r.match === false ? ' <i class="m-harness-bad" title="' + trEn('Satırların toplamı farklı', 'Line sum differs') + '">(' + trEn('satırlar ', 'lines ') + money(r.sum) + ')</i>' : '') + '</span></div>').join('');
    const srcName = trEn(CATD.source || 'site', CATD.source && CATD.source.includes('en_iyi_robot') ? 'en_iyi_robot.html#parcalar (prices snapshot 9 Dec 2026; unverified by checkout/inquiry)' : (CATD.source || 'site'));
    const feeHtml = (CATD.fee_lines || []).map((f) => {
      const enFee = en() ? i18n.FEE_LINE_EN[f.name_tr] : null;
      const fnm = enFee ? enFee[0] : f.name_tr;
      const fnt = enFee && enFee[1] ? enFee[1] : f.note_site;
      const pTxt = f.price_km != null ? money(f.price_km) : esc(en() ? String(f.price_km_text || '?').replace(/,/g, '.') : (f.price_km_text || '?'));
      return '<li>' + esc(groupName[f.order_group] || f.order_group) + ': ' + esc(fnm) + ', ' + pTxt + ' KM' + (fnt ? ' <small>(' + esc(fnt) + ')</small>' : '') + '</li>';
    }).join('');
    const vatHtml = (en() ? i18n.VAT_NOTES_EN : (CATD.vat_notes || []).map((v) => v.text_tr)).map((txt) => '<p class="note">' + esc(txt) + '</p>').join('');
    const nolinkList = en() ? i18n.NOLINK_NOTES_EN : (CATD.nolink_notes || []);
    const nolinkHtml = nolinkList.length ? '<details class="m-harness-ft"><summary>' + trEn('Linki bulunamayanlar', 'Items without vendor links') + '</summary>' + nolinkList.map((t) => '<p class="note">' + esc(t) + '</p>').join('') + '</details>' : '';

    body.innerHTML =
      '<p class="note">' + trEn('Robottaki ve robot dışındaki her malzeme (' + items.length + ' satır). Fiyatlar ' + srcName + '. Tahmin olan değerler “Tahmin” etiketli.', 'All on-robot and off-robot BOM rows (' + items.length + ' rows). Prices from ' + srcName + '. Estimated values are tagged "Estimate".') + '</p>' +
      '<div class="stats m-harness-tot">' +
      '<div class="stat w2 ok"><b>' + trEn('Linkli toplam (site)', 'Linked total (site)') + '</b><span>' + money(tot.linked) + ' KM</span></div>' +
      totRows +
      '<div class="stat"><b>' + trEn('İthalat toplamı', 'Import total') + '</b><span>' + money(tot.import_total) + ' KM</span></div>' +
      '<div class="stat"><b>' + trEn('Linksiz (yaklaşık)', 'Unlinked (approx.)') + '</b><span>≈ ' + money(tot.nolink_approx) + ' KM</span></div>' +
      '<div class="stat w2"><b>' + trEn('Tahminli genel toplam', 'Estimated grand total') + '</b><span>≈ ' + money(tot.with_estimate_approx) + ' KM</span></div>' +
      '</div>' +
      '<div class="form two m-harness-flt">' +
      '<label class="wide">' + trEn('Ara', 'Search') + '<input type="text" id="mHarnessQ" placeholder="' + trEn('ad, özellik, not…', 'name, spec, note…') + '" aria-label="' + trEn('Katalogda ara', 'Search catalog') + '"></label>' +
      '<label>' + trEn('Kategori', 'Category') + '<select id="mHarnessCat" aria-label="' + trEn('Kategori', 'Category') + '"><option value="">' + trEn('Tümü', 'All') + '</option>' + cats.map((c) => '<option value="' + esc(c) + '">' + esc(catLabel(c)) + '</option>').join('') + '</select></label>' +
      '<label class="chk2"><input type="checkbox" id="mHarnessMnt"> ' + trEn('Yalnız robottakiler', 'Mounted on robot only') + '</label>' +
      '</div>' +
      '<p class="note" id="mHarnessCnt" aria-live="polite"></p>' +
      '<div id="mHarnessList">' + cats.map((c) => {
        const L = items.filter((i) => i.category === c);
        return L.length ? '<h3 data-cat="' + esc(c) + '">' + esc(catLabel(c)) + '</h3>' + L.map(itemHtml).join('') : '';
      }).join('') + '</div>' +
      '<details class="m-harness-ft"><summary>' + trEn('Ücret satırları (kargo, gümrük, KDV)', 'Fee lines (shipping, customs, VAT)') + '</summary><ul>' + feeHtml + '</ul></details>' +
      '<details class="m-harness-ft"><summary>' + trEn('KDV uyarıları', 'VAT notes') + '</summary>' + vatHtml + '</details>' +
      nolinkHtml;

    $('mHarnessQ').value = state.q;
    $('mHarnessCat').value = state.cat;
    $('mHarnessMnt').checked = state.mnt;
    $('mHarnessQ').addEventListener('input', filter);
    $('mHarnessCat').addEventListener('change', filter);
    $('mHarnessMnt').addEventListener('change', filter);
    filter();
  }

  body.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.show) {
      const it = items.find((i) => i.id === b.dataset.show), r = hooks.showItem(it);
      const st = b.parentElement.querySelector('.m-harness-showst');
      if (st) st.textContent = r.n ? trEn(r.n + ' parça işaretlendi (pembe kutu, 8 sn)', r.n + ' part(s) highlighted (pink box, 8 s)') : trEn('Bu parça şu anki yerleşimde yok', 'Part not in current layout');
    } else if (b.dataset.cable) hooks.showCable(b.dataset.cable);
  });
  render();
  return { totals: T, filter, render };
}
