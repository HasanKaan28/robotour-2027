// sim/race/report.js - Turkish texts for the race module: judge-log lines, end reasons, the end-of-run
// report card and "what to prepare / test in real life" suggestions. Pure functions; callers escape
// nothing themselves: cardHtml() escapes every string it inserts (esc from ctx.ui).

export const PHASE_TR = {
  service: 'Servis alanında', to_load: 'Yükleme noktasına gidiyor', at_load: 'Yükleniyor (hakem)', to_unload: 'Boşaltma noktasına gidiyor',
  at_unload: 'Boşaltılıyor (hakem)', after_delivery: 'Teslimat bitti, karar bekleniyor', to_load2: 'İkinci yüklemeye gidiyor', at_load2: 'İkinci yükleme',
  to_unload2: 'İkinci boşaltmaya gidiyor', at_unload2: 'İkinci boşaltma', returning: 'Servis alanına dönüyor', ended: 'Deneme bitti'
};
export const STAGE_TR = {
  enter_autonomous: 'Otonom alana giriş', reach_loading: 'Yükleme bölgesine varış', loaded: 'Yük alındı', reach_unloading: 'Boşaltma bölgesine varış',
  unloaded: 'Yük indirildi', return_service_after_delivery: 'Teslimattan sonra servis alanına dönüş', repeat_delivery_complete: 'İkinci teslimat (tam)',
  return_to_first_loading_only: 'Yalnız yüklemeye geri dönüş'
};
export const REASON_TR = {
  completed: ['Görev tamamlandı', 'Robot teslimattan sonra servis alanına döndü.'],
  time_up: ['Süre doldu', '60 dakikalık tur süresi bitti; kazanılan puanlar korunur.'],
  stalled: ['Robot takıldı, takım aldı', 'Robot uzun süre 1 m bile ilerlemedi; takım robotu alandan çıkardı (süre sınırı tahmin: hakem uygulaması; kural metni yalnız servis alanında ve yarı otonom şeritte müdahaleye izin verir, orada robot başa taşınıp devam eder). Puan cezası yok, deneme biter.'],
  traffic_block: ['Trafiği engelledi', 'Başka bir robotun yolunu kapattı ve suçlamadan sonra 60 saniyede ±1 m alanından çıkmadı; kural gereği durduruldu ve takım robotu çıkardı.'],
  off_path: ['Yoldan çıktı (-5)', 'Robot park yolunun dışına çıktı; -5 puan, deneme biter ve takım robotu alır (kural). Yol sınırı haritadan tahmin edildiği için karar tahminidir.'],
  obstacle_contact: ['Engele temas (-5)', 'Robot bir engele dokundu (insan, kutu, bank, başka robot); deneme bitti.'],
  estop_used: ['Acil stop kullanıldı (-5)', 'Acil stop basıldı; deneme bitti. Uzaktan durdurmanın da acil stop sayılması (-5) tahmindir: kural metni bunu açık yazmaz.'],
  left_competition_polygon: ['Yarışma alanından çıktı (-5, tahmin)', 'Robot yarışma çokgeninin dışına çıktı; acil stop ile durduruldu. -5 puan, kuraldaki "yoldan çıkma gibi" ifadesinden türetildi (tahmin).'],
  voluntary_stop_with_indication: ['Robot kendini durdurdu', 'Robot durup bunu bildirdi (ceza yok, deneme biter).'],
  false_accusation_3rd: ['Üçüncü yanlış suçlama', 'Takımımız üçüncü kez haksız trafik engeli bildirdi; kural gereği robotumuz durduruldu.'],
  team_gave_up: ['Takım yeniden başlatamadı', 'Takım robotu başa taşıdı ama otonomi yeniden başlatılamadı; deneme bitti.'],
  stopped: ['Test durduruldu', 'Test kullanıcı tarafından durduruldu.'],
  drive_off: ['Sürüş bitirildi', 'Sürüş modu kapatıldı; test durdu.']
};
const EV_TR = {
  round_start: () => 'Tur başladı: yükleme yeri açıklandı, 60 dakika saat çalışıyor',
  qr_loading_entered: (d) => 'Takım yükleme QR kodunu girdi' + (d.wrong ? ' (YANLIŞ: boşaltma kodu girildi)' : ''),
  enter_semi: () => 'Yarı otonom şeride girdi',
  enter_autonomous: (d) => (d.again ? 'Yeniden otonom alanda' : 'Otonom alana girdi (+' + (d.points || 0) + ')'),
  zone_enter: (d) => ({ L: 'Yükleme bölgesine girdi', U: 'Boşaltma bölgesine girdi', S: 'Servis alanına girdi' + (d.phase === 'to_load2' || d.phase === 'to_unload2' ? ' (tekrar teslimat sürüyor, dönüş puanı yok)' : '') }[d.zone] || 'Bölgeye girdi'),
  team_intervention: (d) => 'Takım müdahalesi ' + (d.n || '') + ': robot ' + (d.zone === 'SEMI' ? 'yarı otonom şeritten taşındı' : 'servis alanında ele alındı') + ', ' + String(d.hold_s || 0).replace('.', ',') + ' s sonra yeniden başlar (süre tahmin, ceza yok)' + (d.restart_moved_m > 0 ? '; Home dolu, ' + String(d.restart_moved_m).replace('.', ',') + ' m ötede başlar' : ''),
  arrival_signal: (d) => 'Varış sinyali (' + ({ L: 'yükleme', U: 'boşaltma', S: 'servis' }[d.zone] || d.zone) + ')' + (d.inside ? '' : ': bölge DIŞINDA, puan yok'),
  load_done: (d) => (d.n > 1 ? 'İkinci yük yerleştirildi' : 'Hakem yükü yerleştirdi'),
  qr_unloading_entered: () => 'Organizatör boşaltma QR kodunu girdi ve "tamam" girişine bastı',
  unload_done: (d) => (d.n > 1 ? 'İkinci yük indirildi, "tamam" girişine basıldı' : 'Hakem yükü indirdi, "tamam" girişine bastı'),
  repeat_decision: (d) => 'Tekrar teslimat kararı: ' + (d.repeat ? 'evet' : 'hayır'),
  return_service: (d) => 'Servis alanına döndü (+' + (d.points || 0) + ')',
  penalty: (d) => 'Ceza: ' + ((REASON_TR[d.id] || [d.id])[0]) + (d.with ? ' (' + d.with + ')' : ''),
  estop: () => 'ACİL STOP',
  voluntary_stop: () => 'Robot durup bildirdi',
  attempt_end: (d) => 'Deneme bitti: ' + ((REASON_TR[d.reason] || [d.reason])[0]),
  round_end: (d) => 'Tur sonu: ' + d.score + ' puan (sonuç tablosundaki gibi, ceza düşülmeden ' + d.published_style + ')'
};
/** One judge-log line (plain text; escape before HTML). */
export function eventText(e) { const f = EV_TR[e.type]; return f ? f(e.data || {}) : e.type; }

// 2026 failure modes (rules2026 failure_modes_2026 ids) with our own short Turkish summary.
const FM_TR = {
  loading_point_hard_access: '1. tur: yükleme noktası dolaylı ulaşılan bir üçgendeydi; bir takım son dönüşte kaldı.',
  near_miss_loading: 'Güzel sürüp yükleme bölgesini az farkla kaçıran takımlar oldu.',
  hardware_failure_motor_driver: '2. tur: motor sürücüleri (H köprüsü) yandı, 1 puan.',
  wrong_qr_at_start: '3. tur: takım başta boşaltma QR kodunu girdi; hakemler ikinci şans verdi.',
  loading_point_deadlock: '4. tur: yükleme noktası çokgen kenarındaydı; dört robot karşı karşıya kilitlendi.',
  head_on_collision: '4. tur: hızlı gelen robot geç yavaşladı, diğerine kafa kafaya çarptı.',
  gnss_cluster_interference: '4. tur: robot kümesinin yanında GNSS çok bozuldu.',
  wrongway_reversal_lockup: '1. tur: ters yön dönüşünde kilitlendi, dönüş puanı alamadı.',
  left_map: '2. tur: robot haritadan çıktı, 1 puan.',
  off_path_on_reversal: '3. tur: ters yön dönüşünde yoldan çıktı, 11 puan.',
  low_voltage_shutdown: '4. tur: Jetson düşük UPS geriliminde kapandı, 11 puan.',
  gps_jump_to_wrong_path: 'GNSS yanlış yola sıçradı; robot diğer yollara bağlanamadı.',
  speed_safety_intervention: '4. tur: hakem restoran masaları arasında hızlı sürüşü yasakladı.',
  osm_map_gap: 'OSM haritasında bir yol kopuktu (way 1559408577); robot restoran bahçesinden geçmeye çalıştı.'
};
const FM_BY_REASON = {
  obstacle_contact: ['head_on_collision', 'loading_point_deadlock'], off_path: ['off_path_on_reversal', 'gps_jump_to_wrong_path', 'osm_map_gap'],
  left_competition_polygon: ['left_map', 'loading_point_deadlock'], stalled: ['wrongway_reversal_lockup', 'low_voltage_shutdown', 'loading_point_deadlock'],
  time_up: ['loading_point_hard_access', 'near_miss_loading'], traffic_block: ['loading_point_deadlock'], estop_used: ['head_on_collision', 'speed_safety_intervention']
};

/**
 * Suggestions for the real robot, from one round result r (race report round object).
 * @returns {string[]}
 */
export function suggestions(r) {
  const S = [], why = r.end_reason, ph = r.end_phase, ex = r.extra || {};
  const add = (s) => { if (!S.includes(s)) S.push(s); };
  if (why === 'obstacle_contact') {
    const w = String(ex.with || '');
    if (/robot/.test(w)) add('Başka robotlarla karşılaşmayı deneyin: 0,7 m durma mesafesi, sağa kaçınma ve sola geçme kuralı. 2026 4. turda kafa kafaya çarpışma oldu.');
    else if (/yaya|koşucu|figüran|hakem|refakat/.test(w)) add('Yaya algılamayı gerçek parkta deneyin: lidar düzlemi yaklaşık 0,4 m yükseklikte; duran ve yanınızda yürüyen insanlar için bekleme davranışı kurun.');
    else if (/köpek|bebek/.test(w)) add('Alçak ve hızlı hareket eden engeller (köpek, bebek arabası) için sonar açısını ve lidar yüksekliğini sınayın; yaklaşınca yavaşlayın.');
    else add('Sabit engellerle (bank, kutu, direk) 10 m yol testi yapın; homologasyonda da istenir. Engel kutusunun (muz kutusu) lidar yüksekliğinde görünüp görünmediğine bakın.');
    if (ex.v_at_contact > 0.6) add('Temas hızı ' + ex.v_at_contact.toFixed(2).replace('.', ',') + ' m/s idi: engel yakınında hızı düşürün; durma mesafesini gerçek zeminde ölçün.');
  }
  if (why === 'off_path') add('Şerit takibini (C922 + yol maskesi) parke taşı, toprak ve asfaltta deneyin; yol genişlikleri haritada tahmin. GNSS + OSM rota uyumunu kayıtla kontrol edin.');
  if (why === 'off_path' && ex.steps) add('Basamaklar yalnız merdiven çıkabilen robota açık: rota planlayıcıdan highway=steps yollarını çıkarın.');
  if (why === 'left_competition_polygon') add('Yarışma çokgenini haritaya işleyin ve sınırdan güvenlik payı bırakın; 2026 4. tur yükleme noktası sınıra yaklaşık 2 m idi (çizimden, ±2 m).');
  if (why === 'estop_used') add('Acil stop -5 puan ve denemeyi bitirir. Kontaktör yalnız motor gücünü keser, fren yok: robot kayarak durur' + (ex.coast_m > 0 ? ' (bu koşuda ' + ex.coast_m.toFixed(1).replace('.', ',') + ' m' + (ex.coast_v0 > 0 ? ', ' + ex.coast_v0.toFixed(1).replace('.', ',') + ' m/s hızdan' : '') + ', tahmini kayma modeli)' : '') + '. Gerçek durma mesafesini ve eğimde kaymayı ölçün; fren açık tasarım sorusu (models/HAZIRLIK.md).');
  if (r.penalties && r.penalties.some((p) => p.borderline || p.est)) add('Bu ceza tahmini bir hakem kararı: yol genişliği ya da çokgen sınırı haritadan tahmin. Gerçek parkta o noktadaki yol kenarını ölçün; sınıra yakın sürüşten kaçının.');
  if (ex.interventions) add('Takım ' + ex.interventions + ' kez müdahale edip robotu başa taşıdı (kural: servis alanında ve yarı otonom şeritte serbest; süre tahmin). Yeniden başlatma prosedürünü (QR yeniden girişi, konum başlatma) gerçekte prova edin.');
  if (why === 'voluntary_stop_with_indication') {
    const vp = (r.penalties || []).find((p) => p.id === why), rs = vp && vp.reason ? String(vp.reason).replace(/_/g, ' ').slice(0, 60) : '';
    add('Robot kendini durdurdu' + (rs ? ' (otonomi nedeni: ' + rs + ')' : '') + ': ceza yok ama deneme biter. Bu durumda beklemek, geri çekilmek ya da yeniden planlamak daha çok puan getirir mi, kayıtla bakın.');
  }
  if (why === 'traffic_block') add('Başka robot yolunuzu beklerken 60 saniyede yer açın: kilitlenmede geri çekilme ya da sağa kaçma davranışı ekleyin.');
  if (why === 'stalled') {
    add('Robot uzun süre ilerlemedi: kilitlenme kurtarma (geri çekil, yeniden planla) ve hata durumunda kendini durdurup bildirme ekleyin (ceza yok).');
    if (ex.brownouts) add('Jetson düşük gerilimde kapandı (harness modeli): tur öncesi paket gerilimini ölçün, 3. turdan önce paket değiştirin (models/HAZIRLIK.md).');
  }
  if (why === 'time_up' || why === 'stalled') {
    if (ph === 'to_load' || ph === 'service') add('Yükleme noktasına varılamadı: rota planlamayı 2026 noktalarıyla masa başında deneyin; varış algısını 10 m yarıçap içinde sınayın.');
    if (ph === 'to_unload' || ph === 'to_unload2') add('Yükle sürüş: 5 L fıçı yaklaşık 5,6 kg (tahmin) ve ağırlık merkezini değiştirir; yüklü hâlde dönüş ve fren testleri yapın.');
    if (ph === 'returning' || ph === 'after_delivery') add('Dönüş puanı (10) kaçtı: teslimattan sonra servis alanına dönüş rotasını ayrıca deneyin.');
  }
  if (ex.badArrivals) add('Varış sinyali ' + ex.badArrivals + ' kez bölge dışında verildi: sinyali yalnız konum kestirimi bölge içindeyken verin; GNSS hatasını hesaba katın.');
  if (ex.wrongQR) add('QR girişini doğrulayın: yükleme ve boşaltma kodları karışırsa robot yanlış yere gider (2026 3. tur).');
  if (ex.speedOver) add('Hız 2,5 m/s sınırını aştı (kural: aşmamalı). Yaya yoğun yerlerde hakem hızlı sürüşü yasaklayabilir.');
  if (ex.coast_m > 2 && why !== 'estop_used') add('Acil stopla robot ' + ex.coast_m.toFixed(1).replace('.', ',') + ' m kaydı (tahmini kayma modeli, fren yok): frenli durdurma düşünün.');
  if (why === 'completed' && r.score < (r.max || 51)) add('Tekrar teslimat (+20) denenmedi ya da bitmedi: kalan süreye göre tekrar kararı veren bir kural ekleyin.');
  if (r.driver === 'test-pilot') add('Bu koşuyu hakem test pilotu sürdü (gerçek konum, sensör gürültüsü yok): sonuç robotunuzun yeteneğini değil, parkur ve kural akışını gösterir.');
  add('Homologasyon için hazırlayın: 10 m yol bölümü engelsiz, acil stop testi, yükleme prosedürü (varış sinyali, elle yükleme, boşaltma QR girişi).');
  return S;
}

/** 2026 failure modes that look like this run's end (from rules data; teams/rounds are real). */
export function related2026(r, rules) {
  const ids = FM_BY_REASON[r.end_reason] || [];
  const list = (rules && rules.failure_modes_2026 && rules.failure_modes_2026.value) || [];
  return ids.map((id) => { const f = list.find((x) => x.id === id); return f ? { id, round: f.round, teams: (f.teams || []).join(', '), tr: FM_TR[id] || id } : null; }).filter(Boolean);
}

const WSRC_TR = { tag: 'OSM genişlik etiketi', default_estimate: 'yol türüne göre varsayılan (tahmin)', module_estimate: 'modül varsayılanı (tahmin)' };
const fmtT = (t) => { if (!(t >= 0)) return '-'; const m = Math.floor(t / 60), s = Math.round(t - m * 60); return m + ' dk ' + String(s).padStart(2, '0') + ' s'; };

/**
 * HTML of the report card for one round result r, plus the 2026 comparison.
 * @param r round result; @param rules parsed rules2026; @param esc ctx.ui.esc; @param fmt ctx.ui.fmt
 */
export function cardHtml(r, rules, esc, fmt) {
  const why = REASON_TR[r.end_reason] || [r.end_reason || '-', ''];
  const cal = (rules && rules.calibration_targets && rules.calibration_targets.value) || null;
  const rows = (r.stages || []).filter((s) => s.points || s.id === 'loaded' || s.id === 'unloaded')
    .map((s) => '<tr><td>' + esc(STAGE_TR[s.id] || s.id) + '</td><td class="m-race-t">' + esc(fmtT(s.t_s)) + '</td><td class="m-race-num">+' + s.points + '</td></tr>').join('');
  const pens = (r.penalties || []).map((p) => '<tr class="m-race-bad"><td>' + esc((REASON_TR[p.id] || [p.id])[0]) + (p.with ? ' · ' + esc(p.with) : '') + '</td><td class="m-race-t">' + esc(fmtT(p.t_s)) + '</td><td class="m-race-num">' + p.points + '</td></tr>').join('');
  const where = r.where ? esc(r.where) : '';
  const sug = suggestions(r).map((s) => '<li>' + esc(s) + '</li>').join('');
  const rel = related2026(r, rules).map((f) => '<li>' + esc(f.tr) + (f.teams ? ' <span class="m-race-dim">(' + esc(f.teams) + ')</span>' : '') + '</li>').join('');
  let calTxt = '';
  if (cal) calTxt = '2026’da 48 takım-turunda puan payları: 51 puan %' + fmt(cal.share_team_rounds_score_51 * 100, 0) + ', en az 11 puan (51 dahil) %' + fmt(cal.share_team_rounds_score_ge_11 * 100, 0) + ', yalnız 1 puan %' + fmt(cal.share_team_rounds_score_1 * 100, 0) + ', 0 puan %' + fmt(cal.share_team_rounds_score_0 * 100, 0) + ' (resmî sonuçlardan türetildi).';
  // this round is one sample of an idealised stack, not a forecast (see the batch table, real2026Html in race.js)
  const upTxt = 'Bu sonuç bir tahmin değil, üst sınır gibi okunmalı: simülasyondaki otonomi yığını idealize bir modeldir; gerçek takımlardaki donanım arızalarını, yazılım hatalarını ve yükleme yerindeki kilitlenmeleri üretmez. Aynı ayarlarla "Ek testler › Toplu çalıştır" ile birçok tohumu deneyip 2026 dağılımıyla karşılaştırın.' +
    (String(r.round) === '4' ? ' 4. tur: rakip sonuçları 2026 4. tur tablosundan çekilir; 2026’daki yükleme noktası kilitlenmesi yalnız "Yükleme noktasında sıkışma" testinde zorlanır.' : '');
  // judged violation details (path width source, excess over the tolerance; estimated rulings flagged)
  const pv = (r.penalties || []).find((p) => p.id === 'off_path' || p.id === 'left_competition_polygon');
  let pvTxt = '';
  if (pv) {
    const n1 = (x) => fmt(+x || 0, 1);
    if (pv.id === 'off_path' && pv.excess_m !== undefined) pvTxt = 'Yol kenarından ' + n1(pv.excess_m) + ' m dışarıda (tolerans ' + n1(pv.tol_m) + ' m; yol genişliği kaynağı: ' + (WSRC_TR[pv.width_src] || pv.width_src || 'bilinmiyor') + (pv.width_m ? ', ' + n1(pv.width_m) + ' m' : '') + ').';
    else if (pv.id === 'left_competition_polygon' && pv.out_m !== undefined) pvTxt = 'Çokgen sınırından ' + n1(pv.out_m) + ' m dışarıda (tolerans ' + n1(pv.tol_m) + ' m; çokgen çizimden, ±2 m).';
    if (pvTxt && (pv.est || pv.borderline)) pvTxt += ' Tahmini hakem kararı' + (pv.borderline ? ': sınıra çok yakın, gerçek hakem farklı karar verebilir.' : '.');
  }
  const intv = (r.extra && r.extra.interventions) || 0;
  return '<div class="m-race-card ' + (r.score >= 21 ? 'ok' : r.score >= 11 ? 'warn' : 'bad') + '">' +
    '<div class="m-race-big"><b>' + r.score + '</b><span>/ ' + (r.max || 51) + ' puan' + (r.score !== r.published_style ? ' · sonuç tablosundaki gibi (ceza düşülmeden) ' + r.published_style : '') + '</span></div>' +
    '<p><b>' + esc(why[0]) + '</b> · ' + esc(r.label || '') + ' · ' + esc(fmtT(r.t_end_s)) + '</p>' +
    '<p class="note">' + esc(why[1]) + (where ? ' Yer: ' + where + '.' : '') + ' Aşama: ' + esc(r.end_reason === 'completed' ? 'tamamlandı' : PHASE_TR[r.end_phase] || r.end_phase || '-') + '.</p>' +
    (pvTxt ? '<p class="note">' + esc(pvTxt) + '</p>' : '') +
    (intv ? '<p class="note">Takım müdahalesi: ' + intv + ' kez (robot başa taşındı, deneme sürdü; süreler tahmin).</p>' : '') +
    (rows || pens ? '<table class="m-race-tbl"><thead><tr><th>Aşama</th><th>Zaman</th><th>Puan</th></tr></thead><tbody>' + rows + pens + '</tbody></table>' : '') +
    '<p class="note">Yol ' + fmt(r.distance_m || 0, 0) + ' m · ortalama hız ' + fmt(r.mean_speed_mps || 0, 2) + ' m/s' + (r.timeline && r.timeline.loading_s ? ' · yüklemeye ' + esc(fmtT(r.timeline.loading_s)) : '') + '.</p>' +
    '<h3>Gerçekte ne hazırlanmalı, ne test edilmeli</h3><ul class="m-race-ul">' + sug + '</ul>' +
    (rel ? '<h3>2026’da benzeri</h3><ul class="m-race-ul">' + rel + '</ul>' : '') +
    (calTxt ? '<p class="note">' + esc(calTxt) + '</p>' : '') + (cal ? '<p class="note">' + esc(upTxt) + '</p>' : '') + '</div>';
}
