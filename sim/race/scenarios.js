// sim/race/scenarios.js - "Ek testler" presets and the scenario schema of the race module.
//
// A scenario is a flat, JSON-safe object. Every field has a default (DEFAULTS); presets override some.
// Values marked "tahmin" in the UI are estimates (realism.json basis "estimate" or our own choice).
// URL flags (CONTRACT 7, race module flags) map onto the same fields in fromFlags().

/** Weather preset ids: URL/UI value -> realism.json weather.presets key. */
export const WEATHER = { gunesli: 'sunny', bulutlu: 'overcast', yagmur: 'rain', alcak_gunes: 'low_sun' };
export const WEATHER_TR = { sunny: 'Güneşli (2026 yarış günü)', overcast: 'Bulutlu', rain: 'Yağmurlu', low_sun: 'Alçak güneş (kamera parlaması)' };

export const DEFAULTS = Object.freeze({
  id: 'custom', title: 'Özel test', desc: '',
  round: '1',               // '0'..'4' or 'gun' (pre-round + rounds 1-4)
  category: 'keg',          // 'keg' (5 l fıçı) | 'can' (0,5 l teneke)
  weather: 'sunny',         // realism weather preset
  time: null,               // 'HH:MM' local; null = round start from the 2026 schedule
  pedFactor: 1,             // x realism traffic density (yaya=)
  pedSpeed: 1,              // x visitor speeds
  others: 11,               // rival robots (realism other_robots.count, measured 2026)
  othersDelay_s: 240,       // rival departure spread after the announcement (tahmin)
  loadingCluster: false,    // rivals all reach the loading point and wait there long (2026 R4 deadlock)
  gnss: null,               // autonomy canopy class override: open|stromovka|avenue|dense
  gnssSigma: null,          // m, overrides sigma of every canopy class (autonomy.setParams)
  slip: null,               // wet slip factor override (published in race.conditions())
  vmax: null,               // m/s robot planner limit (autonomy.setParams; test pilot speed)
  soc: null,                // battery state of charge at start (harness.setSoc)
  pack: null,               // '4.4Ah' | '5.2Ah' (harness.setPack)
  faults: null,             // { camera: { at_s }, lidar: { at_s }, gnss: { at_s } }
  wrongQR: false,           // team enters the unloading QR as the loading QR (2026 R3)
  obstacles: null,          // 'route' = banana box + figurant on the loading leg (rules artificial obstacles)
  blockRoute: false,        // barrier across the loading leg (like the 2026 OSM gap, way 1559408577)
  zoneRadius_m: 10,         // goal zone radius: 10 (cs rules, default) or 5 (en "10 m diameter")
  serviceR_m: 35,           // service area radius around Home (rules sim default, estimate)
  semiR_m: 50,              // outer radius of the semi-autonomous strip (estimate)
  penalties: true,          // false = cezasiz (published-style scoring only)
  offPathMargin_m: 0.5,     // tolerance beyond the path half-width (tahmin); +0.5 m more when the width is a default estimate (race.js)
  polygonMargin_m: 2.0,     // tolerance outside the derived polygon: at least its +-2 m digitising uncertainty (tahmin)
  interventions: true,      // team carries the robot back / restarts it in the service area or semi strip (rules: allowed)
  maxInterventions: 5,      // a team gives up after this many restarts in one attempt (tahmin)
  intervention_s: 60,       // handling + program restart time per intervention, on top of carrying at 1 m/s (tahmin)
  debounce_s: 1.0,          // a violation must last this long (referee reaction, tahmin)
  stairs: false,            // robot can climb steps (rules ambiguity steps_allowed)
  qrDelay_s: 30,            // team needs this long to enter the loading QR (tahmin)
  load_s: 12, unload_s: 8, qrScan_s: 10,   // referee handling times (tahmin)
  stall_s: 300,             // team removes a robot that has not moved 1 m for this long (tahmin)
  accuse_s: 30,             // a rival blocked by us this long accuses us of traffic blocking (tahmin)
  bubble_m: 70,             // visitor simulation radius around the robot
  pilot: null               // true = force the test pilot even when autonomy is loaded
});

const P = (o) => Object.freeze({ ...DEFAULTS, ...o });
export const PRESETS = [
  P({ id: 'tam_tur_2026', title: '2026 tam tur', desc: '1. tur, 2026 yükleme ve boşaltma noktaları, güneşli hava, 11 rakip robot, park ziyaretçileri (yoğunluk tahmin).' }),
  P({ id: 'tum_gun', title: 'Tüm gün (ön tur + 4 tur)', round: 'gun', desc: 'Ön tur ve 4 puanlı tur arka arkaya; toplam puan 4 turun toplamı. Turlar arası bekleme ve şarj modellenmez.' }),
  P({ id: 'kalabalik_park', title: 'Kalabalık park', pedFactor: 2.5, desc: 'Ziyaretçi yoğunluğu 2,5 kat (tahmin üstü). Yaya algılama, bekleme ve sağdan geçme davranışı.' }),
  P({ id: 'gnss_kotu', title: 'GNSS kötü / ağaç altı', gnss: 'dense', gnssSigma: 5, desc: 'Sık ağaç altı GNSS sınıfı, sigma 5 m. 2026: GNSS yanlış yola sıçradı (R-team). Otonomi modülü gerekir.' }),
  P({ id: 'yagmur', title: 'Yağmurlu zemin', weather: 'rain', desc: 'Islak zemin (kayma 1,6 kat), lidarda yağmur yansımaları, sonar kaybı, az yaya. Değerler tahmin.' }),
  P({ id: 'alcak_gunes', title: 'Alçak güneş (4. tur)', round: '4', time: '16:00', weather: 'low_sun', desc: '4. tur 16:00, güneş 27,6° yükseklikte: kamera parlaması ve uzun gölgeler.' }),
  P({ id: 'kamera_kor', title: 'Kamera kör', faults: { camera: { at_s: 120 } }, desc: '120. saniyede kamera görüntüsü kaybolur; şerit takibi olmadan GNSS + OSM ile devam.' }),
  P({ id: 'lidar_ariza', title: 'Lidar arızası', faults: { lidar: { at_s: 120 } }, desc: '120. saniyede lidar veri vermez; engeller yalnızca sonarla görülür.' }),
  P({ id: 'yanlis_qr', title: 'Yanlış QR', wrongQR: true, desc: 'Takım başlangıçta boşaltma QR kodunu girer (2026 R3, Unidroids). Hakem ikinci şans vermez (varsayılan).' }),
  P({ id: 'yukleme_sikisma', title: 'Yükleme noktasında sıkışma', round: '4', loadingCluster: true, othersDelay_s: 30, desc: '4. tur: yükleme noktası çokgen kenarında (sınıra yaklaşık 2 m, çizimden ±2 m). Rakipler aynı anda gelip uzun bekler (2026 R4 kilitlenmesi).' }),
  P({ id: 'dusuk_batarya', title: 'Düşük batarya', soc: 0.25, desc: 'Tur %25 şarjla başlar (harness modeli). 2026: Jetson düşük gerilimde kapandı (Istrobotics R4).' }),
  P({ id: 'yapay_engel', title: 'Yapay engeller', obstacles: 'route', desc: 'Yükleme yolunda muz kutusu ve duran figüran (kurallar: yapay engeller). Temas -5 puan.' }),
  P({ id: 'yol_kapali', title: 'Yol kapalı', blockRoute: true, desc: 'Yükleme yolunun ortasında bariyer: robot başka yol bulmalı (2026: OSM boşluğu, way 1559408577).' }),
  P({ id: 'bolge_5m', title: 'Hedef bölge 5 m', zoneRadius_m: 5, desc: 'İngilizce kural metni "10 m çap" der: bölge yarıçapı 5 m. Varış sinyali daha hassas olmalı.' })
];
/** Night is not part of the event: rounds run 09:00-16:30 (rules2026 rounds.schedule_2026). */
export const NIGHT_NOTE = 'Gece testi yok: Robotour turları 09:00–16:30 arasında yapılır (2026 programı); gece koşulu yarışta yoktur.';

/** Build a scenario from a preset id (or null) plus overrides; unknown keys are dropped. */
export function makeScenario(presetId, over) {
  const base = PRESETS.find((p) => p.id === presetId) || PRESETS[0];
  const s = { ...base };
  for (const k of Object.keys(over || {})) if (k in DEFAULTS && over[k] !== undefined) s[k] = over[k];
  return s;
}

/** Scenario overrides from the URL flags (URLSearchParams). */
export function fromFlags(F) {
  const o = {}, num = (k) => (F.has(k) && isFinite(+F.get(k)) ? +F.get(k) : undefined);
  if (F.has('tur')) { const t = F.get('tur'); o.round = /^(gun|tum|hepsi)$/.test(t) ? 'gun' : String(Math.max(0, Math.min(4, Math.round(+t || 0)))); }
  if (F.has('kat')) o.category = /^(teneke|can)$/.test(F.get('kat')) ? 'can' : 'keg';
  if (F.has('hava') && WEATHER[F.get('hava')]) o.weather = WEATHER[F.get('hava')];
  if (F.has('saat') && /^\d{1,2}:\d{2}$/.test(F.get('saat'))) o.time = F.get('saat');
  if (num('yaya') !== undefined) o.pedFactor = Math.max(0, Math.min(5, num('yaya')));
  if (F.has('cezasiz')) o.penalties = F.get('cezasiz') === '0';
  if (num('robot') !== undefined) o.others = Math.max(0, Math.min(11, Math.round(num('robot'))));
  if (num('bolge') !== undefined) o.zoneRadius_m = num('bolge') === 5 ? 5 : 10;
  if (F.has('gnss')) o.gnss = F.get('gnss');
  if (num('soc') !== undefined) o.soc = Math.max(0, Math.min(1, num('soc')));
  if (F.has('pilot')) o.pilot = F.get('pilot') !== '0';
  if (F.has('mudahale')) o.interventions = F.get('mudahale') !== '0';
  if (num('hiz') !== undefined) o.vmax = Math.max(0.1, Math.min(2.5, num('hiz')));
  return o;
}
